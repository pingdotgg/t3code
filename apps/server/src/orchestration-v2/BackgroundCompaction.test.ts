import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";

import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  backgroundCompactionTokenCounts,
  invalidatesBackgroundCompaction,
  providerThreadUsageByRun,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionSource,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProjectStoreV2, make as makeProjectStore } from "./ProjectStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";

const now = DateTime.makeUnsafe(Date.parse("2026-12-10T12:00:00.000Z"));
const threadId = ThreadId.make("thread-bg");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread-bg");
const modelSelection = { instanceId, model: "claude-haiku-4-5" };
const nodeId = NodeId.make("node-bg");

const source: BackgroundCompactionSource = {
  appThreadId: threadId,
  providerThreadId,
  providerSessionId: ProviderSessionId.make("provider-session-bg"),
  providerInstanceId: instanceId,
  sourceNativeThreadId: "native-source",
  modelSelection,
  requiresUnpinnedHead: true,
  usedTokensAtCut: 45_000,
};
const compaction: PreparedBackgroundCompaction = {
  ...source,
  prepared: {
    nativeThreadId: "native-copy",
    sourceNativeThreadId: "native-source",
    cutPoint: "cut-uuid",
    afterTokenCount: 8_000,
  },
};

const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: instanceId,
  providerSessionId: source.providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("claudeAgent"),
    nativeId: "native-source",
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  createdAt: now,
  updatedAt: now,
};

const run = (ordinal: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make(`run-${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: nodeId,
  activeAttemptId: RunAttemptId.make(`attempt-${ordinal}`),
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const usage = (usedTokens: number, minute: number): OrchestrationV2ProviderTurnTokenUsage => ({
  usedTokens,
  maxTokens: 200_000,
  autoCompactThreshold: 67_000,
  updatedAt: `2026-12-10T12:${String(minute).padStart(2, "0")}:00.000Z`,
});

const event = (
  type: OrchestrationV2DomainEvent["type"],
  payload: unknown,
  eventThreadId = threadId,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event-${type}`),
    type,
    threadId: eventThreadId,
    occurredAt: now,
    payload,
  }) as OrchestrationV2DomainEvent;

it("counts only growth in the space left after adopting a compacted copy", () => {
  const adopted = { ...usage(56_708, 1), autoCompactThreshold: 87_000 };
  expect(shouldPrepareBackgroundCompaction(adopted)).toBe(true);
  expect(shouldPrepareBackgroundCompaction(adopted, undefined, 56_708)).toBe(false);
  expect(
    shouldPrepareBackgroundCompaction({ ...adopted, usedTokens: 56_785 }, undefined, 56_708),
  ).toBe(false);
  expect(
    shouldPrepareBackgroundCompaction({ ...adopted, usedTokens: 76_398 }, undefined, 56_708),
  ).toBe(true);
});

describe("invalidatesBackgroundCompaction", () => {
  it("drops the compaction once the session moves on", () => {
    const otherNative = {
      ...providerThread,
      nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-recovered" },
    };
    const rewound = {
      ...providerThread,
      nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" },
    };
    const compactionItem = {
      id: TurnItemId.make("item-compaction"),
      threadId,
      runId: RunId.make("run-2"),
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "Compacting context",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "compaction",
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    const otherModel = { ...modelSelection, model: "claude-sonnet-4-6" };
    const moved = [
      // Rollback, lost-session recovery, or a fresh session after a failed fork.
      event("provider-thread.updated", otherNative),
      // Rollback to an earlier turn pins the head.
      event("provider-thread.updated", rewound),
      // A /compact Claude ran itself, or one a user sent while the copy was prepared.
      event("turn-item.updated", compactionItem),
      event("run.created", run(3, { modelSelection: otherModel })),
      event(
        "run.created",
        run(3, { providerThreadId: ProviderThreadId.make("provider-thread-codex") }),
      ),
      event("thread.model-selection-updated", { modelSelection: otherModel }),
      event("thread.provider-switched", {}),
      event("thread.archived", {}),
      event("thread.deleted", {}),
      // Force stop or an idle release ends the session the copy was made on.
      event("provider-session.detached", {
        providerSessionId: source.providerSessionId,
        detachedAt: now,
      }),
      event("provider-session.updated", { id: source.providerSessionId, status: "stopped" }),
      event("provider-session.updated", { id: source.providerSessionId, status: "error" }),
      // Stop or Force stop, which can keep the session alive for a queued follow-up.
      event("run.updated", run(2, { status: "interrupted" })),
      // Rollback discards runs the copy was built from, even with the same native session.
      event("run.updated", run(2, { status: "rolled_back" })),
    ];
    for (const movedOn of moved) {
      expect(invalidatesBackgroundCompaction(source, movedOn), movedOn.type).toBe(true);
      if (
        movedOn.type === "provider-session.detached" ||
        movedOn.type === "provider-session.updated"
      ) {
        const start = { appThreadId: threadId, providerThreadId };
        expect(invalidatesBackgroundCompaction(start, movedOn)).toBe(true);
        const other = { ...movedOn, threadId: ThreadId.make("other-thread") };
        expect(invalidatesBackgroundCompaction(start, other)).toBe(false);
        expect(invalidatesBackgroundCompaction(source, other)).toBe(false);
      }
    }
    const unchanged = [
      event("provider-thread.updated", { ...providerThread, status: "active" }),
      // A queued message on the same session and selection only adds to the tail.
      event("run.created", run(3)),
      event("thread.model-selection-updated", { modelSelection }),
      event("turn-item.updated", {
        ...compactionItem,
        providerThreadId: ProviderThreadId.make("other"),
      }),
      event("thread.archived", {}, ThreadId.make("other-thread")),
      event("provider-session.detached", {
        providerSessionId: ProviderSessionId.make("other-session"),
        detachedAt: now,
      }),
      event("provider-session.updated", { id: source.providerSessionId, status: "running" }),
      event("run.updated", run(2, { status: "completed" })),
      event(
        "run.updated",
        run(2, { status: "interrupted", providerThreadId: ProviderThreadId.make("other") }),
      ),
      event(
        "run.updated",
        run(2, { status: "rolled_back", providerThreadId: ProviderThreadId.make("other") }),
      ),
    ];
    for (const kept of unchanged) {
      expect(invalidatesBackgroundCompaction(source, kept), kept.type).toBe(false);
    }
  });
});

describe("backgroundCompactionMatches", () => {
  it("needs the same native session, no pinned head, and the same selection", () => {
    const current = { providerThread, run: run(3) };
    expect(backgroundCompactionMatches(source, current)).toBe(true);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        run: run(3, { modelSelection: { ...modelSelection, model: "claude-sonnet-4-6" } }),
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "head" },
        },
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-copy" },
        },
      }),
    ).toBe(false);
  });
});

describe("backgroundCompactionApplyReason", () => {
  it("applies to a compaction run, and to another run only when the next growth reaches the point", () => {
    const growing = [usage(40_000, 1), usage(50_000, 2)];
    const due = [usage(50_000, 1), usage(60_000, 2)];
    const withoutPoint = due.map(({ autoCompactThreshold: _point, ...rest }) => rest);
    const reason = (
      message: "normal" | "compaction" | "other_slash",
      usageByRun: typeof growing,
      sessionThreshold?: number,
    ) => backgroundCompactionApplyReason({ compaction, message, usageByRun, sessionThreshold });

    expect(reason("compaction", growing)).toBe("compaction_command");
    expect(reason("normal", growing)).toBeNull();
    expect(reason("normal", due)).toBe("compaction_due");
    expect(reason("normal", withoutPoint)).toBeNull();
    expect(reason("compaction", withoutPoint)).toBeNull();
    expect(reason("other_slash", due)).toBeNull();
    expect(reason("normal", withoutPoint, 67_000)).toBe("compaction_due");
    expect(reason("normal", [usage(66_000, 2)])).toBeNull();
  });

  it("counts the whole tail from the cut, including tool calls already in flight", () => {
    const reason = (afterTokenCount: number, tokensAtCut = compaction.usedTokensAtCut) =>
      backgroundCompactionApplyReason({
        compaction: {
          ...compaction,
          prepared: { ...compaction.prepared, afterTokenCount, tokensAtCut },
        },
        message: "compaction",
        usageByRun: [usage(60_000, 2)],
      });
    expect(backgroundCompactionTokenCounts(compaction, usage(60_000, 2))).toEqual({
      beforeTokenCount: 60_000,
      afterTokenCount: 23_000,
    });
    expect(reason(8_000)).toBe("compaction_command");
    expect(reason(55_000)).toBe("does_not_fit");
    expect(reason(8_000, 1_000)).toBe("does_not_fit");
  });
});

describe("providerThreadUsageByRun", () => {
  it("takes each earlier run's last usage on the provider thread", () => {
    const turn = (
      id: string,
      attempt: string,
      tokenUsage: OrchestrationV2ProviderTurnTokenUsage,
      onThread = providerThreadId,
    ) => ({
      id: ProviderTurnId.make(id),
      providerThreadId: onThread,
      nodeId,
      runAttemptId: RunAttemptId.make(attempt),
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
      tokenUsage,
    });
    const runs = [run(1), run(2), run(3, { status: "starting" })];
    const attempts = runs.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    expect(
      providerThreadUsageByRun(
        {
          runs,
          attempts,
          providerTurns: [
            turn("t1", "attempt-1", usage(30_000, 1)),
            turn("t2a", "attempt-2", usage(40_000, 2)),
            turn("t2b", "attempt-2", usage(45_000, 3)),
            turn("other", "attempt-2", usage(1_000, 4), ProviderThreadId.make("other")),
            turn("t3", "attempt-3", usage(46_000, 5)),
          ],
          turnItems: [],
        },
        providerThreadId,
        3,
      ).map((entry) => entry.usedTokens),
    ).toEqual([30_000, 45_000]);

    // 40k, 80k rolled back, 50k: the line of history grew by 10k.
    const history = [run(1), run(2, { status: "rolled_back" }), run(3), run(4)];
    const historyAttempts = history.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    const historyTurns = [
      turn("h1", "attempt-1", usage(40_000, 1)),
      turn("h2", "attempt-2", usage(80_000, 2)),
      turn("h3", "attempt-3", usage(50_000, 3)),
    ];
    const used = (turnItems: never) =>
      providerThreadUsageByRun(
        { runs: history, attempts: historyAttempts, providerTurns: historyTurns, turnItems },
        providerThreadId,
        4,
      ).map((entry) => entry.usedTokens);
    expect(used([] as never)).toEqual([40_000, 50_000]);
    // A compaction in run 3 starts the count over there.
    expect(
      used([
        { type: "compaction", status: "completed", runId: RunId.make("run-3"), providerThreadId },
      ] as never),
    ).toEqual([50_000]);
    // A stopped /compact, or one on a rolled-back run, compacted nothing.
    expect(
      used([
        { type: "compaction", status: "cancelled", runId: RunId.make("run-3"), providerThreadId },
        { type: "compaction", status: "completed", runId: RunId.make("run-2"), providerThreadId },
      ] as never),
    ).toEqual([40_000, 50_000]);
  });
});

describe("BackgroundCompactions", () => {
  const start = { appThreadId: threadId, providerThreadId };
  it.effect("never revives a compaction dropped while it was being prepared", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      // Dropped before its first read: the prepare cannot begin.
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.reserve({ ...start })).toBe(false);
      yield* compactions.dropWhere((candidate) =>
        invalidatesBackgroundCompaction(
          candidate,
          event("provider-thread.updated", providerThread),
        ),
      );
      expect(yield* compactions.begin(start, source)).toBe(false);

      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.begin(start, source)).toBe(true);
      yield* compactions.dropWhere((candidate) => candidate.providerThreadId === providerThreadId);
      expect(yield* compactions.finish(source, compaction.prepared, {})).toBe(false);
      expect(yield* compactions.has(providerThreadId)).toBe(false);

      // The native extension can release its own summary on a model change.
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.begin(start, source)).toBe(true);
      yield* compactions.finish(source, { ...compaction.prepared, isInstalled: () => false }, {});
      expect(yield* compactions.has(providerThreadId)).toBe(false);
      expect(yield* compactions.reserve(start)).toBe(true);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );

  it.effect("leaves only a delegate's own pending or installed copy for an idle follow-up", () =>
    Effect.gen(function* () {
      const copies = yield* BackgroundCompactionService.BackgroundCompactions;
      const keep = copies.forFollowUp(source.providerSessionId, providerThread.id);
      yield* copies.reserve(start);
      yield* copies.begin(start, source);
      expect(yield* keep).toBe(true);
      yield* copies.finish(source, compaction.prepared, {});
      expect(yield* keep).toBe(true);
      expect(yield* copies.forFollowUp(ProviderSessionId.make("other"), providerThread.id)).toBe(
        false,
      );
      expect(yield* copies.forFollowUp(source.providerSessionId, null)).toBe(false);
      yield* copies.dropWhere(() => true);
      expect(yield* keep).toBe(false);
      yield* copies.reserve(start);
      yield* copies.begin(start, source);
      let installed = true;
      yield* copies.finish(source, { ...compaction.prepared, isInstalled: () => installed }, {});
      expect(yield* keep).toBe(true);
      installed = false;
      expect(yield* keep).toBe(false);
      expect(yield* copies.reserve(start)).toBe(true);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );

  it.effect("never commits a compaction dropped while it was being applied", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      const ready = () =>
        Effect.gen(function* () {
          expect(yield* compactions.reserve(start)).toBe(true);
          expect(yield* compactions.begin(start, source)).toBe(true);
          expect(yield* compactions.finish(source, compaction.prepared, {})).toBe(true);
          return (yield* compactions.ready(providerThreadId))!;
        });
      const kept = yield* ready();
      expect(yield* compactions.take(kept)).toBe(true);
      // Still held, so no second copy is prepared beside it.
      expect(yield* compactions.has(providerThreadId)).toBe(true);
      expect(yield* compactions.release(kept)).toBe(true);

      // Turning the flag off and on again while it applies still drops it.
      const invalidated = yield* ready();
      expect(yield* compactions.take(invalidated)).toBe(true);
      yield* compactions.dropWhere(() => true);
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.release(invalidated)).toBe(false);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );
});

describe("BackgroundCompactionService", () => {
  it.effect("keeps other threads' session lookups when an unrelated session changes", () =>
    Effect.gen(function* () {
      let reads = 0;
      let gets = 0;
      const service = yield* BackgroundCompactionService.make.pipe(
        Effect.provideService(ProjectStoreV2, {
          get: () => Effect.succeedNone,
        } as never),
        Effect.provideService(ProjectionStoreV2, {
          getThreadRecords: (appThreadId: string) =>
            Effect.sync(() => {
              reads++;
              const i = appThreadId.slice(1);
              return {
                thread: { projectId: "project" },
                providerThreads: [
                  {
                    appThreadId,
                    id: `pt${i}`,
                    providerSessionId: `s${i}`,
                    nativeThreadRef: { nativeId: `n${i}` },
                  },
                ],
              };
            }),
        } as never),
        Effect.provideService(ProviderSessionManagerV2, {
          // A session without prepareCompaction cannot prepare one.
          get: () => Effect.sync(() => (gets++, Option.some({}))),
        } as never),
        Effect.provideService(ServerSettingsService, {
          streamChanges: Stream.never,
          getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
        } as never),
      );
      const usage = (i: number, outputTokens: number) =>
        ({
          type: "provider-turn.updated",
          threadId: `t${i}`,
          runId: `r${i}`,
          payload: {
            id: `turn${i}`,
            providerThreadId: `pt${i}`,
            runAttemptId: `attempt${i}`,
            status: "running",
            tokenUsage: { usedTokens: 70_000 + outputTokens, inputTokens: 70_000, outputTokens },
          },
        }) as unknown as OrchestrationV2DomainEvent;
      const events: Array<OrchestrationV2DomainEvent> = [usage(0, 0), usage(1, 0)];
      for (let k = 1; k <= 3; k++) {
        events.push({
          type: "provider-session.updated",
          threadId: "t-unrelated",
          payload: { id: "s-unrelated", status: k % 2 ? "running" : "ready" },
        } as unknown as OrchestrationV2DomainEvent);
        events.push(usage(0, k), usage(1, k));
      }
      const finished = yield* Deferred.make<void>();
      yield* service.start(
        Stream.fromIterable(events).pipe(
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(finished, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* Deferred.await(finished);
      expect({ reads, gets }).toEqual({ reads: 2, gets: 2 });
    }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );

  it.effect("skips pinned heads and configured coordinators, then retries when unlinked", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      const attempt = RunAttemptId.make("attempt-2");
      const counts = { runReads: 0, threadReads: 0, sessionGets: 0, prepares: 0 };
      let pinned = true;
      const current = () => ({
        ...providerThread,
        nativeConversationHeadRef: pinned
          ? { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" }
          : null,
      });
      const projects = yield* makeProjectStore;
      const projectId = ProjectId.make("project");
      const timestamp = DateTime.formatIso(now);
      const base = {
        aggregateKind: "project" as const,
        aggregateId: projectId,
        occurredAt: timestamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
      };
      yield* projects.apply({
        ...base,
        type: "project.created",
        sequence: 1,
        eventId: EventId.make("create"),
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
      const link = (enabled: boolean) =>
        projects.apply({
          ...base,
          type: "project.meta-updated",
          sequence: enabled ? 2 : 3,
          eventId: EventId.make(enabled ? "link" : "unlink"),
          payload: {
            projectId,
            coordinator: enabled
              ? { threadId, tokenThreshold: 100000, rolloverOnCacheExpiry: false }
              : null,
            updatedAt: timestamp,
          },
        });
      const service = yield* BackgroundCompactionService.make.pipe(
        Effect.provideService(ProjectStoreV2, projects),
        Effect.provideService(ProjectionStoreV2, {
          getRun: (_t: ThreadId, id: RunId) =>
            Effect.sync(
              () => (
                counts.runReads++,
                run(2, { id, status: "running", activeAttemptId: attempt })
              ),
            ),
          getThreadRecords: () =>
            Effect.sync(
              () => (counts.threadReads++, { thread: { projectId }, providerThreads: [current()] }),
            ),
        } as never),
        Effect.provideService(ProviderSessionManagerV2, {
          get: () =>
            Effect.sync(() => {
              counts.sessionGets++;
              return Option.some({
                compactionRequiresUnpinnedHead: true,
                compactionThreshold: () => Effect.succeed(67_000),
                prepareCompaction: () => Effect.sync(() => (counts.prepares++, null)),
              });
            }),
        } as never),
        Effect.provideService(ServerSettingsService, {
          streamChanges: Stream.never,
          getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
        } as never),
      );
      const queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      let processed: Deferred.Deferred<void> | undefined;
      // The marker is tapped only after the event before it went through the service.
      yield* service.start(
        Stream.fromQueue(queue).pipe(
          Stream.tap((e) =>
            e.type === "turn-item.updated" && processed
              ? Deferred.succeed(processed, undefined)
              : Effect.void,
          ),
        ),
      );
      const emit = (next: OrchestrationV2DomainEvent) =>
        Effect.gen(function* () {
          const done = (processed = yield* Deferred.make<void>());
          yield* Queue.offerAll(queue, [
            next,
            event("turn-item.updated", { type: "agent_message" }),
          ]);
          yield* Deferred.await(done);
          yield* compactions.settled(providerThreadId);
        });
      const sendUsage = (inputTokens: number) =>
        emit({
          ...event("provider-turn.updated", {
            id: ProviderTurnId.make("turn-2"),
            providerThreadId,
            runAttemptId: attempt,
            status: "running",
            // The default window leaves the threshold to the session.
            tokenUsage: { ...usage(inputTokens, 1), autoCompactThreshold: undefined, inputTokens },
          }),
          runId: RunId.make("run-2"),
        } as OrchestrationV2DomainEvent);
      const setPinned = (next: boolean) =>
        Effect.suspend(() => ((pinned = next), emit(event("provider-thread.updated", current()))));

      for (let k = 0; k < 5; k++) yield* sendUsage(70_000 + k);
      yield* setPinned(true);
      yield* sendUsage(70_010);
      expect(counts).toEqual({ runReads: 1, threadReads: 2, sessionGets: 2, prepares: 0 });
      yield* link(true);
      yield* setPinned(false);
      yield* sendUsage(70_020);
      expect(counts).toEqual({ runReads: 2, threadReads: 4, sessionGets: 3, prepares: 0 });
      yield* link(false);
      yield* sendUsage(70_030);
      expect(counts).toEqual({ runReads: 3, threadReads: 5, sessionGets: 5, prepares: 1 });
    }).pipe(
      Effect.provide(Layer.merge(BackgroundCompactionService.layer, SqlitePersistence.layerMemory)),
      Effect.scoped,
    ),
  );
});
