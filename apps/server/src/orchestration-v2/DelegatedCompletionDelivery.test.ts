import * as EffectOutbox from "./EffectOutbox.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const childSessionCapabilities = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};
// Like a Claude process running a native subagent it resumed: no roster lists that work.
const sessionsRunningNativeSubagents = new Set<ProviderSessionId>();
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId: modelSelection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: childSessionCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.sync(() =>
            sessionsRunningNativeSubagents.has(input.providerSessionId),
          ),
        }) as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
  EffectOutbox.layer,
).pipe(
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

// ProviderContinuationService consumes the orchestrator's continuation queue, as in production.
const layerContinuationWorkerTest = ProviderContinuationService.layer.pipe(
  Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
  Layer.provideMerge(layerTest),
);

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: `/workspace/${input.projectId}`,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.layer(layerContinuationWorkerTest)("interrupted completion wakes", (it) => {
  it.effect.each(["the turn ends", "the server restarts"] as const)(
    "starts waiting automated messages as one turn and settles them when %s",
    (outcome) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const key = `coalesced-wakes-${outcome === "the turn ends" ? "end" : "restart"}`;
        const threadId = ThreadId.make(`${key}-parent`);
        const firstParentId = RunId.make(`${key}-first-parent`);
        const secondParentId = RunId.make(`${key}-second-parent`);
        const firstTaskId = NodeId.make(`${key}-first-task`);
        const secondTaskId = NodeId.make(`${key}-second-task`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`${key}-project`),
          runId: firstParentId,
          rootNodeId: NodeId.make(`${key}-first-root`),
          taskId: firstTaskId,
          deliveryState: "claimed",
          deliveryTaskIds: [firstTaskId],
          parentRunStatus: "completed",
          now,
        });
        const seeded = yield* orchestrator.getThreadProjection(threadId);
        const firstDelivery = seeded.runs[0]!.delegatedCompletion!.delivery!;
        const secondDelivery = {
          generation: 1,
          messageId: MessageId.make(`${key}-second-delivery`),
          taskIds: [secondTaskId],
        };
        // Each lead turn delegates its own tasks, so their results arrive as separate wakes.
        yield* sink.write({
          events: [
            runEvent({
              threadId,
              runId: secondParentId,
              ordinal: 2,
              status: "completed",
              now,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: secondDelivery,
              },
            }),
            {
              id: EventId.make(`event:${key}-second-task`),
              type: "subagent.updated",
              threadId,
              runId: secondParentId,
              nodeId: secondTaskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...seeded.subagents[0]!, id: secondTaskId, runId: secondParentId },
            },
            runEvent({
              threadId,
              runId: RunId.make(`${key}-busy`),
              ordinal: 3,
              status: "running",
              now,
            }),
          ],
        });
        const userMessageId = MessageId.make(`${key}-user`);
        const agentMessageId = MessageId.make(`${key}-agent`);
        const bufferedWakeId = MessageId.make(`${key}-buffered`);
        for (const queued of [
          {
            messageId: firstDelivery.messageId,
            createdBy: "agent",
            creationSource: "server",
            text: "First task finished",
            modelSelection,
            delegatedCompletion: {
              parentRunId: firstParentId,
              generation: firstDelivery.generation,
              taskIds: firstDelivery.taskIds,
            },
          },
          { messageId: userMessageId, createdBy: "user", creationSource: "web", text: "Also docs" },
          {
            messageId: agentMessageId,
            createdBy: "agent",
            creationSource: "mcp",
            text: "ALARM: queue depth high",
          },
          {
            messageId: secondDelivery.messageId,
            createdBy: "agent",
            creationSource: "server",
            text: "Second task finished",
            modelSelection,
            delegatedCompletion: {
              parentRunId: secondParentId,
              generation: secondDelivery.generation,
              taskIds: secondDelivery.taskIds,
            },
          },
          {
            messageId: bufferedWakeId,
            createdBy: "agent",
            creationSource: "provider",
            text: "Background task completed.",
            notification: {
              source: { kind: "background_task" },
              outcome: "completed",
              summary: "Background task completed",
            },
          },
        ] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:${queued.messageId}`),
            threadId,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            ...queued,
          });
        }
        const busy = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        )!;
        yield* sink.write({
          events: [
            {
              ...runEvent({ threadId, runId: busy.id, ordinal: 3, status: "completed", now }),
              payload: { ...busy, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;

        const after = yield* orchestrator.getThreadProjection(threadId);
        const runFor = (messageId: MessageId) =>
          after.runs.find((run) => run.userMessageId === messageId)!;
        const started = runFor(firstDelivery.messageId);
        assert.equal(started.status, "starting");
        assert.deepEqual(
          [agentMessageId, secondDelivery.messageId].map((messageId) => [
            runFor(messageId).status,
            runFor(messageId).joinedRunId,
            after.messages.find((message) => message.id === messageId)?.nodeId,
          ]),
          [
            ["cancelled", started.id, started.rootNodeId],
            ["cancelled", started.id, started.rootNodeId],
          ],
        );
        assert.deepEqual(
          after.turnItems
            .filter((item) => item.runId === started.id)
            .map((item) => (item.type === "user_message" ? item.messageId : item.type)),
          ["notification", agentMessageId, "notification"],
        );
        assert.equal(runFor(userMessageId).status, "queued");
        assert.equal(runFor(bufferedWakeId).status, "queued");
        const taskStates = (projection: typeof after) =>
          [firstTaskId, secondTaskId].map(
            (taskId) =>
              projection.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
          );
        assert.deepEqual(taskStates(after), ["claimed", "claimed"]);

        if (outcome === "the server restarts") {
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.reconcile("startup");
          const restarted = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            [agentMessageId, secondDelivery.messageId].map((messageId) => {
              const run = restarted.runs.find(
                (candidate) => candidate.userMessageId === messageId,
              )!;
              const message = restarted.messages.find((candidate) => candidate.id === messageId);
              return [
                run.status,
                run.queueHeld,
                run.joinedRunId,
                message?.nodeId === run.rootNodeId,
              ];
            }),
            [
              ["queued", true, undefined, true],
              ["queued", true, undefined, true],
            ],
          );
          assert.deepEqual(
            restarted.turnItems
              .filter(
                (item) =>
                  item.runId === started.id &&
                  (item.type === "user_message" || item.type === "notification"),
              )
              .map((item) => item.status),
            ["completed", "cancelled", "cancelled"],
          );
          assert.equal(taskStates(restarted)[1], "claimed");
          assert.deepEqual(
            restarted.runs.find((run) => run.id === secondParentId)?.delegatedCompletion?.delivery,
            secondDelivery,
          );
          return;
        }
        const [ended] = yield* sink.write({
          events: [
            {
              ...runEvent({
                threadId,
                runId: started.id,
                ordinal: started.ordinal,
                status: "completed",
                now,
              }),
              payload: { ...started, status: "completed", completedAt: now },
            },
          ],
        });
        yield* sink.stream({ afterSequence: ended!.sequence, eventType: "subagent.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              (stored.event.payload.id === firstTaskId ||
                stored.event.payload.id === secondTaskId) &&
              stored.event.payload.completionDelivery?.state === "delivered",
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.deepEqual(taskStates(yield* orchestrator.getThreadProjection(threadId)), [
          "delivered",
          "delivered",
        ]);
      }),
  );
});

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    // The child's follow-up run sends `t3_thread_send` to its own thread before it ends.
    const startSelfQueuedFollowup = (name: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make(`thread:${name}-parent`);
        const projectId = ProjectId.make(`project:${name}`);
        const parentRunId = RunId.make(`run:${name}-parent`);
        const rootNodeId = NodeId.make(`node:${name}-parent`);
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make(`node:${name}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: `${name}-child`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        let firstWake = yield* requests.take;
        while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:${name}-ack`),
          parentThreadId,
          taskId: child.taskId,
          observedByRunId: parentRunId,
        });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-parent-finished`),
          events: [
            {
              id: EventId.make(`event:${name}-parent-finished`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            },
          ],
        });
        const followupMessageId = MessageId.make(`message:${name}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId: followupMessageId,
          text: "Check the same work again.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (row) => row.userMessageId === followupMessageId,
        )!;
        const followupTaskId = queuedRun.delegatedTaskId;
        assert.isDefined(followupTaskId);
        const followupRun = { ...queuedRun, status: "running" as const, startedAt: now };
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-running`),
          events: [
            {
              id: EventId.make(`event:${name}-running`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: followupRun,
            },
          ],
        });
        const selfQueuedMessageId = MessageId.make(`message:${name}-self-send`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}-self-send`),
          threadId: child.childThreadId,
          senderThreadId: child.childThreadId,
          messageId: selfQueuedMessageId,
          text: "Finish the work after this turn.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const selfQueuedRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((row) => row.userMessageId === selfQueuedMessageId)!;
        assert.equal(selfQueuedRun.status, "queued");
        const finishRun = (step: string, run: OrchestrationV2Run, text: string) =>
          eventSink.write({
            commandId: reconcileCommandId(`${name}-${step}`),
            events: [
              {
                id: EventId.make(`event:${name}-${step}:result`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:${name}-${step}:result`),
                  threadId: child.childThreadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant",
                  text,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:${name}-${step}:finished`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
        const removeSelfQueuedRun = orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:${name}-remove-self-send`),
          threadId: child.childThreadId,
          runId: selfQueuedRun.id,
        });
        const readFollowup = Effect.gen(function* () {
          yield* orchestrator.recoverDelegatedTasks;
          return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          )!;
        });
        return {
          parentThreadId,
          parentRunId,
          childThreadId: child.childThreadId,
          firstWake,
          followupRun,
          selfQueuedRun,
          finishRun,
          removeSelfQueuedRun,
          readFollowup,
        };
      });

    // A delegated child waits on a Monitor, and each Monitor update wakes it for a turn.
    const startMonitorFollowup = (name: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make(`thread:${name}-parent`);
        const projectId = ProjectId.make(`project:${name}`);
        const parentRunId = RunId.make(`run:${name}-parent`);
        const rootNodeId = NodeId.make(`node:${name}-parent`);
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make(`node:${name}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: `${name}-child`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const childProviderThread = {
          ...(yield* orchestrator.getThreadProjection(parentThreadId)).providerThreads[0]!,
          id: ProviderThreadId.make(`provider-thread:${name}-child`),
          appThreadId: child.childThreadId,
        };
        const dispatchBase = (label: string) => ({
          type: "message.dispatch" as const,
          createdBy: "agent" as const,
          commandId: CommandId.make(`command:${name}-${label}`),
          threadId: child.childThreadId,
          messageId: MessageId.make(`message:${name}-${label}`),
          attachments: [],
          dispatchMode: { type: "queue_after_active" as const },
        });
        const runOf = (label: string) =>
          Effect.map(orchestrator.getThreadProjection(child.childThreadId), (projection) =>
            projection.runs.find(
              (run) => run.userMessageId === MessageId.make(`message:${name}-${label}`),
            )!,
          );
        return {
          parentThreadId,
          /** The parent's follow-up message, which starts a task. */
          send: (label: string) =>
            Effect.andThen(
              orchestrator.dispatch({
                ...dispatchBase(label),
                creationSource: "mcp",
                senderThreadId: parentThreadId,
                text: "Wait on the rolls, then apply.",
              }),
              runOf(label),
            ),
          /** The Monitor's wake, which only reports progress. */
          update: (label: string) =>
            Effect.andThen(
              orchestrator.dispatch({
                ...dispatchBase(label),
                creationSource: "server",
                text: "Monitor updated",
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Monitor reported new output",
                },
              }),
              runOf(label),
            ),
          task: (taskId: NodeId) =>
            Effect.map(orchestrator.getThreadProjection(parentThreadId), (projection) =>
              projection.subagents.find((task) => task.id === taskId),
            ),
          write: (label: string, events: Parameters<typeof eventSink.write>[0]["events"]) =>
            Effect.andThen(
              eventSink.write({ commandId: reconcileCommandId(`${name}-${label}`), events }),
              orchestrator.recoverDelegatedTasks,
            ),
          assistant: (label: string, run: OrchestrationV2Run, text: string) => ({
            id: EventId.make(`event:${name}-${label}`),
            type: "message.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:${name}-${label}-text`),
              threadId: child.childThreadId,
              runId: run.id,
              nodeId: null,
              role: "assistant" as const,
              text,
              attachments: [],
              streaming: false,
              createdBy: "agent" as const,
              creationSource: "server" as const,
              createdAt: now,
              updatedAt: now,
            },
          }),
          running: (label: string, run: OrchestrationV2Run) => ({
            id: EventId.make(`event:${name}-${label}`),
            type: "run.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running" as const, startedAt: now },
          }),
          completed: (label: string, run: OrchestrationV2Run) => ({
            id: EventId.make(`event:${name}-${label}`),
            type: "run.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
          }),
          /** The child's whole background work; a task keeps the run it first appeared under. */
          roster: (
            label: string,
            runId: OrchestrationV2Run["id"] | undefined,
            tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
          ) => ({
            id: EventId.make(`event:${name}-${label}`),
            type: "provider-thread.updated" as const,
            threadId: child.childThreadId,
            ...(runId === undefined ? {} : { runId }),
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: { ...childProviderThread, pendingBackgroundTasks: [...tasks] },
          }),
        };
      });
    const awaitedMonitor = {
      taskId: "rolls",
      kind: "monitor" as const,
      awaited: true as const,
    };

    // The child waits on a Monitor and a Monitor update starts a turn that outlives the Monitor.
    // That turn is the wait's last word, so the parent is owed its report, once.
    it.effect("reports the turn a monitor update was still running when the monitor ended", () =>
      Effect.gen(function* () {
        const f = yield* startMonitorFollowup("followup-monitor");
        // The follow-up awaits a Monitor, replies with an interim note and ends its turn.
        const followupRun = yield* f.send("send");
        const followupTaskId = followupRun.delegatedTaskId!;
        yield* f.write("interim", [
          f.roster("monitor-open", followupRun.id, [awaitedMonitor]),
          f.assistant("interim", followupRun, "INTERIM"),
          f.completed("interim-ended", followupRun),
        ]);

        // A Monitor update starts a turn, which keeps running after the child stops the Monitor.
        const updateRun = yield* f.update("update");
        yield* f.write("update-running", [
          f.running("update-running", updateRun),
          f.roster("monitor-closed", undefined, []),
        ]);
        assert.isNull(
          (yield* f.task(followupTaskId))?.result ?? null,
          "the follow-up closed with its interim reply while the child's turn still ran",
        );

        // The turn ends with the child's real report.
        yield* f.write("update-ended", [
          f.assistant("final", updateRun, "NEEDS A NEW GO"),
          f.completed("update-ended", updateRun),
        ]);
        const settled = yield* f.task(followupTaskId);
        assert.equal(settled?.status, "completed");
        assert.equal(settled?.result, "NEEDS A NEW GO");
        assert.equal(settled?.completionDelivery?.state, "claimed");
      }),
    );

    // A second update queues behind the first. Its start can wait on a usage limit or a
    // runtime-mode ceiling without a hold, and the follow-up awaits no work for it.
    it.effect("settles a follow-up on its report while a monitor update waits in the queue", () =>
      Effect.gen(function* () {
        const f = yield* startMonitorFollowup("followup-monitor-queued");
        const followupRun = yield* f.send("send");
        yield* f.write("interim", [
          f.roster("monitor-open", followupRun.id, [awaitedMonitor]),
          f.assistant("interim", followupRun, "INTERIM"),
          f.completed("interim-ended", followupRun),
        ]);
        const firstRun = yield* f.update("update-1");
        yield* f.write("update-1-running", [f.running("update-1-running", firstRun)]);
        const queuedRun = yield* f.update("update-2");
        assert.equal(queuedRun.status, "queued");
        assert.notEqual(queuedRun.queueHeld, true);
        assert.equal(queuedRun.delegatedTaskId, followupRun.delegatedTaskId);

        // The first turn reports and stops the Monitor; the queued update cannot start.
        yield* f.write("update-1-ended", [
          f.assistant("final", firstRun, "NEEDS A NEW GO"),
          f.roster("monitor-closed", undefined, []),
          f.completed("update-1-ended", firstRun),
        ]);
        const settled = yield* f.task(followupRun.delegatedTaskId!);
        assert.equal(settled?.status, "completed");
        assert.equal(settled?.result, "NEEDS A NEW GO");
      }),
    );

    it.effect("keeps a monitor update off a follow-up that awaits no monitor", () =>
      Effect.gen(function* () {
        const f = yield* startMonitorFollowup("followup-monitor-unawaited");
        // The follow-up is mid-turn while a log watcher it never awaits reports.
        const followupRun = yield* f.send("send");
        yield* f.write("watcher", [
          f.running("followup-running", followupRun),
          f.roster("watcher", followupRun.id, [{ taskId: "log-watcher", kind: "monitor" }]),
        ]);
        const updateRun = yield* f.update("update");
        assert.isUndefined(updateRun.delegatedTaskId);
      }),
    );

    it.effect("gives a monitor update to the follow-up awaiting a monitor, not a newer one", () =>
      Effect.gen(function* () {
        const f = yield* startMonitorFollowup("followup-monitor-two");
        const runA = yield* f.send("a");
        yield* f.write("a-ended", [
          f.roster("a-monitor", runA.id, [awaitedMonitor]),
          f.assistant("a", runA, "A-WAITING"),
          f.completed("a-ended", runA),
        ]);
        // The newer follow-up awaits a native background subagent, not the Monitor.
        const runB = yield* f.send("b");
        yield* f.write("b-ended", [
          f.roster("b-subagent", runB.id, [awaitedMonitor, { taskId: "helper", kind: "subagent" }]),
          f.assistant("b", runB, "B-WAITING"),
          f.completed("b-ended", runB),
        ]);
        assert.isNull((yield* f.task(runA.delegatedTaskId!))?.result ?? null);
        assert.isNull((yield* f.task(runB.delegatedTaskId!))?.result ?? null);

        const updateRun = yield* f.update("update");
        assert.equal(updateRun.delegatedTaskId, runA.delegatedTaskId);
      }),
    );

    // The last turn the Monitor woke ends with no text, so the report is the one before it.
    it.effect("reports a monitor update's turn when a trailing wake ends silently", () =>
      Effect.gen(function* () {
        const f = yield* startMonitorFollowup("followup-monitor-trailing");
        const followupRun = yield* f.send("send");
        const followupTaskId = followupRun.delegatedTaskId!;
        yield* f.write("interim", [
          f.roster("monitor-open", followupRun.id, [awaitedMonitor]),
          f.assistant("interim", followupRun, "INTERIM"),
          f.completed("interim-ended", followupRun),
        ]);
        const firstRun = yield* f.update("update-1");
        yield* f.write("update-1-running", [f.running("update-1-running", firstRun)]);
        const trailingRun = yield* f.update("update-2");
        assert.equal(trailingRun.delegatedTaskId, followupTaskId);

        // The first turn reports and stops the Monitor as the queue starts the trailing one.
        yield* f.write("update-1-ended", [
          f.assistant("final", firstRun, "NEEDS A NEW GO"),
          f.roster("monitor-closed", undefined, []),
          f.completed("update-1-ended", firstRun),
          f.running("update-2-running", trailingRun),
        ]);
        assert.isNull((yield* f.task(followupTaskId))?.result ?? null);

        yield* f.write("update-2-ended", [f.completed("update-2-ended", trailingRun)]);
        const settled = yield* f.task(followupTaskId);
        assert.equal(settled?.status, "completed");
        assert.equal(settled?.result, "NEEDS A NEW GO");
        assert.equal(settled?.completionDelivery?.state, "claimed");
      }),
    );

    it.effect("settles a follow-up whose own run started no background work", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-earlier-work-parent");
        const projectId = ProjectId.make("project:followup-earlier-work");
        const parentRunId = RunId.make("run:followup-earlier-work-parent");
        const rootNodeId = NodeId.make("node:followup-earlier-work-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-earlier-work-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-earlier-work-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-earlier-work-child"),
          appThreadId: child.childThreadId,
        };

        // An earlier run of the child left an awaited build running.
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-earlier-work-build"),
          events: [
            {
              id: EventId.make("event:followup-earlier-work-build"),
              type: "provider-thread.updated",
              threadId: child.childThreadId,
              runId: child.childRunId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...childProviderThread,
                pendingBackgroundTasks: [
                  { taskId: "build", kind: "command" as const, awaited: true as const },
                ],
              },
            },
          ],
        });

        const followupMessageId = MessageId.make("message:followup-earlier-work-send");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:followup-earlier-work-send"),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId: followupMessageId,
          text: "Reply with exactly PONG.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const followupRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((run) => run.userMessageId === followupMessageId)!;
        const followupTaskId = followupRun.delegatedTaskId!;

        // The follow-up's run answers and ends without starting any background work.
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-earlier-work-answered"),
          events: [
            // The provider resends its whole roster during the follow-up's run.
            {
              id: EventId.make("event:followup-earlier-work-roster"),
              type: "provider-thread.updated",
              threadId: child.childThreadId,
              runId: followupRun.id,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...childProviderThread,
                pendingBackgroundTasks: [
                  { taskId: "build", kind: "command" as const, awaited: true as const },
                ],
              },
            },
            {
              id: EventId.make("event:followup-earlier-work-answer"),
              type: "message.updated",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:followup-earlier-work-answer"),
                threadId: child.childThreadId,
                runId: followupRun.id,
                nodeId: null,
                role: "assistant",
                text: "PONG",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:followup-earlier-work-run-completed"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === followupTaskId,
        );
        assert.equal(followup?.status, "completed");
        assert.equal(followup?.result, "PONG");
      }),
    );

    it.effect("tracks a user's follow-up but not the compaction sent ahead of it", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-compact-parent");
        const projectId = ProjectId.make("project:followup-compact");
        const parentRunId = RunId.make("run:followup-compact-parent");
        const rootNodeId = NodeId.make("node:followup-compact-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-compact-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-compact-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;

        const send = (name: string, text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:followup-compact-${name}`),
            threadId: child.childThreadId,
            messageId: MessageId.make(`message:followup-compact-${name}`),
            text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        yield* send("compact", "/compact");
        yield* send("ask", "Write the next packet.");

        const runs = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs;
        const runOf = (name: string) =>
          runs.find((run) => run.userMessageId === `message:followup-compact-${name}`);
        assert.isDefined(runOf("compact"));
        assert.isUndefined(runOf("compact")?.delegatedTaskId);
        assert.isDefined(runOf("ask")?.delegatedTaskId);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length,
          tasksBefore + 1,
        );
      }),
    );

    it.effect("tracks a run a sibling's send starts on a finished child as the parent's work", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-sibling-parent");
        const projectId = ProjectId.make("project:followup-sibling");
        const parentRunId = RunId.make("run:followup-sibling-parent");
        const rootNodeId = NodeId.make("node:followup-sibling-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-sibling-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-sibling-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;

        const messageId = MessageId.make("message:followup-sibling-send");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:followup-sibling-send"),
          threadId: child.childThreadId,
          senderThreadId: ThreadId.make("thread:followup-sibling-other-child"),
          messageId,
          text: "Sleep for a while, then report.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });

        const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (row) => row.userMessageId === messageId,
        );
        assert.isDefined(run?.delegatedTaskId);
        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(tasks.length, tasksBefore + 1);
        assert.isNull(tasks.find((task) => task.id === run?.delegatedTaskId)?.result);
      }),
    );

    it.effect("settles a follow-up when its own work ends while another's still runs", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-own-work-parent");
        const projectId = ProjectId.make("project:followup-own-work");
        const parentRunId = RunId.make("run:followup-own-work-parent");
        const rootNodeId = NodeId.make("node:followup-own-work-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-own-work-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-own-work-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-own-work-child"),
          appThreadId: child.childThreadId,
        };
        const awaited = (taskId: string) => ({
          taskId,
          kind: "command" as const,
          awaited: true as const,
        });
        const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
          id: EventId.make(`event:followup-own-work-roster-${name}`),
          type: "provider-thread.updated" as const,
          threadId: child.childThreadId,
          runId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: { ...childProviderThread, pendingBackgroundTasks: tasks.map(awaited) },
        });
        const settledTask = (taskId: NodeId, afterSequence: number) =>
          eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const send = (name: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-own-work-send-${name}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-own-work-send-${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text: `Start build ${name} in the background and wait on it.`,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });

        // Follow-up A starts awaited build a, answers and ends its turn.
        const runA = yield* send("a");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-a-ended"),
          events: [
            roster("a", runA.id, ["a"]),
            {
              id: EventId.make("event:followup-own-work-a-answer"),
              type: "message.updated",
              threadId: child.childThreadId,
              runId: runA.id,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:followup-own-work-a-answer"),
                threadId: child.childThreadId,
                runId: runA.id,
                nodeId: null,
                role: "assistant",
                text: "A-DONE",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:followup-own-work-a-completed"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: runA.id,
              occurredAt: now,
              payload: { ...runA, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        // Follow-up B starts awaited build b and is still running.
        const runB = yield* send("b");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-b-started"),
          events: [
            {
              id: EventId.make("event:followup-own-work-b-running"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: runB.id,
              occurredAt: now,
              payload: { ...runB, status: "running", startedAt: now },
            },
            roster("ab", runB.id, ["a", "b"]),
          ],
        });
        // Run updates react in order, so the barrier settling means B's start was handled too.
        const barrier = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-own-work-barrier",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const beforeBarrier = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              ...runEvent({
                threadId: barrier.childThreadId,
                runId: barrier.childRunId,
                ordinal: 1,
                status: "completed",
                now,
              }),
              id: EventId.make("event:followup-own-work-barrier-ended"),
            },
          ],
        });
        yield* settledTask(barrier.taskId, beforeBarrier);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === runA.delegatedTaskId,
          )?.status,
          "running",
        );

        // Build a ends; the roster still holds b, and no run update follows.
        const beforeSettle = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-a-settled"),
          events: [roster("b", runB.id, ["b"])],
        });
        yield* settledTask(runA.delegatedTaskId!, beforeSettle);
        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(tasks.find((task) => task.id === runA.delegatedTaskId)?.result, "A-DONE");
        assert.equal(tasks.find((task) => task.id === runB.delegatedTaskId)?.status, "running");
      }),
    );

    it.effect("gives a wake to the follow-up whose run started the work, not a later one", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-wake-owner-parent");
        const projectId = ProjectId.make("project:followup-wake-owner");
        const parentRunId = RunId.make("run:followup-wake-owner-parent");
        const rootNodeId = NodeId.make("node:followup-wake-owner-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-wake-owner-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-wake-owner-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-wake-owner-child"),
          appThreadId: child.childThreadId,
        };
        const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
          id: EventId.make(`event:followup-wake-owner-roster-${name}`),
          type: "provider-thread.updated" as const,
          threadId: child.childThreadId,
          runId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...childProviderThread,
            pendingBackgroundTasks: tasks.map((taskId) => ({
              taskId,
              kind: "command" as const,
              awaited: true as const,
            })),
          },
        });
        const send = (name: string, text: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-wake-owner-send-${name}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-wake-owner-send-${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });
        const answerAndEnd = (name: string, run: OrchestrationV2Run, text: string) => [
          {
            id: EventId.make(`event:followup-wake-owner-answer-${name}`),
            type: "message.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:followup-wake-owner-answer-${name}`),
              threadId: child.childThreadId,
              runId: run.id,
              nodeId: null,
              role: "assistant" as const,
              text,
              attachments: [],
              streaming: false,
              createdBy: "agent" as const,
              creationSource: "server" as const,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:followup-wake-owner-completed-${name}`),
            type: "run.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
          },
        ];

        // Follow-up A starts an awaited build, replies with a progress note and ends its turn.
        const runA = yield* send("a", "Start the build in the background and report when done.");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-a-ended"),
          events: [roster("a", runA.id, ["build"]), ...answerAndEnd("a", runA, "STARTED")],
        });
        yield* orchestrator.recoverDelegatedTasks;

        // Follow-up B answers while A's build still runs.
        const runB = yield* send("b", "Reply with exactly NOTED.");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-b-ended"),
          events: [roster("b", runB.id, ["build"]), ...answerAndEnd("b", runB, "NOTED")],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const beforeWake = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(beforeWake.find((task) => task.id === runB.delegatedTaskId)?.result, "NOTED");
        assert.equal(
          beforeWake.find((task) => task.id === runA.delegatedTaskId)?.status,
          "running",
        );

        // The build finishes and wakes the child, which writes A's final report.
        const wakeMessageId = MessageId.make("message:followup-wake-owner-wake");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:followup-wake-owner-wake"),
          threadId: child.childThreadId,
          messageId: wakeMessageId,
          text: "Background activity updated",
          notification: {
            source: { kind: "command" },
            outcome: "completed",
            summary: 'Command "sleep 120" finished',
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const wakeRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === wakeMessageId,
        )!;
        assert.equal(wakeRun.delegatedTaskId, runA.delegatedTaskId);
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-wake-ended"),
          events: [
            roster("settled", wakeRun.id, []),
            ...answerAndEnd("wake", wakeRun, "FINAL REPORT: BUILD-DONE"),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const childTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter((task) => task.childThreadId === child.childThreadId);
        assert.deepEqual(
          childTasks.map((task) => task.id).toSorted(),
          [child.taskId, runA.delegatedTaskId!, runB.delegatedTaskId!].toSorted(),
        );
        const followupA = childTasks.find((task) => task.id === runA.delegatedTaskId);
        assert.equal(followupA?.result, "FINAL REPORT: BUILD-DONE");
      }),
    );

    const outcomes = [
      "completed",
      "failed",
      "interrupted",
      "restarted",
      "stopped",
      "overlapping",
      "after-cancel",
      "cancelled",
    ] as const;
  },
);
