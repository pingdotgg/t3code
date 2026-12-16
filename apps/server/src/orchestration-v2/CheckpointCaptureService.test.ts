import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import { WorkspaceRevisionId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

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
  it.effect.each([
    "ready",
    "ref-lookup-failed",
    "stale-workspace",
    "missing-workspace-scope",
    "long-history",
  ] as const)(
    "captures without decoding history or losing newer delegated completion, state=%s",
    (state) =>
      Effect.gen(function* () {
        const ordinal = state === "long-history" ? 128 : 1;
        const refLookupFails = state === "ref-lookup-failed";
        const staleWorkspace = state === "stale-workspace";
        const missingWorkspaceScope = state === "missing-workspace-scope";
        const workspace = workspaceFixture({ projectId });
        const threadId = ThreadId.make(`thread:checkpoint-capture-delegated:${state}`);
        const runId = RunId.make(`run:checkpoint-capture-delegated:${state}`);
        const scopeId = CheckpointScopeId.make(`scope:checkpoint-capture-delegated:${state}`);
        const rootNodeId = NodeId.make(`node:checkpoint-capture-delegated-root:${state}`);
        const taskId = NodeId.make(`node:checkpoint-capture-task:${state}`);
        const deliveryMessageId = MessageId.make(`message:checkpoint-capture-delivery:${state}`);
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:checkpoint-capture-delegated:${state}`,
        );
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const later = DateTime.add(now, { seconds: 1 });

        const staleDelegatedCompletion = {
          disposition: "open" as const,
          nextGeneration: 1,
          delivery: null,
        };
        const newerCohort = {
          disposition: "open" as const,
          nextGeneration: 2,
          delivery: { generation: 1, messageId: deliveryMessageId, taskIds: [taskId] },
        };
        const staleRun: OrchestrationV2Run = {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:checkpoint-capture-user"),
          rootNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
          delegatedCompletion: staleDelegatedCompletion,
          ...(staleWorkspace || missingWorkspaceScope ? { workspaceRevisionId: workspace.id } : {}),
        };
        const rootNode = {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn" as const,
          status: "completed" as const,
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scopeId,
          startedAt: now,
          completedAt: now,
        };
        const scope = {
          id: scopeId,
          threadId,
          runId,
          nodeId: rootNodeId,
          parentScopeId: null,
          providerThreadId,
          kind: "root_run" as const,
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo",
          ...(staleWorkspace ? { workspace } : {}),
          createdAt: now,
        };
        const providerThread = {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: rootNodeId,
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

        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-capture:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Checkpoint capture delegated completion",
            ...(missingWorkspaceScope ? { workspace } : {}),
            ...(staleWorkspace
              ? { workspace: { ...workspace, id: WorkspaceRevisionId.make("replacement") } }
              : {}),
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-capture:run-stale"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: staleRun,
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-capture:node"),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: rootNode,
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-capture:provider-thread"),
          type: "provider-thread.updated",
          threadId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: providerThread,
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-capture:scope"),
          type: "checkpoint-scope.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          occurredAt: now,
          payload: scope,
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-capture:baseline"),
          type: "checkpoint.captured",
          threadId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: readyBaseline,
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
              refLookupFails
                ? Layer.fresh(CheckpointService.layer).pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        IdAllocator.layer,
                        layerNoTrackedFolders,
                        checkpointStoreTestLayer({
                          isGitRepository: () => Effect.succeed(true),
                          captureCheckpoint: () => Effect.succeed(null),
                          hasCheckpointRef: () =>
                            Effect.fail(
                              new VcsProcessTimeoutError({
                                operation: "test.hasCheckpointRef",
                                command: "git",
                                cwd: "/repo",
                                timeoutMs: 30000,
                              }),
                            ),
                        }),
                      ),
                    ),
                  )
                : decoratedCheckpointServiceLayer({
                    materializeBaselineCheckpoint: () =>
                      Effect.die(
                        "baseline materialization must be skipped when ordinal 0 is ready",
                      ),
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
          if (staleWorkspace || missingWorkspaceScope) {
            const stale = yield* service.execute({ threadId, runId, scopeId }).pipe(Effect.result);
            assert.isTrue(stale._tag === "Failure");
            assert.deepEqual(yield* Ref.get(committed), []);
            return;
          }
          yield* service.execute({ threadId, runId, scopeId });

          const events = yield* Ref.get(committed);
          const runUpdated = events.find((event) => event.type === "run.updated");
          assert.isDefined(runUpdated);
          if (runUpdated?.type !== "run.updated") return;
          // The run completed when its provider turn ended; capture only attaches the checkpoint.
          assert.equal(runUpdated.payload.status, "completed");
          assert.deepEqual(runUpdated.payload.completedAt, now);
          assert.isFalse(events.some((event) => event.type === "node.updated"));
          const capturedEvent = events.find((event) => event.type === "checkpoint.captured");
          assert.equal(
            runUpdated.payload.checkpointId,
            refLookupFails ? capturedEvent?.payload.id : captured.id,
          );
          if (refLookupFails && capturedEvent?.type === "checkpoint.captured") {
            assert.equal(capturedEvent.payload.status, "ready");
            assert.deepEqual(capturedEvent.payload.files, []);
          }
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

  // Stop can be accepted while the provider's successful terminal is being written: the run is
  // then `waiting` with a stored request and no result, and capture is what settles it.
  it.effect("ends a waiting run as interrupted when Stop was accepted before capture", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const stopThreadId = ThreadId.make("thread:checkpoint-capture-stop-race");
      const stopRunId = RunId.make("run:checkpoint-capture-stop-race");
      const stopScopeId = CheckpointScopeId.make("scope:checkpoint-capture-stop-race");
      const stopRootNodeId = NodeId.make("node:checkpoint-capture-stop-race-root");
      const stopProviderThreadId = ProviderThreadId.make("provider-thread:stop-race");
      const baseline = makeCheckpoint(stopThreadId, stopScopeId, 0, now, {
        id: CheckpointId.make("checkpoint:stop-race-baseline-0"),
        nodeId: stopRootNodeId,
        ref: CheckpointRef.make("checkpoint-ref:stop-race-baseline-0"),
      });

      yield* seedCaptureContext({
        key: "stop-race",
        threadId: stopThreadId,
        run: makeRun(stopThreadId, stopRunId, now, {
          providerThreadId: stopProviderThreadId,
          rootNodeId: stopRootNodeId,
          status: "waiting",
        }),
        rootNodeId: stopRootNodeId,
        scopeId: stopScopeId,
        providerThreadId: stopProviderThreadId,
        now,
        nodeStatus: "waiting",
        readyBaseline: baseline,
      });
      yield* projectionStore.apply(
        turnItemUpdatedEvent("event:stop-race:interrupt-request", {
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
                    id: CheckpointId.make("checkpoint:stop-race-captured-1"),
                    runId: stopRunId,
                    nodeId: stopRootNodeId,
                    parentCheckpointId: baseline.id,
                    appRunOrdinal: 1,
                    ref: CheckpointRef.make("checkpoint-ref:stop-race-captured-1"),
                  }),
                ),
            }),
            observeEventSink(realEventSink, (events) => Ref.set(committed, events)),
          ),
        ),
      );

      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
        service.execute({ threadId: stopThreadId, runId: stopRunId, scopeId: stopScopeId }),
      ).pipe(Effect.provide(layerCapture));

      const events = yield* Ref.get(committed);
      const runUpdated = events.find((event) => event.type === "run.updated");
      assert.equal(
        runUpdated?.type === "run.updated" ? runUpdated.payload.status : undefined,
        "interrupted",
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "turn-item.updated" && event.payload.type === "run_interrupt_result",
        ),
        "the accepted Stop request must be paired with a result",
      );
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
      assert.equal(projected.rootNode?.status, "cancelled");
      assert.deepEqual([...projected.preservedCheckpointOrdinals].toSorted(), [0, 1]);

      // A rewind leaves the run's checkpoint stale; the next capture must rebaseline it.
      yield* projectionStore.apply({
        id: EventId.make("event:checkpoint-capture-cancelled:captured-stale"),
        type: "checkpoint.captured",
        threadId: cancelledThreadId,
        runId: cancelledRunId,
        nodeId: cancelledRootNodeId,
        providerInstanceId,
        occurredAt: cancelledAt,
        payload: { ...captured, status: "stale" },
      });
      const afterRewind = yield* projectionStore.getCheckpointCaptureContext(cancelledThreadId, {
        runId: cancelledRunId,
        scopeId: cancelledScopeId,
      });
      assert.deepEqual(afterRewind.preservedCheckpointOrdinals, [0]);

      // A failed capture still records which run ended there; the next capture must keep that link.
      yield* projectionStore.apply({
        id: EventId.make("event:checkpoint-capture-cancelled:captured-error"),
        type: "checkpoint.captured",
        threadId: cancelledThreadId,
        runId: cancelledRunId,
        nodeId: cancelledRootNodeId,
        providerInstanceId,
        occurredAt: cancelledAt,
        payload: { ...captured, status: "error" },
      });
      const afterFailedCapture = yield* projectionStore.getCheckpointCaptureContext(
        cancelledThreadId,
        { runId: cancelledRunId, scopeId: cancelledScopeId },
      );
      assert.deepEqual([...afterFailedCapture.preservedCheckpointOrdinals].toSorted(), [0, 1]);
    }),
  );

  it.effect.each(["sideChat", "readOnlyWorkspace"] as const)(
    "completes a %s run with a missing checkpoint and never touches git",
    (kind) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const sideChatThreadId = ThreadId.make(`thread:checkpoint-capture-${kind}`);
        const parentThreadId = ThreadId.make("thread:checkpoint-capture-parent");
        const sideChatRunId = RunId.make(`run:checkpoint-capture-${kind}`);
        const sideChatScopeId = CheckpointScopeId.make(`scope:checkpoint-capture-${kind}`);
        const sideChatRootNodeId = NodeId.make(`node:checkpoint-capture-${kind}-root`);
        const sideChatProviderThreadId = ProviderThreadId.make(
          `provider-thread:checkpoint-capture-${kind}`,
        );
        const event = { threadId: sideChatThreadId, occurredAt: now };
        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:thread`),
            type: "thread.created",
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: sideChatThreadId,
              projectId,
              title: kind === "sideChat" ? "Side chat" : "Read-only delegation",
              providerInstanceId,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: "/repo",
              activeProviderThreadId: null,
              lineage: {
                parentThreadId,
                relationshipToParent: kind === "sideChat" ? "fork" : "subagent",
                rootThreadId: parentThreadId,
                ...(kind === "sideChat" ? { sideChat: true } : { readOnlyWorkspace: true }),
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:provider-thread`),
            type: "provider-thread.updated",
            driver,
            providerInstanceId,
            payload: {
              id: sideChatProviderThreadId,
              driver,
              providerInstanceId,
              providerSessionId: null,
              appThreadId: sideChatThreadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:run`),
            type: "run.updated",
            runId: sideChatRunId,
            payload: {
              id: sideChatRunId,
              threadId: sideChatThreadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: sideChatProviderThreadId,
              userMessageId: MessageId.make(`message:checkpoint-capture-${kind}`),
              rootNodeId: sideChatRootNodeId,
              activeAttemptId: null,
              status: "waiting",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:node`),
            type: "node.updated",
            runId: sideChatRunId,
            nodeId: sideChatRootNodeId,
            payload: {
              id: sideChatRootNodeId,
              threadId: sideChatThreadId,
              runId: sideChatRunId,
              parentNodeId: null,
              rootNodeId: sideChatRootNodeId,
              kind: "root_turn",
              status: "waiting",
              countsForRun: true,
              providerThreadId: sideChatProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: sideChatScopeId,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            ...event,
            id: EventId.make(`event:checkpoint-capture-${kind}:scope`),
            type: "checkpoint-scope.created",
            runId: sideChatRunId,
            nodeId: sideChatRootNodeId,
            payload: {
              id: sideChatScopeId,
              threadId: sideChatThreadId,
              runId: sideChatRunId,
              nodeId: sideChatRootNodeId,
              parentScopeId: null,
              providerThreadId: sideChatProviderThreadId,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd: "/repo",
              createdAt: now,
            },
          },
        ];
        yield* Effect.forEach(events, (candidate) => projectionStore.apply(candidate));
        const realEventSink = yield* EventSink.EventSinkV2;
        const gitUnavailable = () => Effect.die("side chats must not snapshot the shared worktree");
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
                      isGitRepository: gitUnavailable,
                      captureCheckpoint: gitUnavailable,
                      hasCheckpointRef: gitUnavailable,
                    }),
                  ),
                ),
              ),
              observeEventSink(realEventSink),
            ),
          ),
        );

        yield* CheckpointCaptureService.CheckpointCaptureServiceV2.use((service) =>
          service.execute({
            threadId: sideChatThreadId,
            runId: sideChatRunId,
            scopeId: sideChatScopeId,
          }),
        ).pipe(Effect.provide(layerCapture));

        const { checkpoints, runs } = yield* projectionStore.getThreadRecords(sideChatThreadId, [
          "runs",
          "checkpoints",
        ]);
        assert.equal(runs[0]?.status, "completed");
        const checkpoint = checkpoints.find((candidate) => candidate.id === runs[0]?.checkpointId);
        assert.equal(checkpoint?.status, "missing");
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
      const layerCheckpointService = Layer.fresh(CheckpointService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNode,
            layerCheckpointStore,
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
            yield* checkpoints.captureBaseline({
              scope: rootScope,
              ordinalWithinScope: ordinal - 1,
              thread: { projectId, worktreePath: null },
            });
            yield* edits;
            yield* captureRun(ordinal);
            return (yield* Ref.get(committed)).flatMap((recorded) => {
              if (recorded.type === "checkpoint-scope.created") {
                labels.set(recorded.payload.id, recorded.payload.label ?? "unlabelled");
                return [{ type: "scope", label: recorded.payload.label ?? "unlabelled" }];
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
            const commands = yield* thread.takeGitCommands;
            const refReads = commands.filter(
              (args) =>
                gitSubcommand(args) !== "update-ref" &&
                args.some((arg) => arg.startsWith("refs/t3/orchestration-v2/checkpoints/")),
            );
            assert.lengthOf(refReads, 1);
            return {
              files: recorded.flatMap((entry) => entry.files ?? []),
              diffs: commands.filter((args) => gitSubcommand(args) === "diff").length,
            };
          });
        assert.deepEqual(yield* capture(2, thread.write(`${root}/README.md`, "# two\n")), {
          files: ["README.md"],
          diffs: 1,
        });
        // Nothing changed, so there is nothing to diff.
        assert.deepEqual(yield* capture(3, Effect.void), { files: [], diffs: 0 });
        // A commit moves HEAD; its paths are read without resolving the range again.
        const committed = yield* capture(
          4,
          thread
            .write(`${root}/README.md`, "# four\n")
            .pipe(Effect.andThen(thread.git(root, "commit", "-am", "four")), Effect.asVoid),
        );
        assert.deepEqual(committed, { files: ["README.md"], diffs: 3 });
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

  // regression: #54037 a failed first turn kept no checkpoint, so it lost Edit from here.
  it.effect("records the checkpoint and thread baseline for a failed run, keeping it failed", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const failedThreadId = ThreadId.make("thread:checkpoint-capture-failed");
      const failedRunId = RunId.make("run:checkpoint-capture-failed");
      const failedScopeId = CheckpointScopeId.make("scope:checkpoint-capture-failed");
      const failedRootNodeId = NodeId.make("node:checkpoint-capture-failed-root");
      const failedProviderThreadId = ProviderThreadId.make(
        "provider-thread:checkpoint-capture-failed",
      );
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("event:checkpoint-capture-failed:thread"),
          type: "thread.created",
          threadId: failedThreadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: failedThreadId,
            projectId,
            title: "Failed run capture",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: failedThreadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make("event:checkpoint-capture-failed:run"),
          type: "run.updated",
          threadId: failedThreadId,
          runId: failedRunId,
          nodeId: failedRootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: failedRunId,
            threadId: failedThreadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: failedProviderThreadId,
            userMessageId: MessageId.make("message:checkpoint-capture-failed"),
            rootNodeId: failedRootNodeId,
            activeAttemptId: null,
            status: "failed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("event:checkpoint-capture-failed:node"),
          type: "node.updated",
          threadId: failedThreadId,
          runId: failedRunId,
          nodeId: failedRootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: failedRootNodeId,
            threadId: failedThreadId,
            runId: failedRunId,
            parentNodeId: null,
            rootNodeId: failedRootNodeId,
            kind: "root_turn",
            status: "failed",
            countsForRun: true,
            providerThreadId: failedProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: failedScopeId,
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make("event:checkpoint-capture-failed:provider-thread"),
          type: "provider-thread.updated",
          threadId: failedThreadId,
          nodeId: failedRootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: failedProviderThreadId,
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: failedThreadId,
            ownerNodeId: failedRootNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:checkpoint-capture-failed:scope"),
          type: "checkpoint-scope.created",
          threadId: failedThreadId,
          runId: failedRunId,
          nodeId: failedRootNodeId,
          occurredAt: now,
          payload: {
            id: failedScopeId,
            threadId: failedThreadId,
            runId: failedRunId,
            nodeId: failedRootNodeId,
            parentScopeId: null,
            providerThreadId: failedProviderThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/repo",
            createdAt: now,
          },
        },
      ];
      yield* Effect.forEach(events, (event) => projectionStore.apply(event));

      const checkpoint = (ordinalWithinScope: number) => ({
        id: CheckpointId.make(`checkpoint:failed-${ordinalWithinScope}`),
        threadId: failedThreadId,
        scopeId: failedScopeId,
        runId: ordinalWithinScope === 0 ? null : failedRunId,
        nodeId: failedRootNodeId,
        parentCheckpointId: null,
        ordinalWithinScope,
        appRunOrdinal: ordinalWithinScope === 0 ? null : ordinalWithinScope,
        ref: CheckpointRef.make(`checkpoint-ref:failed-${ordinalWithinScope}`),
        status: "ready" as const,
        files: [],
        capturedAt: now,
      });
      const realEventSink = yield* EventSink.EventSinkV2;
      const layerCapture = Layer.fresh(CheckpointCaptureService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            decoratedCheckpointServiceLayer({
              materializeBaselineCheckpoint: (input) =>
                Effect.succeed(checkpoint(input.ordinalWithinScope)),
              capture: () => Effect.succeed(checkpoint(1)),
            }),
            observeEventSink(realEventSink),
          ),
        ),
      );

      yield* CheckpointCaptureService.CheckpointCaptureServiceV2.pipe(
        Effect.flatMap((service) =>
          service.execute({
            threadId: failedThreadId,
            runId: failedRunId,
            scopeId: failedScopeId,
          }),
        ),
        Effect.provide(layerCapture),
      );

      const projected = yield* projectionStore.getCheckpointCaptureContext(failedThreadId, {
        runId: failedRunId,
        scopeId: failedScopeId,
      });
      assert.equal(projected.run?.status, "failed");
      assert.equal(projected.run?.checkpointId, checkpoint(1).id);
      assert.deepEqual([...projected.preservedCheckpointOrdinals].toSorted(), [0, 1]);
    }),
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
