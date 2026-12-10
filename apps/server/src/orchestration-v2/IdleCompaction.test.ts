import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingIdleCompactions from "./PendingIdleCompactions.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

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
  it("skips small contexts, unknown Claude expiry, unsupported providers, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const unsupported = records(cache);
    unsupported.providerThreads = [
      { ...unsupported.providerThreads[0]!, driver: ProviderDriverKind.make("cursor") },
    ];
    expect(idleCompactionWindow(unsupported, NOW_MS)).toBeNull();
    for (const driver of ["codex", "opencode"] as const) {
      const multi = records();
      multi.providerThreads = [
        { ...multi.providerThreads[0]!, driver: ProviderDriverKind.make(driver) },
      ];
      expect(idleCompactionWindow(multi, NOW_MS)).toEqual({
        runId,
        startMs: NOW_MS + 3 * MINUTE_MS,
        endMs: NOW_MS + 5 * MINUTE_MS,
      });
    }
    const antigravity = records();
    antigravity.providerThreads = [
      { ...antigravity.providerThreads[0]!, driver: ProviderDriverKind.make("antigravity") },
    ];
    expect(idleCompactionWindow(antigravity, NOW_MS)).toBeNull();
    expect(idleCompactionWindow(antigravity, NOW_MS, { compactCommandAdvertised: true })).toEqual({
      runId,
      startMs: NOW_MS + 3 * MINUTE_MS,
      endMs: NOW_MS + 5 * MINUTE_MS,
    });
    // Pre-compaction token usage is stale after a completed compaction item, even when
    // providerThread.contextUsage still carries pre-compaction tokens with a newer updatedAt.
    const postCompaction = records();
    postCompaction.providerThreads = [
      {
        ...postCompaction.providerThreads[0]!,
        driver: ProviderDriverKind.make("codex"),
        contextUsage: { usedTokens: 250_000 },
        updatedAt: at(),
      },
    ];
    postCompaction.providerTurns = [
      {
        ...postCompaction.providerTurns[0]!,
        tokenUsage: {
          usedTokens: 250_000,
          updatedAt: DateTime.formatIso(at(-2 * MINUTE_MS)),
        },
      },
    ];
    postCompaction.turnItems = [
      {
        id: TurnItemId.make("compaction-1"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "compaction",
        status: "completed",
        title: null,
        driver: ProviderDriverKind.make("codex"),
        startedAt: at(-MINUTE_MS),
        completedAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ];
    expect(idleCompactionWindow(postCompaction, NOW_MS)).toBeNull();
    // When no turn tokenUsage exists at all, fresh post-compaction providerThread.contextUsage applies.
    const { tokenUsage: _unusedTokenUsage, ...turnWithoutUsage } = postCompaction.providerTurns[0]!;
    const providerContextOnly = {
      ...postCompaction,
      providerTurns: [turnWithoutUsage],
    };
    expect(idleCompactionWindow(providerContextOnly, NOW_MS)).toEqual({
      runId,
      startMs: NOW_MS + 3 * MINUTE_MS,
      endMs: NOW_MS + 5 * MINUTE_MS,
    });
    // Fresh usage reported at or after compaction is eligible again.
    postCompaction.providerTurns = [
      {
        ...postCompaction.providerTurns[0]!,
        tokenUsage: {
          usedTokens: 250_000,
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ];
    expect(idleCompactionWindow(postCompaction, NOW_MS)).toEqual({
      runId,
      startMs: NOW_MS + 3 * MINUTE_MS,
      endMs: NOW_MS + 5 * MINUTE_MS,
    });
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
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 1 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "custom-codex", reads: 1 },
    { mode: "beforeCacheExpires", driver: "opencode", instance: "opencode", reads: 1 },
    { mode: "beforeCacheExpires", driver: "antigravity", instance: "antigravity", reads: 0 },
    {
      mode: "beforeCacheExpires",
      driver: "antigravity",
      instance: "antigravity",
      compactAdvertised: true,
      reads: 1,
    },
    {
      mode: "beforeCacheExpires",
      driver: "antigravity",
      instance: "antigravity",
      compactAdvertised: true,
      workspaceCompactAdvertised: false,
      reads: 0,
    },
    {
      mode: "beforeCacheExpires",
      driver: "antigravity",
      instance: "antigravity",
      compactAdvertised: false,
      workspaceCompactAdvertised: true,
      reads: 1,
    },
    { mode: "beforeCacheExpires", driver: "cursor", instance: "cursor", reads: 0 },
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
        const workspaceRoot = "/repo/local-checkout";
        const projectStoreLayer =
          "workspaceCompactAdvertised" in test
            ? Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeedSome({
                    projectId: data.thread.projectId,
                    workspaceRoot,
                  } as ProjectStore.ProjectRow),
              })
            : Layer.empty;
        const providerRegistryLayer =
          "compactAdvertised" in test
            ? Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  {
                    instanceId: selectedInstance,
                    driver,
                    slashCommands: test.compactAdvertised ? [{ name: "compact" }] : [],
                    ...("workspaceCompactAdvertised" in test
                      ? {
                          workspaceSnapshots: [
                            {
                              cwd: workspaceRoot,
                              checkedAt: DateTime.formatIso(at()),
                              slashCommands: test.workspaceCompactAdvertised
                                ? [{ name: "compact" }]
                                : [],
                              skills: [],
                            },
                          ],
                        }
                      : {}),
                  } as unknown as ServerProvider,
                ]),
              })
            : Layer.empty;
        const dependencies = Layer.mergeAll(
          projectStoreLayer,
          providerRegistryLayer,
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

  it.effect("persists scheduled idle compactions and restores them across server restarts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* runMigrations();
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const data: OrchestrationV2ThreadProjection = {
        ...base,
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
      const dispatched: Array<string> = [];
      const firstRunDone = yield* Deferred.make<void>();
      const makeDependencies = (events: Stream.Stream<never> | typeof firstStream) =>
        Layer.mergeAll(
          PendingIdleCompactions.layer,
          noScheduledTasks,
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: events,
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.commandId);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getMessagesById: () => Effect.succeed(new Map()),
            getThreadRecords: () => Effect.succeed(data),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: "beforeCacheExpires",
            }),
          }),
        );
      const firstStream = Stream.make({
        id: EventId.make("persisted-completed"),
        type: "run.updated" as const,
        threadId,
        runId,
        occurredAt: at(),
        payload: data.runs[0]!,
      }).pipe(Stream.ensuring(Deferred.succeed(firstRunDone, undefined)));

      // First server process persists the timer and shuts down before the deadline arrives.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(firstRunDone);
          yield* TestClock.adjust(1 * MINUTE_MS);
        }).pipe(Effect.provide(makeDependencies(firstStream))),
      );
      expect(dispatched).toEqual([]);

      // Restarted server restores the persisted timer without receiving a new run.updated event.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* TestClock.adjust(8 * MINUTE_MS);
        }).pipe(Effect.provide(makeDependencies(Stream.empty))),
      );
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-1"]);

      // A persisted timer for a deleted thread is removed on thread-not-found.
      const deletedThreadId = ThreadId.make("deleted-thread");
      const deletedRunId = RunId.make("deleted-run");
      const notFoundDone = yield* Deferred.make<void>();
      const pendingStore = yield* PendingIdleCompactions.PendingIdleCompactions.pipe(
        Effect.provide(PendingIdleCompactions.layer),
      );
      yield* pendingStore.upsert({
        threadId: deletedThreadId,
        runId: deletedRunId,
        compactAtMs: NOW_MS + 15 * MINUTE_MS,
        expiresAtMs: NOW_MS + 20 * MINUTE_MS,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(notFoundDone);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              PendingIdleCompactions.layer,
              noScheduledTasks,
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.empty,
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: (id) =>
                  Effect.fail(
                    new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
                  ),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  idleCompaction: "beforeCacheExpires",
                }),
              }),
            ),
          ),
          Effect.withTracer(
            Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "IdleCompactionService.compactWhenDue") {
                    Deferred.doneUnsafe(notFoundDone, Effect.void);
                  }
                };
                return span;
              },
            }),
          ),
        ),
      );
      expect(yield* pendingStore.listPending(NOW_MS)).toEqual([]);

      // On restart, a live completion arriving during startup is not clobbered by an older
      // persisted row for the same thread.
      const newerRunId = RunId.make("run-2");
      const newerMessageId = MessageId.make("message-2");
      const newerRun = {
        ...data.runs[0]!,
        id: newerRunId,
        ordinal: 2,
        userMessageId: newerMessageId,
      };
      const newerData: OrchestrationV2ThreadProjection = {
        ...data,
        runs: [data.runs[0]!, newerRun],
        messages: [
          ...data.messages,
          { ...data.messages[0]!, id: newerMessageId, runId: newerRunId, text: "Follow-up" },
        ],
        providerThreads: [{ ...data.providerThreads[0]!, lastRunOrdinal: 2 }],
        providerTurns: [
          {
            ...data.providerTurns[0]!,
            tokenUsage: {
              usedTokens: 250_000,
              promptCacheExpiresAt: DateTime.formatIso(at(25 * MINUTE_MS)),
              updatedAt: DateTime.formatIso(at(9 * MINUTE_MS)),
            },
          },
        ],
      };
      yield* pendingStore.upsert({
        threadId,
        runId,
        compactAtMs: NOW_MS + 10 * MINUTE_MS,
        expiresAtMs: NOW_MS + 20 * MINUTE_MS,
      });
      const liveDone = yield* Deferred.make<void>();
      const liveStream = Stream.make({
        id: EventId.make("live-newer-run"),
        type: "run.updated" as const,
        threadId,
        runId: newerRunId,
        occurredAt: at(9 * MINUTE_MS),
        payload: newerRun,
      }).pipe(Stream.ensuring(Deferred.succeed(liveDone, undefined)));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(liveDone);
          yield* TestClock.adjust(15 * MINUTE_MS);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              PendingIdleCompactions.layer,
              noScheduledTasks,
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: liveStream,
                dispatch: (command) =>
                  Effect.sync(() => {
                    dispatched.push(command.commandId);
                    return { sequence: 2, storedEvents: [] };
                  }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(newerData.thread),
                getMessagesById: () => Effect.succeed(new Map()),
                getThreadRecords: () => Effect.succeed(newerData),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  idleCompaction: "beforeCacheExpires",
                }),
              }),
            ),
          ),
        ),
      );
      expect(dispatched).toEqual([
        "server:idle-compact:idle-thread:run-1",
        "server:idle-compact:idle-thread:run-2",
      ]);

      // Restoring a superseded run clears its pending row even when the newer run is ineligible.
      const ineligibleRunId = RunId.make("run-3");
      const ineligibleMessageId = MessageId.make("message-3");
      const ineligibleRun = {
        ...data.runs[0]!,
        id: ineligibleRunId,
        ordinal: 3,
        userMessageId: ineligibleMessageId,
      };
      const ineligibleData: OrchestrationV2ThreadProjection = {
        ...data,
        runs: [data.runs[0]!, ineligibleRun],
        messages: [
          ...data.messages,
          {
            ...data.messages[0]!,
            id: ineligibleMessageId,
            runId: ineligibleRunId,
            text: "/compact",
          },
        ],
        providerThreads: [{ ...data.providerThreads[0]!, lastRunOrdinal: 3 }],
      };
      yield* pendingStore.upsert({
        threadId,
        runId,
        compactAtMs: NOW_MS + 30 * MINUTE_MS,
        expiresAtMs: NOW_MS + 40 * MINUTE_MS,
      });
      const supersededDone = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(supersededDone);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              PendingIdleCompactions.layer,
              noScheduledTasks,
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.empty,
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(ineligibleData.thread),
                getMessagesById: () => Effect.succeed(new Map()),
                getThreadRecords: () => Effect.succeed(ineligibleData),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  idleCompaction: "beforeCacheExpires",
                }),
              }),
            ),
          ),
          Effect.withTracer(
            Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "IdleCompactionService.compactWhenDue") {
                    Deferred.doneUnsafe(supersededDone, Effect.void);
                  }
                };
                return span;
              },
            }),
          ),
        ),
      );
      expect(yield* pendingStore.listPending(NOW_MS)).toEqual([]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
