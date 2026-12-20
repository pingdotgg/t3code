import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2Run,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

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
        Effect.provideService(ProjectionStoreV2, {
          getThreadRecords: (appThreadId: string) =>
            Effect.sync(() => {
              reads++;
              const i = appThreadId.slice(1);
              return {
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

  const pinnedHarness = (init: boolean, opts: { dropOnce?: boolean; fail?: boolean } = {}) =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      let pinned = init;
      let dropped = false;
      const counts = { runReads: 0, threadReads: 0, sessionGets: 0, prepareCalls: 0 };
      const attempt = RunAttemptId.make("attempt-2");
      const q = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      let ack: Deferred.Deferred<void> | undefined;
      const current = () => ({
        ...providerThread,
        nativeConversationHeadRef: pinned
          ? { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" }
          : null,
      });
      const prepare = () => {
        counts.prepareCalls++;
        return opts.fail ? Effect.fail({ _tag: "PrepareFailed" }) : Effect.succeed(null);
      };
      const service = yield* BackgroundCompactionService.make.pipe(
        Effect.provideService(ProjectionStoreV2, {
          getRun: (_t: ThreadId, id: RunId) =>
            Effect.sync(
              () => (
                counts.runReads++,
                run(2, { id, status: "running", activeAttemptId: attempt })
              ),
            ),
          getThreadRecords: () =>
            Effect.sync(() => (counts.threadReads++, { providerThreads: [current()] })),
        } as never),
        Effect.provideService(ProviderSessionManagerV2, {
          get: () =>
            Effect.gen(function* () {
              counts.sessionGets++;
              if (opts.dropOnce && !dropped) {
                dropped = true;
                yield* compactions.dropWhere(() => true);
              }
              return Option.some({
                compactionRequiresUnpinnedHead: true,
                prepareCompaction: () => Effect.suspend(prepare),
              });
            }),
        } as never),
        Effect.provideService(ServerSettingsService, {
          streamChanges: Stream.never,
          getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
        } as never),
      );
      yield* service.start(
        Stream.fromQueue(q).pipe(
          Stream.tap((e) =>
            e.type === "turn-item.updated" && ack ? Deferred.succeed(ack, undefined) : Effect.void,
          ),
        ),
      );
      const emit = (ev: OrchestrationV2DomainEvent) =>
        Effect.gen(function* () {
          const d = (ack = yield* Deferred.make<void>());
          yield* Queue.offerAll(q, [ev, event("turn-item.updated", { type: "agent_message" })]);
          yield* Deferred.await(d);
          yield* compactions.settled(providerThreadId);
          for (let i = 0; i < 4; i++) yield* Effect.yieldNow;
        });
      const sendDelta = (inputTokens: number, outputTokens: number) =>
        emit({
          ...event("provider-turn.updated", {
            id: ProviderTurnId.make("turn-2"),
            providerThreadId,
            runAttemptId: attempt,
            status: "running",
            tokenUsage: { ...usage(inputTokens + outputTokens, 1), inputTokens, outputTokens },
          }),
          runId: RunId.make("run-2"),
        } as OrchestrationV2DomainEvent);
      const setPinned = (next: boolean) =>
        Effect.suspend(() => ((pinned = next), emit(event("provider-thread.updated", current()))));
      return { counts, sendDelta, setPinned };
    });

  it.effect("skips repeated checks while pinned and retries once unpinned", () =>
    Effect.gen(function* () {
      const { counts, sendDelta, setPinned } = yield* pinnedHarness(true);
      for (let k = 0; k < 20; k++) yield* sendDelta(70_000 + k, k);
      expect(counts).toEqual({ runReads: 1, threadReads: 1, sessionGets: 1, prepareCalls: 0 });
      yield* setPinned(true);
      yield* sendDelta(70_100, 10);
      yield* sendDelta(70_101, 11);
      expect(counts).toEqual({ runReads: 1, threadReads: 1, sessionGets: 1, prepareCalls: 0 });
      yield* setPinned(false);
      yield* sendDelta(70_102, 12);
      expect(counts).toEqual({ runReads: 2, threadReads: 2, sessionGets: 2, prepareCalls: 1 });
    }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );

  it.effect("keeps failed and no-cut skips when a thread head unpins", () =>
    Effect.gen(function* () {
      for (const fail of [true, false]) {
        const { counts, sendDelta, setPinned } = yield* pinnedHarness(false, { fail });
        yield* sendDelta(70_000, 1);
        expect(counts.prepareCalls).toBe(1);
        yield* setPinned(false);
        yield* sendDelta(70_000, 2);
        expect(counts.prepareCalls).toBe(1);
      }
    }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );

  it.effect("does not record a pinned-head skip if dropped during prepare", () =>
    Effect.gen(function* () {
      const { counts, sendDelta } = yield* pinnedHarness(true, { dropOnce: true });
      yield* sendDelta(70_000, 1);
      expect(counts).toEqual({ runReads: 1, threadReads: 1, sessionGets: 1, prepareCalls: 0 });
      yield* sendDelta(70_001, 2);
      expect(counts).toEqual({ runReads: 2, threadReads: 2, sessionGets: 2, prepareCalls: 0 });
    }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );
});
