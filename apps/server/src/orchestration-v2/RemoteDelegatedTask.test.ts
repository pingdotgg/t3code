import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DelegatedFrom } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { remoteQuestionMessagePrefix } from "../peer/remoteQuestion.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

// A delegated task whose child runs in a linked environment is recorded on
// its parent without a child thread here, and completing it wakes the parent
// the way a local child's result does.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated task records"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** Every parent wake the orchestrator offers, for the tests to read. */
class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("t3/orchestration-v2/RemoteDelegatedTask.test/Offers") {}
const layerOffers = Layer.effect(
  Offers,
  Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
);
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "remote-delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Offers.pipe(
          Effect.map((offers) => ({
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Ref.update(offers, (seen) => [...seen, request]),
            take: Effect.never,
          })),
        ),
      ).pipe(Layer.provide(layerOffers)),
    },
  ),
  // The same memoized offers the queue above records into.
  layerOffers,
);

const seedLiveThread = (name: string, delegatedFrom?: OrchestrationV2DelegatedFrom) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: delegatedFrom ? "agent" : "user",
      creationSource: delegatedFrom ? "mcp" : "web",
      ...(delegatedFrom && { linkOrigin: { sessionId: "link", label: "Laptop" }, delegatedFrom }),
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote-delegated-task"),
      title: delegatedFrom ? "Worker" : "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${name}`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:on-the-box"),
  label: "Box",
};

it.layer(layerTest)("a delegated task in a linked environment", (it) => {
  it.effect("is recorded on its parent without a child thread here, once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("records");
      const request = {
        type: "delegated_task.remote.request" as const,
        commandId: CommandId.make("command:remote-delegate:records"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always" as const,
      };
      yield* orchestrator.dispatch(request);
      yield* orchestrator.dispatch(request);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(projection.subagents.length, 1);
      const [task] = projection.subagents;
      assert.equal(task?.childThreadId, null);
      assert.deepEqual(task?.remoteChild, remoteChild);
      assert.deepEqual(task?.modelSelection, modelSelection);
      assert.equal(task?.status, "running");
      const item = projection.turnItems.find((candidate) => candidate.type === "subagent");
      assert.deepEqual(item?.type === "subagent" ? item.remoteChild : undefined, remoteChild);
      // No thread was created here for the child.
      assert.equal(yield* orchestrator.getThreadShell(remoteChild.threadId), null);
      const other = yield* seedLiveThread("records-no-task");
      const index = yield* (yield* ProjectionStore.ProjectionStoreV2).listActiveShellIndex();
      assert.isTrue(index.find((entry) => entry.id === parent.threadId)?.hasRemoteTasks);
      assert.isFalse(index.find((entry) => entry.id === other.threadId)?.hasRemoteTasks);
      // Nothing here can cancel the task there, so it must not block archiving.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:records"),
        threadId: parent.threadId,
      });
      const archived = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.isNotNull(archived.thread.archivedAt);
      assert.equal(archived.runs[0]?.delegatedCompletion?.disposition, "disposed");
      assert.equal(archived.subagents[0]?.completionDelivery?.state, "disposed");
    }),
  );

  // It already runs there, so an old run that no longer decodes must not leave it untracked.
  it.effect("is recorded when a finished run of its parent cannot be read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seedLiveThread("broken-history");
      const now = yield* DateTime.now;
      const { runs } = yield* orchestrator.getThreadProjection(parent.threadId);
      const finishedRunId = RunId.make("run:broken-history:finished");
      yield* sink.write({
        commandId: CommandId.make("command:seed:broken-history:finished"),
        events: [
          {
            id: EventId.make("event:seed-run:broken-history:finished"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: finishedRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...runs[0]!,
              id: finishedRunId,
              ordinal: 2,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${finishedRunId}`;

      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:broken-history"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      assert.isTrue(recorded.storedEvents.some(({ event }) => event.type === "subagent.updated"));
    }),
  );

  it.effect("keeps its failed parent failed when a cancel withdraws its question", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seedLiveThread("cancelled-question");
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:cancelled-question"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const taskId = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!.id;
      const messageId = MessageId.make(`${remoteQuestionMessagePrefix(taskId)}request`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("command:remote-question:cancelled-question"),
        threadId: parent.threadId,
        messageId,
        text: "Delegated task has an open question.",
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          outcome: "updated",
          summary: "Delegated task has a question",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const now = yield* DateTime.now;
      const { runs } = yield* orchestrator.getThreadProjection(parent.threadId);
      yield* sink.write({
        events: runs.map((run) => ({
          id: EventId.make(`event:failed:cancelled-question:${run.id}`),
          type: "run.updated",
          threadId: parent.threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload:
            run.id === parent.runId
              ? { ...run, status: "failed", completedAt: now }
              : { ...run, queueHeld: true },
        })),
      });

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("command:remote-complete:cancelled-question"),
        parentThreadId: parent.threadId,
        taskId,
        status: "cancelled",
        result: "Cancelled.",
        stoppedThere: "stopped",
      });
      const settled = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(
        settled.runs.find((run) => run.userMessageId === messageId)?.status,
        "cancelled",
      );
      assert.equal((yield* orchestrator.getThreadShell(parent.threadId))?.status, "failed");
    }),
  );

  it.effect("wakes its parent with the result when it completes there", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("completes");
      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:completes"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
      assert.isDefined(taskId);
      // Until it completes, it is open, and a restarted follower picks it up.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const openFor = projections.getOpenRemoteDelegatedTasks.pipe(
        Effect.map((open) => open.filter((task) => task.parentThreadId === parent.threadId)),
      );
      assert.deepEqual(yield* openFor, [{ parentThreadId: parent.threadId, taskId: taskId! }]);
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      const complete = (result: string) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:remote-complete:${result}`),
          parentThreadId: parent.threadId,
          taskId: taskId!,
          status: "completed",
          result,
          stoppedThere: "ran-out",
        });
      yield* complete("All 412 tests pass on the box.");
      // A second report is refused, so the first result stands.
      const late = yield* complete("A late, different answer.").pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");

      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "All 412 tests pass on the box.");
      // The live parent run claimed it, so task_status acknowledges it as for a local child.
      assert.equal(task?.completionDelivery?.state, "claimed");
      // Nothing is left for the follower to pick up after a restart.
      assert.deepEqual(yield* openFor, []);
      const item = projection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === taskId,
      );
      assert.equal(item?.status, "completed");
      // The parent's live run is offered the delivery, as for a local child.
      const delivery = projection.runs.find((run) => run.id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.deepEqual(delivery?.taskIds, [taskId]);
      const offered = yield* Ref.get(offers);
      assert.equal(offered.length, 1);
      assert.equal(offered[0]?.threadId, parent.threadId);

      // The task has finished, but the parent has not acknowledged its result yet.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:completes"),
        threadId: parent.threadId,
      });
      const archived = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(archived.subagents[0]?.result, task?.result);
      assert.equal(archived.subagents[0]?.completionDelivery?.state, "disposed");
      assert.isNull(archived.runs[0]?.delegatedCompletion?.delivery);
    }),
  );
  it.effect("keeps a parent run that settled between its result's read and commit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parent = yield* seedLiveThread("settles-mid-result");
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:settles-mid-result"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const task = projection.subagents[0]!;
      const run = projection.runs.find((candidate) => candidate.id === parent.runId)!;
      const checkpointId = CheckpointId.make("checkpoint:settles-mid-result");
      const commit = sink.commitCommand;
      let settled = false;
      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
            Effect.gen(function* () {
              if (!settled && input.commandType === "delegated_task.remote.complete") {
                settled = true;
                // The parent's turn ends after the result read its run.
                yield* commit({
                  commandId: CommandId.make("command:checkpoint:settles-mid-result"),
                  threadId: parent.threadId,
                  commandType: "checkpoint.capture",
                  acceptedAt: now,
                  effects: [],
                  events: [
                    {
                      id: EventId.make("event:settles-mid-result:settled"),
                      type: "run.updated",
                      threadId: parent.threadId,
                      runId: parent.runId,
                      occurredAt: now,
                      payload: { ...run, status: "completed", completedAt: now, checkpointId },
                    },
                  ],
                });
              }
              return yield* commit(input);
            }),
          ),
        ),
        () =>
          orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:remote-complete:settles-mid-result"),
            parentThreadId: parent.threadId,
            taskId: task.id,
            status: "completed",
            result: "All 412 tests pass on the box.",
            stoppedThere: "ran-out",
          }),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      assert.isTrue(settled);
      const after = (yield* orchestrator.getThreadProjection(parent.threadId)).runs.find(
        (candidate) => candidate.id === parent.runId,
      )!;
      assert.deepEqual(
        { status: after.status, completedAt: after.completedAt, checkpointId: after.checkpointId },
        { status: "completed", completedAt: now, checkpointId },
      );
      assert.deepEqual(after.delegatedCompletion?.delivery?.taskIds, [task.id]);
    }),
  );

  it.effect("is released only while its claim names the given parent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("mcp:launch:claimed");
      const delegatedFrom = {
        environmentId: EnvironmentId.make("environment:laptop"),
        threadId: ThreadId.make("thread:claimed-parent"),
        title: "Claimed parent",
      };
      const sender = {
        ...delegatedFrom,
        threadId: ThreadId.make("thread:sender"),
        title: "Sender",
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: { sessionId: "link", label: "Laptop" },
        delegatedFrom,
        commandId: CommandId.make(threadId),
        threadId,
        projectId: ProjectId.make("project:remote-delegated-task"),
        title: "Worker",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:seed-message:claimed"),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: MessageId.make(threadId),
              threadId,
              runId: null,
              nodeId: null,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: { ...sender, receiverLabel: "Box" },
              role: "user",
              text: "Start.",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("command:settle:claimed"),
        threadId,
      });
      const before = yield* projections.getThread(threadId);
      assert.equal(before.settledOverride, "settled");
      yield* TestClock.adjust("1 hour");
      const release = (name: string, claim: Partial<typeof delegatedFrom> = {}) =>
        orchestrator.dispatch({
          type: "thread.delegated-from.release",
          commandId: CommandId.make(`command:release:${name}`),
          threadId,
          environmentId: claim.environmentId ?? delegatedFrom.environmentId,
          parentThreadId: claim.threadId ?? delegatedFrom.threadId,
        });

      yield* release("other-parent", { threadId: sender.threadId });
      yield* release("other-environment", { environmentId: remoteChild.environmentId });
      assert.deepEqual(yield* projections.getThread(threadId), before);

      yield* release("match");
      const { delegatedFrom: _claim, ...kept } = before;
      assert.deepEqual(yield* projections.getThread(threadId), { ...kept, launchedFrom: sender });
      // Releasing it again changes nothing.
      assert.equal((yield* release("again")).storedEvents.length, 0);
    }),
  );
});

it.effect("keeps a remotely delegated worker open until its restart continuation settles", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sink = yield* EventSink.EventSinkV2;
    const { threadId, runId } = yield* seedLiveThread("restart", {
      environmentId: EnvironmentId.make("environment:laptop"),
      threadId: ThreadId.make("thread:parent"),
      title: "Parent",
    });
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const continuationId = RunId.make("run:continuation");
    const effectId = `effect:restart-continuation:${continuationId}`;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:restart-prepare"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: continuationId },
      },
    ]);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:shutdown"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", completedAt: now },
        },
        // A second restart cancelled the continuation before its provider started.
        {
          id: EventId.make("event:second-shutdown"),
          type: "run.updated",
          threadId,
          runId: continuationId,
          occurredAt: now,
          payload: {
            ...run,
            id: continuationId,
            ordinal: 2,
            userMessageId: MessageId.make("message:continuation"),
            rootNodeId: null,
            restartContinuationOfRunId: runId,
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        },
      ],
    });
    const autoSettle = (phase: string) =>
      orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make(`command:auto-settle:${phase}`),
        threadId,
        snapshotAt: now,
      });
    const workerId = "worker";
    for (const phase of ["pending", "running"]) {
      if (phase === "running") yield* outbox.claimNext({ workerId });
      const error = yield* autoSettle(phase).pipe(Effect.flip);
      assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
    }
    assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);

    assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
    yield* autoSettle("done");
    assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);
  }).pipe(Effect.provide(layerTest)),
);
