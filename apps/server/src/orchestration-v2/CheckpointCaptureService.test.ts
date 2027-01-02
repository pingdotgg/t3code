import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CHECKPOINT_TOO_LARGE_NOTICE,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  VcsCheckpointSizeLimitError,
  type VcsError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import type * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
  makeRootTurnNode,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

// `git -C <cwd> -c <config> log ...` reads as `log`.
const gitSubcommand = (args: ReadonlyArray<string>) => {
  let index = 0;
  while (args[index] === "-C" || args[index] === "-c") index += 2;
  return args[index] ?? "";
};

const layerProjectionStoreTest = (() => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-capture-service" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  return Layer.mergeAll(
    databaseLayer,
    runtimeLayer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtimeLayer, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
      Layer.provide(databaseLayer),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
})();

const layerNoTrackedFolders = Layer.merge(NodeServices.layer, workspaceFoldersTestLayer());

const observeEventSink = (
  realSink: EventSink.EventSinkV2["Service"],
  onCommit?: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => Effect.Effect<void>,
) =>
  Layer.succeed(EventSink.EventSinkV2, {
    ...realSink,
    commitCommand: (input) =>
      realSink
        .commitCommand(input)
        .pipe(Effect.tap(() => (onCommit === undefined ? Effect.void : onCommit(input.events)))),
  });

const decoratedCheckpointServiceLayer = (
  overrides: Partial<CheckpointService.CheckpointServiceV2["Service"]>,
) =>
  Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.map(CheckpointService.CheckpointServiceV2, (base) =>
      CheckpointService.CheckpointServiceV2.of({
        ...base,
        ...overrides,
      }),
    ),
  ).pipe(
    Layer.provide(
      Layer.fresh(CheckpointService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, layerNoTrackedFolders, checkpointStoreTestLayer()),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );

const projectId = ProjectId.make("project:checkpoint-capture-delegated");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} as const;

const seedCaptureContext = (input: {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly rootNodeId: NodeId;
  readonly scopeId: CheckpointScopeId;
  readonly providerThreadId: ProviderThreadId;
  readonly now: DateTime.Utc;
  readonly nodeStatus?:
    | "running"
    | "waiting"
    | "completed"
    | "interrupted"
    | "cancelled"
    | "failed";
  readonly nodeCompletedAt?: DateTime.Utc | null;
  readonly readyBaseline?: ReturnType<typeof makeCheckpoint>;
}) =>
  Effect.gen(function* () {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const node = makeRootTurnNode(
      input.threadId,
      input.run.id,
      input.rootNodeId,
      input.scopeId,
      input.providerThreadId,
      input.now,
      {
        status: input.nodeStatus ?? "completed",
        ...(input.nodeCompletedAt !== undefined ? { completedAt: input.nodeCompletedAt } : {}),
      },
    );
    const scope = makeCheckpointScope(input.threadId, input.scopeId, input.now, {
      runId: input.run.id,
      nodeId: input.rootNodeId,
      providerThreadId: input.providerThreadId,
    });
    const events: Array<OrchestrationV2DomainEvent> = [
      threadCreatedEvent(
        `event:${input.key}:thread`,
        makeThread(input.threadId, input.now, { projectId }),
      ),
      runEvent(`event:${input.key}:run`, "run.updated", input.run, input.now),
      nodeUpdatedEvent(`event:${input.key}:node`, node, input.now),
      providerThreadUpdatedEvent(
        `event:${input.key}:provider-thread`,
        makeProviderThread(input.threadId, input.providerThreadId, input.now, {
          ownerNodeId: input.rootNodeId,
          lastRunOrdinal: input.run.ordinal,
        }),
      ),
      checkpointScopeCreatedEvent(`event:${input.key}:scope`, scope, input.now),
      ...(input.readyBaseline === undefined
        ? []
        : [checkpointCapturedEvent(`event:${input.key}:baseline`, input.readyBaseline, input.now)]),
    ];
    yield* Effect.forEach(events, (event) => projectionStore.apply(event));
    return { node, scope };
  });

it.layer(layerProjectionStoreTest)("CheckpointCaptureServiceV2", (it) => {
  it.effect.each([{ ordinal: 1 }, { ordinal: 128 }])(
    "captures without decoding history or losing newer delegated completion, ordinal=$ordinal",
    ({ ordinal }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:checkpoint-capture-delegated:${ordinal}`);
        const runId = RunId.make(`run:checkpoint-capture-delegated:${ordinal}`);
        const scopeId = CheckpointScopeId.make(`scope:checkpoint-capture-delegated:${ordinal}`);
        const rootNodeId = NodeId.make(`node:checkpoint-capture-delegated-root:${ordinal}`);
        const taskId = NodeId.make(`node:checkpoint-capture-task:${ordinal}`);
        const deliveryMessageId = MessageId.make(`message:checkpoint-capture-delivery:${ordinal}`);
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:checkpoint-capture-delegated:${ordinal}`,
        );
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const later = DateTime.add(now, { seconds: 1 });

        const staleRun: OrchestrationV2Run = makeRun(threadId, runId, now, {
          ordinal,
          providerThreadId,
          rootNodeId,
          status: "completed",
          completedAt: now,
          delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
        });
        const newerCohort = {
          disposition: "open" as const,
          nextGeneration: 2,
          delivery: { generation: 1, messageId: deliveryMessageId, taskIds: [taskId] },
        };
        const readyBaseline = makeCheckpoint(threadId, scopeId, 0, now, {
          id: CheckpointId.make(`checkpoint:baseline-0:${ordinal}`),
          nodeId: rootNodeId,
          ref: CheckpointRef.make(`checkpoint-ref:baseline-0:${ordinal}`),
        });
        const captured = makeCheckpoint(threadId, scopeId, ordinal, now, {
          id: CheckpointId.make(`checkpoint:captured-${ordinal}`),
          runId,
          nodeId: rootNodeId,
          parentCheckpointId: readyBaseline.id,
          appRunOrdinal: ordinal,
          ref: CheckpointRef.make(`checkpoint-ref:captured-${ordinal}`),
        });

        yield* seedCaptureContext({
          key: `delegated-${ordinal}`,
          threadId,
          run: staleRun,
          rootNodeId,
          scopeId,
          providerThreadId,
          now,
          readyBaseline,
        });
        const sql = yield* SqlClient.SqlClient;
        if (ordinal > 1) {
          yield* sql`WITH RECURSIVE history(ordinal) AS (
            SELECT 1 UNION ALL SELECT ordinal + 1 FROM history WHERE ordinal < ${ordinal - 1}
          )
          INSERT INTO orchestration_v2_projection_checkpoints
            (checkpoint_id, thread_id, scope_id, node_id, ordinal_within_scope, status,
              captured_at, payload_json)
          SELECT 'checkpoint:history:' || ordinal, ${threadId}, ${scopeId}, ${rootNodeId},
            ordinal, 'ready', ${DateTime.formatIso(now)}, '{}' FROM history`;
        }
        const baselineContext = yield* projectionStore.getCheckpointCaptureContext(
          threadId,
          { runId, scopeId },
          { preservedCheckpoints: "baselines" },
        );
        assert.deepEqual(
          [...baselineContext.preservedCheckpointOrdinals].toSorted((a, b) => a - b),
          ordinal === 1 ? [0] : [0, ordinal - 1],
        );
        yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('obsolete-history', ${threadId}, ${runId}, ${rootNodeId}, NULL, NULL,
            NULL, 1, 'assistant_message', 'completed', ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        yield* sql`UPDATE orchestration_v2_projection_checkpoints
          SET payload_json = json_set(payload_json, '$.files', 'obsolete file summary')
          WHERE checkpoint_id = ${readyBaseline.id}`;
        assert.equal(
          (yield* Effect.exit(projectionStore.getThreadProjection(threadId)))._tag,
          "Failure",
        );

        const realEventSink = yield* EventSink.EventSinkV2;
        const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
        const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              decoratedCheckpointServiceLayer({
                materializeBaselineCheckpoint: () =>
                  Effect.die("baseline materialization must be skipped when ordinal 0 is ready"),
                capture: () => Effect.succeed(captured),
              }),
              observeEventSink(realEventSink, (events) => Ref.set(committed, events)),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
          const incomplete = yield* service
            .execute({ threadId, runId, scopeId: CheckpointScopeId.make("missing-scope") })
            .pipe(Effect.flip);
          assert.instanceOf(incomplete, CheckpointCaptureService.CheckpointCaptureExecutionError);
          yield* service.execute({ threadId, runId, scopeId });

          const events = yield* Ref.get(committed);
          const runUpdated = events.find((event) => event.type === "run.updated");
          assert.isDefined(runUpdated);
          if (runUpdated?.type !== "run.updated") return;
          // The run completed when its provider turn ended; capture only attaches the checkpoint.
          assert.equal(runUpdated.payload.status, "completed");
          assert.deepEqual(runUpdated.payload.completedAt, now);
          assert.isFalse(events.some((event) => event.type === "node.updated"));
          assert.equal(runUpdated.payload.checkpointId, captured.id);
          assert.isUndefined(
            runUpdated.payload.delegatedCompletion,
            "checkpoint capture must omit delegatedCompletion so ProjectionStore can keep a newer cohort",
          );

          yield* projectionStore.apply(
            runEvent(
              `event:delegated-${ordinal}:newer-cohort`,
              "run.updated",
              { ...staleRun, delegatedCompletion: newerCohort },
              later,
            ),
          );
          yield* projectionStore.apply(runUpdated);

          const projectedRun = (yield* projectionStore.getCheckpointCaptureContext(threadId, {
            runId,
            scopeId,
          })).run;
          assert.isDefined(projectedRun);
          assert.equal(projectedRun?.status, "completed");
          assert.equal(projectedRun?.checkpointId, runUpdated.payload.checkpointId);
          assert.deepEqual(projectedRun?.delegatedCompletion, newerCohort);
          assert.equal(projectedRun?.delegatedCompletion?.delivery?.messageId, deliveryMessageId);
          assert.deepEqual(projectedRun?.delegatedCompletion?.delivery?.taskIds, [taskId]);
          yield* Ref.set(committed, []);
          yield* service.execute({ threadId, runId, scopeId });
          assert.deepEqual(yield* Ref.get(committed), []);
        }).pipe(Effect.provide(layerCapture));
      }),
  );

  // Stop can be accepted while the provider's terminal is being written: the run then has a
  // stored request and no result, and capture settles it without moving an end already stored.
  it.effect.each(["waiting", "cancelled"] as const)("interrupts a stopped %s run", (status) =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const endedAt = status === "waiting" ? null : now;
      const stopThreadId = ThreadId.make(`thread:checkpoint-capture-stop-race-${status}`);
      const stopRunId = RunId.make(`run:checkpoint-capture-stop-race-${status}`);
      const stopScopeId = CheckpointScopeId.make(`scope:checkpoint-capture-stop-race-${status}`);
      const stopRootNodeId = NodeId.make(`node:checkpoint-capture-stop-race-${status}-root`);
      const stopProviderThreadId = ProviderThreadId.make(`provider-thread:stop-race-${status}`);
      const baseline = makeCheckpoint(stopThreadId, stopScopeId, 0, now, {
        id: CheckpointId.make(`checkpoint:stop-race-${status}-baseline-0`),
        nodeId: stopRootNodeId,
        ref: CheckpointRef.make(`checkpoint-ref:stop-race-${status}-baseline-0`),
      });

      yield* seedCaptureContext({
        key: `stop-race-${status}`,
        threadId: stopThreadId,
        run: makeRun(stopThreadId, stopRunId, now, {
          providerThreadId: stopProviderThreadId,
          rootNodeId: stopRootNodeId,
          status,
          completedAt: endedAt,
        }),
        rootNodeId: stopRootNodeId,
        scopeId: stopScopeId,
        providerThreadId: stopProviderThreadId,
        now,
        nodeStatus: status,
        nodeCompletedAt: endedAt,
        readyBaseline: baseline,
      });
      yield* projectionStore.apply(
        turnItemUpdatedEvent(`event:stop-race-${status}:interrupt-request`, {
          id: ids.derive.runSignalTurnItem({ runId: stopRunId, signal: "interrupt-request" }),
          threadId: stopThreadId,
          runId: stopRunId,
          nodeId: stopRootNodeId,
          providerThreadId: stopProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Interrupt requested",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_request",
          message: "Stopped by user",
        }),
      );

      const realEventSink = yield* EventSink.EventSinkV2;
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            decoratedCheckpointServiceLayer({
              materializeBaselineCheckpoint: () => Effect.die("the baseline is already ready"),
              capture: () =>
                Effect.succeed(
                  makeCheckpoint(stopThreadId, stopScopeId, 1, now, {
                    id: CheckpointId.make(`checkpoint:stop-race-${status}-captured-1`),
                    runId: stopRunId,
                    nodeId: stopRootNodeId,
                    parentCheckpointId: baseline.id,
                    appRunOrdinal: 1,
                    ref: CheckpointRef.make(`checkpoint-ref:stop-race-${status}-captured-1`),
                  }),
                ),
            }),
            observeEventSink(realEventSink, (events) => Ref.set(committed, events)),
          ),
        ),
      );

      yield* TestClock.adjust("8 seconds");
      const settledAt = endedAt ?? (yield* DateTime.now);
      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({ threadId: stopThreadId, runId: stopRunId, scopeId: stopScopeId }),
      ).pipe(Effect.provide(layerCapture));

      const events = yield* Ref.get(committed);
      const settled = events.flatMap((event) =>
        event.type === "run.updated" ||
        event.type === "node.updated" ||
        (event.type === "turn-item.updated" && event.payload.type === "run_interrupt_result")
          ? [[event.type, event.payload.status, event.payload.completedAt]]
          : [],
      );
      assert.deepEqual(settled, [
        ["turn-item.updated", "interrupted", settledAt],
        ["run.updated", "interrupted", settledAt],
        ["node.updated", "interrupted", settledAt],
      ]);
    }).pipe(Effect.provide(IdAllocator.layer)),
  );

  // A stopped run is captured after it ends; by then the next root run, dispatched or queued, may
  // have re-created the thread's one root scope with its own node and time.
  it.effect("attributes the baselines a late capture materializes to the stopped run", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const requestedAt = yield* DateTime.now;
      const stoppedAt = DateTime.add(requestedAt, { seconds: 1 });
      const rescopedAt = DateTime.add(requestedAt, { seconds: 2 });
      const lateThreadId = ThreadId.make("thread:checkpoint-capture-late-2");
      const lateRunId = RunId.make("run:checkpoint-capture-late-2");
      const lateRootNodeId = NodeId.make("node:checkpoint-capture-late-2-root");
      const lateScopeId = CheckpointScopeId.make("scope:checkpoint-capture-late-2");
      const lateProviderThreadId = ProviderThreadId.make(
        "provider-thread:checkpoint-capture-late-2",
      );

      yield* seedCaptureContext({
        key: "late-2",
        threadId: lateThreadId,
        run: makeRun(lateThreadId, lateRunId, requestedAt, {
          ordinal: 2,
          providerThreadId: lateProviderThreadId,
          rootNodeId: lateRootNodeId,
          status: "interrupted",
          completedAt: stoppedAt,
        }),
        rootNodeId: lateRootNodeId,
        scopeId: lateScopeId,
        providerThreadId: lateProviderThreadId,
        now: requestedAt,
        nodeStatus: "interrupted",
        nodeCompletedAt: stoppedAt,
      });
      yield* projectionStore.apply(
        checkpointScopeCreatedEvent(
          "event:late-2:scope-of-next-run",
          makeCheckpointScope(lateThreadId, lateScopeId, rescopedAt, {
            runId: RunId.make("run:checkpoint-capture-late-2-next"),
            nodeId: NodeId.make("node:checkpoint-capture-late-2-next-root"),
            providerThreadId: lateProviderThreadId,
          }),
          rescopedAt,
        ),
      );

      const realEventSink = yield* EventSink.EventSinkV2;
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            Layer.fresh(CheckpointService.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  IdAllocator.layer,
                  layerNoTrackedFolders,
                  checkpointStoreTestLayer({
                    isGitRepository: () => Effect.succeed(true),
                    hasCheckpointRef: () => Effect.succeed(true),
                    captureCheckpoint: () => Effect.succeed(null),
                    diffCheckpoints: () => Effect.succeed(""),
                    listAuthoredPaths: () => Effect.succeed(null),
                  }),
                ),
              ),
            ),
            observeEventSink(realEventSink, (events) => Ref.set(committed, events)),
          ),
        ),
      );
      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({ threadId: lateThreadId, runId: lateRunId, scopeId: lateScopeId }),
      ).pipe(Effect.provide(layerCapture));

      const baselines = (yield* Ref.get(committed)).flatMap((event) =>
        event.type === "checkpoint.captured" && event.payload.runId === null ? [event] : [],
      );
      assert.deepEqual(
        baselines.map((event) => event.payload.ordinalWithinScope),
        [0, 1],
      );
      for (const baseline of baselines) {
        assert.equal(baseline.nodeId, lateRootNodeId);
        assert.equal(baseline.payload.nodeId, lateRootNodeId);
        assert.deepEqual(baseline.payload.capturedAt, requestedAt);
      }
    }),
  );

  it.effect("records the checkpoint and keeps a run cancelled when cancelled during capture", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const cancelledAt = DateTime.add(now, { seconds: 1 });
      const cancelledThreadId = ThreadId.make("thread:checkpoint-capture-cancelled");
      const cancelledRunId = RunId.make("run:checkpoint-capture-cancelled");
      const cancelledScopeId = CheckpointScopeId.make("scope:checkpoint-capture-cancelled");
      const cancelledRootNodeId = NodeId.make("node:checkpoint-capture-cancelled-root");
      const cancelledProviderThreadId = ProviderThreadId.make(
        "provider-thread:checkpoint-capture-cancelled",
      );
      const waitingRun = makeRun(cancelledThreadId, cancelledRunId, now, {
        providerThreadId: cancelledProviderThreadId,
        rootNodeId: cancelledRootNodeId,
        status: "waiting",
      });
      const baseline = makeCheckpoint(cancelledThreadId, cancelledScopeId, 0, now, {
        id: CheckpointId.make("checkpoint:cancelled-baseline-0"),
        nodeId: cancelledRootNodeId,
        ref: CheckpointRef.make("checkpoint-ref:cancelled-baseline-0"),
      });
      const { node: waitingNode } = yield* seedCaptureContext({
        key: "cancelled",
        threadId: cancelledThreadId,
        run: waitingRun,
        rootNodeId: cancelledRootNodeId,
        scopeId: cancelledScopeId,
        providerThreadId: cancelledProviderThreadId,
        now,
        nodeStatus: "waiting",
        readyBaseline: baseline,
      });

      const applyCancelled = Effect.gen(function* () {
        yield* projectionStore.apply(
          runEvent(
            "event:cancelled:run-cancelled",
            "run.updated",
            { ...waitingRun, status: "cancelled", completedAt: cancelledAt },
            cancelledAt,
          ),
        );
        yield* projectionStore.apply(
          nodeUpdatedEvent(
            "event:cancelled:node-cancelled",
            { ...waitingNode, status: "cancelled", completedAt: cancelledAt },
            cancelledAt,
          ),
        );
      }).pipe((effect) => threadCommands.withLock(cancelledThreadId, effect));

      const captured = makeCheckpoint(cancelledThreadId, cancelledScopeId, 1, cancelledAt, {
        id: CheckpointId.make("checkpoint:cancelled-captured-1"),
        runId: cancelledRunId,
        nodeId: cancelledRootNodeId,
        parentCheckpointId: baseline.id,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("checkpoint-ref:cancelled-captured-1"),
      });
      const realEventSink = yield* EventSink.EventSinkV2;
      const commits = yield* Ref.make(0);
      const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            decoratedCheckpointServiceLayer({
              materializeBaselineCheckpoint: () =>
                Effect.die("baseline materialization must be skipped when ordinal 0 is ready"),
              capture: () => applyCancelled.pipe(Effect.as(captured), Effect.orDie),
            }),
            observeEventSink(realEventSink, () => Ref.update(commits, (count) => count + 1)),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        yield* service.execute({
          threadId: cancelledThreadId,
          runId: cancelledRunId,
          scopeId: cancelledScopeId,
        });
        yield* service.execute({
          threadId: cancelledThreadId,
          runId: cancelledRunId,
          scopeId: cancelledScopeId,
        });
      }).pipe(Effect.provide(layerCapture));

      assert.equal(yield* Ref.get(commits), 1);
      const projected = yield* projectionStore.getCheckpointCaptureContext(cancelledThreadId, {
        runId: cancelledRunId,
        scopeId: cancelledScopeId,
      });
      assert.equal(projected.run?.status, "cancelled");
      assert.equal(projected.run?.checkpointId, captured.id);
      const completedAt = projected.run?.completedAt;
      assert.equal(
        completedAt ? DateTime.formatIso(completedAt) : completedAt,
        DateTime.formatIso(cancelledAt),
      );
    }),
  );

  it.effect.each(["completed", "waiting"] as const)(
    "preserves a newer thread rename time when a slow capture commits for a %s run",
    (status) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadManagement = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        const renameProjectId = ProjectId.make(`project:checkpoint-capture-rename:${status}`);
        const threadAId = ThreadId.make(`thread:checkpoint-capture-rename-a:${status}`);
        const threadBId = ThreadId.make(`thread:checkpoint-capture-rename-b:${status}`);
        const runId = RunId.make(`run:checkpoint-capture-rename:${status}`);
        const scopeId = CheckpointScopeId.make(`scope:checkpoint-capture-rename:${status}`);
        const rootNodeId = NodeId.make(`node:checkpoint-capture-rename-root:${status}`);
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:checkpoint-capture-rename:${status}`,
        );
        const startAt = yield* DateTime.now;
        const runCompletedAt = status === "completed" ? startAt : null;

        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          threadCreatedEvent(
            `event:rename-${status}:thread-a`,
            makeThread(threadAId, startAt, { projectId: renameProjectId, title: "Thread A" }),
          ),
          threadCreatedEvent(
            `event:rename-${status}:thread-b`,
            makeThread(threadBId, startAt, { projectId: renameProjectId, title: "Thread B" }),
          ),
          runEvent(
            `event:rename-${status}:run`,
            "run.updated",
            makeRun(threadAId, runId, startAt, {
              providerThreadId,
              rootNodeId,
              status,
              completedAt: runCompletedAt,
            }),
            startAt,
          ),
          nodeUpdatedEvent(
            `event:rename-${status}:node`,
            makeRootTurnNode(threadAId, runId, rootNodeId, scopeId, providerThreadId, startAt, {
              status,
              ...(runCompletedAt === null ? {} : { completedAt: runCompletedAt }),
            }),
            startAt,
          ),
          providerThreadUpdatedEvent(
            `event:rename-${status}:provider-thread`,
            makeProviderThread(threadAId, providerThreadId, startAt, {
              ownerNodeId: rootNodeId,
              lastRunOrdinal: 1,
            }),
          ),
          checkpointScopeCreatedEvent(
            `event:rename-${status}:scope`,
            makeCheckpointScope(threadAId, scopeId, startAt, {
              runId,
              nodeId: rootNodeId,
              providerThreadId,
            }),
            startAt,
          ),
          checkpointCapturedEvent(
            `event:rename-${status}:baseline`,
            makeCheckpoint(threadAId, scopeId, 0, startAt, {
              id: CheckpointId.make(`checkpoint:rename-${status}-baseline-0`),
              nodeId: rootNodeId,
              ref: CheckpointRef.make(`checkpoint-ref:rename-${status}-baseline-0`),
            }),
            startAt,
          ),
        ];
        yield* Effect.forEach(seedEvents, (event) => projectionStore.apply(event));

        yield* TestClock.adjust("1 second");
        const capturedAt = yield* DateTime.now;
        const captured = makeCheckpoint(threadAId, scopeId, 1, capturedAt, {
          id: CheckpointId.make(`checkpoint:rename-${status}-captured-1`),
          runId,
          nodeId: rootNodeId,
          parentCheckpointId: CheckpointId.make(`checkpoint:rename-${status}-baseline-0`),
          appRunOrdinal: 1,
          ref: CheckpointRef.make(`checkpoint-ref:rename-${status}-captured-1`),
        });
        let renamedBAt: DateTime.Utc | undefined;
        let renamedAAt: DateTime.Utc | undefined;

        const realEventSink = yield* EventSink.EventSinkV2;
        const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
        const storedEvents: Array<
          Effect.Success<ReturnType<typeof realEventSink.commitCommand>>["storedEvents"][number]
        > = [];
        const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              decoratedCheckpointServiceLayer({
                materializeBaselineCheckpoint: () =>
                  Effect.die("baseline materialization must be skipped when ordinal 0 is ready"),
                capture: () =>
                  Effect.gen(function* () {
                    yield* TestClock.adjust("1 second");
                    renamedBAt = yield* DateTime.now;
                    const renamedB = yield* threadManagement.dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`command:rename-${status}:b`),
                      threadId: threadBId,
                      title: "Thread B renamed",
                    });
                    storedEvents.push(...renamedB.storedEvents);
                    yield* TestClock.adjust("1 second");
                    renamedAAt = yield* DateTime.now;
                    const renamedA = yield* threadManagement.dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`command:rename-${status}:a`),
                      threadId: threadAId,
                      title: "Thread A renamed",
                    });
                    storedEvents.push(...renamedA.storedEvents);
                    const beforeCommit = yield* projectionStore.listActiveThreadPage({
                      projectId: renameProjectId,
                      archived: false,
                      cursor: 0,
                      limit: 1,
                      excludeLocalSubagents: true,
                    });
                    assert.deepEqual(
                      beforeCommit.threads.map((thread) => thread.id),
                      [threadAId],
                    );
                    return captured;
                  }).pipe(Effect.orDie),
              }),
              Layer.succeed(EventSink.EventSinkV2, {
                ...realEventSink,
                commitCommand: (input) =>
                  realEventSink
                    .commitCommand(input)
                    .pipe(
                      Effect.tap((result) =>
                        Ref.set(committed, input.events).pipe(
                          Effect.andThen(
                            Effect.sync(() => storedEvents.push(...result.storedEvents)),
                          ),
                        ),
                      ),
                    ),
              }),
            ),
          ),
        );

        yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
          service.execute({ threadId: threadAId, runId, scopeId }),
        ).pipe(Effect.provide(layerCapture));

        assert.isDefined(renamedBAt);
        assert.isDefined(renamedAAt);
        const expectedA = DateTime.formatIso(renamedAAt!);
        const expectedB = DateTime.formatIso(renamedBAt!);
        const expectedCompletedAt = DateTime.formatIso(runCompletedAt ?? capturedAt);

        const assertOrdered = (label: string) =>
          Effect.gen(function* () {
            const page = yield* projectionStore.listActiveThreadPage({
              projectId: renameProjectId,
              archived: false,
              cursor: 0,
              limit: 2,
              excludeLocalSubagents: true,
            });
            assert.deepEqual(
              page.threads.map((thread) => thread.id),
              [threadAId, threadBId],
              label,
            );
            const first = yield* projectionStore.listActiveThreadPage({
              projectId: renameProjectId,
              archived: false,
              cursor: 0,
              limit: 1,
              excludeLocalSubagents: true,
            });
            assert.deepEqual(
              first.threads.map((thread) => thread.id),
              [threadAId],
              label,
            );
            const projectionA = yield* projectionStore.getThreadProjection(threadAId);
            assert.equal(projectionA.thread.title, "Thread A renamed", label);
            assert.equal(DateTime.formatIso(projectionA.thread.updatedAt), expectedA, label);
            const projectionB = yield* projectionStore.getThreadProjection(threadBId);
            assert.equal(projectionB.thread.title, "Thread B renamed", label);
            assert.equal(DateTime.formatIso(projectionB.thread.updatedAt), expectedB, label);
            const run = projectionA.runs.find((entry) => entry.id === runId);
            assert.equal(
              run?.completedAt ? DateTime.formatIso(run.completedAt) : run?.completedAt,
              expectedCompletedAt,
              label,
            );
            const checkpoint = projectionA.checkpoints.find((entry) => entry.id === captured.id);
            assert.equal(
              checkpoint ? DateTime.formatIso(checkpoint.capturedAt) : checkpoint,
              DateTime.formatIso(capturedAt),
              label,
            );
          });

        yield* assertOrdered("live projection");
        const committedEvents = yield* Ref.get(committed);
        assert.isNotEmpty(committedEvents);
        for (const event of committedEvents) {
          assert.equal(
            DateTime.formatIso(event.occurredAt),
            DateTime.formatIso(capturedAt),
            event.type,
          );
          assert.equal(event.cleanup, true, event.type);
        }

        const replayEvents = storedEvents.toSorted((left, right) => left.sequence - right.sequence);
        for (const table of [
          "orchestration_v2_projection_turn_items",
          "orchestration_v2_projection_checkpoints",
          "orchestration_v2_projection_checkpoint_scopes",
          "orchestration_v2_projection_provider_threads",
          "orchestration_v2_projection_nodes",
          "orchestration_v2_projection_runs",
          "orchestration_v2_projection_threads",
        ]) {
          yield* sql.unsafe(
            `DELETE FROM ${table} WHERE thread_id IN ('${threadAId}', '${threadBId}')`,
          );
        }
        yield* Effect.forEach(seedEvents, (event) => projectionStore.apply(event));
        yield* projectionStore.applyStoredEvents(replayEvents);
        yield* assertOrdered("replayed projection");
      }),
  );

  // A thread on real Git checkouts: `folders` is what the project tracks, read at each turn.
  const withTrackedRepositories = <A, E, R>(
    name: string,
    use: (context: {
      readonly root: string;
      readonly folders: Ref.Ref<ReadonlyArray<WorkspaceFolders.ThreadFolder>>;
      readonly git: (cwd: string, ...args: ReadonlyArray<string>) => Effect.Effect<string>;
      readonly initRepository: (cwd: string) => Effect.Effect<void>;
      readonly write: (file: string, contents: string) => Effect.Effect<void>;
      /** Runs one turn: baseline, the turn's edits, then the capture. Returns what it committed. */
      readonly turn: (
        ordinal: number,
        edits: Effect.Effect<void>,
      ) => Effect.Effect<
        ReadonlyArray<{
          readonly type: string;
          readonly label: string;
          readonly ordinal?: number;
          readonly run?: boolean;
          readonly status?: string;
          readonly files?: ReadonlyArray<string>;
        }>
      >;
      readonly capture: (ordinal: number) => Effect.Effect<void>;
      readonly commits: Ref.Ref<number>;
      readonly threadId: ThreadId;
      readonly ids: IdAllocator.IdAllocatorV2["Service"];
      readonly diffs: CheckpointDiffQuery.CheckpointDiffQuery["Service"];
      /** Folders whose captures fail, with the error. */
      readonly failures: Map<string, VcsError>;
      /** The git commands run since the last call, each as its subcommand and arguments. */
      readonly takeGitCommands: Effect.Effect<ReadonlyArray<ReadonlyArray<string>>>;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const repositoryThreadId = ThreadId.make(`thread:${name}`);
      const repositoryRootScopeId = CheckpointScopeId.make(`scope:${name}:root`);
      const repositoryProviderThreadId = ProviderThreadId.make(`provider-thread:${name}`);
      const folders = yield* Ref.make<ReadonlyArray<WorkspaceFolders.ThreadFolder>>([]);
      const commits = yield* Ref.make(0);
      const labels = new Map<string, string>([[repositoryRootScopeId, "root"]]);
      const committed = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const layerNode = NodeServices.layer;
      let gitCommands: Array<ReadonlyArray<string>> = [];
      const layerVcsProcess = Layer.effect(
        VcsProcess.VcsProcess,
        Effect.map(VcsProcess.VcsProcess, (inner) =>
          VcsProcess.VcsProcess.of({
            run: (input) =>
              Effect.suspend(() => {
                gitCommands.push(input.args);
                return inner.run(input);
              }),
          }),
        ),
      ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(layerNode));
      const layerCheckpointStore = Layer.fresh(CheckpointStore.layer).pipe(
        Layer.provide(Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(layerVcsProcess))),
        Layer.provide(layerNode),
      );
      const realEventSink = yield* EventSink.EventSinkV2;
      const realThreads = yield* ThreadManagement.ThreadManagementService;
      const failures = new Map<string, VcsError>();
      const layerFailingStore = Layer.effect(
        CheckpointStore.CheckpointStore,
        Effect.map(CheckpointStore.CheckpointStore, (inner) => ({
          ...inner,
          captureCheckpoint: (input) => {
            const failure = failures.get(input.cwd);
            return failure === undefined ? inner.captureCheckpoint(input) : Effect.fail(failure);
          },
        })),
      ).pipe(Layer.provide(layerCheckpointStore));
      const layerCheckpointService = Layer.fresh(CheckpointService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNode,
            layerFailingStore,
            workspaceFoldersTestLayer({
              forThread: () =>
                Ref.get(folders).pipe(
                  Effect.map((current) => ({ folders: current, extraRoots: [] })),
                ),
              submodules: () => Effect.succeed([]),
            }),
          ),
        ),
      );
      const layer = Layer.mergeAll(
        IdAllocator.layer,
        layerNode,
        layerVcsProcess,
        layerCheckpointService,
        Layer.fresh(CheckpointCaptureService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerCheckpointService,
              observeEventSink(realEventSink, (events) =>
                Ref.set(committed, events).pipe(
                  Effect.andThen(Ref.update(commits, (count) => count + 1)),
                ),
              ),
            ),
          ),
        ),
        CheckpointDiffQuery.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerNode,
              layerCheckpointStore,
              Layer.succeed(ThreadManagement.ThreadManagementService, realThreads),
            ),
          ),
        ),
      ).pipe(
        Layer.provide(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-capture-test-" }),
        ),
        Layer.provide(layerNode),
      );

      return yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: `${name}-` });
        const git = (cwd: string, ...args: ReadonlyArray<string>) =>
          vcsProcess.run({ operation: "test.git", command: "git", cwd, args }).pipe(
            Effect.map((result) => result.stdout.trim()),
            Effect.orDie,
          );
        const write = (file: string, contents: string) =>
          fileSystem
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
        const initRepository = (cwd: string) =>
          Effect.gen(function* () {
            yield* write(path.join(cwd, "README.md"), "# start\n");
            yield* git(cwd, "init");
            yield* git(cwd, "config", "user.email", "test@test.com");
            yield* git(cwd, "config", "user.name", "Test");
            yield* git(cwd, "add", ".");
            yield* git(cwd, "commit", "-m", "initial commit");
          });
        const rootScope = makeCheckpointScope(repositoryThreadId, repositoryRootScopeId, now, {
          runId: RunId.make(`run:${name}:1`),
          nodeId: NodeId.make(`node:${name}:1`),
          providerThreadId: repositoryProviderThreadId,
          cwd: root,
        });
        yield* Effect.forEach(
          [
            threadCreatedEvent(
              `event:${name}:thread`,
              makeThread(repositoryThreadId, now, { projectId, title: name }),
            ),
            providerThreadUpdatedEvent(
              `event:${name}:provider-thread`,
              makeProviderThread(repositoryThreadId, repositoryProviderThreadId, now, {
                driver,
                providerInstanceId,
              }),
            ),
            checkpointScopeCreatedEvent(`event:${name}:scope`, rootScope, now),
          ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>,
          (seed) => projectionStore.apply(seed),
        );
        const seedRun = (ordinal: number) => {
          const runId = RunId.make(`run:${name}:${ordinal}`);
          const nodeId = NodeId.make(`node:${name}:${ordinal}`);
          return Effect.forEach(
            [
              runEvent(
                `event:${name}:run:${ordinal}`,
                "run.updated",
                makeRun(repositoryThreadId, runId, now, {
                  ordinal,
                  providerInstanceId,
                  modelSelection,
                  providerThreadId: repositoryProviderThreadId,
                  rootNodeId: nodeId,
                  status: "waiting",
                }),
                now,
              ),
              nodeUpdatedEvent(
                `event:${name}:node:${ordinal}`,
                makeRootTurnNode(
                  repositoryThreadId,
                  runId,
                  nodeId,
                  repositoryRootScopeId,
                  repositoryProviderThreadId,
                  now,
                  { status: "waiting" },
                ),
                now,
              ),
            ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>,
            (seed) => projectionStore.apply(seed),
          );
        };
        const captureRun = (ordinal: number) =>
          capture
            .execute({
              threadId: repositoryThreadId,
              runId: RunId.make(`run:${name}:${ordinal}`),
              scopeId: repositoryRootScopeId,
            })
            .pipe(Effect.orDie);
        const turn = (ordinal: number, edits: Effect.Effect<void>) =>
          Effect.gen(function* () {
            yield* seedRun(ordinal);
            // As when a run starts: a start that cannot be saved does not stop the turn.
            yield* checkpoints
              .captureBaseline({
                scope: rootScope,
                ordinalWithinScope: ordinal - 1,
                thread: { projectId, worktreePath: null },
              })
              .pipe(Effect.ignore);
            yield* edits;
            yield* captureRun(ordinal);
            return (yield* Ref.get(committed)).flatMap((recorded) => {
              if (recorded.type === "checkpoint-scope.created") {
                labels.set(recorded.payload.id, recorded.payload.label ?? "unlabelled");
                return [{ type: "scope", label: recorded.payload.label ?? "unlabelled" }];
              }
              if (
                recorded.type === "turn-item.updated" &&
                recorded.payload.type === "system_notice"
              ) {
                return [{ type: "notice", label: recorded.payload.message }];
              }
              if (recorded.type !== "checkpoint.captured") return [];
              return [
                {
                  type: "checkpoint",
                  label: labels.get(recorded.payload.scopeId) ?? "unknown",
                  ordinal: recorded.payload.ordinalWithinScope,
                  run: recorded.payload.runId !== null,
                  status: recorded.payload.status,
                  files: recorded.payload.files.map((file) => file.path),
                },
              ];
            });
          }).pipe(Effect.orDie);
        return yield* use({
          root,
          folders,
          git,
          initRepository,
          write,
          turn,
          capture: captureRun,
          failures,
          commits,
          threadId: repositoryThreadId,
          ids: yield* IdAllocator.IdAllocatorV2,
          diffs: yield* CheckpointDiffQuery.CheckpointDiffQuery,
          takeGitCommands: Effect.sync(() => {
            const taken = gitCommands;
            gitCommands = [];
            return taken;
          }),
        });
      }).pipe(Effect.provide(layer), Effect.scoped);
    });

  it.effect("captures a turn without re-reading the previous checkpoint", () =>
    withTrackedRepositories("capture-git-commands", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        yield* thread.initRepository(root);
        yield* thread.turn(1, thread.write(`${root}/README.md`, "# one\n"));
        // Counted from after the turn's edits, so only the capture itself.
        const capture = (ordinal: number, edits: Effect.Effect<void>) =>
          Effect.gen(function* () {
            const recorded = yield* thread.turn(
              ordinal,
              edits.pipe(Effect.andThen(thread.takeGitCommands)),
            );
            return {
              files: recorded.flatMap((entry) => entry.files ?? []),
              commands: (yield* thread.takeGitCommands).map(gitSubcommand),
            };
          });
        // Turn 1 kept the scope's index, so no read-tree or ls-files rebuilds it. diff-tree
        // lists where it differs from HEAD, cat-file checks its blobs survived gc, and the
        // second diff-tree checks no .gitattributes changed under it. After rev-parse the reflog,
        // the config and the previous checkpoint are read together.
        const read = ["rev-parse", "log", "config", "log"];
        const stage = [...read, "diff-tree", "cat-file", "add"];
        const publish = ["commit-tree", "update-ref"];
        const snapshot = [...stage, "write-tree", "diff-tree", ...publish];

        assert.deepEqual(yield* capture(2, thread.write(`${root}/README.md`, "# two\n")), {
          files: ["README.md"],
          commands: [...snapshot, "diff"],
        });
        // Some Git versions invalidate the index's TREE extension even on a no-op add.
        // That costs a write-tree, but identical trees never need an attributes diff.
        const unchanged = yield* capture(3, Effect.void);
        assert.deepEqual(unchanged.files, []);
        assert.deepInclude(
          [
            [...stage, ...publish],
            [...stage, "write-tree", ...publish],
          ],
          unchanged.commands,
        );
        // A commit moves HEAD; its paths are read without resolving the range again.
        const committed = yield* capture(
          4,
          thread
            .write(`${root}/README.md`, "# four\n")
            .pipe(Effect.andThen(thread.git(root, "commit", "-am", "four")), Effect.asVoid),
        );
        assert.deepEqual(committed.files, ["README.md"]);
        // The summary's reads run side by side, so only which commands ran is fixed.
        assert.deepEqual(
          committed.commands.toSorted(),
          [
            ...snapshot,
            "diff",
            "version",
            "rev-list",
            "diff",
            "diff",
            "log",
            "log",
            "log",
          ].toSorted(),
        );
        // An index that only Git can compare, as every large one: with nothing new staged, no
        // ls-files lists the repository's ignored paths.
        yield* thread.git(root, "update-index", "--index-version", "4");
        const compare = [...read, "diff-tree", "diff"];
        const compared = yield* capture(5, Effect.void);
        assert.deepEqual(compared.commands.slice(0, 7), [...compare, "add"]);
        // When Git fails to compare it, the listing decides and the checkpoint is still saved. Here
        // a change is staged and the configured order file is not on this branch.
        yield* thread.git(root, "config", "diff.orderFile", "only-on-another-branch");
        yield* thread.git(root, "rm", "--cached", "README.md");
        const failed = yield* capture(6, Effect.void);
        assert.deepEqual(failed.commands.slice(0, 8), [...compare, "ls-files", "add"]);
        assert.include(failed.commands, "update-ref");
      }),
    ),
  );

  it.effect("checkpoints the repositories a folder that is not a repository holds", () =>
    withTrackedRepositories("capture-wrapper", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        const repository = (name: string) => ({
          name,
          path: `${root}/${name}`,
          isGitRepository: true,
        });
        yield* Effect.forEach(["api", "web", "docs"], (name) =>
          thread.initRepository(`${root}/${name}`),
        );
        yield* thread.write(`${root}/notes/todo.md`, "plain folder\n");
        yield* Ref.set(thread.folders, [
          repository("api"),
          repository("web"),
          { name: "notes", path: `${root}/notes`, isGitRepository: false },
        ]);
        const ready = (label: string, ordinal: number, files?: ReadonlyArray<string>) => ({
          type: "checkpoint",
          label,
          ordinal,
          run: files !== undefined,
          status: "ready",
          files: files ?? [],
        });
        const missingRoot = (ordinal: number, run: boolean) => ({
          ...ready("root", ordinal, run ? [] : undefined),
          status: "missing",
        });

        // Only the repository the turn changed is recorded; `web` and the plain folder are not.
        assert.deepEqual(
          yield* thread.turn(1, thread.write(`${root}/api/README.md`, "# first\n")),
          [
            { type: "scope", label: "api" },
            ready("api", 0),
            ready("api", 1, ["README.md"]),
            missingRoot(0, false),
            missingRoot(1, true),
          ],
        );
        // An at-least-once retry of a settled run commits nothing more.
        yield* thread.capture(1);
        assert.strictEqual(yield* Ref.get(thread.commits), 1);

        // `docs` joins the project mid-thread and starts from this turn's baseline. `api` keeps
        // the scope it had, and the checkpoint its first turn recorded is this turn's baseline.
        yield* Ref.update(thread.folders, (current) => [...current, repository("docs")]);
        assert.deepEqual(
          yield* thread.turn(
            2,
            // The agent commits its work in `api` and leaves `docs` uncommitted.
            Effect.gen(function* () {
              yield* thread.write(`${root}/api/src/main.ts`, "export {};\n");
              yield* thread.git(`${root}/api`, "add", ".");
              yield* thread.git(`${root}/api`, "commit", "-m", "the turn's own commit");
              yield* thread.write(`${root}/docs/README.md`, "# docs\n");
            }),
          ),
          [
            ready("api", 2, ["src/main.ts"]),
            { type: "scope", label: "docs" },
            ready("docs", 1),
            ready("docs", 2, ["README.md"]),
            missingRoot(0, false),
            missingRoot(2, true),
          ],
        );
        const context = yield* ProjectionStore.ProjectionStoreV2.use((store) =>
          store.getCheckpointContext(thread.threadId),
        );
        assert.sameMembers(
          context.checkpointScopes.flatMap((scope) =>
            typeof scope.repositoryPath === "string" ? [scope.id] : [],
          ),
          yield* Effect.forEach(["api", "docs"], (name) =>
            thread.ids.allocate.checkpointScope({
              threadId: thread.threadId,
              name: `repository:${root}/${name}`,
            }),
          ),
        );

        const lastTurn = yield* thread.diffs.getTurnDiff({
          threadId: thread.threadId,
          fromTurnCount: 1,
          toTurnCount: 2,
        });
        assert.strictEqual(lastTurn.diff, "");
        assert.deepEqual(
          lastTurn.repositories?.map(({ diff: _diff, ...repository }) => repository),
          ["api", "docs"].map((name) => ({
            name,
            repositoryPath: `${root}/${name}`,
            relativePath: name,
          })),
        );
        assert.include(lastTurn.repositories?.[0]?.diff, "b/src/main.ts");
        assert.notInclude(lastTurn.repositories?.[0]?.diff, "README.md");
        // The whole thread: both of `api`'s turns, and `docs` from the turn it joined.
        const wholeThread = yield* thread.diffs.getFullThreadDiff({
          threadId: thread.threadId,
          toTurnCount: 2,
        });
        assert.deepEqual(
          wholeThread.repositories?.map((repository) => repository.name),
          ["api", "docs"],
        );
        assert.include(wholeThread.repositories?.[0]?.diff, "b/README.md");
        assert.include(wholeThread.repositories?.[0]?.diff, "b/src/main.ts");
      }),
    ),
  );

  it.effect("a thread folder over the size limit leaves its repositories' diffs and a notice", () =>
    withTrackedRepositories("capture-oversized", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        const api = `${root}/api`;
        const tooLarge = new VcsCheckpointSizeLimitError({
          operation: "test.capture",
          cwd: root,
          limit: 1,
          observed: 2,
        });
        yield* thread.initRepository(root);
        yield* thread.initRepository(api);
        yield* Ref.set(thread.folders, [{ name: "api", path: api, isGitRepository: true }]);
        const editBoth = (text: string) =>
          Effect.forEach([root, api], (cwd) => thread.write(`${cwd}/README.md`, text), {
            discard: true,
          });
        const outcome = (ordinal: number, text: string, edits: Effect.Effect<void> = Effect.void) =>
          thread.turn(ordinal, Effect.andThen(edits, editBoth(text))).pipe(
            Effect.map((recorded) => ({
              saved: recorded.flatMap((entry) =>
                entry.run === true ? [`${entry.label} ${entry.status}`] : [],
              ),
              notices: recorded.flatMap((entry) => (entry.type === "notice" ? [entry.label] : [])),
            })),
          );
        const turnDiff = (toTurnCount: number, fromTurnCount = toTurnCount - 1) =>
          thread.diffs.getTurnDiff({ threadId: thread.threadId, fromTurnCount, toTurnCount }).pipe(
            Effect.map((diff) => ({
              thread: diff.diff,
              repositories: diff.repositories?.map(({ name }) => name),
            })),
          );

        assert.deepEqual(yield* outcome(1, "# one\n"), {
          saved: ["api ready", "root ready"],
          notices: [],
        });
        thread.failures.set(root, tooLarge);
        assert.deepEqual(yield* outcome(2, "# two\n"), {
          saved: ["api ready", "root error"],
          notices: [CHECKPOINT_TOO_LARGE_NOTICE],
        });
        assert.deepEqual(yield* turnDiff(2), { thread: "", repositories: ["api"] });
        // The whole thread would be missing the folder's own changes without saying so.
        assert.strictEqual(
          (yield* Effect.flip(turnDiff(2, 0)))._tag,
          "CheckpointTurnRangeUnavailableError",
        );

        // The next turn is saved, but its start was not, so its diff needs explaining as well.
        thread.failures.clear();
        assert.deepEqual(yield* outcome(3, "# three\n"), {
          saved: ["api ready", "root ready"],
          notices: [CHECKPOINT_TOO_LARGE_NOTICE],
        });
        assert.deepEqual(yield* turnDiff(3), { thread: "", repositories: ["api"] });

        // A repository that was refused and then starts clean has its start under the failed
        // record's ref. The root's failure is another one now, which the notice must not claim.
        thread.failures.set(api, tooLarge);
        assert.deepEqual(yield* outcome(4, "# four\n"), {
          saved: ["api error", "root ready"],
          notices: [CHECKPOINT_TOO_LARGE_NOTICE],
        });
        thread.failures.clear();
        yield* thread.git(api, "commit", "-am", "four");
        const timeout = new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: root,
          timeoutMs: 1,
        });
        thread.failures.set(root, timeout);
        assert.deepEqual(yield* outcome(5, "# five\n"), {
          saved: ["api ready", "root error"],
          notices: [],
        });
        assert.deepEqual(yield* turnDiff(5), { thread: "", repositories: ["api"] });

        // A refused start is explained however the end goes: here it fails for another reason, and
        // then it is saved, as when the agent removes the large file during the turn.
        thread.failures.set(root, tooLarge);
        const endTimesOut = Effect.sync(() => thread.failures.set(root, timeout));
        assert.deepEqual(yield* outcome(6, "# six\n", endTimesOut), {
          saved: ["api ready", "root error"],
          notices: [CHECKPOINT_TOO_LARGE_NOTICE],
        });
        thread.failures.set(root, tooLarge);
        const removeLargeFile = Effect.sync(() => thread.failures.clear());
        assert.deepEqual(yield* outcome(7, "# seven\n", removeLargeFile), {
          saved: ["api ready", "root ready"],
          notices: [CHECKPOINT_TOO_LARGE_NOTICE],
        });
        assert.deepEqual(yield* outcome(8, "# eight\n"), {
          saved: ["api ready", "root ready"],
          notices: [],
        });
      }),
    ),
  );

  it.effect("keeps a clone inside a Git project folder out of that folder's checkpoint", () =>
    withTrackedRepositories("capture-nested", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        const clone = `${root}/vendor/lib`;
        yield* thread.initRepository(root);
        yield* thread.initRepository(clone);
        yield* Ref.set(thread.folders, [{ name: "lib", path: clone, isGitRepository: true }]);

        const recorded = yield* thread.turn(
          1,
          Effect.all([
            thread.write(`${root}/README.md`, "# project\n"),
            thread.write(`${clone}/README.md`, "# clone\n"),
          ]),
        );

        // The project folder lists its own file, not the clone as a gitlink or an untracked tree.
        assert.deepEqual(
          recorded.flatMap((entry) =>
            entry.run === true ? [{ label: entry.label, files: entry.files }] : [],
          ),
          [
            { label: "lib", files: ["README.md"] },
            { label: "root", files: ["README.md"] },
          ],
        );
        const turnDiff = yield* thread.diffs.getTurnDiff({
          threadId: thread.threadId,
          fromTurnCount: 0,
          toTurnCount: 1,
        });
        assert.notInclude(turnDiff.diff, "vendor/lib");
        assert.deepEqual(
          turnDiff.repositories?.map((repository) => repository.relativePath),
          ["vendor/lib"],
        );
      }),
    ),
  );

  // regression: #55490 git rejects an exclude pathspec inside a submodule, so every capture failed.
  it.effect("checkpoints a project whose submodule has its own submodule", () =>
    withTrackedRepositories("capture-nested-submodules", (thread) =>
      Effect.gen(function* () {
        const { root } = thread;
        const fileSystem = yield* FileSystem.FileSystem;
        const sources = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nested-sources-" });
        const allowFile = ["-c", "protocol.file.allow=always"];
        yield* thread.initRepository(`${sources}/b`);
        yield* thread.initRepository(`${sources}/a`);
        yield* thread.git(
          `${sources}/a`,
          ...allowFile,
          "submodule",
          "add",
          `${sources}/b`,
          "sub-b",
        );
        yield* thread.git(`${sources}/a`, "commit", "-m", "add sub-b");
        yield* thread.initRepository(root);
        yield* thread.git(root, ...allowFile, "submodule", "add", `${sources}/a`, "sub-a");
        yield* thread.git(root, ...allowFile, "submodule", "update", "--init", "--recursive");
        yield* thread.git(root, "commit", "-m", "add sub-a");
        yield* Ref.set(thread.folders, [
          { name: "sub-a", path: `${root}/sub-a`, isGitRepository: true },
          { name: "sub-b", path: `${root}/sub-a/sub-b`, isGitRepository: true },
        ]);

        const recorded = yield* thread.turn(1, thread.write(`${root}/README.md`, "# project\n"));

        assert.deepEqual(
          recorded.flatMap((entry) =>
            entry.type === "checkpoint" && entry.label === "root"
              ? [{ ordinal: entry.ordinal, status: entry.status, files: entry.files }]
              : [],
          ),
          [
            { ordinal: 0, status: "ready", files: [] },
            { ordinal: 1, status: "ready", files: ["README.md"] },
          ],
        );
      }),
    ),
  );
});
