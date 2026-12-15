import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  isBackgroundIdleCompaction,
  MessageId,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoordinatorRolloverService from "./CoordinatorRolloverService.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

import { idleCompactionWindow, type IdleCompactionRecords } from "./IdleCompaction.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };
const noScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
  findSettled: () => Effect.succeed(null),
});

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown Claude expiry, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });

  it("computes idleThreshold windows for Codex and Antigravity strictly before session idle timeout", () => {
    // Codex uses providerTurn.tokenUsage and defaults to a 2m idle timeout -> waits 90s.
    const codex = records({ usedTokens: 155_000 });
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toEqual({
      runId,
      startMs: NOW_MS + 90_000,
      endMs: NOW_MS + 2 * MINUTE_MS,
      reason: "idleThreshold",
    });
    // Past the session idle timeout, skip instead of cold-starting an exited process.
    expect(idleCompactionWindow(codex, NOW_MS + 2 * MINUTE_MS)).toBeNull();

    // Small-window model triggers at 60% ratio even below 150K.
    const codexSmallWindow = records({ usedTokens: 80_000 });
    codexSmallWindow.providerThreads = [
      { ...codexSmallWindow.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    codexSmallWindow.providerTurns = [
      {
        ...codexSmallWindow.providerTurns[0]!,
        tokenUsage: {
          ...codexSmallWindow.providerTurns[0]!.tokenUsage!,
          usedTokens: 80_000,
          maxTokens: 128_000,
        },
      },
    ];
    expect(idleCompactionWindow(codexSmallWindow, NOW_MS)?.reason).toBe("idleThreshold");

    // Antigravity/ACP reports usage on providerThread.contextUsage with no providerTurn.tokenUsage.
    const antigravity = records();
    antigravity.providerThreads = [
      {
        ...antigravity.providerThreads[0]!,
        driver: ProviderDriverKind.make("antigravity"),
        contextUsage: { usedTokens: 160_000, maxTokens: 1_048_576 },
      },
    ];
    antigravity.providerTurns = [
      {
        ...antigravity.providerTurns[0]!,
        tokenUsage: undefined,
      },
    ];
    expect(idleCompactionWindow(antigravity, NOW_MS)).toEqual({
      runId,
      startMs: NOW_MS + 5 * MINUTE_MS,
      endMs: NOW_MS + 20 * MINUTE_MS,
      reason: "idleThreshold",
    });
    expect(idleCompactionWindow(antigravity, NOW_MS + 20 * MINUTE_MS)).toBeNull();
  });

  it("classifies background idle compaction reasons for busy-thread guard", () => {
    expect(isBackgroundIdleCompaction("beforeCacheExpires")).toBe(true);
    expect(isBackgroundIdleCompaction("idleThreshold")).toBe(true);
    expect(isBackgroundIdleCompaction("onReturn")).toBe(false);
    expect(isBackgroundIdleCompaction(undefined)).toBe(false);
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0, dispatches: 0 },
    { mode: "beforeCacheExpires", reads: 1, dispatches: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0, dispatches: 0 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0, dispatches: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 1, dispatches: 1 },
    {
      mode: "beforeCacheExpires",
      driver: "codex",
      instance: "codex",
      override: "off",
      reads: 0,
      dispatches: 0,
    },
    {
      mode: "beforeCacheExpires",
      driver: "antigravity",
      instance: "antigravity",
      reads: 0,
      dispatches: 0,
    },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1, dispatches: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$enabled/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        enabled: true,
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base =
          driver === "claudeAgent"
            ? records({ cacheExpiresInMs: 2 * MINUTE_MS })
            : records({ usedTokens: 160_000 });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
            ...(driver === "claudeAgent" ? {} : { completedAt: at(-95_000) }),
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () =>
              Effect.sync(() => {
                historyReads++;
                return data;
              }),
            getMessagesById: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: test.mode,
              providerInstances:
                "unconfigured" in test
                  ? {}
                  : {
                      [selectedInstance]: {
                        driver,
                        enabled: test.enabled,
                        config: { idleCompaction: test.override },
                      },
                    },
              projectSettingsOverrides: test.projectDisabled
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
            }),
          }),
          noScheduledTasks,
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.dispatches);
      });
    },
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const dispatched: Array<string> = [];
      const streamDone = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          // A delegated completion on the earlier run lands after the later run completed.
          streamDomainEvents: Stream.make(completed(laterRun), completed(earlierRun)).pipe(
            Stream.ensuring(Deferred.succeed(streamDone, undefined)),
          ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _keys, options) =>
            Effect.succeed({
              ...data,
              messages: data.messages.filter(
                (message) =>
                  options?.messageRunIds === undefined ||
                  (message.runId !== null && options.messageRunIds.includes(message.runId)),
              ),
            }),
          getMessagesById: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
        noScheduledTasks,
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(streamDone);
        yield* TestClock.adjust(9 * MINUTE_MS);
      }).pipe(Effect.provide(dependencies));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it.effect.each([
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, dispatches: 0 },
    {
      label: "after expiry, but its checkpoint is still capturing",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      dispatches: 0,
    },
    {
      label: "after expiry, and its capture committed before the effect settled",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      captured: true,
      dispatches: 1,
    },
    {
      label: "in a fresh session",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      threadMode: "fresh_session",
      dispatches: 0,
    },
  ] as const)("compacts a scheduled run at once when its next run is $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const taskId = ScheduledTaskId.make("task-1");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: base.runs.map((run) =>
          "captured" in test ? { ...run, checkpointId: CheckpointId.make("checkpoint-1") } : run,
        ),
        messages: [{ ...base.messages[0]!, scheduledTaskId: taskId }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make({
            id: EventId.make("scheduled-completed"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          }),
          dispatch: () =>
            Effect.sync(() => {
              dispatches++;
              return { sequence: 1, storedEvents: [] };
            }),
          hasUnsettledCheckpointCapture: () => Effect.succeed("capturing" in test),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: () => Effect.succeed(data),
          getMessagesById: () =>
            Effect.succeed(new Map(data.messages.map((message) => [message.id, message]))),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" }),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          findSettled: () =>
            Effect.succeed({
              id: taskId,
              title: "Daily check",
              prompt: "Check the build",
              enabled: true,
              schedule: { type: "interval", everyMs: test.nextRunInMs },
              projectId: data.thread.projectId,
              threadId,
              threadMode: "threadMode" in test ? test.threadMode : "continue",
              workspaceStrategy: { type: "root" },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              createdAt: DateTime.formatIso(at(-MINUTE_MS)),
              updatedAt: DateTime.formatIso(at()),
              lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
              nextRunAt: DateTime.formatIso(at(test.nextRunInMs)),
              lastRunStatus: "succeeded",
              lastRunError: null,
              runCount: 1,
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  it.effect.each([
    {
      label: "dispatches idleThreshold for live Antigravity session advertising compact",
      advertisedCompact: true,
      sessionAlive: true,
      isCoordinator: false,
      rolloverReason: null,
      cacheState: "warm" as const,
      expectedDispatches: 1,
    },
    {
      label: "skips live Antigravity session when compact is not advertised",
      advertisedCompact: false,
      sessionAlive: true,
      isCoordinator: false,
      rolloverReason: null,
      cacheState: "warm" as const,
      expectedDispatches: 0,
    },
    {
      label:
        "skips idleThreshold when the Antigravity session was already released (no cold start)",
      advertisedCompact: true,
      sessionAlive: false,
      isCoordinator: false,
      rolloverReason: null,
      cacheState: "warm" as const,
      expectedDispatches: 0,
    },
    {
      label: "compacts a warm Coordinator thread natively when compact is supported",
      advertisedCompact: true,
      sessionAlive: true,
      isCoordinator: true,
      rolloverReason: null,
      cacheState: "warm" as const,
      expectedDispatches: 1,
    },
    {
      label: "defers Coordinator idle compaction to Rollover when cache is cold",
      advertisedCompact: true,
      sessionAlive: true,
      isCoordinator: true,
      rolloverReason: "cold_cache_threshold" as const,
      cacheState: "cold" as const,
      expectedDispatches: 0,
    },
    {
      label: "defers Coordinator idle compaction to Rollover when manual rollover is armed",
      advertisedCompact: true,
      sessionAlive: true,
      isCoordinator: true,
      rolloverReason: "manual" as const,
      cacheState: "warm" as const,
      expectedDispatches: 0,
    },
  ])("$label", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const agInstanceId = ProviderInstanceId.make("antigravity");
      const agDriver = ProviderDriverKind.make("antigravity");
      const sessionId = ProviderSessionId.make("ag-session-1");
      const base = records();
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        thread: {
          ...base.thread,
          title: scenario.isCoordinator ? "[Coordinator] Main" : "Regular thread",
          providerInstanceId: agInstanceId,
          modelSelection: { instanceId: agInstanceId, model: "gemini-4-neon" },
        },
        runs: base.runs.map((run) => ({
          ...run,
          providerInstanceId: agInstanceId,
          modelSelection: { instanceId: agInstanceId, model: "gemini-4-neon" },
          completedAt: at(-6 * MINUTE_MS),
        })),
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            driver: agDriver,
            providerInstanceId: agInstanceId,
            providerSessionId: sessionId,
            contextUsage: { usedTokens: 170_000, maxTokens: 1_048_576 },
          },
        ],
        providerTurns: [
          {
            ...base.providerTurns[0]!,
            tokenUsage: undefined,
          },
        ],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const dispatchedReasons: Array<string | undefined> = [];
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      const mockProvider = {
        instanceId: agInstanceId,
        provider: agDriver,
        slashCommands: scenario.advertisedCompact ? [{ name: "compact" }] : [{ name: "plan" }],
      } as unknown as ServerProvider;
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make({
            id: EventId.make("ag-completed"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          }),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") {
                dispatchedReasons.push(command.idleCompaction);
              }
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: () => Effect.succeed(data),
          getMessagesById: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
            providerInstances: {
              [agInstanceId]: {
                driver: agDriver,
                enabled: true,
                config: {},
              },
            },
          }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([mockProvider]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () =>
            Effect.succeed(
              scenario.sessionAlive
                ? Option.some({
                    idleTimeoutMs: 20 * MINUTE_MS,
                    compactThread: () => Effect.void,
                    canCompactThread: () => Effect.succeed(scenario.advertisedCompact),
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime)
                : Option.none(),
            ),
        }),
        Layer.mock(CoordinatorRolloverService.CoordinatorRolloverService)({
          getStatus: () =>
            Effect.succeed({
              threadId,
              projectId: data.thread.projectId,
              isCoordinator: scenario.isCoordinator,
              driver: agDriver,
              usedTokens: 170_000,
              maxTokens: 1_048_576,
              usedRatio: 170_000 / 1_048_576,
              tokenUsageEstimated: false,
              cachedInputTokens: null,
              inputTokens: null,
              cacheHitRatio: null,
              cacheState: scenario.cacheState,
              cacheExpiresAt: null,
              cacheTtlMs: 15 * MINUTE_MS,
              lastTurnCompletedAt: null,
              hasRollingSummary: false,
              summaryUpdatedAt: null,
              summarySource: null,
              lastSummarizedRunOrdinal: 0,
              pendingManualRollover: scenario.rolloverReason === "manual",
              blockedByBackgroundWork: false,
              rolloverRecommended: scenario.rolloverReason !== null,
              rolloverReason: scenario.rolloverReason,
              estimatedSeedTokens: null,
              effectiveSettings: DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
            }),
        }),
        noScheduledTasks,
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatchedReasons).toEqual(scenario.expectedDispatches === 1 ? ["idleThreshold"] : []);
    }),
  );
});
