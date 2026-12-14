import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [
    {
      slug: modelSelection.model,
      name: modelSelection.model,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

// Cancellation races with turn completion and checkpoint capture; "recorded" restarts before the Stop outbox runs.
const cancelBackgroundOnlyTask = (
  background: "subagent" | "command",
  {
    cancelAt = "settled",
    remote = false,
  }: {
    readonly remote?: boolean;
    readonly cancelAt?:
      | "settled"
      | "checkpoint"
      | "turn"
      | "recorded"
      | "monitor"
      | "refused"
      | "delegate";
  } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`task-cancel-background-${background}`);
      const turns: Array<{
        readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
        readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
      }> = [];
      const interrupted: Array<ReadonlyArray<string> | undefined> = [];
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: ClaudeProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  turns.push({ turn, events });
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: null,
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: ({ providerThread }) =>
                Effect.sync(() => {
                  interrupted.push(providerThread.pendingBackgroundTasks?.map((t) => t.taskId));
                }),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };
      const layerAdapters = ProviderAdapterRegistry.layerSingle(adapter);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-cancel-" });
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      // Migrate the file first, as an existing install's database already is.
      yield* Effect.provide(Effect.void, databaseLayer);
      // Each build is a server on the same database; the second runs startup recovery.
      const makeLayerTest = (restarted: boolean) => {
        const layerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-task-cancel-native-",
        }).pipe(Layer.provide(NodeServices.layer));
        const layerSettings = ServerSettings.layerTest();
        const environmentId = EnvironmentId.make("environment:task-cancel");
        const layerEnvironment = Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.succeed(descriptorOf(environmentId, "Task Cancel")),
          }),
        );
        const layerSecrets = ServerSecretStore.layer.pipe(
          Layer.provide(layerConfig),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerProjectionStore = ProjectionStore.layer.pipe(
          Layer.provide(databaseLayer),
          Layer.provide(NodeCrypto.layer),
        );
        const layerCommandReceipts = CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer));
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "task-cancel-native-subagent" },
          layerAdapters,
          restarted
            ? { databaseLayer, recoverOnStartup: true }
            : { databaseLayer, runEffectWorker: false },
        );
        const layerBaseThreads = ThreadManagementService.layer.pipe(
          Layer.provide(layerOrchestrator),
          Layer.provide(layerSettings),
          Layer.provide(layerCommandReceipts),
        );
        const layerThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (service) =>
            cancelAt === "refused"
              ? ThreadManagementService.ThreadManagementService.of({
                  ...service,
                  stopDelegatedTasks: () =>
                    Effect.fail(
                      new Orchestrator.OrchestratorDispatchError({
                        commandId: CommandId.make("refused-descendant-stop"),
                        commandType: "thread.stop",
                        cause: "descendant refused stop",
                      }),
                    ),
                })
              : service,
          ),
        ).pipe(Layer.provide(layerBaseThreads));
        const layerOrchestration = Layer.mergeAll(
          databaseLayer,
          layerProjectionStore,
          layerCommandReceipts,
          layerOrchestrator,
          layerThreads,
        );
        const layerPeers = PeerMcpClient.layer.pipe(
          Layer.provideMerge(PeerLinks.layer),
          Layer.provide(layerSettings),
          Layer.provide(databaseLayer),
          Layer.provide(layerSecrets),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(layerEnvironment),
          Layer.provide(layerConfig),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
          Layer.provideMerge(layerOrchestration),
          Layer.provideMerge(layerPeers),
          Layer.provideMerge(layerSecrets),
          Layer.provideMerge(layerEnvironment),
          Layer.provideMerge(layerSettings),
          Layer.provideMerge(layerConfig),
          Layer.provideMerge(FetchHttpClient.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        return OrchestratorMcpService.layer.pipe(
          Layer.provide(layerAdapters),
          Layer.provide(ProviderRegistryMock.layer([provider])),
          Layer.provideMerge(layerSupport),
          Layer.fresh,
        );
      };

      const stopped = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const eventSink = yield* EventSink.EventSinkV2;
        const parentThreadId = ThreadId.make("thread:task-cancel-parent");
        // Read the cursor before forking: provider events offered right after a watch can
        // commit before a live-tail subscriber has read its starting sequence.
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          eventSink.latestSequence().pipe(
            Effect.flatMap((afterSequence) =>
              eventSink.stream({ afterSequence }).pipe(
                Stream.map((stored) => stored.event),
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              ),
            ),
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        if (cancelAt === "turn") {
          const pendingTask = (yield* orchestrator.getThreadProjection(parentThreadId))
            .subagents[0]!;
          const { runs } = yield* orchestrator.getThreadProjection(pendingTask.childThreadId!);
          const now = yield* DateTime.now;
          const current = runs[0]!;
          const previous = {
            ...current,
            id: RunId.make("run:before-continuation"),
            ordinal: 1,
            status: "completed" as const,
            startedAt: now,
            completedAt: now,
          };
          const at = { threadId: current.threadId, occurredAt: now };
          yield* eventSink.write({
            commandId: CommandId.make("command:runtime-reconcile:continuation"),
            events: [
              {
                ...at,
                runId: current.id,
                id: EventId.make("event:continuation"),
                type: "run.updated",
                payload: { ...current, ordinal: 2, restartContinuationOfRunId: previous.id },
              },
              {
                ...at,
                runId: previous.id,
                id: EventId.make("event:previous"),
                type: "run.updated",
                payload: previous,
              },
            ],
          });
        }
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const child = turns.find((entry) => entry.turn.threadId === task.childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(task.childThreadId!))
          .providerTurns[0]!;

        const now = yield* DateTime.now;
        const subagentId = NodeId.make("node:native-subagent");
        const native = {
          threadId: task.childThreadId!,
          runId: child.turn.runId,
          origin: "provider_native",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: childTurn.providerThreadId,
          childThreadId: null,
          prompt: "Check the tests",
          title: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        } as const;
        const waiting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "completed",
        );
        const nativeSubagentEvents = [
          {
            type: "node.updated",
            driver,
            node: {
              id: subagentId,
              threadId: native.threadId,
              runId: native.runId,
              parentNodeId: child.turn.rootNodeId,
              rootNodeId: child.turn.rootNodeId,
              kind: "subagent",
              status: "running",
              countsForRun: false,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            type: "subagent.updated",
            driver,
            subagent: {
              ...native,
              id: subagentId,
              parentNodeId: child.turn.rootNodeId,
              createdBy: "agent",
              nativeTaskRef: null,
              model: null,
            },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...native,
              id: TurnItemId.make("turn-item:native-subagent"),
              nodeId: subagentId,
              providerTurnId: childTurn.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "subagent",
              subagentId,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
        const shellEvents = [
          {
            type: "provider_thread.updated",
            driver,
            providerThread: {
              ...child.turn.providerThread,
              status: "active",
              pendingBackgroundTasks: [
                { taskId: "bg-sleep", description: "sleep 300", kind: "command", awaited: true },
              ],
              updatedAt: now,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
        const started = yield* watch((event) =>
          background === "subagent"
            ? event.type === "subagent.updated" && event.payload.id === subagentId
            : event.type === "provider-thread.updated" &&
              event.threadId === task.childThreadId &&
              (event.payload.pendingBackgroundTasks?.length ?? 0) > 0,
        );
        // An async question the child asked during its turn, and one no run of this task owns.
        const question = (id: string, nodeId: NodeId) =>
          ({
            type: "runtime_request.updated",
            driver,
            runtimeRequest: {
              id: RuntimeRequestId.make(id),
              nodeId,
              providerTurnId: childTurn.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          }) satisfies ProviderAdapter.ProviderAdapterV2Event;
        for (const event of [
          question("request:owned", child.turn.rootNodeId),
          question("request:unrelated", NodeId.make("node:unrelated")),
          ...(background === "subagent" ? nativeSubagentEvents : shellEvents),
        ]) {
          yield* Queue.offer(child.events, event);
        }
        yield* Fiber.join(started);
        if (remote) {
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("remote-descendant"),
            parentThreadId: task.childThreadId!,
            parentRunId: child.turn.runId,
            parentNodeId: child.turn.rootNodeId,
            task: "Work in a linked environment",
            driver,
            modelSelection,
            remoteChild: {
              environmentId: EnvironmentId.make("environment:remote-descendant"),
              threadId: ThreadId.make("thread:remote-descendant"),
              label: "Remote",
            },
          });
        }
        const turnEndEvents = [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
        const endTurn = Effect.gen(function* () {
          for (const event of turnEndEvents) yield* Queue.offer(child.events, event);
          yield* Fiber.join(waiting);
        });
        if (cancelAt !== "turn") yield* endTurn;
        const turnSettled =
          cancelAt !== "checkpoint" && cancelAt !== "turn" && cancelAt !== "recorded";
        if (turnSettled) yield* worker.drain();
        if (cancelAt === "monitor") {
          // A monitor notification then ran and completed while the shell kept running.
          const { runs, messages } = yield* orchestrator.getThreadProjection(task.childThreadId!);
          const run = { ...runs[0]!, id: RunId.make("run:monitor"), ordinal: 2 };
          const source = { kind: "monitor" } as const;
          const notification = { source, outcome: "updated", summary: "Ran" } as const;
          const user = { ...messages[0]!, id: MessageId.make("message:monitor"), runId: run.id };
          const message = { ...user, notification };
          const at = { threadId: run.threadId, runId: run.id, occurredAt: now };
          yield* (yield* EventSink.EventSinkV2).write({
            commandId: CommandId.make("command:runtime-reconcile:monitor"),
            events: [
              { ...at, id: EventId.make("event:m1"), type: "message.updated", payload: message },
              { ...at, id: EventId.make("event:m2"), type: "run.updated", payload: run },
            ],
          });
        }

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel"),
          requestNamespace: "provider-session:task-cancel",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        if (cancelAt === "delegate") {
          // The child's run settled while its native subagent still runs, and that subagent delegates.
          const childScope: McpInvocationScope = {
            ...scope,
            thread: { ...scope.thread!, threadId: task.childThreadId! },
          };
          const delegated = yield* service.delegateTask(childScope, { task: "Reply OK." });
          assert.equal(delegated.status, "starting");
          return undefined;
        }
        const before = yield* service.taskStatus(scope, task.id);
        assert.equal(before.status, "running");
        // The child's run completes when its turn ends, before its checkpoint capture runs.
        assert.equal(before.workState, cancelAt === "turn" ? "working" : "waiting_for_children");

        const parentTask = Effect.map(orchestrator.getThreadProjection(parentThreadId), (parent) =>
          parent.subagents.find((entry) => entry.id === task.id),
        );
        if (cancelAt === "recorded") {
          const commandId = CommandId.make("stop-recorded");
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId,
              threadId: task.childThreadId!,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
          const committed = yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect);
          assert.isTrue(
            committed.some(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.cancelledRunId !== undefined,
            ),
          );
          assert.isTrue(
            committed.some(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "run_interrupt_request",
            ),
          );
          // The child's turn already ended, so the cancel settles its finished run in this commit.
          assert.equal((yield* parentTask)?.status, "interrupted");
          return { scope, taskId: task.id, settled: undefined };
        }
        if (cancelAt === "refused") {
          yield* Effect.flip(
            service.cancelTask(scope, { taskId: task.id, clientRequestId: "refused-cancel" }),
          );
          const after = yield* parentTask;
          assert.equal(after?.status, "running");
          assert.equal(after?.result, null);
          assert.isUndefined(after?.cancelledRunId);
          return undefined;
        }
        // Settling the task ends the async question it left, after its own row.
        const settled = yield* watch(
          (event) =>
            event.type === "runtime-request.updated" &&
            event.payload.id === "request:owned" &&
            event.payload.status === "resolved",
        );
        const cancelled = yield* service.cancelTask(scope, {
          taskId: task.id,
          clientRequestId: "cancel-task",
        });
        assert.equal(cancelled.status, "cancel_requested");
        assert.equal((yield* parentTask)?.cancelledRunId, child.turn.runId);
        // The turn completes normally after Stop, before its interrupt reaches the provider.
        if (cancelAt === "turn") yield* endTurn;
        yield* worker.drain();
        const owned = Effect.map(orchestrator.getThreadProjection(task.childThreadId!), (child) =>
          child.runtimeRequests.find((request) => request.id === "request:owned"),
        );
        // task_cancel settles a finished turn itself; a running one settles when it ends.
        if ((yield* owned)?.status !== "resolved") yield* Fiber.join(settled);

        const childAfter = yield* orchestrator.getThreadProjection(task.childThreadId!);
        const nativeStatus = background === "subagent" ? "interrupted" : undefined;
        assert.equal(
          childAfter.subagents.find((entry) => entry.id === subagentId)?.status,
          nativeStatus,
        );
        assert.equal(
          childAfter.nodes.find((entry) => entry.id === subagentId)?.status,
          nativeStatus,
        );
        assert.equal(
          childAfter.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === subagentId,
          )?.status,
          nativeStatus,
        );
        if (remote) {
          const descendant = childAfter.subagents.find((entry) => entry.remoteChild !== undefined);
          assert.equal(descendant?.status, "interrupted");
          assert.notEqual(descendant?.remoteChild?.stoppedThere, true);
        }
        // Stop reached the provider turn that owns the shell.
        if (background === "command") assert.deepEqual(interrupted, [["bg-sleep"]]);
        assert.equal(childAfter.runs.length, cancelAt === "monitor" || cancelAt === "turn" ? 2 : 1);
        // A Stop accepted before the run's checkpoint settled it ends that run as interrupted.
        assert.equal(
          childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
          cancelAt === "checkpoint" || cancelAt === "turn" ? "interrupted" : "completed",
        );
        assert.deepEqual(
          childAfter.runtimeRequests.map((request) => [request.id, request.status]),
          [
            ["request:owned", "resolved"],
            ["request:unrelated", "pending"],
          ],
        );

        const after = yield* service.taskStatus(scope, task.id);
        assert.equal(after.status, "interrupted");
        assert.equal(after.workState, "result_available");
        const settledTask = yield* parentTask;
        assert.equal(settledTask?.status, "interrupted");
        assert.notEqual(settledTask?.completedAt, null);
        assert.equal(settledTask?.cancelledRunId, child.turn.runId);

        return { scope, taskId: task.id, settled: settledTask };
      }).pipe(Effect.provide(makeLayerTest(false)));
      if (stopped === undefined) return;

      // A server restarted on the same database runs startup recovery and keeps the outcome.
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        yield* orchestrator.recoverDelegatedTasks;
        const task = (yield* orchestrator.getThreadProjection(
          stopped.scope.thread!.threadId,
        )).subagents.find((entry) => entry.id === stopped.taskId);
        const status = yield* service.taskStatus(stopped.scope, stopped.taskId);
        assert.equal(status.status, "interrupted");
        assert.equal(status.summary, task?.result);
        assert.equal(task?.status, "interrupted");
        assert.notEqual(task?.completedAt, null);
        if (stopped.settled !== undefined) assert.deepEqual(task, stopped.settled);
      }).pipe(Effect.provide(makeLayerTest(true)));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("task_cancel ends a delegated child's background native subagent", () =>
  cancelBackgroundOnlyTask("subagent"),
);

it.effect("task_cancel ends a delegated child's background shell command", () =>
  cancelBackgroundOnlyTask("command"),
);

it.effect("task_cancel ends background work while the child's run captures its checkpoint", () =>
  cancelBackgroundOnlyTask("command", { cancelAt: "checkpoint" }),
);

it.effect("cancellation and Stop commit together and recover before the outbox ran", () =>
  cancelBackgroundOnlyTask("subagent", { cancelAt: "recorded" }),
);

it.effect("task_cancel stops a remote descendant without reacquiring its parent lock", () =>
  cancelBackgroundOnlyTask("command", { remote: true }),
);

it.effect("a native background subagent delegates after its parent's run completes", () =>
  cancelBackgroundOnlyTask("subagent", { cancelAt: "delegate" }),
);
