import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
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
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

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
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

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

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect.each([
    // The delivery run has ended, but the successor delivery is not claimed yet.
    { name: "reserved", reserved: true, held: ["subagent"], parentRunStatus: "completed" as const },
    // No delivery will claim it, so it must not hold the parent forever.
    { name: "unreserved", reserved: false, held: [], parentRunStatus: "completed" as const },
    // A checkpoint rollback hides the run's items but keeps its cohort open, and a later run settles.
    { name: "rolled back", reserved: true, held: [], parentRunStatus: "rolled_back" as const },
  ])(
    "holds an idle parent on a pending finished task only while $name",
    ({ name, reserved, held, parentRunStatus }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread:wake-handoff-successor-${name}`);
        const runId = RunId.make(`run:wake-handoff-successor-${name}`);
        const deliveredTaskId = NodeId.make(`node:wake-handoff-successor-${name}-delivered`);
        const taskId = NodeId.make(`node:wake-handoff-successor-${name}-pending`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`project:wake-handoff-successor-${name}`),
          runId,
          rootNodeId: NodeId.make(`node:wake-handoff-successor-${name}-root`),
          taskId,
          deliveryState: "pending",
          ...(reserved ? { deliveryTaskIds: [deliveredTaskId] } : {}),
          siblingTasks: [{ id: deliveredTaskId, deliveryState: "delivered" }],
          parentRunStatus,
          completionWake: "always",
          now,
        });
        yield* sink.write({
          events: [
            subagentTurnItemEvent({
              threadId,
              runId,
              taskId,
              childThreadId: null,
              status: "completed",
              now,
            }),
            ...(parentRunStatus === "rolled_back"
              ? [
                  runEvent({
                    threadId,
                    runId: RunId.make(`${runId}-later`),
                    ordinal: 2,
                    status: "completed",
                    now,
                  }),
                ]
              : []),
          ],
        });
        const shell = yield* orchestrator.getThreadShell(threadId);
        assert.equal(shell?.status, "completed");
        assert.deepEqual(
          shell?.pendingBackgroundTasks?.map((task) => task.kind),
          held,
        );
      }),
  );
  it.effect(
    "interrupting a completion wake disposes both cohorts without reviving them on late results",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("stop-wake-parent");
        const originRunId = RunId.make("stop-wake-origin");
        const incomingTaskId = NodeId.make("stop-wake-incoming");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make("stop-wake-project"),
          runId: originRunId,
          rootNodeId: NodeId.make("stop-wake-origin-root"),
          taskId: incomingTaskId,
          deliveryState: "claimed",
          deliveryTaskIds: [incomingTaskId],
          completionWake: "always",
          now,
        });
        const origin = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* sink.write({
          events: [
            {
              ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
              payload: { ...origin, status: "completed", completedAt: now },
            },
          ],
        });
        const delivery = origin.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("stop-wake-start"),
          threadId,
          messageId: delivery.messageId,
          text: "Delegated task completed",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: originRunId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        });
        yield* orchestrator.resumeQueuedRuns;
        const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === delivery.messageId,
        )!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("stop-wake-delegate"),
          parentThreadId: threadId,
          parentRunId: wake.id,
          parentNodeId: wake.rootNodeId!,
          task: "Do the next round",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        const delegated = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.runId === wake.id,
        )!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-wake-interrupt"),
          threadId,
          runId: wake.id,
        });
        const stopped = yield* orchestrator.getThreadProjection(threadId);
        for (const runId of [originRunId, wake.id]) {
          const run = stopped.runs.find((row) => row.id === runId)!;
          assert.equal(run.delegatedCompletion?.disposition, "stopped");
          assert.isNull(run.delegatedCompletion?.delivery);
        }
        assert.equal(stopped.runs.find((run) => run.id === wake.id)?.status, "interrupted");
        for (const taskId of [incomingTaskId, delegated.id]) {
          assert.equal(
            stopped.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
            "disposed",
          );
        }
        assert.equal(
          stopped.subagents.find((task) => task.id === incomingTaskId)?.result,
          "child finished",
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("stop-wake-newer-work"),
          threadId,
          messageId: MessageId.make("stop-wake-newer-work"),
          text: "Start unrelated work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.resumeQueuedRuns;
        const newer = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(newer.runs.at(-1)?.status, "starting");

        const childThreadId = delegated.childThreadId!;
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              ...runEvent({
                threadId: childThreadId,
                runId: childRun.id,
                ordinal: childRun.ordinal,
                status: "completed",
                now,
              }),
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
        yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.id &&
              stored.event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        const finished = yield* orchestrator.getThreadProjection(threadId);
        const lateTask = finished.subagents.find((task) => task.id === delegated.id)!;
        assert.equal(lateTask.status, "completed");
        assert.isNotNull(lateTask.result);
        assert.equal(lateTask.completionDelivery?.state, "disposed");
        assert.deepEqual(finished.runs, newer.runs);
        assert.deepEqual(finished.messages, newer.messages);
      }),
  );

  it.effect("acceptance batches pending siblings without acknowledging their results", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-batch");
      const runId = RunId.make("mailbox-parent");
      const taskId = NodeId.make("mailbox-first");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-project"),
        rootNodeId: NodeId.make("mailbox-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const pendingIds = [NodeId.make("mailbox-second"), NodeId.make("mailbox-third")];
      yield* sink.write({
        events: [
          {
            id: EventId.make("mailbox-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
              role: "user",
              text: "Background task finished",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            },
          },
          ...pendingIds.map((id) => ({
            id: EventId.make(`event:${id}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          })),
        ],
      });
      // The dispatch also offers the next wake after its commit; only the acceptance's own reads count.
      const acceptReads: string[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            const query = span.attributes.get("db.query.text");
            let parent = Option.getOrUndefined(span.parent);
            while (
              parent?._tag === "Span" &&
              parent.name !== "orchestrationV2.notificationAccepted"
            ) {
              parent = Option.getOrUndefined(parent.parent);
            }
            if (typeof query === "string" && parent !== undefined) acceptReads.push(query);
          };
          return span;
        },
      });
      yield* orchestrator
        .dispatch({
          type: "notification.delivery.accept",
          commandId: CommandId.make("accept-first"),
          threadId,
          messageId,
        })
        .pipe(Effect.withTracer(tracer));
      const projectionReads = acceptReads.filter((query) =>
        query.includes("FROM orchestration_v2_projection_"),
      );
      assert.isNotEmpty(projectionReads);
      for (const query of projectionReads) {
        assert.notMatch(
          query,
          /FROM orchestration_v2_projection_(nodes|turn_items|run_attempts)\b/,
        );
        if (query.includes("FROM orchestration_v2_projection_messages")) {
          assert.isTrue(query.includes("message_id IN") || query.includes("COUNT(*)"), query);
        }
        if (/SELECT payload_json\s+FROM orchestration_v2_projection_runs\b/.test(query)) {
          assert.include(query, "run_id IN");
        }
      }
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        accepted.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
        "delivered",
      );
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, pendingIds);
      assert.equal(cohort?.delivery?.generation, 2);
      for (const id of pendingIds) {
        assert.deepEqual(accepted.subagents.find((row) => row.id === id)?.completionDelivery, {
          state: "claimed",
          observedByRunId: null,
        });
      }
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("repeat-old-acceptance"),
        threadId,
        messageId,
      });
      const duplicate = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(duplicate.runs.find((row) => row.id === runId)?.delegatedCompletion, cohort);
    }),
  );

  it.effect("builds completion text and metadata from the same live cohort", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-live-cohort");
      const projectId = ProjectId.make("project:delegated-delivery-live-cohort");
      const runId = RunId.make("run:delegated-delivery-live-cohort");
      const rootNodeId = NodeId.make("node:delegated-delivery-live-cohort-root");
      const firstTaskId = NodeId.make("node:delegated-delivery-live-cohort-first");
      const secondTaskId = NodeId.make("node:delegated-delivery-live-cohort-second");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);

      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        now,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:delegated-delivery-live-cohort"),
        threadId,
        messageId,
        text: `Delegated task ${firstTaskId} reached a terminal state.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: runId,
          generation: 1,
          taskIds: [firstTaskId],
        },
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId);
      assert.deepEqual(message?.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
      assert.include(message?.text ?? "", String(firstTaskId));
      assert.include(message?.text ?? "", String(secondTaskId));
      assert.include(message?.text ?? "", "task_status");
      assert.include(message?.text ?? "", "child finished");
    }),
  );

  it.effect.each([
    {
      name: "combined results",
      first: "a".repeat(10_000),
      second: "b".repeat(10_000),
      inlineFirst: true,
      inlineSecond: false,
    },
  ])("uses task_status for $name beyond the inline budget", (testCase) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:inline-budget:${testCase.name}`);
      const runId = RunId.make(`run:inline-budget:${testCase.name}`);
      const firstTaskId = NodeId.make(`node:inline-first:${testCase.name}`);
      const secondTaskId = NodeId.make(`node:inline-second:${testCase.name}`);
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`project:inline-budget:${testCase.name}`),
        runId,
        rootNodeId: NodeId.make(`node:inline-budget:${testCase.name}`),
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        now,
      });
      const parent = yield* orchestrator.getThreadProjection(threadId);
      const task = parent.subagents[0]!;
      yield* sink.write({
        events: [
          { id: firstTaskId, result: testCase.first, status: "failed" as const },
          { id: secondTaskId, result: testCase.second, status: "cancelled" as const },
        ].map(({ id, result, status }) => ({
          id: EventId.make(`event:inline-budget:${id}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: id,
          occurredAt: now,
          payload: {
            ...task,
            id,
            result,
            status,
            title: "Inspect regression",
            childThreadId: ThreadId.make(`thread:inline-budget-child:${id}`),
          },
        })),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:inline-budget:${testCase.name}`),
        threadId,
        messageId,
        text: "Delegated tasks completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: runId,
          generation: 1,
          taskIds: [firstTaskId, secondTaskId],
        },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId)!;
      assert.equal(message.text.includes(testCase.first), testCase.inlineFirst);
      assert.equal(message.text.includes(testCase.second), testCase.inlineSecond);
      const deferredTaskId = testCase.inlineFirst ? secondTaskId : firstTaskId;
      assert.include(
        message.text,
        `Delegated task ${deferredTaskId} (Inspect regression) in child thread thread:inline-budget-child:${deferredTaskId} [${testCase.inlineFirst ? "cancelled" : "failed"}]`,
      );
      assert.include(message.text, `Use task_status with taskId ${deferredTaskId}`);
      assert.deepEqual(message.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
      assert.equal(
        projection.subagents.find((candidate) => candidate.id === deferredTaskId)?.result,
        testCase.inlineFirst ? testCase.second : testCase.first,
      );
    }),
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as successful no-ops",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:delegated-delivery-a2");
        const projectId = ProjectId.make("project:delegated-delivery-a2");
        const runId = RunId.make("run:delegated-delivery-a2");
        const rootNodeId = NodeId.make("node:delegated-delivery-a2-root");
        const taskId = NodeId.make("node:delegated-delivery-a2-task");

        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId,
          deliveryState: "delivered",
          completionWake: "always",
          now,
        });

        const firstAck = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-task-status"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
        const secondAck = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-thread-read"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });

        const firstAckTask = firstAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondAckTask = secondAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        assert.isDefined(firstAckTask);
        assert.isDefined(secondAckTask);
        if (
          firstAckTask?.event.type !== "subagent.updated" ||
          secondAckTask?.event.type !== "subagent.updated"
        ) {
          return yield* Effect.die(new Error("Acknowledge events missing."));
        }
        assert.equal(firstAckTask.event.payload.completionDelivery?.state, "acknowledged");
        assert.equal(secondAckTask.event.payload.completionDelivery?.state, "acknowledged");
        assert.deepEqual(
          secondAckTask.event.payload.completionDelivery,
          firstAckTask.event.payload.completionDelivery,
        );
        assert.deepEqual(
          secondAckTask.event.payload.updatedAt,
          firstAckTask.event.payload.updatedAt,
        );
        assert.equal(secondAck.storedEvents.length, 1);

        const afterAck = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterAck.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
          {
            state: "acknowledged",
            observedByRunId: runId,
          },
        );

        const firstDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:delegated-delivery-a2:dispose-task-status"),
          parentThreadId: threadId,
          taskId,
        });
        const secondDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:delegated-delivery-a2:dispose-thread-read"),
          parentThreadId: threadId,
          taskId,
        });

        const firstDisposeTask = firstDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondDisposeTask = secondDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        assert.isDefined(firstDisposeTask);
        assert.isDefined(secondDisposeTask);
        if (
          firstDisposeTask?.event.type !== "subagent.updated" ||
          secondDisposeTask?.event.type !== "subagent.updated"
        ) {
          return yield* Effect.die(new Error("Dispose events missing."));
        }
        assert.equal(firstDisposeTask.event.payload.completionDelivery?.state, "disposed");
        assert.equal(secondDisposeTask.event.payload.completionDelivery?.state, "disposed");
        assert.deepEqual(
          secondDisposeTask.event.payload.completionDelivery,
          firstDisposeTask.event.payload.completionDelivery,
        );
        assert.equal(secondDispose.storedEvents.length, 1);

        const afterDispose = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterDispose.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
          {
            state: "disposed",
            observedByRunId: null,
          },
        );

        const acknowledgeAfterDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-after-dispose"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
        const acknowledgedTask = acknowledgeAfterDispose.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        if (acknowledgedTask?.event.type !== "subagent.updated") {
          return yield* Effect.die(new Error("Acknowledge-after-dispose event missing."));
        }
        assert.deepEqual(acknowledgedTask.event.payload.completionDelivery, {
          state: "disposed",
          observedByRunId: null,
        });
        assert.equal(acknowledgeAfterDispose.storedEvents.length, 1);

        const afterStaleAcknowledge = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterStaleAcknowledge.subagents.find((candidate) => candidate.id === taskId)
            ?.completionDelivery,
          {
            state: "disposed",
            observedByRunId: null,
          },
        );
      }),
  );

  it.effect("acknowledging a queued wake's results rewrites it, then cancels it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("queued-wake-ack-parent");
      const runId = RunId.make("queued-wake-ack-origin");
      const taskId = NodeId.make("queued-wake-ack-first");
      const siblingId = NodeId.make("queued-wake-ack-sibling");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("queued-wake-ack-project"),
        runId,
        rootNodeId: NodeId.make("queued-wake-ack-root"),
        taskId,
        deliveryState: "claimed",
        deliveryTaskIds: [taskId, siblingId],
        siblingTasks: [{ id: siblingId, deliveryState: "claimed" }],
        completionWake: "always",
        now,
      });
      const delivery = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!
        .delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("queued-wake-ack-wake"),
        threadId,
        messageId: delivery.messageId,
        text: "Delegated tasks completed",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: {
          parentRunId: runId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      });
      const acknowledge = (id: NodeId) =>
        orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`queued-wake-ack:${id}`),
          parentThreadId: threadId,
          taskId: id,
          observedByRunId: runId,
        });

      yield* acknowledge(taskId);
      const rewritten = yield* orchestrator.getThreadProjection(threadId);
      const wake = rewritten.runs.find((run) => run.userMessageId === delivery.messageId)!;
      assert.equal(wake.status, "queued");
      const message = rewritten.messages.find((row) => row.id === delivery.messageId);
      assert.deepEqual(message?.delegatedCompletion?.taskIds, [siblingId]);
      assert.equal(message?.text, `Delegated task ${siblingId} [completed]:\nchild finished`);

      yield* acknowledge(siblingId);
      const cancelled = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(cancelled.runs.find((run) => run.id === wake.id)?.status, "cancelled");
      assert.equal(
        cancelled.nodes.find((node) => node.id === wake.rootNodeId)?.status,
        "cancelled",
      );
      assert.isNull(cancelled.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery);
    }),
  );

  it.effect.each([
    { command: "acknowledge", before: "running", after: "failed", capture: false },
    { command: "acknowledge", before: "waiting", after: "completed", capture: true },
    { command: "accept", before: "waiting", after: "completed", capture: true },
    { command: "wake-policy", before: "running", after: "completed", capture: true },
  ] as const)(
    "keeps a $after run that settled between $command's read and commit",
    ({ command, before, after, capture }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const race = `${command}-settle-race-${after}`;
        const threadId = ThreadId.make(`thread:${race}`);
        const runId = RunId.make(`run:${race}`);
        const taskId = NodeId.make(`node:${race}-task`);
        const checkpointId = CheckpointId.make(`checkpoint:${race}`);
        const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
        const commandType = {
          acknowledge: "delegated_task.completion-delivery.acknowledge",
          accept: "notification.delivery.accept",
          "wake-policy": "delegated_task.wake-policy",
        }[command];
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`project:${race}`),
          runId,
          rootNodeId: NodeId.make(`node:${race}-root`),
          taskId,
          ...(command === "wake-policy"
            ? { deliveryState: "pending" }
            : { deliveryState: "claimed", deliveryTaskIds: [taskId] }),
          now,
        });
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:${race}-before`),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...parent, status: before },
            },
            {
              id: EventId.make(`event:${race}-message`),
              type: "message.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: parent.rootNodeId,
                role: "user",
                text: "Background task finished",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
                delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
              },
            },
          ],
        });
        const { delegatedCompletion: _cohort, ...settledRun } = parent;
        const commit = sink.commitCommand;
        let settled = false;
        let planned: OrchestrationV2Run["delegatedCompletion"];
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
              Effect.gen(function* () {
                if (!settled && input.commandType === commandType) {
                  settled = true;
                  const plannedRun = input.events.find((event) => event.type === "run.updated");
                  planned =
                    plannedRun?.type === "run.updated"
                      ? plannedRun.payload.delegatedCompletion
                      : undefined;
                  // The provider turn ends (or its checkpoint lands) after the command read the run.
                  yield* commit({
                    commandId: CommandId.make(`command:${race}`),
                    threadId,
                    commandType: capture ? "checkpoint.capture" : "provider.event",
                    acceptedAt: now,
                    effects: [],
                    events: [
                      {
                        id: EventId.make(`event:${race}-settled`),
                        type: "run.updated",
                        threadId,
                        runId,
                        occurredAt: now,
                        payload: {
                          ...settledRun,
                          status: after,
                          completedAt: now,
                          checkpointId: capture ? checkpointId : null,
                        },
                      },
                    ],
                  });
                }
                return yield* commit(input);
              }),
            ),
          ),
          () =>
            orchestrator.dispatch(
              command === "accept"
                ? {
                    type: "notification.delivery.accept",
                    commandId: CommandId.make(`command:${race}:accept`),
                    threadId,
                    messageId,
                  }
                : command === "wake-policy"
                  ? {
                      type: "delegated_task.wake-policy",
                      commandId: CommandId.make(`command:${race}:wake-policy`),
                      parentThreadId: threadId,
                      taskId,
                      completionWake: "always",
                    }
                  : {
                      type: "delegated_task.completion-delivery.acknowledge",
                      commandId: CommandId.make(`command:${race}:task-status`),
                      parentThreadId: threadId,
                      taskId,
                      observedByRunId: runId,
                    },
            ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        assert.isTrue(settled);
        const finished = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          finished.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
          { acknowledge: "acknowledged", accept: "delivered", "wake-policy": "claimed" }[command],
        );
        const run = finished.runs.find((candidate) => candidate.id === runId)!;
        assert.deepEqual(
          {
            status: run.status,
            completedAt: run.completedAt,
            checkpointId: run.checkpointId,
            delegatedCompletion: run.delegatedCompletion,
          },
          {
            status: after,
            completedAt: now,
            checkpointId: capture ? checkpointId : null,
            delegatedCompletion: planned,
          },
        );
      }),
  );
});

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const parentProviderThreadId = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${String(threadId).replace("thread:", "")}`);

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

const subagentTurnItemEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly taskId: NodeId;
  readonly childThreadId: ThreadId | null;
  readonly status: "running" | "completed";
  readonly now: DateTime.Utc;
}) => ({
  id: EventId.make(`event:${input.taskId}:turn-item:${input.status}`),
  type: "turn-item.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  nodeId: input.taskId,
  driver,
  occurredAt: input.now,
  payload: {
    id: TurnItemId.make(`turn-item:${input.taskId}`),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.taskId,
    providerThreadId: parentProviderThreadId(input.threadId),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: input.status,
    title: "Review the diff",
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    updatedAt: input.now,
    type: "subagent" as const,
    subagentId: input.taskId,
    origin: "app_owned" as const,
    driver,
    providerInstanceId: modelSelection.instanceId,
    childThreadId: input.childThreadId,
    prompt: "Review the diff.",
    result: input.status === "running" ? null : "child finished",
  },
});

// A delegated child with a running task on the parent and a running run of its own.
const delegateChild = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly turnItem?: boolean;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const run = runEvent({
      threadId: childThreadId,
      runId: RunId.make(`run:${input.name}`),
      ordinal: 1,
      status: "running",
      now: input.now,
    });
    yield* sink.write({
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
              parentThreadId: input.threadId,
              relationshipToParent: "subagent",
              rootThreadId: input.threadId,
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
          threadId: input.threadId,
          runId: input.runId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.threadId,
            runId: input.runId,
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
            completionWake: "always",
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
        ...(input.turnItem === true
          ? [
              subagentTurnItemEvent({
                threadId: input.threadId,
                runId: input.runId,
                taskId,
                childThreadId,
                status: "running",
                now: input.now,
              }),
            ]
          : []),
        run,
      ],
    });
    return { task: { id: taskId }, childThreadId, run: run.payload };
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
  it.effect.each([
    { name: "an interrupt keeps", holdQueue: false, siblingFinishesFirst: false },
    { name: "Stop disposes", holdQueue: true, siblingFinishesFirst: false },
    { name: "an interrupt reserves", holdQueue: false, siblingFinishesFirst: true },
  ])("$name a completion wake's other siblings", ({ holdQueue, siblingFinishesFirst }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const key = holdQueue
        ? "sibling-stop"
        : siblingFinishesFirst
          ? "sibling-finished-interrupt"
          : "sibling-interrupt";
      const threadId = ThreadId.make(`${key}-parent`);
      const originRunId = RunId.make(`${key}-origin`);
      const incomingTaskId = NodeId.make(`${key}-incoming`);
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`${key}-project`),
        runId: originRunId,
        rootNodeId: NodeId.make(`${key}-origin-root`),
        taskId: incomingTaskId,
        deliveryState: "claimed",
        deliveryTaskIds: [incomingTaskId],
        completionWake: "always",
        now,
      });
      const originRootId = NodeId.make(`${key}-origin-root`);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:${key}-origin-root`),
            type: "node.updated",
            threadId,
            runId: originRunId,
            nodeId: originRootId,
            occurredAt: now,
            payload: {
              id: originRootId,
              threadId,
              runId: originRunId,
              parentNodeId: null,
              rootNodeId: originRootId,
              kind: "root_turn",
              status: "running",
              countsForRun: true,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`${key}-sibling`),
        parentThreadId: threadId,
        parentRunId: originRunId,
        parentNodeId: originRootId,
        task: "Keep working",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const seeded = yield* orchestrator.getThreadProjection(threadId);
      const origin = seeded.runs.find((run) => run.id === originRunId)!;
      const sibling = seeded.subagents.find((task) => task.id !== incomingTaskId)!;
      yield* sink.write({
        events: [
          {
            ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
            payload: { ...origin, status: "completed", completedAt: now },
          },
        ],
      });
      const delivery = origin.delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make(`${key}-wake`),
        threadId,
        messageId: delivery.messageId,
        text: "Delegated task completed",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: {
          parentRunId: originRunId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      });
      yield* orchestrator.resumeQueuedRuns;
      const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === delivery.messageId,
      )!;
      const childRun = (yield* orchestrator.getThreadProjection(sibling.childThreadId!)).runs[0]!;
      const completeSibling = Effect.gen(function* () {
        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              ...runEvent({
                threadId: sibling.childThreadId!,
                runId: childRun.id,
                ordinal: childRun.ordinal,
                status: "completed",
                now,
              }),
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
        return yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === sibling.id &&
              stored.event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.as(afterSequence),
        );
      });
      if (siblingFinishesFirst) {
        yield* completeSibling;
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === sibling.id,
          )?.completionDelivery?.state,
          "pending",
        );
      }
      const beforeInterrupt = yield* sink.latestSequence();
      const interrupted = yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${key}-interrupt`),
        threadId,
        runId: wake.id,
        ...(holdQueue ? { holdQueue } : {}),
      });
      // The wake's terminal may claim the sibling right after commit, so read what the interrupt
      // itself wrote rather than a later projection.
      const interruptDelivery = new Map(
        interrupted.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated"
            ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
            : [],
        ),
      );
      const interruptCohort = interrupted.storedEvents.flatMap(({ event }) =>
        event.type === "run.updated" && event.payload.id === originRunId
          ? [event.payload.delegatedCompletion]
          : [],
      );
      assert.equal(interruptDelivery.get(incomingTaskId), "disposed");
      assert.equal(interruptCohort.at(-1)?.disposition, holdQueue ? "stopped" : "open");
      if (holdQueue) {
        assert.equal(interruptDelivery.get(sibling.id), "disposed");
        return;
      }
      assert.isFalse(interruptDelivery.has(sibling.id));

      const afterSequence = siblingFinishesFirst ? beforeInterrupt : yield* completeSibling;
      // The wake's terminal, or the sibling's own completion, reserves the successor.
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.completionDelivery?.state === "claimed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const woken = yield* orchestrator.getThreadProjection(threadId);
      const successor = woken.runs.find((run) => run.id === originRunId)?.delegatedCompletion
        ?.delivery;
      assert.equal(successor?.generation, delivery.generation + 1);
      assert.deepEqual(successor?.taskIds, [sibling.id]);
      assert.notEqual(successor?.messageId, delivery.messageId);

      // ProviderContinuationService consumes the claim's offer and dispatches the successor.
      yield* sink.stream({ afterSequence, eventType: "message.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "message.updated" &&
            stored.event.payload.id === successor!.messageId,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // Repeated recovery re-offers every open delivery; none may wake the parent twice.
      yield* orchestrator.resumeQueuedRuns;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      const delivered = yield* orchestrator.getThreadProjection(threadId);
      const cohort = delivered.runs.find((run) => run.id === originRunId)?.delegatedCompletion;
      assert.equal(cohort?.disposition, "open");
      assert.equal(cohort?.nextGeneration, delivery.generation + 2);
      assert.deepEqual(cohort?.delivery, successor);
      assert.deepEqual(
        delivered.messages
          .filter((message) => message.delegatedCompletion?.parentRunId === originRunId)
          .map((message) => [message.id, message.delegatedCompletion]),
        [
          [
            delivery.messageId,
            {
              parentRunId: originRunId,
              generation: delivery.generation,
              taskIds: [incomingTaskId],
            },
          ],
          [
            successor!.messageId,
            { parentRunId: originRunId, generation: successor!.generation, taskIds: [sibling.id] },
          ],
        ],
      );
      const successorRuns = delivered.runs.filter(
        (run) => run.userMessageId === successor!.messageId,
      );
      assert.equal(successorRuns.length, 1);
      assert.equal(successorRuns[0]?.status, "starting");
      assert.equal(
        delivered.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
        "claimed",
      );
    }),
  );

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
    it.effect("keeps an idle parent waiting until each finished task's wake is dispatched", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:wake-handoff-parent");
        const projectId = ProjectId.make("project:wake-handoff");
        const runId = RunId.make("run:wake-handoff-parent");
        const rootNodeId = NodeId.make("node:wake-handoff-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:wake-handoff-seed"),
          deliveryState: "acknowledged",
          parentRunStatus: "completed",
          now,
        });
        const roster = Effect.map(orchestrator.getThreadShell(threadId), (shell) =>
          (
            shell?.pendingBackgroundTasks?.map((task) =>
              task.kind === "subagent" ? task.childThreadId : task.kind,
            ) ?? []
          ).toSorted(),
        );
        const complete = (run: OrchestrationV2Run) =>
          sink.write({
            events: [
              {
                ...runEvent({
                  threadId: run.threadId,
                  runId: run.id,
                  ordinal: run.ordinal,
                  status: "completed",
                  now,
                }),
                payload: { ...run, status: "completed" as const, completedAt: now },
              },
            ],
          });
        // Returns the roster read after the child's result commits and before its wake run
        // exists, then runs that wake the way the continuation worker does.
        const finish = Effect.fn(function* (
          child: Effect.Success<ReturnType<typeof delegateChild>>,
        ) {
          yield* complete(child.run);
          let wake = yield* requests.take;
          while (wake.threadId !== threadId) wake = yield* requests.take;
          const delivery = wake.delegatedCompletion!;
          assert.equal((yield* orchestrator.getThreadShell(threadId))?.status, "completed");
          const held = yield* roster;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:${delivery.messageId}`),
            threadId,
            messageId: delivery.messageId,
            text: "Delegated task finished.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: delivery.parentRunId,
              generation: delivery.generation,
              taskIds: [child.task.id],
            },
          });
          const wakeRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === delivery.messageId,
          )!;
          const afterSequence = yield* sink.latestSequence();
          yield* complete(wakeRun);
          yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === child.task.id &&
                stored.event.payload.completionDelivery?.state === "delivered",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          return held;
        });
        const child = (name: string) =>
          delegateChild({
            threadId,
            projectId,
            runId,
            rootNodeId,
            name: `wake-handoff-${name}`,
            turnItem: true,
            now,
          });

        const first = yield* child("first");
        const second = yield* child("second");
        assert.deepEqual(yield* finish(first), [first.childThreadId, second.childThreadId]);
        assert.deepEqual(yield* roster, [second.childThreadId]);
        // The spawning run already has a newer run, so the hold must key on the open delivery.
        assert.deepEqual(yield* finish(second), [second.childThreadId]);
        assert.deepEqual(yield* roster, []);
      }),
    );

    it.effect("recovers a reserved delivery without loading conversation history", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:bounded-delivery-recovery");
        const runId = RunId.make("run:bounded-delivery-recovery");
        const taskId = NodeId.make("task:bounded-delivery-recovery");
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId,
          projectId: ProjectId.make("project:bounded-delivery-recovery"),
          rootNodeId: NodeId.make("node:bounded-delivery-recovery"),
          deliveryState: "claimed",
          deliveryTaskIds: [taskId],
          completionWake: "always",
          now,
        });
        for (const suffix of ["first", "second"]) {
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:bounded-delivery-history:${suffix}`),
                type: "message.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:bounded-delivery-history:${suffix}`),
                  threadId,
                  runId: null,
                  nodeId: null,
                  createdBy: "user",
                  creationSource: "web",
                  role: "user",
                  text: "Unrelated historical input",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
        }
        const statements: string[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query === "string") statements.push(query);
            };
            return span;
          },
        });
        yield* orchestrator.recoverDelegatedTasks.pipe(Effect.withTracer(tracer));
        assert.isFalse(statements.some((query) => query.includes("MIN(ordinal)")));
        const messageReads = statements.filter((query) =>
          query.includes("FROM orchestration_v2_projection_messages"),
        );
        assert.isNotEmpty(messageReads);
        assert.isTrue(messageReads.every((query) => query.includes("message_id IN")));
        const wake = yield* requests.take;
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
      }),
    );
    it.effect("keeps a checkpoint completion committed between finalize's read and write", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:completion-capture-race");
        const projectId = ProjectId.make("project:completion-capture-race");
        const runId = RunId.make("run:completion-capture-race");
        const rootNodeId = NodeId.make("node:completion-capture-race");
        const checkpointId = CheckpointId.make("checkpoint:completion-capture-race");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:completion-capture-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const waiting = { ...parent, status: "waiting" as const };
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:completion-capture-waiting"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: waiting,
            },
          ],
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "completion-capture-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const write = sink.writeWithEffects;
        let captured = false;
        const committedParentRuns: Array<OrchestrationV2Run> = [];
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
              Effect.gen(function* () {
                if (
                  !captured &&
                  input.events.some(
                    (event) =>
                      event.type === "run.updated" &&
                      event.payload.id === runId &&
                      event.payload.delegatedCompletion?.delivery != null,
                  )
                ) {
                  captured = true;
                  // Commit capture after finalize planned its stale waiting snapshot.
                  const { delegatedCompletion: _cohort, ...captureRun } = waiting;
                  yield* sink.commitCommand({
                    commandId: CommandId.make("command:completion-capture-race"),
                    threadId,
                    commandType: "checkpoint.capture",
                    acceptedAt: now,
                    effects: [],
                    events: [
                      {
                        id: EventId.make("event:completion-capture-completed"),
                        type: "run.updated",
                        threadId,
                        runId,
                        occurredAt: now,
                        payload: {
                          ...captureRun,
                          status: "completed",
                          completedAt: now,
                          checkpointId,
                        },
                      },
                    ],
                  });
                }
                const stored = yield* write(input);
                for (const { event } of stored) {
                  if (event.type === "run.updated" && event.payload.id === runId) {
                    committedParentRuns.push(event.payload);
                  }
                }
                return stored;
              }),
            ),
          ),
          () => orchestrator.recoverDelegatedTasks,
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        assert.isTrue(captured);
        assert.equal(committedParentRuns.length, 1);
        const committedParentRun = committedParentRuns[0];
        assert.equal(committedParentRun?.status, "completed");
        assert.deepEqual(committedParentRun?.completedAt, now);
        assert.equal(committedParentRun?.checkpointId, checkpointId);
        assert.deepEqual(committedParentRun?.delegatedCompletion?.delivery?.taskIds, [
          child.taskId,
        ]);
        const finished = yield* orchestrator.getThreadProjection(threadId);
        const completed = finished.runs.find((run) => run.id === runId)!;
        assert.equal(completed.status, "completed");
        assert.deepEqual(completed.completedAt, now);
        assert.equal(completed.checkpointId, checkpointId);
        assert.deepEqual(completed.delegatedCompletion?.delivery?.taskIds, [child.taskId]);
        const wake = yield* requests.take;
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
        const delivery = completed.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:completion-capture-delivery"),
          threadId,
          messageId: delivery.messageId,
          text: "Child finished",
          attachments: [],
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
        });
        const delivered = yield* orchestrator.getThreadProjection(threadId);
        const deliveryRun = delivered.runs.find((run) => run.userMessageId === delivery.messageId);
        assert.isDefined(deliveryRun);
        assert.notEqual(deliveryRun?.status, "queued");
      }),
    );

    it.effect.each(["live"] as const)(
      "delivers the run a background command's wake starts after the original result (%s)",
      (delivery) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:background-wake-parent-${delivery}`);
          const projectId = ProjectId.make(`project:background-wake-${delivery}`);
          const parentRunId = RunId.make(`run:background-wake-parent-${delivery}`);
          const rootNodeId = NodeId.make(`node:background-wake-parent-${delivery}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:background-wake-seed-${delivery}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `background-wake-child-${delivery}`,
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
            commandId: CommandId.make(`command:background-wake-ack-${delivery}`),
            parentThreadId,
            taskId: child.taskId,
            observedByRunId: parentRunId,
          });
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (run) => run.id === parentRunId,
          )!;
          yield* eventSink.write({
            commandId: reconcileCommandId(`background-wake-parent-finished-${delivery}`),
            events: [
              {
                id: EventId.make(`event:background-wake-parent-finished-${delivery}`),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...parentRun, status: "completed", completedAt: now },
              },
            ],
          });

          // The shape ProviderContinuationService dispatches when the provider
          // reports a background command (wire kind `background_command`) ended.
          const wakeMessageId = MessageId.make(`message:background-wake-${delivery}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "provider",
            commandId:
              delivery === "live"
                ? CommandId.make(`command:background-wake-${delivery}`)
                : reconcileCommandId(`background-wake-${delivery}`),
            threadId: child.childThreadId,
            messageId: wakeMessageId,
            text: "Background activity updated",
            // A monitor that ends is finished work too; only its per-line updates are progress.
            notification:
              delivery === "live"
                ? {
                    source: { kind: "monitor" },
                    outcome: "completed",
                    summary: 'Monitor "sleep 60" finished',
                  }
                : {
                    source: { kind: "command" },
                    outcome: "completed",
                    summary: 'Command "sleep 60" finished',
                  },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
          const run = childProjection.runs.find((row) => row.userMessageId === wakeMessageId)!;
          const scopeId = childProjection.nodes.find(
            (node) => node.id === run.rootNodeId,
          )!.checkpointScopeId!;
          const commandId =
            delivery === "live"
              ? CommandId.make(`command:background-wake-finished-${delivery}`)
              : reconcileCommandId(`background-wake-finished-${delivery}`);
          if (delivery !== "live") {
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            yield* outbox.cancelUnsettled({
              threadId: child.childThreadId,
              effectTypes: ["provider-turn.start"],
              reason: "The turn already finished before its checkpoint retry.",
            });
          }
          const afterSequence = yield* eventSink.latestSequence();
          assert.isDefined(run.delegatedTaskId);
          yield* eventSink.writeWithEffects({
            commandId,
            effects:
              delivery === "live"
                ? []
                : [
                    {
                      id: `effect:background-wake-checkpoint-retry-${delivery}`,
                      commandId,
                      threadId: child.childThreadId,
                      request: { type: "checkpoint.capture", runId: run.id, scopeId },
                    },
                  ],
            events: [
              {
                id: EventId.make(`event:background-wake-result-${delivery}`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:background-wake-result-${delivery}`),
                  threadId: child.childThreadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant",
                  text: "The background command finished cleanly.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:background-wake-finished-${delivery}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  ...run,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  checkpointId:
                    delivery === "live"
                      ? null
                      : CheckpointId.make(`checkpoint:background-wake-${delivery}`),
                },
              },
            ],
          });
          if (delivery !== "live") {
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            if (delivery === "checkpoint-offer-retry") {
              using offer = vi
                .spyOn(requests, "offer")
                .mockImplementationOnce(() => Effect.die("wake offer failed"));
              const first = yield* Effect.exit(
                orchestrator.recoverDelegatedTask(child.childThreadId),
              );
              assert.isTrue(Exit.isFailure(first));
              const committed = (yield* orchestrator.getThreadProjection(
                parentThreadId,
              )).subagents.find((task) => task.id === run.delegatedTaskId)!;
              assert.equal(committed.result, "The background command finished cleanly.");
              yield* worker.drain();
              assert.lengthOf(offer.mock.calls, 2);
            } else {
              yield* worker.drain();
            }
          } else {
            yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === run.delegatedTaskId &&
                  stored.event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          }
          const completed = yield* orchestrator.getThreadProjection(parentThreadId);
          const followup = completed.subagents.find((task) => task.id === run.delegatedTaskId)!;
          assert.lengthOf(
            completed.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
            ),
            2,
          );
          assert.equal(followup.status, "completed");
          assert.equal(followup.result, "The background command finished cleanly.");
          assert.equal(followup.completionDelivery?.state, "claimed");
          let wake = yield* requests.take;
          while (
            wake.threadId !== parentThreadId ||
            wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
          ) {
            wake = yield* requests.take;
          }
          assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
        }),
    );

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

    it.effect.each(["woken", "cancelled"] as const)(
      "holds a follow-up open while the child's awaited background command runs (%s)",
      (ending) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:followup-command-parent-${ending}`);
          const projectId = ProjectId.make(`project:followup-command-${ending}`);
          const parentRunId = RunId.make(`run:followup-command-parent-${ending}`);
          const rootNodeId = NodeId.make(`node:followup-command-parent-${ending}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:followup-command-seed-${ending}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `followup-command-child-${ending}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;

          const followupMessageId = MessageId.make(`message:followup-command-send-${ending}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`command:followup-command-send-${ending}`),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId: followupMessageId,
            text: "Start the check in the background, wait on it, and reply when it ends.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const followupRun = (yield* orchestrator.getThreadProjection(
            child.childThreadId,
          )).runs.find((run) => run.userMessageId === followupMessageId)!;
          const followupTaskId = followupRun.delegatedTaskId!;
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);

          // The child awaits a background command, replies with an interim note and ends its turn.
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-command-turn-ended-${ending}`),
            events: [
              {
                id: EventId.make(`event:followup-command-awaited-${ending}`),
                type: "provider-thread.updated",
                threadId: child.childThreadId,
                runId: followupRun.id,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  ...parent.providerThreads[0]!,
                  id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
                  appThreadId: child.childThreadId,
                  pendingBackgroundTasks: [
                    { taskId: "sleep-90", kind: "command" as const, awaited: true as const },
                  ],
                },
              },
              {
                id: EventId.make(`event:followup-command-interim-${ending}`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: followupRun.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:followup-command-interim-${ending}`),
                  threadId: child.childThreadId,
                  runId: followupRun.id,
                  nodeId: null,
                  role: "assistant",
                  text: "INTERIM",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:followup-command-run-completed-${ending}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: followupRun.id,
                occurredAt: now,
                payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;

          const held = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          );
          assert.isNull(
            held?.result ?? null,
            "the follow-up closed with its interim reply while the awaited command still ran",
          );
          assert.equal(held?.status, "running");

          if (ending === "cancelled") {
            yield* orchestrator.cancelDelegatedTask({
              parentThreadId,
              taskId: followupTaskId,
              command: {
                type: "thread.stop",
                commandId: CommandId.make(`command:followup-command-cancel-${ending}`),
                threadId: child.childThreadId,
                stopDelegatedTasks: false,
              },
              stopDescendants: () => Effect.void,
            });
            yield* eventSink.write({
              commandId: reconcileCommandId(`followup-command-stopped-${ending}`),
              events: [
                {
                  id: EventId.make(`event:followup-command-stopped-${ending}`),
                  type: "provider-thread.updated",
                  threadId: child.childThreadId,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: now,
                  payload: {
                    ...parent.providerThreads[0]!,
                    id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
                    appThreadId: child.childThreadId,
                    pendingBackgroundTasks: [],
                  },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            const stopped = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((task) => task.id === followupTaskId);
            assert.equal(stopped?.cancelledRunId, followupRun.id);
            assert.equal(stopped?.status, "interrupted");
            return;
          }

          // The finished command wakes the child; that turn continues the same follow-up.
          const wakeMessageId = MessageId.make(`message:followup-command-wake-${ending}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make(`command:followup-command-wake-${ending}`),
            threadId: child.childThreadId,
            messageId: wakeMessageId,
            text: "Background activity updated",
            notification: {
              source: { kind: "command" },
              outcome: "completed",
              summary: 'Command "sleep 90" finished',
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const wakeRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
            (run) => run.userMessageId === wakeMessageId,
          )!;
          assert.equal(wakeRun.delegatedTaskId, followupTaskId);
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-command-wake-ended-${ending}`),
            events: [
              {
                id: EventId.make(`event:followup-command-settled-${ending}`),
                type: "provider-thread.updated",
                threadId: child.childThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  ...parent.providerThreads[0]!,
                  id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
                  appThreadId: child.childThreadId,
                  pendingBackgroundTasks: [],
                },
              },
              {
                id: EventId.make(`event:followup-command-final-${ending}`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: wakeRun.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:followup-command-final-${ending}`),
                  threadId: child.childThreadId,
                  runId: wakeRun.id,
                  nodeId: null,
                  role: "assistant",
                  text: "FINAL CHECK-OK",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:followup-command-wake-completed-${ending}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: wakeRun.id,
                occurredAt: now,
                payload: { ...wakeRun, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;

          const finished = yield* orchestrator.getThreadProjection(parentThreadId);
          const childTasks = finished.subagents.filter(
            (task) => task.childThreadId === child.childThreadId,
          );
          assert.deepEqual(
            childTasks.map((task) => task.id).toSorted(),
            [child.taskId, followupTaskId].toSorted(),
          );
          const followup = childTasks.find((task) => task.id === followupTaskId);
          assert.equal(followup?.status, "completed");
          assert.equal(followup?.result, "FINAL CHECK-OK");
        }),
    );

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

    it.effect("closes overlapping follow-ups whose wakes merge into one child run", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const name = "merged-wake-followups";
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

        const sendFollowup = (step: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:${name}-${step}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:${name}-${step}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text: "Delegate the check again.",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });
        const firstRun = yield* sendFollowup("first");
        const secondRun = yield* sendFollowup("second");
        assert.isDefined(firstRun.delegatedTaskId);
        assert.isDefined(secondRun.delegatedTaskId);
        assert.notEqual(firstRun.delegatedTaskId, secondRun.delegatedTaskId);

        // Both grandchildren finish together: the second wake steers into the run the first started.
        const wakeRunId = RunId.make(`run:${name}-wake`);
        const { delegatedTaskId: _owner, ...untagged } = secondRun;
        const wakeRun: OrchestrationV2Run = {
          ...untagged,
          id: wakeRunId,
          ordinal: secondRun.ordinal + 1,
          userMessageId: MessageId.make(`message:${name}-wake-first`),
          status: "completed",
          startedAt: now,
          completedAt: now,
        };
        const message = (step: string, role: "user" | "assistant", text: string) => ({
          id: MessageId.make(`message:${name}-${step}`),
          threadId: child.childThreadId,
          runId: wakeRunId,
          nodeId: null,
          role,
          text,
          attachments: [],
          streaming: false,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          createdAt: now,
          updatedAt: now,
        });
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-settled`),
          events: [
            ...[firstRun, secondRun].map((run) => ({
              id: EventId.make(`event:${name}-${run.id}-completed`),
              type: "run.updated" as const,
              threadId: child.childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
            })),
            {
              id: EventId.make(`event:${name}-wake-run`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: wakeRunId,
              occurredAt: now,
              payload: wakeRun,
            },
            ...[secondRun, firstRun].map((run, index) => ({
              id: EventId.make(`event:${name}-wake-${index}`),
              type: "message.updated" as const,
              threadId: child.childThreadId,
              runId: wakeRunId,
              occurredAt: now,
              payload: {
                ...message(
                  index === 0 ? "wake-first" : "wake-second",
                  "user",
                  "Delegated task finished",
                ),
                delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [] },
              },
            })),
            {
              id: EventId.make(`event:${name}-final`),
              type: "message.updated",
              threadId: child.childThreadId,
              runId: wakeRunId,
              occurredAt: now,
              payload: message("final", "assistant", "C-FINAL"),
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        for (const taskId of [firstRun.delegatedTaskId, secondRun.delegatedTaskId]) {
          const task = tasks.find((candidate) => candidate.id === taskId);
          assert.equal(task?.status, "completed", `follow-up ${taskId} stayed open`);
          assert.equal(task?.result, "C-FINAL");
        }
      }),
    );

    it.effect("waits for a run the follow-up's child queued on its own thread", () =>
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const followup = yield* startSelfQueuedFollowup("self-queued-followup");
        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        const waiting = yield* followup.readFollowup;
        assert.isNull(
          waiting.result,
          "the follow-up task settled on its handoff turn while the run its child queued was pending",
        );
        assert.notEqual(waiting.status, "completed");

        yield* followup.finishRun("final", followup.selfQueuedRun, "FINAL-D");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "FINAL-D");
        assert.equal(finished.completionDelivery?.state, "claimed");
        let wake = yield* requests.take;
        while (
          wake.threadId !== followup.parentThreadId ||
          wake.delegatedCompletion?.messageId === followup.firstWake.delegatedCompletion?.messageId
        ) {
          wake = yield* requests.take;
        }
        assert.equal(wake.delegatedCompletion?.parentRunId, followup.parentRunId);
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
    it.effect.each(outcomes)(
      "delivers a %s follow-up independently of the original task",
      (outcome) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:followup-${outcome}`);
          const projectId = ProjectId.make(`project:followup-${outcome}`);
          const parentRunId = RunId.make(`run:followup-${outcome}`);
          const rootNodeId = NodeId.make(`node:followup-${outcome}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:seed-${outcome}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `followup-child-${outcome}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;
          let firstWake = yield* requests.take;
          while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
          assert.equal(firstWake.delegatedCompletion?.parentRunId, parentRunId);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make(`command:followup-ack-${outcome}`),
            parentThreadId,
            taskId: child.taskId,
            observedByRunId: parentRunId,
          });
          if (outcome === "after-cancel") {
            // A follow-up is its own task, even after task_cancel reached the original.
            const settled = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((task) => task.id === child.taskId)!;
            // The follow-up starts in the same millisecond the cancel was recorded.
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-original-cancelled"),
              events: [
                {
                  id: EventId.make("event:followup-original-cancelled"),
                  type: "subagent.updated",
                  threadId: parentThreadId,
                  nodeId: settled.id,
                  occurredAt: now,
                  payload: { ...settled, cancelledRunId: child.childRunId },
                },
              ],
            });
          }
          const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )!;
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (run) => run.id === parentRunId,
          )!;
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-parent-finished-${outcome}`),
            events: [
              {
                id: EventId.make(`event:followup-parent-finished-${outcome}`),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...parentRun, status: "completed", completedAt: now },
              },
            ],
          });
          const messageId = MessageId.make(`message:followup-${outcome}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: outcome === "failed" ? "user" : "agent",
            creationSource: outcome === "failed" ? "web" : "mcp",
            commandId: CommandId.make(`command:followup-send-${outcome}`),
            threadId: child.childThreadId,
            // `t3 thread send` and unscoped MCP sessions carry no sender thread.
            ...(outcome === "completed" ? {} : { senderThreadId: parentThreadId }),
            messageId,
            text: "Check the same work again.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
          let run = childProjection.runs.find((row) => row.userMessageId === messageId)!;
          assert.isDefined(run.delegatedTaskId);
          const workingParent = yield* orchestrator.getShellSnapshot();
          const backgroundTask = workingParent.threads
            .find((thread) => thread.id === parentThreadId)
            ?.pendingBackgroundTasks?.find((task) => task.kind === "subagent");
          assert.equal(backgroundTask?.childThreadId, child.childThreadId);
          if (outcome === "overlapping") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:overlapping-followup"),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId: MessageId.make("message:overlapping-followup"),
              text: "Keep working on another follow-up.",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
          }
          if (outcome === "restarted") {
            const cut = { ...run, status: "cancelled" as const, startedAt: now, completedAt: now };
            yield* eventSink.writeWithEffects({
              commandId: reconcileCommandId("followup-restart-cut"),
              events: [
                {
                  id: EventId.make("event:followup-restart-cut"),
                  type: "run.updated",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: cut,
                },
              ],
              effects: [
                {
                  id: `effect:restart-continuation:${run.id}`,
                  commandId: reconcileCommandId("followup-restart-cut"),
                  threadId: child.childThreadId,
                  request: { type: "provider-runtime.continue", sourceRunId: run.id },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            assert.isNull(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === run.delegatedTaskId,
              )!.result,
            );
            const continuationMessageId = MessageId.make("message:followup-restart-continuation");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:followup-restart-continuation"),
              threadId: child.childThreadId,
              restartContinuationOfRunId: run.id,
              messageId: continuationMessageId,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const continuation = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((row) => row.userMessageId === continuationMessageId)!;
            assert.equal(continuation.delegatedTaskId, run.delegatedTaskId);
            run = continuation;
          }
          if (outcome === "stopped") {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              threadId: parentThreadId,
              commandId: CommandId.make(`command:followup-stop-${outcome}`),
            });
          }
          if (outcome === "cancelled") {
            // task_cancel reaches the follow-up after its turn ended, while background work runs.
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-waiting"),
              events: [
                {
                  id: EventId.make("event:followup-waiting"),
                  type: "run.updated",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "waiting", startedAt: now },
                },
              ],
            });
            yield* orchestrator.cancelDelegatedTask({
              parentThreadId,
              taskId: run.delegatedTaskId!,
              command: {
                type: "thread.stop",
                commandId: CommandId.make(`cancel-followup-${outcome}`),
                threadId: child.childThreadId,
                stopDelegatedTasks: false,
              },
              stopDescendants: () => Effect.void,
            });
          }
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-finish-${outcome}`),
            events: [
              {
                id: EventId.make(`event:followup-question-${outcome}`),
                type: "runtime-request.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: RuntimeRequestId.make(`request:followup-${outcome}`),
                  nodeId: run.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              {
                id: EventId.make(`event:followup-finish-${outcome}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  ...run,
                  status:
                    outcome === "stopped"
                      ? "interrupted"
                      : outcome === "restarted" ||
                          outcome === "overlapping" ||
                          outcome === "after-cancel" ||
                          outcome === "cancelled"
                        ? "completed"
                        : outcome,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          // Only an interrupted or cancelled follow-up ends its question, even after the original
          // was cancelled.
          const ended =
            outcome === "stopped" || outcome === "interrupted" || outcome === "cancelled";
          const { runtimeRequests } = yield* orchestrator.getThreadProjection(child.childThreadId);
          assert.equal(runtimeRequests[0]?.status, ended ? "resolved" : "pending");
          const finished = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            finished.subagents.find((task) => task.id === child.taskId),
            original,
          );
          const followup = finished.subagents.find((task) => task.id === run.delegatedTaskId)!;
          if (outcome === "overlapping") {
            const later = finished.subagents.find(
              (task) =>
                task.childThreadId === child.childThreadId &&
                task.id !== child.taskId &&
                task.id !== followup.id,
            )!;
            assert.equal(later.status, "pending");
            assert.isNull(later.result);
          }
          assert.equal(
            followup.status,
            outcome === "stopped" || outcome === "cancelled"
              ? "interrupted"
              : outcome === "restarted" || outcome === "overlapping" || outcome === "after-cancel"
                ? "completed"
                : outcome,
          );
          assert.equal(
            followup.completionDelivery?.state,
            outcome === "stopped" || outcome === "cancelled" ? "disposed" : "claimed",
          );
          assert.equal(followup.cancelledRunId, outcome === "cancelled" ? run.id : undefined);
          if (outcome !== "stopped" && outcome !== "cancelled") {
            let wake = yield* requests.take;
            while (
              wake.threadId !== parentThreadId ||
              wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
            ) {
              wake = yield* requests.take;
            }
            assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
            assert.notEqual(
              wake.delegatedCompletion?.messageId,
              firstWake.delegatedCompletion?.messageId,
            );
          }
          assert.equal(
            finished.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
            ).length,
            2,
          );
          yield* orchestrator.recoverDelegatedTasks;
          const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(recovered.contextTransfers.length, finished.contextTransfers.length);
          if (outcome === "completed") {
            const automaticMessageId = MessageId.make("message:followup-automatic-wake");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:followup-automatic-wake"),
              threadId: child.childThreadId,
              messageId: automaticMessageId,
              text: "A monitor reported new output.",
              attachments: [],
              notification: {
                source: { kind: "monitor" },
                outcome: "updated",
                summary: "Monitor updated",
              },
              dispatchMode: { type: "queue_after_active" },
            });
            const automatic = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((run) => run.userMessageId === automaticMessageId)!;
            assert.isUndefined(automatic.delegatedTaskId);
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-automatic-finished"),
              events: [
                {
                  id: EventId.make("event:followup-automatic-finished"),
                  type: "run.updated",
                  threadId: child.childThreadId,
                  runId: automatic.id,
                  occurredAt: now,
                  payload: { ...automatic, status: "completed", startedAt: now, completedAt: now },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            const afterAutomatic = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.deepEqual(afterAutomatic.subagents, recovered.subagents);
            assert.equal(afterAutomatic.contextTransfers.length, recovered.contextTransfers.length);
            const control = yield* seedRestartCancelledChild({
              parentThreadId,
              projectId,
              parentRunId,
              rootNodeId,
              name: "followup-control-child",
              completionWake: "always",
              continuationPending: false,
              runStatus: "completed",
              now,
            });
            yield* orchestrator.recoverDelegatedTasks;
            const afterControl = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.equal(
              afterControl.subagents.find((task) => task.id === control.taskId)?.completionDelivery
                ?.state,
              "claimed",
            );
            assert.equal(
              afterControl.contextTransfers.filter(
                (transfer) =>
                  transfer.type === "subagent_result" &&
                  transfer.sourceThreadId === control.childThreadId,
              ).length,
              1,
            );
          }
        }),
    );

    it.effect("tracks a child's usage-limit auto-resume as a follow-up", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:limit-resume-parent");
        const projectId = ProjectId.make("project:limit-resume");
        const parentRunId = RunId.make("run:limit-resume-parent");
        const rootNodeId = NodeId.make("node:limit-resume-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:limit-resume-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "limit-resume-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
        yield* eventSink.write({
          commandId: reconcileCommandId("limit-resume-child-limited"),
          events: [
            {
              id: EventId.make("event:limit-resume-child-failed"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "failed", completedAt: now },
            },
            {
              id: EventId.make("event:limit-resume-child-error"),
              type: "turn-item.updated",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:limit-resume-child-error"),
                type: "error",
                threadId: child.childThreadId,
                runId: childRun.id,
                nodeId: childRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Plan limit reached.",
                  code: "usageLimitExceeded",
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const childShell = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
          snapshot.threads.find((thread) => thread.id === child.childThreadId),
        );
        const arm = limitRecoveryCommand((yield* childShell)!, true, DateTime.toEpochMillis(now));
        assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId: arm.threadId,
          limitRecovery: arm.limitRecovery,
        });
        yield* TestClock.adjust("1 minute");
        const resume = limitRecoveryCommand(
          (yield* childShell)!,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert(resume?.type === "message.dispatch");
        yield* orchestrator.dispatch(resume);

        const resumed = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === resume.messageId,
        );
        assert.isDefined(resumed?.delegatedTaskId);
        const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === resumed?.delegatedTaskId,
        );
        assert.equal(followup?.childThreadId, child.childThreadId);
        assert.isNull(followup?.result);
      }),
    );
  },
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect.each([
    { name: "releases", key: "", pendingBackgroundTasks: [], released: true },
    {
      name: "keeps while an unawaited background command runs",
      key: "-background",
      pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" as const }],
      released: false,
    },
    // regression: #52344
    {
      name: "keeps while its process runs a resumed native subagent",
      key: "-native-subagent",
      pendingBackgroundTasks: [],
      runsNativeSubagent: true,
      released: false,
    },
  ])(
    "queues a child result without creating a provider history handoff and $name its process",
    ({ key, pendingBackgroundTasks, runsNativeSubagent = false, released }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread:result-message${key}-parent`);
        const projectId = ProjectId.make(`project:result-message${key}`);
        const runId = RunId.make(`run:result-message${key}-parent`);
        const rootNodeId = NodeId.make(`node:result-message${key}-parent`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make(`node:result-message${key}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `result-message${key}-child`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const parent = yield* orchestrator.getThreadProjection(threadId);
        const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:result-message${key}-child`,
        );
        const providerSessionId = ProviderSessionId.make(
          `provider-session:result-message${key}-child`,
        );
        if (runsNativeSubagent) sessionsRunningNativeSubagents.add(providerSessionId);
        yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).open({
          threadId: child.childThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        });
        yield* eventSink.write({
          commandId: CommandId.make(`command:result-message${key}-child-provider`),
          events: [
            {
              id: EventId.make(`event:result-message${key}-child-provider`),
              type: "provider-thread.updated",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                ...parent.providerThreads[0]!,
                id: providerThreadId,
                appThreadId: child.childThreadId,
                pendingBackgroundTasks,
              },
            },
            {
              id: EventId.make(`event:result-message${key}-child-run`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: child.childRunId,
              occurredAt: now,
              payload: { ...childProjection.runs[0]!, providerThreadId },
            },
          ],
        });

        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        const task = recovered.subagents.find((candidate) => candidate.id === child.taskId)!;
        assert.equal(task.status, "completed");
        assert.isNotNull(task.result);
        assert.isEmpty(recovered.contextHandoffs);
        assert.equal(recovered.contextTransfers.length, 1);
        // A one-process-per-thread child releases its process once its result is recorded,
        // unless background work it did not await would die with it.
        assert.equal(
          (yield* orchestrator.getThreadProjection(child.childThreadId)).providerSessions.length,
          released ? 0 : 1,
        );

        const delivery = recovered.runs.find((candidate) => candidate.id === runId)!
          .delegatedCompletion!.delivery!;
        const messageId = delivery.messageId;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:result-message${key}-delivery`),
          threadId,
          messageId,
          text: "Delegated task finished.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery.generation,
            taskIds: [child.taskId],
          },
        });
        const queued = yield* orchestrator.getThreadProjection(threadId);
        assert.include(
          queued.messages.find((message) => message.id === messageId)?.text ?? "",
          task.result!,
        );
      }),
  );

  it.effect("holds a restart-cancelled child for its continuation's result", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-parent");
      const projectId = ProjectId.make("project:restart-parent");
      const runId = RunId.make("run:restart-parent");
      const rootNodeId = NodeId.make("node:restart-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = (
        name: string,
        continuationPending: boolean,
        runStatus?: "cancelled" | "completed",
      ) =>
        seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name,
          completionWake: "always",
          continuationPending,
          ...(runStatus === undefined ? {} : { runStatus }),
          now,
        });
      const resumed = yield* child("restart-resumed-child", true);
      const stopped = yield* child("restart-stopped-child", false);
      const backgrounded = yield* child("restart-backgrounded-child", true, "completed");
      const recut = yield* child("restart-recut-child", false);
      const recutContinuationId = RunId.make("run:restart-recut-child:2");
      const recutCommandId = CommandId.make("command:restart-recut-child:reconcile");
      const recutRun = runEvent({
        threadId: recut.childThreadId,
        runId: recutContinuationId,
        ordinal: 2,
        status: "cancelled",
        now,
      });
      yield* eventSink.writeWithEffects({
        commandId: recutCommandId,
        events: [
          {
            ...recutRun,
            payload: {
              ...recutRun.payload,
              startedAt: null,
              restartContinuationOfRunId: recut.childRunId,
            },
          },
        ],
        effects: [
          {
            id: `effect:restart-continuation:${recutContinuationId}`,
            commandId: recutCommandId,
            threadId: recut.childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: recutContinuationId },
          },
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = (id: NodeId) => recovered.subagents.find((row) => row.id === id);
      assert.equal(task(stopped.taskId)?.status, "cancelled");
      assert.equal(task(stopped.taskId)?.completionDelivery?.state, "claimed");
      assert.equal(task(resumed.taskId)?.status, "running");
      assert.isNull(task(resumed.taskId)?.result ?? null);
      assert.equal(task(backgrounded.taskId)?.status, "running");
      assert.isNull(task(backgrounded.taskId)?.result ?? null);
      assert.equal(task(recut.taskId)?.status, "running");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(recut.childThreadId));
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(resumed.childThreadId));
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
      yield* orchestrator.recoverDelegatedTask(recut.childThreadId, {
        sourceRunId: recut.childRunId,
      });
      const replayed = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(replayed.subagents.find((row) => row.id === recut.taskId)?.status, "running");
      yield* eventSink.write({
        commandId: CommandId.make("command:restart-stopped-child:resumed"),
        events: [
          runEvent({
            threadId: stopped.childThreadId,
            runId: RunId.make("run:restart-stopped-child:2"),
            ordinal: 2,
            status: "running",
            now,
          }),
        ],
      });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
      assert.isFalse(
        recovered.contextTransfers.some(
          (transfer) => transfer.sourceThreadId === resumed.childThreadId,
        ),
      );

      const afterSequence = yield* eventSink.latestSequence();
      const continuationRunId = RunId.make("run:restart-resumed-child:2");
      yield* eventSink.write({
        commandId: CommandId.make("command:restart-resumed-child:completed"),
        events: [
          {
            id: EventId.make("event:restart-resumed-child:result"),
            type: "message.updated",
            threadId: resumed.childThreadId,
            runId: continuationRunId,
            occurredAt: now,
            payload: {
              id: MessageId.make("message:restart-resumed-child:result"),
              threadId: resumed.childThreadId,
              runId: continuationRunId,
              nodeId: null,
              role: "assistant",
              text: "Finished after the restart.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
            },
          },
          runEvent({
            threadId: resumed.childThreadId,
            runId: continuationRunId,
            ordinal: 2,
            status: "completed",
            now,
          }),
        ],
      });
      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === resumed.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const finished = yield* orchestrator.getThreadProjection(threadId);
      const finishedTask = finished.subagents.find((row) => row.id === resumed.taskId);
      assert.equal(finishedTask?.status, "completed");
      assert.equal(finishedTask?.result, "Finished after the restart.");
    }),
  );

  it.effect("settles a restart-cancelled child whose continuation declines to start", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-declined-parent");
      const projectId = ProjectId.make("project:restart-declined-parent");
      const runId = RunId.make("run:restart-declined-parent");
      const rootNodeId = NodeId.make("node:restart-declined-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-declined-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-declined-child",
        completionWake: "always",
        continuationPending: true,
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: child.childRunId,
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.equal(task?.completionDelivery?.state, "claimed");

      // The parent's Stop committed, but the restart cut the effect that stops its children.
      const stoppedChild = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-parent-stopped-child",
        completionWake: "always",
        continuationPending: true,
        now,
      });
      yield* (yield* EventSink.EventSinkV2).write({
        commandId: CommandId.make("command:restart-declined-parent:stop"),
        events: [
          {
            id: EventId.make("event:restart-declined-parent:interrupt-request"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:restart-declined-parent:interrupt-request"),
              type: "run_interrupt_request",
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 90,
              status: "completed",
              title: "Interrupt requested",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: "Stopped by user",
            },
          },
        ],
      });
      yield* continueRestartedRun({
        threadId: stoppedChild.childThreadId,
        sourceRunId: stoppedChild.childRunId,
      }).pipe(Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })));
      const afterStop = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterStop.subagents.find((row) => row.id === stoppedChild.taskId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(stoppedChild.childThreadId)).runs.map(
          (run) => run.id,
        ),
        [stoppedChild.childRunId],
      );
    }),
  );

  // Running does not prove prompt consumption in Claude; re-offer cut deliveries even when resuming the turn.
  it.effect("re-offers a cut delivery even when a continuation resumes its turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seed = (name: string, continuationPending: boolean) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:${name}`);
          const runId = RunId.make(`run:${name}`);
          const taskId = NodeId.make(`node:${name}-task`);
          const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
          const deliveryRunId = RunId.make(`run:${name}:delivery`);
          yield* seedParentWithTerminalTask({
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            runId,
            rootNodeId: NodeId.make(`node:${name}-root`),
            taskId,
            deliveryState: "claimed",
            completionWake: "always",
            deliveryTaskIds: [taskId],
            now,
          });
          yield* eventSink.writeWithEffects({
            commandId: reconcileCommandId(name),
            events: [
              {
                id: EventId.make(`event:${name}:delivery-message`),
                type: "message.updated",
                threadId,
                runId: deliveryRunId,
                occurredAt: now,
                payload: {
                  id: messageId,
                  threadId,
                  runId: deliveryRunId,
                  nodeId: null,
                  role: "user",
                  text: `Delegated task ${taskId} reached a terminal state.`,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                  delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
                },
              },
              runEvent({
                threadId,
                runId: deliveryRunId,
                ordinal: 2,
                status: "cancelled",
                now,
                providerThreadId: parentProviderThreadId(threadId),
                userMessageId: messageId,
              }),
            ],
            effects: continuationPending
              ? [
                  {
                    id: `effect:restart-continuation:${deliveryRunId}`,
                    commandId: reconcileCommandId(name),
                    threadId,
                    request: { type: "provider-runtime.continue", sourceRunId: deliveryRunId },
                  },
                ]
              : [],
          });
          return { threadId, runId, taskId };
        });
      const cut = yield* seed("delivery-cut", false);
      const resumed = yield* seed("delivery-resumed", true);

      yield* orchestrator.recoverDelegatedTasks;

      for (const seeded of [cut, resumed]) {
        const projection = yield* orchestrator.getThreadProjection(seeded.threadId);
        assert.deepEqual(
          projection.subagents.find((row) => row.id === seeded.taskId)?.completionDelivery?.state,
          "claimed",
        );
        const delivery = projection.runs.find((row) => row.id === seeded.runId)?.delegatedCompletion
          ?.delivery;
        assert.equal(delivery?.generation, 2);
        assert.deepEqual(delivery?.taskIds, [seeded.taskId]);
      }
    }),
  );

  it.effect("settles a child whose provider failure holds its queued wakes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:failed-hold-parent");
      const projectId = ProjectId.make("project:failed-hold-parent");
      const runId = RunId.make("run:failed-hold-parent");
      const rootNodeId = NodeId.make("node:failed-hold-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:failed-hold-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "failed-hold-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const activeRun = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:2"),
        ordinal: 2,
        status: "running",
        now,
      });
      const queued = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:3"),
        ordinal: 3,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:resumed"),
        events: [
          activeRun,
          { ...queued, payload: { ...queued.payload, startedAt: null, completedAt: null } },
        ],
      });
      const afterSequence = yield* eventSink.latestSequence();
      const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:failed"),
        events: [
          {
            id: EventId.make("event:failed-hold-child:error"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: errorItemId,
              type: "error",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Provider failed.",
                code: "provider_failed",
                retryable: null,
              },
            },
          },
          {
            ...activeRun,
            id: EventId.make("event:failed-hold-child:failed"),
            payload: { ...activeRun.payload, status: "failed", completedAt: now },
          },
        ],
      });

      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" && stored.event.payload.id === child.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const recovered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(recovered.subagents.find((row) => row.id === child.taskId)?.status, "failed");
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["failed", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect.each([true])(
    "wakes the parent for a settled_only result with a running continuation: %s",
    (runningContinuation) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const suffix = runningContinuation ? "running" : "idle";
        const threadId = ThreadId.make(`thread:settled-only-restart-${suffix}`);
        const projectId = ProjectId.make(`project:settled-only-restart-${suffix}`);
        const runId = RunId.make(`run:settled-only-restart-${suffix}`);
        const rootNodeId = NodeId.make(`node:settled-only-restart-root-${suffix}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make(`node:settled-only-restart-settled-${suffix}`),
          deliveryState: "delivered",
          now,
        });
        yield* eventSink.write({
          commandId: reconcileCommandId(`settled-only-restart-${suffix}`),
          events: [
            runEvent({
              threadId,
              runId,
              ordinal: 1,
              status: "cancelled",
              now,
              providerThreadId: parentProviderThreadId(threadId),
              userMessageId: MessageId.make(`message:seed-user:${threadId}`),
              delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null },
            }),
            ...(runningContinuation
              ? [
                  runEvent({
                    threadId,
                    runId: RunId.make(`run:settled-only-restart:continuation-${suffix}`),
                    ordinal: 2,
                    status: "running",
                    now,
                    providerThreadId: parentProviderThreadId(threadId),
                  }),
                ]
              : []),
          ],
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `settled-only-restart-child-${suffix}`,
          completionWake: "settled_only",
          continuationPending: false,
          now,
        });

        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:settled-only-late-read-${suffix}`),
          parentThreadId: threadId,
          taskId: child.taskId,
          observedByRunId: null,
        });
        yield* orchestrator.recoverDelegatedTasks;

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          projection.subagents.find((row) => row.id === child.taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.deepEqual(
          projection.runs.find((row) => row.id === runId)?.delegatedCompletion?.delivery?.taskIds,
          [child.taskId],
        );
      }),
  );

  it.effect.each(["a background command", "a nested subagent"] as const)(
    "finalizes a child whose run ended before %s settled",
    (blocker) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const key = blocker === "a background command" ? "command" : "nested";
        const threadId = ThreadId.make(`late-settle-parent-${key}`);
        const runId = RunId.make(`late-settle-parent-run-${key}`);
        const rootNodeId = NodeId.make(`late-settle-parent-root-${key}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`late-settle-project-${key}`),
          runId,
          rootNodeId,
          taskId: NodeId.make(`late-settle-seed-task-${key}`),
          deliveryState: "acknowledged",
          now,
        });
        const delegate = (name: string) =>
          delegateChild({
            threadId,
            projectId: ProjectId.make(`late-settle-project-${key}`),
            runId,
            rootNodeId,
            name: `late-settle-${key}-${name}`,
            now,
          });
        const settled = (taskId: NodeId, afterSequence: number) =>
          sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const blocked = yield* delegate("blocked");
        const barrier = yield* delegate("barrier");
        const providerThread = {
          id: ProviderThreadId.make(`provider-thread:late-settle-child-${key}`),
          driver,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: blocked.childThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const nested = {
          id: NodeId.make(`late-settle-nested-${key}`),
          threadId: blocked.childThreadId,
          runId: blocked.run.id,
          parentNodeId: NodeId.make(`late-settle-child-root-${key}`),
          origin: "provider_native" as const,
          createdBy: "agent" as const,
          driver,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Nested work",
          title: null,
          model: null,
          status: "running" as const,
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        };
        const blockerEvent = (open: boolean) =>
          blocker === "a background command"
            ? {
                id: EventId.make(`event:late-settle-roster-${key}-${open}`),
                type: "provider-thread.updated" as const,
                threadId: blocked.childThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: [
                    ...(open
                      ? [{ taskId: "sleep-900", kind: "command" as const, awaited: true as const }]
                      : []),
                    { taskId: "log-watcher", kind: "monitor" as const },
                  ],
                },
              }
            : {
                id: EventId.make(`event:late-settle-nested-${key}-${open}`),
                type: "subagent.updated" as const,
                threadId: blocked.childThreadId,
                runId: blocked.run.id,
                nodeId: nested.id,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: open
                  ? nested
                  : { ...nested, status: "completed" as const, result: "done", completedAt: now },
              };
        const ended = (child: typeof blocked) => ({
          ...runEvent({
            threadId: child.childThreadId,
            runId: child.run.id,
            ordinal: child.run.ordinal,
            status: "completed",
            now,
          }),
          payload: { ...child.run, status: "completed" as const, startedAt: now, completedAt: now },
        });

        const beforeEnd = yield* sink.latestSequence();
        yield* sink.write({ events: [blockerEvent(true)] });
        yield* sink.write({ events: [ended(blocked)] });
        yield* sink.write({ events: [ended(barrier)] });
        // Run updates are handled in order, so the barrier settling means the blocked child's
        // run end was handled too, while its work still ran.
        yield* settled(barrier.task.id, beforeEnd);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === blocked.task.id,
          )?.status,
          "running",
        );

        const beforeSettle = yield* sink.latestSequence();
        yield* sink.write({ events: [blockerEvent(false)] });
        yield* settled(blocked.task.id, beforeSettle);
        const finished = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === blocked.task.id,
        );
        assert.equal(finished?.status, "completed");
        assert.notEqual(finished?.completionDelivery?.state, "disposed");
      }),
  );
});
