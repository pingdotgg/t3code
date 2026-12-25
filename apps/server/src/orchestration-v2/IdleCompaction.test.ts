import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  type OrchestrationV2DomainEvent,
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
  type ScheduledTask,
  ThreadId,
  TurnItemId,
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

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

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
const noProviderSessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({});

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

function seedEventsFromRecords(
  data: IdleCompactionRecords,
  prefix: string,
): Array<OrchestrationV2DomainEvent> {
  const occurredAt = at();
  return [
    {
      id: EventId.make(`${prefix}:thread`),
      type: "thread.created",
      threadId: data.thread.id,
      occurredAt,
      payload: data.thread,
    },
    ...data.providerThreads.map((providerThread, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:provider-thread:${index}`),
      type: "provider-thread.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: providerThread,
    })),
    ...data.messages.map((message, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:message:${index}`),
      type: "message.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: message,
    })),
    ...data.runs.map((run, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:run:${index}`),
      type: "run.created",
      threadId: data.thread.id,
      runId: run.id,
      occurredAt,
      payload: run,
    })),
    ...data.providerTurns.map((turn, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:turn:${index}`),
      type: "provider-turn.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: turn,
    })),
    ...data.turnItems.map((item, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:item:${index}`),
      type: "turn-item.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: item,
    })),
  ];
}

/** A conversation on another provider, then a fresh-session schedule run on Claude. */
function scheduledFreshRunAfterConversation(
  usage: Parameters<typeof records>[0],
): IdleCompactionRecords {
  const data = records(usage);
  const conversationId = ProviderThreadId.make("conversation-provider-thread");
  const codex = ProviderInstanceId.make("codex");
  const messageId = MessageId.make("message-2");
  const scheduledTaskId = ScheduledTaskId.make("task-1");
  const conversation = data.runs[0]!;
  const session = data.providerThreads[0]!;
  const scheduledRun = {
    ...conversation,
    id: RunId.make("run-2"),
    ordinal: 2,
    userMessageId: messageId,
    freshContext: true,
  };
  return {
    ...data,
    runs: [
      { ...conversation, providerInstanceId: codex, providerThreadId: conversationId },
      scheduledRun,
    ],
    messages: [
      ...data.messages,
      { ...data.messages[0]!, id: messageId, runId: scheduledRun.id, scheduledTaskId },
    ],
    providerThreads: [
      {
        ...session,
        id: conversationId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codex,
        ownerNodeId: null,
      },
      { ...session, ownerNodeId: null, firstRunOrdinal: 2, lastRunOrdinal: 2 },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item-1"),
        type: "user_message",
        threadId,
        runId: scheduledRun.id,
        nodeId: scheduledRun.rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(-MINUTE_MS),
        completedAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
        createdBy: "agent",
        creationSource: "server",
        messageId,
        scheduledTaskId,
        inputIntent: "turn_start",
        text: "Check the build",
        attachments: [],
      },
    ],
  };
}

function makeIdleCompactionRuntime(input: {
  readonly settings: Partial<Parameters<typeof ServerSettings.layerTest>[0]>;
  readonly onDispatch?: (commandId: CommandId) => void;
}) {
  const databaseLayer = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "idle-compaction" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer,
      runEffectWorker: false,
    },
  );
  const layerOrchestrator =
    input.onDispatch === undefined
      ? Layer.empty
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Orchestrator.OrchestratorV2.of({
              ...orchestrator,
              dispatch: (command) =>
                Effect.sync(() => {
                  input.onDispatch?.(command.commandId);
                  return { sequence: 1, storedEvents: [] };
                }),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
  return Layer.mergeAll(
    baseRuntime,
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layer)),
    EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
    ServerSettings.layerTest(input.settings),
    noScheduledTasks,
    layerOrchestrator,
  );
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads or models, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const remodeled = records(cache);
    remodeled.thread = {
      ...remodeled.thread,
      modelSelection: { ...remodeled.thread.modelSelection, model: "claude-haiku-4-5" },
    };
    expect(idleCompactionWindow(remodeled, NOW_MS)).toBeNull();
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

  it("still compacts while a delegated child thread runs on its own", () => {
    const delegating = records({ cacheExpiresInMs: 60 * MINUTE_MS });
    delegating.turnItems = [
      {
        id: TurnItemId.make("delegate-item"),
        threadId,
        runId,
        nodeId: NodeId.make("delegate-node"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Implement the feature",
        startedAt: at(-MINUTE_MS),
        completedAt: null,
        updatedAt: at(-MINUTE_MS),
        type: "subagent",
        subagentId: NodeId.make("delegate-node"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("delegate-child"),
        prompt: "Implement the feature",
        result: null,
      },
    ];
    expect(idleCompactionWindow(delegating, NOW_MS)?.runId).toBe(runId);
  });

  it.each([
    { taskId: "task-1", kind: "command", compacts: true },
    { taskId: "task-1", kind: "monitor", compacts: true },
    { taskId: "task-1", kind: "background_task", compacts: false },
    { taskId: "claude-session-cron:1", kind: "command", compacts: false },
  ] as const)("with a running $kind ($taskId), compacts: $compacts", ({ compacts, ...task }) => {
    const working = records({ cacheExpiresInMs: 60 * MINUTE_MS });
    working.providerThreads = [{ ...working.providerThreads[0]!, pendingBackgroundTasks: [task] }];
    const window = idleCompactionWindow(working, NOW_MS);
    expect(window?.hasNativeBackgroundWork).toBe(compacts ? true : undefined);
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "off", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "onReturn", override: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", enabled: false, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "custom-codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "claudeAgent", instance: "custom-claude", reads: 1 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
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
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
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
            streamReactorEvents: () =>
              Stream.make({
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
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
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
          noProviderSessions,
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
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
          streamReactorEvents: () =>
            Stream.make(completed(laterRun), completed(earlierRun)).pipe(
              Stream.ensuring(Deferred.succeed(streamDone, undefined)),
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
          hasUnsettledCheckpointCapture: () => Effect.succeed(false),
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
        noProviderSessions,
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
    { wake: "owed", owed: true, dispatches: 0 },
    { wake: "not owed", owed: false, dispatches: 1 },
  ])("sends $dispatches compactions beside a running command whose wake is $wake", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: MINUTE_MS });
      const providerSessionId = ProviderSessionId.make("session-1");
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            providerSessionId,
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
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
          streamReactorEvents: () =>
            Stream.make({
              id: EventId.make("background-completed"),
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
          hasUnsettledCheckpointCapture: () => Effect.succeed(false),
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
          }),
        }),
        noScheduledTasks,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: (id) =>
            Effect.succeed(
              id === providerSessionId
                ? Option.some({
                    owesBackgroundWake: () => Effect.succeed(test.owed),
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime)
                : Option.none(),
            ),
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
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, dispatches: 0 },
    {
      label: "after expiry, but another task continues the thread while the cache is warm",
      nextRunInMs: 6 * 60 * MINUTE_MS,
      otherTaskNextRunInMs: 30 * MINUTE_MS,
      dispatches: 0,
    },
    {
      label: "after expiry and the completed one-time task has no next run",
      nextRunInMs: 60 * MINUTE_MS,
      once: "retained",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "after expiry and the completed one-time task was removed",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "unknown because a webhook starts it, though another task runs after expiry",
      nextRunInMs: 60 * MINUTE_MS,
      webhook: true,
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 0,
    },
    {
      label: "absent after the only one-time task finishes",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      dispatches: 0,
    },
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
      const task: ScheduledTask = {
        id: taskId,
        title: "Daily check",
        prompt: "Check the build",
        enabled: true,
        schedule: { type: "interval", everyMs: test.nextRunInMs },
        projectId: data.thread.projectId,
        threadId,
        sendMode: "queue",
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
      };
      const tasks = new Map([[taskId, task]]);
      if ("otherTaskNextRunInMs" in test) {
        const otherTaskId = ScheduledTaskId.make("task-2");
        tasks.set(otherTaskId, {
          ...task,
          id: otherTaskId,
          schedule: { type: "interval", everyMs: test.otherTaskNextRunInMs },
          nextRunAt: DateTime.formatIso(at(test.otherTaskNextRunInMs)),
        });
      }
      if ("once" in test) {
        tasks.set(taskId, {
          ...task,
          schedule: { type: "once", runAt: DateTime.formatIso(at(-MINUTE_MS)) },
          nextRunAt: null,
        });
        if (test.once === "removed") tasks.delete(taskId);
      }
      if ("webhook" in test) {
        tasks.set(taskId, {
          ...task,
          schedule: { type: "webhook", signature: null },
          nextRunAt: null,
        });
      }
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
          streamReactorEvents: () =>
            Stream.make({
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
          findSettled: (id) => Effect.succeed(tasks.get(id) ?? null),
          list: () => Effect.succeed({ tasks: [...tasks.values()] }),
        }),
        noProviderSessions,
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  it.effect("waits for the turn-end checkpoint before compacting inside the lead window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      // The run completed with under two minutes of warm cache left, so the deadline is now.
      const data = records({ cacheExpiresInMs: MINUTE_MS });
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue") {
              Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "beforeCacheExpires" },
        onDispatch: () => {
          dispatches++;
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "lead-window") });
        yield* outbox.enqueue([
          {
            id: "effect:idle-compaction-lead-capture",
            commandId: CommandId.make("command:idle-compaction-lead-capture"),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId,
              scopeId: CheckpointScopeId.make("scope:idle-compaction-lead-capture"),
            },
          },
        ]);
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("lead-window-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(tracer));
      // Dispatching now spends the run's one idempotent command id while dispatch still treats
      // the run as busy, so the compaction never starts once the checkpoint lands.
      expect(dispatches).toBe(0);
    }),
  );

  // A Snooze or Settle that commits after the service's snapshot must not be undone by the stale
  // /compact. After a fresh-session schedule run, the /compact would hand the other provider's
  // conversation to an empty session, where it fails and marks the thread failed.
  it.effect.each([
    {
      label: "the user snoozed",
      seed: records,
      command: { type: "thread.snooze", snoozedUntil: DateTime.formatIso(at(60 * MINUTE_MS)) },
    },
    { label: "the user settled", seed: records, command: { type: "thread.settle" } },
    {
      label: "whose conversation is on another provider than its last scheduled run",
      seed: scheduledFreshRunAfterConversation,
      command: undefined,
    },
    // Losing this override lets a merged PR settle the thread over an open question.
    {
      label: "the user un-settled",
      seed: records,
      command: { type: "thread.unsettle", reason: "user" },
    },
  ] as const)("does not undo the state of a thread $label with an idle compaction", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings = { idleCompaction: "beforeCacheExpires" } as const;
      const adapterFor = (driver: string) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      });
      const adapters = [adapterFor("claudeAgent"), adapterFor("codex")] as unknown as Parameters<
        typeof ProviderAdapterRegistry.layerFromAdapters
      >[0];
      const databaseLayer = SqlitePersistence.layerMemory;
      const runtimeLayer = Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "idle-compaction-stale" },
          ProviderAdapterRegistry.layerFromAdapters(adapters),
          { databaseLayer, runEffectWorker: false },
        ),
        ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layer)),
        ServerSettings.layerTest(settings),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = test.seed({ cacheExpiresInMs: 2 * MINUTE_MS });
        const latestRunId = data.runs.at(-1)!.id;
        yield* sink.write({ events: seedEventsFromRecords(data, "stale") });
        if (test.command !== undefined) {
          yield* orchestrator.dispatch({
            ...test.command,
            threadId,
            commandId: CommandId.make("user-action"),
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:idle-compact:${threadId}:${latestRunId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${latestRunId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        if (test.command?.type === "thread.unsettle") {
          expect(after.runs).toHaveLength(data.runs.length + 1);
          expect(after.thread.settledOverride).toBe("active");
          return;
        }
        expect(after.runs.map((run) => run.id)).toEqual(data.runs.map((run) => run.id));
        if (test.command?.type === "thread.snooze") {
          expect(after.thread.snoozedUntil).not.toBeNull();
        } else if (test.command?.type === "thread.settle") {
          expect(after.thread.settledOverride).toBe("settled");
        }
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );
});
