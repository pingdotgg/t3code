import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { LIVE_STREAM_MAX_ITEMS, LiveStreamBufferError } from "./LiveStreamBudget.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makePersistenceLayers,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(SqlitePersistence.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps usage reported after a turn settled over the run's older snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settledAt = yield* DateTime.now;
    const threadId = ThreadId.make("late-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const providerThread: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("late-usage-provider-thread"),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: { usedTokens: 22_468 },
      nativeMetadata: null,
      createdAt: settledAt,
      updatedAt: settledAt,
    };
    const runId = RunId.make("late-usage-run");
    const providerThreadUpdate = (
      id: string,
      payload: OrchestrationV2ProviderThread,
      fromRun: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "provider-thread.updated",
      threadId,
      ...(fromRun ? { runId } : {}),
      driver,
      providerInstanceId,
      occurredAt: payload.updatedAt,
      payload,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("late-usage-thread-created"),
          type: "thread.created",
          threadId,
          occurredAt: settledAt,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Late usage",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "kimi" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdAt: settledAt,
            updatedAt: settledAt,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            lastVisitedAt: null,
          },
        },
      ],
    });
    const at = (milliseconds: number) => DateTime.add(settledAt, { milliseconds });
    // The run snapshots the thread while active (t=0) and at its close (t=10), both with
    // 22,468 tokens; the agent reports 22,521 at t=11; the run settles at t=15.
    const runTurn = (name: string) => {
      const thread = { ...providerThread, id: ProviderThreadId.make(name) };
      const write = (id: string, payload: OrchestrationV2ProviderThread, fromRun: boolean) =>
        sink.write({ events: [providerThreadUpdate(`${name}-${id}`, payload, fromRun)] });
      return {
        report: write(
          "report",
          { ...thread, status: "idle", contextUsage: { usedTokens: 22_521 }, updatedAt: at(11) },
          false,
        ),
        active: write("active", thread, true),
        closing: write("closing", { ...thread, updatedAt: at(10) }, true),
        settle: sink.writeWithEffects({
          keepStoredContextUsage: true,
          effects: [],
          events: [
            providerThreadUpdate(
              `${name}-settled`,
              { ...thread, status: "idle", updatedAt: at(15) },
              false,
            ),
          ],
        }),
        storedUsage: projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map(
              ({ providerThreads }) =>
                providerThreads.find((candidate) => candidate.id === thread.id)?.contextUsage
                  ?.usedTokens,
            ),
          ),
      };
    };

    // The report is stored while the run's snapshots are still queued.
    const reportFirst = runTurn("report-first");
    yield* reportFirst.report;
    yield* reportFirst.active;
    yield* reportFirst.closing;
    yield* reportFirst.settle;
    assert.equal(yield* reportFirst.storedUsage, 22_521);

    // The run settles before the report is stored.
    const reportLast = runTurn("report-last");
    yield* reportLast.active;
    yield* reportLast.closing;
    yield* reportLast.settle;
    yield* reportLast.report;
    assert.equal(yield* reportLast.storedUsage, 22_521);

    // A compaction resets usage in the closing snapshot, in the same tick as the run's last update.
    const compacted = runTurn("compacted");
    yield* compacted.closing;
    yield* sink.write({
      events: [
        providerThreadUpdate(
          "compacted-reset",
          {
            ...providerThread,
            id: ProviderThreadId.make("compacted"),
            contextUsage: null,
            updatedAt: at(10),
          },
          true,
        ),
      ],
    });
    yield* compacted.settle;
    assert.isUndefined(yield* compacted.storedUsage);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingRequestCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);

const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const {
  layerDatabase,
  layerStores,
  layerEffectOutbox,
  layerCommandReceiptStore,
  layerAll: layerTest,
} = makePersistenceLayers();

describe("EventSinkV2 batching and isolation", () => {
  it.effect(
    "commits an ordered provider batch atomically and publishes only after the outer commit",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const store = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:single-stream-batch"), now);
        yield* sink.write({ events: [threadCreatedEvent("batch-created", thread, now)] });

        const messageEvent = (id: string) =>
          messageUpdatedEvent(
            id,
            makeMessage(thread.id, MessageId.make("batch-message"), now, {
              text: id,
              streaming: true,
            }),
            now,
          );

        const highWater = yield* sink.latestSequence();
        const callerError = { _tag: "CallerError" } as const;
        assert.strictEqual(
          yield* sink.withProviderBatch(Effect.fail(callerError)).pipe(Effect.flip),
          callerError,
        );

        const failed = yield* sink
          .withProviderBatch(
            Effect.gen(function* () {
              yield* sink.write({ events: [messageEvent("batch-duplicate")] });
              yield* sink.write({ events: [messageEvent("batch-duplicate")] });
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(failed));
        assert.equal(yield* sink.latestSequence(), highWater);
        assert.isEmpty((yield* projections.getThreadRecords(thread.id, ["messages"])).messages);

        const firstPublished = yield* Deferred.make<void>();
        const writesApplied = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const live = yield* sink.stream({ afterSequence: highWater }).pipe(
          Stream.tap(() => Deferred.succeed(firstPublished, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const batch = yield* sink
          .withProviderBatch(
            Effect.gen(function* () {
              yield* sink.write({ events: [messageEvent("batch-first")] });
              yield* sink.write({ events: [messageEvent("batch-second")] });
              assert.equal(
                (yield* projections.getThreadRecords(thread.id, ["messages"])).messages[0]?.text,
                "batch-second",
              );
              yield* Deferred.succeed(writesApplied, undefined);
              yield* Deferred.await(release);
            }),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));

        yield* Deferred.await(writesApplied);
        yield* TestClock.adjust(0);
        assert.isFalse(yield* Deferred.isDone(firstPublished));
        assert.isUndefined(yield* Effect.sync(() => batch.pollUnsafe()));

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(batch);
        const published = yield* Fiber.join(live);
        assert.deepEqual(
          published.map((stored) => stored.event.id),
          ["batch-first", "batch-second"],
        );
        assert.deepEqual(
          yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect),
          published,
        );
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect(
    "isolates a rejected progress write and skips repeated tool state without touching its thread",
    () =>
      Effect.gen(function* () {
        const atomicBatches: Array<Set<unknown>> = [];
        const originalPostMessage = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (this: NodeWorkerThreads.Worker, ...args) {
                const [message] = args as [
                  {
                    readonly atomic?: boolean;
                    readonly batch?: ReadonlyArray<{ readonly params: unknown[] }>;
                  },
                ];
                if (message?.atomic === true && message.batch) {
                  atomicBatches.push(new Set(message.batch.flatMap((stmt) => stmt.params)));
                }
                return originalPostMessage.apply(this, args);
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "progress-retry-" });
        const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"))),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const threads = ["repeat", "valid", "rejected"].map((id) =>
            makeThread(ThreadId.make(id), now),
          );
          yield* sink.write({
            events: threads.map((thread) => threadCreatedEvent(`created:${thread.id}`, thread)),
          });

          const nodes = threads.map((thread) =>
            nodeUpdatedEvent(
              `node-cache:${thread.id}`,
              makeNode(thread.id, NodeId.make(`node:${thread.id}`), now),
              now,
            ),
          );
          const first = nodes[0]!;
          yield* sink.write({ events: [first] });
          const before = yield* sink.latestSequence();
          const repeat = {
            ...first,
            id: EventId.make("repeat"),
            occurredAt: DateTime.add(now, { minutes: 1 }),
          };
          const writeProgress = (event: typeof first) =>
            sink.write({ events: [event], skipUnchangedNode: true });
          assert.deepEqual(yield* writeProgress(repeat), []);

          const acquired = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const lock = yield* sql
            .withTransaction(
              Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(acquired);

          atomicBatches.length = 0;
          const writers = yield* Effect.forEach(
            [nodes[1]!, { ...nodes[2]!, id: first.id }, repeat],
            (event) =>
              writeProgress(event).pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
          );
          yield* TestClock.adjust(0);
          // A writer waiting behind the group must see its valid members, even on rollback.
          const next = yield* sql
            .withTransaction(projections.isNodeStored(nodes[1]!.payload))
            .pipe(Effect.forkScoped({ startImmediately: true }));

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(lock);
          const [valid, rejected, skipped] = yield* Effect.forEach(writers, Fiber.join);
          assert.isTrue(yield* Fiber.join(next));

          const ids = [nodes[1]!.id, first.id, repeat.id];
          assert.deepEqual(
            atomicBatches.map((params) => ids.filter((id) => params.has(id))),
            [ids, ...ids.map((id) => [id])],
          );
          assert.deepEqual(
            valid,
            Exit.succeed([{ sequence: before + 1, commandId: null, event: nodes[1]! }]),
          );
          assert.isTrue(Exit.isFailure(rejected!));
          assert.deepEqual(skipped, Exit.succeed([]));
          assert.equal(yield* sink.latestSequence(), before + 1);
          assert.isTrue(yield* projections.isNodeStored(nodes[1]!.payload));
          assert.isFalse(yield* projections.isNodeStored(nodes[2]!.payload));
          assert.deepEqual((yield* projections.getThread(first.threadId)).updatedAt, now);
          assert.deepEqual(
            yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
              WHERE projection_name = 'thread-projections'`,
            [{ last_sequence: before + 1 }],
          );
        }).pipe(Effect.provide(EventSink.layer.pipe(Layer.provideMerge(stores))));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("commits other threads' writes ahead of a thread's queued provider snapshots", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const busy = makeThread(ThreadId.make("busy"), now);
      const independent = makeThread(ThreadId.make("independent"), now);
      yield* sink.write({
        events: [
          threadCreatedEvent(`created:${busy.id}`, busy),
          threadCreatedEvent(`created:${independent.id}`, independent),
        ],
      });
      const highWater = yield* sink.latestSequence();
      const busyNode = nodeUpdatedEvent(
        `node-cache:${busy.id}`,
        makeNode(busy.id, NodeId.make(`node:${busy.id}`), now),
        now,
      );
      const snapshot = {
        type: "node.updated" as const,
        driver: TEST_PROVIDER_DRIVER,
        node: busyNode.payload,
      };
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const pulled = yield* Deferred.make<void>();
      let writes = 0;
      let pulls = 0;
      const input = yield* Queue.unbounded<typeof snapshot>();

      const provider = yield* sink
        .consumeProviderEvents(
          Stream.fromQueue(input).pipe(
            Stream.take(3),
            Stream.tap(() => (++pulls === 3 ? Deferred.succeed(pulled, undefined) : Effect.void)),
          ),
          () =>
            Effect.gen(function* () {
              const id = EventId.make(`busy-provider-${++writes}`);
              yield* sink.write({ events: [{ ...busyNode, id }] });
              if (writes > 1) return;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }),
          Effect.succeed(false),
          Effect.succeed(true),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* Queue.offer(input, snapshot);
      yield* Deferred.await(started);
      yield* Queue.offerAll(
        input,
        [2, 3].map((n) => ({
          ...snapshot,
          node: { ...busyNode.payload, id: NodeId.make(`node:busy:${n}`) },
        })),
      );
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);

      const writeEvent = (event: OrchestrationV2DomainEvent) =>
        sink.write({ events: [event] }).pipe(Effect.forkScoped({ startImmediately: true }));
      const sameThread = yield* writeEvent({ ...busyNode, id: EventId.make("busy-command") });
      const otherThread = yield* writeEvent(
        nodeUpdatedEvent(
          "independent",
          makeNode(independent.id, NodeId.make(`node:${independent.id}`), now),
          now,
        ),
      );
      const childOfBusy = yield* writeEvent(
        providerThreadUpdatedEvent(
          "busy-child",
          makeProviderThread(busy.id, ProviderThreadId.make("provider-thread:busy-child"), now),
          now,
          independent.id,
        ),
      );

      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(provider);
      yield* Fiber.join(sameThread);
      yield* Fiber.join(otherThread);
      yield* Fiber.join(childOfBusy);

      const store = yield* EventStore.EventStoreV2;
      const events = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
      assert.deepEqual(
        events.map((stored) => stored.event.id),
        [
          "busy-provider-1",
          "independent",
          "busy-provider-2",
          "busy-provider-3",
          "busy-command",
          "busy-child",
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(
    (["none", "duplicate", "after-write"] as const).flatMap((failure) =>
      [1, 10].map((streams) => ({ failure, streams })),
    ),
  )(
    "shares the writer and isolates failure=$failure across $streams independent consumers",
    ({ failure, streams }) => {
      const rollback = failure !== "none";
      const failedIndex = failure === "after-write" ? 0 : streams - 1;
      const jobError = { _tag: "InvalidUpdate" } as const;
      const writes: number[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            if (span.name === "orchestrationV2.EventSink.providerBatch" && Exit.isSuccess(exit)) {
              writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
            }
          };
          return span;
        },
      });

      return Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threads = Array.from({ length: streams }, (_, index) =>
          makeThread(ThreadId.make(`shared:${index}`), now),
        );
        yield* sink.write({
          events: threads.map((thread, index) => threadCreatedEvent(`created:${index}`, thread)),
        });
        const node = nodeUpdatedEvent(
          `node-cache:${threads[0]!.id}`,
          makeNode(threads[0]!.id, NodeId.make(`node:${threads[0]!.id}`), now),
          now,
        );
        yield* sink.write({ events: [node] });
        const highWater = yield* sink.latestSequence();
        const store = yield* EventStore.EventStoreV2;
        const publications = yield* Queue.unbounded<EventId>();
        yield* sink.stream({ afterSequence: highWater }).pipe(
          Stream.runForEach((stored) => Queue.offer(publications, stored.event.id)),
          Effect.forkScoped({ startImmediately: true }),
        );

        const pulled = yield* Deferred.make<void>();
        let arrivals = 0;
        const inputs = yield* Effect.forEach(threads, () =>
          Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>(),
        );
        const consumers = yield* Effect.forEach(inputs, (input, index) =>
          sink
            .consumeProviderEvents(
              Stream.fromQueue(input).pipe(
                Stream.tap(() =>
                  ++arrivals === streams ? Deferred.succeed(pulled, undefined) : Effect.void,
                ),
              ),
              (raw) =>
                raw.type === "message.updated"
                  ? Effect.gen(function* () {
                      if (failure === "after-write" && index !== failedIndex) {
                        assert.isTrue(yield* projections.isNodeStored(node.payload));
                      }
                      yield* sink.write({
                        events: [
                          {
                            id: EventId.make(
                              failure === "duplicate" && index === failedIndex
                                ? "created:0"
                                : `shared-event:${index}`,
                            ),
                            threadId: raw.message.threadId,
                            occurredAt: DateTime.add(now, { minutes: index + 1 }),
                            type: "message.updated",
                            payload: raw.message,
                          },
                          ...(failure === "after-write" && index === failedIndex
                            ? [
                                {
                                  ...node,
                                  id: EventId.make("rolled-back-node"),
                                  occurredAt: DateTime.add(now, { hours: 1 }),
                                  payload: {
                                    ...node.payload,
                                    status: "completed" as const,
                                    completedAt: now,
                                  },
                                },
                              ]
                            : []),
                        ],
                      });
                      if (failure === "after-write" && index === failedIndex) {
                        return yield* Effect.fail(jobError);
                      }
                    })
                  : Effect.void,
              Effect.succeed(false),
              Effect.succeed(true),
            )
            .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
        );

        for (let index = 0; index < threads.length; index++) {
          yield* Queue.offer(inputs[index]!, {
            type: "message.updated",
            driver: ProviderDriverKind.make("codex"),
            message: makeMessage(threads[index]!.id, MessageId.make(`message:${index}`), now, {
              text: `stream:${index}`,
              streaming: true,
            }),
          });
        }
        yield* Deferred.await(pulled);
        yield* Effect.forEach(inputs, Queue.end, { discard: true });
        const exits = yield* Effect.forEach(consumers, Fiber.join);

        if (rollback) {
          const exit = exits[failedIndex]!;
          assert.isTrue(Exit.isFailure(exit));
          if (failure === "after-write" && Exit.isFailure(exit)) {
            assert.strictEqual(Cause.squash(exit.cause), jobError);
          }
        }
        yield* TestClock.adjust(0);

        const replay = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
        assert.deepEqual(
          replay.length === 0 ? [] : yield* Queue.takeN(publications, replay.length),
          replay.map((stored) => stored.event.id),
        );
        assert.equal(yield* Queue.size(publications), 0);
        assert.deepEqual(writes, rollback && streams === 1 ? [] : [streams - (rollback ? 1 : 0)]);
        assert.equal(yield* sink.latestSequence(), highWater + streams - (rollback ? 1 : 0));

        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(
          yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'thread-projections'`,
          [{ last_sequence: yield* sink.latestSequence() }],
        );
        for (let index = 0; index < threads.length; index++) {
          const failed = rollback && index === failedIndex;
          assert.lengthOf(
            (yield* projections.getThreadRecords(threads[index]!.id, ["messages"])).messages,
            failed ? 0 : 1,
          );
          assert.equal(
            DateTime.toEpochMillis((yield* projections.getThread(threads[index]!.id)).updatedAt),
            DateTime.toEpochMillis(failed ? now : DateTime.add(now, { minutes: index + 1 })),
          );
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.fresh(layerTest)),
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_PROVIDER_COMMIT_BATCHING: true }),
        ),
      );
    },
  );

  it.effect(
    "commits pure provider batches in one atomic worker IPC and isolates constraint failures",
    () =>
      Effect.gen(function* () {
        const writerBatches: Array<{ readonly atomic: boolean; readonly size: number }> = [];
        const originalPostMessage = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (this: NodeWorkerThreads.Worker, ...args) {
                const [message] = args as [
                  {
                    readonly atomic?: boolean;
                    readonly stmtId?: number;
                    readonly sql?: string;
                    readonly batch?: ReadonlyArray<unknown>;
                  },
                ];
                if (message && ("stmtId" in message || "sql" in message || "batch" in message)) {
                  writerBatches.push({
                    atomic: message.atomic === true,
                    size: message.batch ? message.batch.length : 1,
                  });
                }
                return originalPostMessage.apply(this, args);
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "provider-batch-atomic-" });
        const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"))),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadIds = ["one-shot", "retry-a", "retry-dup", "retry-b"].map((id) =>
            ThreadId.make(id),
          );
          yield* sink.write({
            events: threadIds.map((threadId) =>
              threadCreatedEvent(`created:${threadId}`, makeThread(threadId, now)),
            ),
          });
          const run = makeRun(threadIds[0]!, RunId.make("run:one-shot"), now, {
            status: "running",
          });
          yield* sink.write({ events: [runEvent("created:run", "run.created", run, now)] });

          // Part 1: pure multi-entity provider batch commits in 1 atomic writer IPC.
          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          const burstPulled = yield* Deferred.make<void>();
          const input = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
          let pulls = 0;
          let first = true;
          const touchedAt = DateTime.add(now, { minutes: 2 });
          const oneShotConsumer = yield* sink
            .consumeProviderEvents(
              Stream.fromQueue(input).pipe(
                Stream.tap(() =>
                  ++pulls === 4 ? Deferred.succeed(burstPulled, undefined) : Effect.void,
                ),
              ),
              (raw) => {
                if (first) {
                  first = false;
                  return Deferred.succeed(gateStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(gateRelease)),
                  );
                }
                if (raw.type === "node.updated") {
                  return sink
                    .write({ events: [nodeUpdatedEvent("batch:node", raw.node, touchedAt)] })
                    .pipe(Effect.asVoid);
                }
                if (raw.type === "message.updated") {
                  return sink
                    .write({ events: [messageUpdatedEvent("batch:msg", raw.message, touchedAt)] })
                    .pipe(Effect.asVoid);
                }
                if (raw.type === "turn_item.updated") {
                  return sink
                    .write({
                      events: [turnItemUpdatedEvent("batch:item", raw.turnItem, touchedAt)],
                    })
                    .pipe(Effect.asVoid);
                }
                return Effect.void;
              },
              Effect.succeed(false),
              Effect.succeed(true),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));

          yield* Queue.offer(input, {
            type: "node.updated",
            driver: TEST_PROVIDER_DRIVER,
            node: makeNode(threadIds[0]!, NodeId.make("node:gate"), now),
          });
          yield* Deferred.await(gateStarted);
          yield* Queue.offerAll(input, [
            {
              type: "node.updated",
              driver: TEST_PROVIDER_DRIVER,
              node: makeNode(threadIds[0]!, NodeId.make("node:one-shot"), touchedAt, {
                runId: run.id,
              }),
            },
            {
              type: "message.updated",
              driver: TEST_PROVIDER_DRIVER,
              message: makeMessage(threadIds[0]!, MessageId.make("msg:one-shot"), touchedAt, {
                runId: run.id,
                streaming: true,
              }),
            },
            {
              type: "turn_item.updated",
              driver: TEST_PROVIDER_DRIVER,
              turnItem: makeDynamicToolItem(
                threadIds[0]!,
                TurnItemId.make("item:one-shot"),
                touchedAt,
                { runId: run.id, status: "running" },
              ),
            },
          ]);
          yield* Deferred.await(burstPulled);
          yield* TestClock.adjust(0);
          yield* Queue.end(input);

          writerBatches.length = 0;
          yield* Deferred.succeed(gateRelease, undefined);
          yield* Fiber.join(oneShotConsumer);
          assert.strictEqual(writerBatches.length, 1);
          assert.isTrue(writerBatches[0]!.atomic);
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(threadIds[0]!)).updatedAt),
            DateTime.toEpochMillis(touchedAt),
          );
          const records = yield* projections.getThreadRecords(threadIds[0]!, [
            "nodes",
            "messages",
            "turnItems",
          ]);
          assert.lengthOf(records.nodes, 1);
          assert.lengthOf(records.messages, 1);
          assert.lengthOf(records.turnItems, 1);

          // Part 2: duplicate event id in a multi-stream batch retries unit-by-unit atomically.
          const retryThreads = threadIds.slice(1);
          const retryGateStarted = yield* Deferred.make<void>();
          const retryGateRelease = yield* Deferred.make<void>();
          const retryPulled = yield* Deferred.make<void>();
          let retryArrivals = 0;
          const retryQueues = yield* Effect.forEach(retryThreads, () =>
            Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>(),
          );
          const retryConsumers = yield* Effect.forEach(retryQueues, (queue, index) => {
            let isGate = index === 0;
            return sink
              .consumeProviderEvents(
                Stream.fromQueue(queue).pipe(
                  Stream.tap(() =>
                    ++retryArrivals === 4 ? Deferred.succeed(retryPulled, undefined) : Effect.void,
                  ),
                ),
                (raw) => {
                  if (isGate) {
                    isGate = false;
                    return Deferred.succeed(retryGateStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(retryGateRelease)),
                    );
                  }
                  if (raw.type !== "message.updated") return Effect.void;
                  return sink
                    .write({
                      events: [
                        messageUpdatedEvent(
                          index === 1 ? `created:${threadIds[0]!}` : `retry:ok:${index}`,
                          raw.message,
                          DateTime.add(now, { minutes: index + 5 }),
                        ),
                      ],
                    })
                    .pipe(Effect.asVoid);
                },
                Effect.succeed(false),
                Effect.succeed(true),
              )
              .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
          });

          yield* Queue.offer(retryQueues[0]!, {
            type: "message.updated",
            driver: TEST_PROVIDER_DRIVER,
            message: makeMessage(retryThreads[0]!, MessageId.make("msg:retry-gate"), now),
          });
          yield* Deferred.await(retryGateStarted);
          for (const [index, threadId] of retryThreads.entries()) {
            yield* Queue.offer(retryQueues[index]!, {
              type: "message.updated",
              driver: TEST_PROVIDER_DRIVER,
              message: makeMessage(threadId, MessageId.make(`msg:retry:${index}`), now),
            });
          }
          yield* Deferred.await(retryPulled);
          yield* TestClock.adjust(0);
          yield* Effect.forEach(retryQueues, Queue.end, { discard: true });

          writerBatches.length = 0;
          yield* Deferred.succeed(retryGateRelease, undefined);
          const exits = yield* Effect.forEach(retryConsumers, Fiber.join);
          assert.isTrue(Exit.isSuccess(exits[0]!));
          assert.isTrue(Exit.isFailure(exits[1]!));
          assert.isTrue(Exit.isSuccess(exits[2]!));
          assert.isTrue(writerBatches.every((entry) => entry.atomic));
          assert.strictEqual(writerBatches.length, 4);
          assert.lengthOf(
            (yield* projections.getThreadRecords(retryThreads[0]!, ["messages"])).messages,
            1,
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(retryThreads[1]!, ["messages"])).messages,
            0,
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(retryThreads[2]!, ["messages"])).messages,
            1,
          );
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(retryThreads[1]!)).updatedAt),
            DateTime.toEpochMillis(now),
          );
        }).pipe(
          Effect.provide(EventSink.layer.pipe(Layer.provideMerge(stores))),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ T3CODE_PROVIDER_COMMIT_BATCHING: true }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "materializes deferred provider batches safely across fallbacks, failures, plans, and position reservations",
    () =>
      Effect.gen(function* () {
        const writerBatches: Array<{ readonly atomic: boolean; readonly size: number }> = [];
        const originalPostMessage = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (this: NodeWorkerThreads.Worker, ...args) {
                const [message] = args as [
                  {
                    readonly atomic?: boolean;
                    readonly stmtId?: number;
                    readonly sql?: string;
                    readonly batch?: ReadonlyArray<unknown>;
                  },
                ];
                if (message && ("stmtId" in message || "sql" in message || "batch" in message)) {
                  writerBatches.push({
                    atomic: message.atomic === true,
                    size: message.batch ? message.batch.length : 1,
                  });
                }
                return originalPostMessage.apply(this, args);
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "provider-batch-materialize-" });
        const database = SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"));
        const stores = Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          TurnItemPositionStore.layer,
        ).pipe(Layer.provideMerge(database));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
          const now = yield* DateTime.now;
          const tOrder = ThreadId.make("mat:order");
          const tPlan = ThreadId.make("mat:plan");
          const tDeadPriorOk = ThreadId.make("mat:dead-prior-ok");
          const tDeadStream = ThreadId.make("mat:dead-stream");
          const tDeadAfter = ThreadId.make("mat:dead-after");
          const tTouchPriorDup = ThreadId.make("mat:touch-prior-dup");
          const tTouchCur = ThreadId.make("mat:touch-cur");
          const tRebasePrior = ThreadId.make("mat:rebase-prior");
          const tRebaseFail = ThreadId.make("mat:rebase-fail");
          const tRebaseAfter = ThreadId.make("mat:rebase-after");
          const allThreads = [
            tOrder,
            tPlan,
            tDeadPriorOk,
            tDeadStream,
            tDeadAfter,
            tTouchPriorDup,
            tTouchCur,
            tRebasePrior,
            tRebaseFail,
            tRebaseAfter,
          ];
          yield* sink.write({
            events: allThreads.map((threadId) =>
              threadCreatedEvent(`created:${threadId}`, makeThread(threadId, now)),
            ),
          });
          const orderRun = makeRun(tOrder, RunId.make("run:mat:order"), now, { status: "running" });
          const planRun = makeRun(tPlan, RunId.make("run:mat:plan"), now, { status: "running" });
          yield* sink.write({
            events: [
              runEvent("created:run:order", "run.created", orderRun, now),
              runEvent("created:run:plan", "run.created", planRun, now),
            ],
          });

          const msgEvent = (
            threadId: ThreadId,
            id: string,
            at = now,
            runId?: RunId,
          ): ProviderAdapter.ProviderAdapterEvent => ({
            type: "message.updated",
            driver: TEST_PROVIDER_DRIVER,
            message: makeMessage(threadId, MessageId.make(id), at, runId ? { runId } : undefined),
          });
          const toolItemEvent = (
            itemId: TurnItemId,
            runId: RunId,
          ): ProviderAdapter.ProviderAdapterEvent => ({
            type: "turn_item.updated",
            driver: TEST_PROVIDER_DRIVER,
            turnItem: makeDynamicToolItem(tOrder, itemId, now, { runId, status: "running" }),
          });
          const writeMsg = (
            raw: ProviderAdapter.ProviderAdapterEvent,
            eventId: string,
            at = now,
            onlyIf?: Effect.Effect<boolean>,
          ) =>
            raw.type === "message.updated"
              ? sink
                  .write({
                    ...(onlyIf ? { onlyIf } : {}),
                    events: [messageUpdatedEvent(eventId, raw.message, at)],
                  })
                  .pipe(Effect.asVoid)
              : Effect.void;

          let gateCounter = 0;
          const runProviderBatch = <E>(
            streams: ReadonlyArray<{
              readonly events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
              readonly handle: (
                raw: ProviderAdapter.ProviderAdapterEvent,
                index: number,
              ) => Effect.Effect<void, E>;
            }>,
          ) =>
            Effect.gen(function* () {
              const gateStarted = yield* Deferred.make<void>();
              const gateRelease = yield* Deferred.make<void>();
              const allPulled = yield* Deferred.make<void>();
              const totalEvents = streams.reduce((sum, entry) => sum + entry.events.length, 0);
              let pulls = 0;
              const gateQueue = yield* Queue.unbounded<
                ProviderAdapter.ProviderAdapterEvent,
                Cause.Done
              >();
              const gateConsumer = yield* sink
                .consumeProviderEvents(
                  Stream.fromQueue(gateQueue),
                  () =>
                    Deferred.succeed(gateStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(gateRelease)),
                    ),
                  Effect.succeed(false),
                  Effect.succeed(true),
                )
                .pipe(Effect.forkScoped({ startImmediately: true }));
              const queues = yield* Effect.forEach(streams, () =>
                Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>(),
              );
              const consumers = yield* Effect.forEach(queues, (queue, streamIndex) => {
                let eventIndex = 0;
                return sink
                  .consumeProviderEvents(
                    Stream.fromQueue(queue).pipe(
                      Stream.tap(() =>
                        ++pulls === totalEvents
                          ? Deferred.succeed(allPulled, undefined)
                          : Effect.void,
                      ),
                    ),
                    (raw) => streams[streamIndex]!.handle(raw, eventIndex++),
                    Effect.succeed(false),
                    Effect.succeed(true),
                  )
                  .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
              });
              yield* Queue.offer(gateQueue, {
                type: "node.updated",
                driver: TEST_PROVIDER_DRIVER,
                node: makeNode(tOrder, NodeId.make(`node:gate:${++gateCounter}`), now),
              });
              yield* Queue.end(gateQueue);
              yield* Deferred.await(gateStarted);
              for (const [index, entry] of streams.entries()) {
                yield* Queue.offerAll(queues[index]!, entry.events);
              }
              yield* Deferred.await(allPulled);
              yield* Effect.forEach(queues, Queue.end, { discard: true });
              yield* TestClock.adjust(0);
              writerBatches.length = 0;
              yield* Deferred.succeed(gateRelease, undefined);
              yield* Fiber.join(gateConsumer);
              return yield* Effect.forEach(consumers, Fiber.join);
            });

          // 1. Staged turn-item.updated + TurnItemPositionStore.reserve stay 1 atomic IPC and preserve
          // ordinal order; direct TurnItemPositionStore.allocate materializes staged items first.
          const itemA = TurnItemId.make("item:order:a");
          const itemB = TurnItemId.make("item:order:b");
          const [reserveExit] = yield* runProviderBatch([
            {
              events: [
                toolItemEvent(itemA, orderRun.id),
                toolItemEvent(itemB, orderRun.id),
                msgEvent(tOrder, "msg:order:b-flush", now, orderRun.id),
              ],
              handle: (raw) =>
                Effect.gen(function* () {
                  if (raw.type === "turn_item.updated" && raw.turnItem.id === itemA) {
                    yield* sink.write({
                      events: [turnItemUpdatedEvent("order:a", raw.turnItem, now)],
                    });
                  } else if (raw.type === "turn_item.updated" && raw.turnItem.id === itemB) {
                    yield* positions.reserve({
                      threadId: tOrder,
                      turnItemId: itemB,
                      runId: orderRun.id,
                    });
                  } else {
                    yield* sink.write({
                      events: [
                        turnItemUpdatedEvent(
                          "order:b",
                          makeDynamicToolItem(tOrder, itemB, now, {
                            runId: orderRun.id,
                            status: "completed",
                          }),
                          now,
                        ),
                      ],
                    });
                  }
                }),
            },
          ]);
          assert.isTrue(Exit.isSuccess(reserveExit!));
          assert.strictEqual(writerBatches.length, 1);
          assert.isTrue(writerBatches[0]!.atomic);

          const itemC = TurnItemId.make("item:order:c");
          const itemD = TurnItemId.make("item:order:d");
          let allocatedD = -1;
          const [allocateExit] = yield* runProviderBatch([
            {
              events: [toolItemEvent(itemC, orderRun.id), toolItemEvent(itemD, orderRun.id)],
              handle: (raw) =>
                raw.type === "turn_item.updated" && raw.turnItem.id === itemC
                  ? sink
                      .write({ events: [turnItemUpdatedEvent("order:c", raw.turnItem, now)] })
                      .pipe(Effect.asVoid)
                  : Effect.gen(function* () {
                      allocatedD = yield* positions.allocate({
                        threadId: tOrder,
                        turnItemId: itemD,
                        runId: orderRun.id,
                      });
                      yield* sink.write({
                        events: [
                          turnItemUpdatedEvent(
                            "order:d",
                            makeDynamicToolItem(tOrder, itemD, now, {
                              runId: orderRun.id,
                              status: "completed",
                            }),
                            now,
                          ),
                        ],
                      });
                    }),
            },
          ]);
          assert.isTrue(Exit.isSuccess(allocateExit!));
          const orderedItems = (yield* projections.getThreadRecords(tOrder, ["turnItems"]))
            .turnItems;
          const ordinalOf = (id: TurnItemId) =>
            orderedItems.find((item) => item.id === id)?.ordinal ?? -1;
          assert.isBelow(ordinalOf(itemA), ordinalOf(itemB));
          assert.isBelow(ordinalOf(itemC), ordinalOf(itemD));
          assert.strictEqual(allocatedD, ordinalOf(itemD));

          // 2. plan.updated is not deferred, so a subsequent plan.updated reads the earlier plan.
          const planId = PlanId.make("plan:mat:1");
          const planNodeId = NodeId.make("node:mat:plan");
          let seenPreviousStatus: string | undefined;
          const makePlanEvent = (
            status: "active" | "completed",
          ): ProviderAdapter.ProviderAdapterEvent => ({
            type: "plan.updated",
            driver: TEST_PROVIDER_DRIVER,
            plan: {
              id: planId,
              threadId: tPlan,
              runId: planRun.id,
              nodeId: planNodeId,
              status,
              kind: "todo_list",
              steps: [],
            },
          });
          const [planExit] = yield* runProviderBatch([
            {
              events: [
                makePlanEvent("active"),
                msgEvent(tPlan, "msg:plan-between", now, planRun.id),
                makePlanEvent("completed"),
              ],
              handle: (raw, index) =>
                raw.type === "plan.updated"
                  ? Effect.gen(function* () {
                      if (index === 2) {
                        seenPreviousStatus = (yield* projections.getPlan(tPlan, planId))?.status;
                      }
                      yield* sink.write({
                        events: [
                          {
                            id: EventId.make(`plan:mat:${index + 1}`),
                            type: "plan.updated",
                            threadId: tPlan,
                            runId: planRun.id,
                            nodeId: planNodeId,
                            driver: TEST_PROVIDER_DRIVER,
                            occurredAt: now,
                            payload: raw.plan,
                          },
                        ],
                      });
                    })
                  : writeMsg(raw, "plan:between"),
            },
          ]);
          assert.isTrue(Exit.isSuccess(planExit!));
          assert.strictEqual(seenPreviousStatus, "active");

          // 3. Prior constraint fallback rolls back earlier inserts, skips a current unit whose stream
          // already failed, and lets subsequent units run nested sql.withTransaction cleanly.
          const deadPriorAt = DateTime.add(now, { minutes: 3 });
          const deadExits = yield* runProviderBatch([
            {
              events: [msgEvent(tDeadPriorOk, "msg:dead-prior-ok", deadPriorAt)],
              handle: (raw) => writeMsg(raw, "dead:prior-ok", deadPriorAt),
            },
            {
              events: [msgEvent(tDeadStream, "msg:dead-1"), msgEvent(tDeadStream, "msg:dead-2")],
              handle: (raw, index) => {
                if (raw.type !== "message.updated") return Effect.void;
                if (index === 0) return writeMsg(raw, `created:${tOrder}`);
                return Effect.gen(function* () {
                  yield* sink.write({
                    events: [
                      messageUpdatedEvent(
                        "dead:cur-staged",
                        makeMessage(tDeadStream, MessageId.make("msg:dead-staged"), now),
                        DateTime.add(now, { minutes: 4 }),
                      ),
                    ],
                  });
                  yield* writeMsg(raw, "dead:cur-mat", now, Effect.succeed(true));
                });
              },
            },
            {
              events: [msgEvent(tDeadAfter, "msg:dead-after")],
              handle: (raw) => writeMsg(raw, "dead:after", now, Effect.succeed(true)),
            },
          ]);
          assert.isTrue(Exit.isSuccess(deadExits[0]!));
          assert.isTrue(Exit.isFailure(deadExits[1]!));
          assert.isTrue(Exit.isSuccess(deadExits[2]!));
          assert.lengthOf(
            (yield* projections.getThreadRecords(tDeadPriorOk, ["messages"])).messages,
            1,
          );
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(tDeadPriorOk)).updatedAt),
            DateTime.toEpochMillis(deadPriorAt),
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tDeadStream, ["messages"])).messages,
            0,
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tDeadAfter, ["messages"])).messages,
            1,
          );

          // 4. Single-group prior fallback isolates the failed prior unit and restores active current
          // unit threadTouches cleared during fallback.
          const curTouchAt = DateTime.add(now, { minutes: 6 });
          const touchExits = yield* runProviderBatch([
            {
              events: [msgEvent(tTouchPriorDup, "msg:touch-dup")],
              handle: (raw) => writeMsg(raw, `created:${tOrder}`),
            },
            {
              events: [msgEvent(tTouchCur, "msg:touch-cur", curTouchAt)],
              handle: (raw) =>
                raw.type === "message.updated"
                  ? Effect.gen(function* () {
                      yield* writeMsg(raw, "touch:cur-staged", curTouchAt);
                      yield* sink.write({
                        onlyIf: Effect.succeed(true),
                        events: [
                          {
                            ...nodeUpdatedEvent(
                              "touch:cur-mat",
                              makeNode(tTouchCur, NodeId.make("node:touch-cur"), now),
                              now,
                            ),
                            cleanup: true,
                          },
                        ],
                      });
                    })
                  : Effect.void,
            },
          ]);
          assert.isTrue(Exit.isFailure(touchExits[0]!));
          assert.isTrue(Exit.isSuccess(touchExits[1]!));
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(tTouchCur)).updatedAt),
            DateTime.toEpochMillis(curTouchAt),
          );

          // 5. When the first unit to materialize later fails, prior committed writes, published events,
          // and thread timestamps are preserved while the failed unit rolls back cleanly.
          const rebasePriorAt = DateTime.add(now, { minutes: 9 });
          const rebaseAfterAt = DateTime.add(now, { minutes: 10 });
          const highWater = yield* sink.latestSequence();
          const liveStream = yield* sink.stream({ afterSequence: highWater }).pipe(
            Stream.takeUntil((stored) => stored.event.id === EventId.make("rebase:after")),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );
          const rebaseExits = yield* runProviderBatch([
            {
              events: [msgEvent(tRebasePrior, "msg:rebase-prior", rebasePriorAt)],
              handle: (raw) => writeMsg(raw, "rebase:prior", rebasePriorAt),
            },
            {
              events: [msgEvent(tRebaseFail, "msg:rebase-fail")],
              handle: (raw) =>
                raw.type === "message.updated"
                  ? Effect.gen(function* () {
                      yield* writeMsg(
                        raw,
                        "rebase:fail-staged",
                        DateTime.add(now, { minutes: 11 }),
                      );
                      yield* sink.write({
                        onlyIf: Effect.succeed(true),
                        events: [
                          nodeUpdatedEvent(
                            "rebase:fail-mat",
                            makeNode(tRebaseFail, NodeId.make("node:rebase-fail"), now),
                            now,
                          ),
                        ],
                      });
                      return yield* Effect.fail("injected-unit-failure");
                    })
                  : Effect.void,
            },
            {
              events: [msgEvent(tRebaseAfter, "msg:rebase-after", rebaseAfterAt)],
              handle: (raw) => writeMsg(raw, "rebase:after", rebaseAfterAt),
            },
          ]);
          assert.isTrue(Exit.isSuccess(rebaseExits[0]!));
          assert.isTrue(Exit.isFailure(rebaseExits[1]!));
          assert.isTrue(Exit.isSuccess(rebaseExits[2]!));
          assert.deepEqual(
            Array.from(yield* Fiber.join(liveStream), (stored) => stored.event.id),
            [EventId.make("rebase:prior"), EventId.make("rebase:after")],
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tRebasePrior, ["messages"])).messages,
            1,
          );
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(tRebasePrior)).updatedAt),
            DateTime.toEpochMillis(rebasePriorAt),
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tRebaseFail, ["messages"])).messages,
            0,
          );
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(tRebaseFail)).updatedAt),
            DateTime.toEpochMillis(now),
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tRebaseAfter, ["messages"])).messages,
            1,
          );

          // 6. When the final unit in a mixed batch materializes and fails (with no trailing unit),
          // prior committed events still publish, advance projection metadata, and keep timestamps.
          const rebaseTailPriorAt = DateTime.add(now, { minutes: 12 });
          const tailHighWater = yield* sink.latestSequence();
          const tailLiveStream = yield* sink
            .stream({ afterSequence: tailHighWater })
            .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
          const tailExits = yield* runProviderBatch([
            {
              events: [msgEvent(tRebasePrior, "msg:rebase-tail-prior", rebaseTailPriorAt)],
              handle: (raw) => writeMsg(raw, "rebase:tail-prior", rebaseTailPriorAt),
            },
            {
              events: [msgEvent(tRebaseFail, "msg:rebase-tail-fail")],
              handle: (raw) =>
                raw.type === "message.updated"
                  ? Effect.gen(function* () {
                      yield* writeMsg(
                        raw,
                        "rebase:tail-fail-staged",
                        DateTime.add(now, { minutes: 13 }),
                      );
                      yield* sink.write({
                        onlyIf: Effect.succeed(true),
                        events: [
                          nodeUpdatedEvent(
                            "rebase:tail-fail-mat",
                            makeNode(tRebaseFail, NodeId.make("node:rebase-tail-fail"), now),
                            now,
                          ),
                        ],
                      });
                      return yield* Effect.fail("injected-final-unit-failure");
                    })
                  : Effect.void,
            },
          ]);
          assert.isTrue(Exit.isSuccess(tailExits[0]!));
          assert.isTrue(Exit.isFailure(tailExits[1]!));
          const tailPublished = Array.from(yield* Fiber.join(tailLiveStream));
          assert.deepEqual(
            tailPublished.map((stored) => stored.event.id),
            [EventId.make("rebase:tail-prior")],
          );
          const [metaRow] = yield* sql<{ readonly last_sequence: number }>`
            SELECT last_sequence
            FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'thread-projections'
          `;
          assert.strictEqual(metaRow?.last_sequence, tailPublished[0]!.sequence);
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(tRebasePrior)).updatedAt),
            DateTime.toEpochMillis(rebaseTailPriorAt),
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tRebasePrior, ["messages"])).messages,
            2,
          );
          assert.lengthOf(
            (yield* projections.getThreadRecords(tRebaseFail, ["messages"])).messages,
            0,
          );
          assert.strictEqual(
            DateTime.toEpochMillis((yield* projections.getThread(tRebaseFail)).updatedAt),
            DateTime.toEpochMillis(now),
          );
        }).pipe(
          Effect.provide(EventSink.layer.pipe(Layer.provideMerge(stores))),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ T3CODE_PROVIDER_COMMIT_BATCHING: true }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("groups shutdown commits across batches and stays idempotent", () => {
    let commits = 0;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (span.name === "COMMIT") commits++;
        };
        return span;
      },
    });

    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threads = Array.from({ length: 65 }, (_, i) =>
        ThreadId.make(`shutdown-group:${String(i).padStart(2, "0")}`),
      );
      const sharedSession = makeProviderSession(ProviderSessionId.make("shutdown-shared"), now);

      yield* sink.write({
        events: threads.flatMap((threadId, i): OrchestrationV2DomainEvent[] => [
          threadCreatedEvent(`shutdown-create:${i}`, makeThread(threadId, now)),
          ...(i < 2
            ? [
                {
                  id: EventId.make(`shutdown-session:${i}`),
                  type: "provider-session.attached" as const,
                  threadId,
                  occurredAt: now,
                  payload: sharedSession,
                },
              ]
            : []),
          providerThreadUpdatedEvent(
            `shutdown-provider:${i}`,
            makeProviderThread(threadId, ProviderThreadId.make(`shutdown-provider:${i}`), now, {
              providerSessionId: i < 2 ? sharedSession.id : null,
              status: i === 1 || i === 32 ? "idle" : "active",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            }),
          ),
        ]),
      });
      yield* outbox.enqueue(
        threads.map((threadId, i) => ({
          id: `shutdown-effect:${i}`,
          commandId: CommandId.make(`shutdown-command:${i}`),
          threadId,
          request: { type: "provider-turn.start" as const, runId: RunId.make(`shutdown-run:${i}`) },
        })),
      );

      let eventlessNotifications = 0;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(ServerSettings.layerTest()),
        Effect.provideService(EffectOutbox.EffectOutboxV2, {
          ...outbox,
          signalCancellations: (ids) =>
            Effect.gen(function* () {
              assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
              eventlessNotifications += ids.length;
              yield* outbox.signalCancellations(ids);
            }),
        }),
      );

      commits = 0;
      yield* recovery.reconcile("shutdown");
      assert.equal(commits, 3);

      const receipts =
        yield* sql`SELECT aggregate_id FROM orchestration_command_receipts WHERE command_type = 'provider-runtime.reconcile' ORDER BY aggregate_id`;
      assert.deepEqual(
        receipts.map((row) => row.aggregate_id),
        threads.filter((_, i) => i !== 1 && i !== 32),
      );
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
      assert.equal(eventlessNotifications, 2);
      for (const [i] of threads.entries()) {
        assert.equal(
          Option.getOrThrow(yield* outbox.get(`shutdown-effect:${i}`)).status,
          "cancelled",
        );
      }
      assert.equal(
        (yield* events.read({ afterSequence: 0 }).pipe(Stream.runCollect)).filter(
          (entry) =>
            entry.event.type === "provider-session.updated" &&
            entry.event.payload.id === sharedSession.id,
        ).length,
        1,
      );

      const highWater = yield* sink.latestSequence();
      yield* recovery.reconcile("shutdown");
      assert.equal(yield* sink.latestSequence(), highWater);
    }).pipe(
      Effect.provide(Layer.fresh(layerTest)),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
  });
});

it.layer(layerTest)("EventSinkV2 streaming, guards, and atomicity", (it) => {
  it.effect("projects oversized tool bodies once before replay and live RPC retention", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:large-stream-body"), now);
      const output = {
        content: [{ type: "text", text: "first line\n" + "x".repeat(9 * 1024 * 1024) }],
      };
      const tool = makeDynamicToolItem(thread.id, TurnItemId.make("tool:large-stream-body"), now, {
        status: "running",
        title: "Large tool",
        toolName: "mcp__large_tool",
        input: { query: "details" },
        output,
      });

      const [created] = yield* sink.write({
        events: [
          threadCreatedEvent("event:large-stream-body:created", thread),
          turnItemUpdatedEvent("event:large-stream-body:replay", tool),
        ],
      });
      const subscribe = () =>
        Stream.toPull(
          sink.stream({
            threadId: thread.id,
            afterSequence: created!.sequence,
            bounded: true,
          }),
        );
      const pull = yield* subscribe();
      const other = yield* subscribe();
      const replay = yield* pull;
      assert.lengthOf(replay, 1);
      assert.lengthOf(yield* other, 1);
      assert.equal(replay[0]!.event.type, "turn-item.updated");
      assert.isBelow(Buffer.byteLength(yield* encodeJson(replay)), 4_000);

      const stringify = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(JSON, "stringify")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const [completed] = yield* sink.write({
        events: [
          turnItemUpdatedEvent("event:large-stream-body:live", {
            ...tool,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      const live = yield* pull;
      const otherLive = yield* other;
      assert.deepEqual(
        live.map((stored) => stored.sequence),
        [completed!.sequence],
      );
      // Both subscribers share one projected copy and the live budget estimates size without JSON.stringify.
      assert.strictEqual(otherLive[0], live[0]);
      assert.isEmpty(
        stringify.mock.calls.filter(([value]) => value === live[0] || value === otherLive[0]),
      );
      assert.isBelow(Buffer.byteLength(yield* encodeJson(live)), 4_000);
      for (const stored of [...replay, ...live]) {
        if (
          stored.event.type !== "turn-item.updated" ||
          stored.event.payload.type !== "dynamic_tool"
        ) {
          assert.fail("Expected dynamic_tool turn-item.updated event");
        }
        assert.notProperty(stored.event.payload, "output");
      }

      const persisted = yield* store.read({ threadId: thread.id }).pipe(Stream.runCollect);
      const fullEvent = persisted.find((stored) => stored.sequence === completed!.sequence)!.event;
      if (fullEvent.type !== "turn-item.updated" || fullEvent.payload.type !== "dynamic_tool") {
        assert.fail("Expected persisted dynamic_tool turn-item.updated event");
      }
      assert.deepEqual(fullEvent.payload.output, output);
      const detail = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
        (item) => item.id === tool.id,
      );
      if (detail?.type !== "dynamic_tool") {
        assert.fail("Expected projected dynamic_tool turn item");
      }
      assert.deepEqual(detail.output, output);
    }),
  );

  it.effect("bounds live events while the high-water query is blocked for RPC subscribers", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blocked-high-water"), now);
      const [created] = yield* sink.write({
        events: [threadCreatedEvent("event:blocked-high-water:created", thread)],
      });
      const readStarted = yield* Deferred.make<void>();
      const readClosed = yield* Deferred.make<void>();
      const blockHighWater: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        return query.includes("FROM orchestration_events") && query.includes("MAX(sequence)")
          ? Deferred.succeed(readStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(readClosed, undefined)),
              Effect.as(statement),
            )
          : Effect.succeed(statement);
      };

      const reader = yield* sink
        .stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true })
        .pipe(
          Stream.provideService(Statement.CurrentTransformer, blockHighWater),
          Stream.runDrain,
          Effect.result,
          Effect.forkScoped,
        );
      yield* Deferred.await(readStarted);
      yield* sink.write({
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
          id: EventId.make(`event:blocked-high-water:${index}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, title: `Updated ${index}` },
        })),
      });
      yield* Deferred.await(readClosed);
      const result = yield* Fiber.join(reader);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "EventSinkStreamError");
        assert.isTrue(isLiveStreamBufferError(result.failure.cause));
      }
    }),
  );

  it.effect(
    "keeps internal streams subscribed while replay is blocked beyond the RPC buffer cap",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:internal-stream-burst"), now);
        const [created] = yield* sink.write({
          events: [threadCreatedEvent("event:internal-stream-burst:created", thread)],
        });
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        const blockHighWater: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          return query.includes("MAX(sequence)") && query.includes("FROM orchestration_events")
            ? Deferred.succeed(readStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRead)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };
        const eventCount = LIVE_STREAM_MAX_ITEMS + 1;
        const reader = yield* sink
          .stream({ threadId: thread.id, afterSequence: created!.sequence })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, blockHighWater),
            Stream.take(eventCount),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Deferred.await(readStarted);
        const written = yield* sink.write({
          events: Array.from({ length: eventCount }, (_, index) => ({
            id: EventId.make(`event:internal-stream-burst:${index}`),
            type: "thread.metadata-updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, title: `Updated ${index}` },
          })),
        });
        yield* Deferred.succeed(releaseRead, undefined);
        assert.deepEqual(
          (yield* Fiber.join(reader)).map((event) => event.sequence),
          written.map((event) => event.sequence),
        );
      }),
  );

  it.effect("filters worker replay and live queues without losing matching events", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:filtered-worker"), now);
      const other = makeThread(ThreadId.make("thread:filtered-worker-other"), now);
      const run = makeRun(thread.id, RunId.make("run:filtered-worker"), now);
      const otherRun = makeRun(other.id, RunId.make("run:filtered-worker-other"), now);

      const history = yield* sink.write({
        events: [
          threadCreatedEvent("event:filtered-worker:created", thread),
          threadCreatedEvent("event:filtered-worker:other", other),
          runEvent("event:filtered-worker:history", "run.updated", run),
          runEvent("event:filtered-worker:other-history", "run.updated", otherRun),
        ],
      });
      const original = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE sequence = ${history[0]!.sequence}
      `;
      yield* Effect.acquireRelease(
        sql`UPDATE orchestration_events SET payload_json = 'unreadable unrelated payload'
            WHERE sequence = ${history[0]!.sequence}`,
        () =>
          sql`UPDATE orchestration_events SET payload_json = ${original[0]!.payload_json}
              WHERE sequence = ${history[0]!.sequence}`.pipe(Effect.orDie),
      );

      const pull = yield* Stream.toPull(
        sink.stream({ threadId: thread.id, eventType: "run.updated" }),
      );
      assert.deepEqual(
        (yield* pull).map((stored) => stored.sequence),
        [history[2]!.sequence],
      );
      // Closing a viewer must leave the worker subscribed to the same thread.
      yield* sink
        .stream({ threadId: thread.id, afterSequence: history[0]!.sequence, bounded: true })
        .pipe(Stream.runHead);

      yield* sink.write({
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
          id: EventId.make(`event:filtered-worker:output:${index}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, title: `Output ${index}` },
        })),
      });
      const live = yield* sink.write({
        events: [
          runEvent("event:filtered-worker:live:1", "run.updated", {
            ...run,
            status: "interrupted",
          }),
          runEvent("event:filtered-worker:other-live", "run.updated", {
            ...otherRun,
            status: "interrupted",
          }),
          runEvent("event:filtered-worker:live:2", "run.updated", { ...run, status: "failed" }),
        ],
      });
      assert.deepEqual(
        (yield* pull).map((stored) => stored.sequence),
        [live[0]!.sequence, live[2]!.sequence],
      );
    }),
  );

  it.effect(
    "paginates catch-up beyond the event-store read limit and hands off cleanly to live",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:foundation-large-catch-up");
        const thread = makeThread(threadId, now);
        const eventCount = 1_005;
        const writtenCatchUp = yield* eventSink.write({
          events: [
            threadCreatedEvent("event:foundation-catch-up:0", thread),
            ...Array.from({ length: eventCount - 1 }, (_, index) => ({
              id: EventId.make(`event:foundation-catch-up:${index + 1}`),
              type: "thread.metadata-updated" as const,
              threadId,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              occurredAt: now,
              payload: { ...thread, title: `Catch-up update ${index + 1}` },
            })),
          ],
        });
        const replayed = yield* eventSink.stream({ threadId, afterSequence: 0 }).pipe(
          Stream.take(eventCount),
          Stream.runCollect,
          Effect.map((events) => Array.from(events)),
        );
        assert.lengthOf(replayed, eventCount);
        assert.deepEqual(
          replayed.map((stored) => stored.sequence),
          writtenCatchUp.map((stored) => stored.sequence),
        );

        let afterSequence = writtenCatchUp.at(-1)!.sequence;
        for (let index = 1; index <= 16; index += 1) {
          const nextEvent = {
            id: EventId.make(`event:foundation-stream-race:${index}`),
            type: "thread.metadata-updated" as const,
            threadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: { ...thread, title: `Race update ${index}` },
          } satisfies OrchestrationV2DomainEvent;
          const reader = yield* eventSink
            .stream({ threadId, afterSequence })
            .pipe(Stream.runHead, Effect.forkChild);
          yield* Effect.yieldNow;
          const written = yield* eventSink.write({ events: [nextEvent] });
          const received = yield* Fiber.join(reader);
          assert.isTrue(Option.isSome(received));
          if (Option.isSome(received)) {
            assert.equal(received.value.sequence, written[0]!.sequence);
            afterSequence = written[0]!.sequence;
          }
        }
      }),
  );

  it.effect(
    "rolls back events, projections, receipts, and effects after a projection failure",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const commandId = CommandId.make("command:foundation-atomic-failure");
        const threadId = ThreadId.make("thread:foundation-atomic-failure");
        const scopeId = CheckpointScopeId.make("scope:foundation-atomic-failure");

        const duplicateScopeOrdinalEvents = [1, 2].map(
          (index) =>
            ({
              id: EventId.make(`event:foundation-atomic-failure:${index}`),
              type: "checkpoint.captured",
              threadId,
              occurredAt: now,
              payload: {
                id: CheckpointId.make(`checkpoint:foundation-atomic-failure:${index}`),
                threadId,
                scopeId,
                runId: null,
                nodeId: NodeId.make("node:foundation-atomic-failure"),
                parentCheckpointId: null,
                ordinalWithinScope: 1,
                appRunOrdinal: null,
                ref: CheckpointRef.make(`checkpoint-ref:foundation-atomic-failure:${index}`),
                status: "ready" as const,
                files: [],
                capturedAt: now,
              },
            }) satisfies OrchestrationV2DomainEvent,
        );

        const exit = yield* Effect.exit(
          eventSink.commitCommand({
            commandId,
            threadId,
            commandType: "checkpoint.atomicity-test",
            acceptedAt: now,
            events: duplicateScopeOrdinalEvents,
            effects: [
              {
                id: "effect:foundation-atomic-failure",
                commandId,
                threadId,
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("run:foundation-atomic-failure"),
                },
              },
            ],
          }),
        );
        assert.equal(exit._tag, "Failure");
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        assert.deepEqual(
          yield* eventStore.readByCommandId({ commandId }).pipe(
            Stream.runCollect,
            Effect.map((events) => Array.from(events)),
          ),
          [],
        );
        const checkpointRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId}
        `;
        assert.equal(checkpointRows[0]?.count, 0);
      }),
  );

  it.effect("does not publish a stale provider start after an interrupt wins", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-stale-provider-start");
      const runId = RunId.make("run:foundation-stale-provider-start");
      const attemptId = RunAttemptId.make("run-attempt:foundation-stale-provider-start");
      const startingRun = makeRun(threadId, runId, now, {
        activeAttemptId: attemptId,
        status: "starting",
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:foundation-stale-provider-start:thread",
            makeThread(threadId, now),
          ),
          runEvent("event:foundation-stale-provider-start:run", "run.created", startingRun),
        ],
      });

      const captureEffect = {
        id: "effect:foundation-current-capture",
        commandId: CommandId.make("command:foundation-current-capture"),
        threadId,
        request: {
          type: "checkpoint.capture" as const,
          runId,
          scopeId: CheckpointScopeId.make("scope:foundation-current-capture"),
        },
      };
      assert.isTrue(
        (yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          events: [],
          effects: [captureEffect],
        })).committed,
      );
      assert.isTrue(Option.isSome(yield* outbox.get(captureEffect.id)));
      yield* outbox.awaitAvailable("housekeeping");

      const staleCaptureEffect = { ...captureEffect, id: "effect:foundation-stale-capture" };
      const reachedPrecommitGap = yield* Deferred.make<void>();
      const releaseStaleStart = yield* Deferred.make<void>();
      const providerStartCount = yield* Ref.make(0);
      const staleStartFiber = yield* Effect.gen(function* () {
        yield* Deferred.succeed(reachedPrecommitGap, undefined);
        yield* Deferred.await(releaseStaleStart);
        const result = yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          effects: [staleCaptureEffect],
          events: [
            runEvent("event:foundation-stale-provider-start:running", "run.updated", {
              ...startingRun,
              status: "running",
              startedAt: now,
            }),
          ],
        });
        if (result.committed) yield* Ref.update(providerStartCount, (count) => count + 1);
        return result;
      }).pipe(Effect.forkChild);

      yield* Deferred.await(reachedPrecommitGap);
      const interruptedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          runEvent(
            "event:foundation-stale-provider-start:cancelled",
            "run.updated",
            { ...startingRun, status: "cancelled", completedAt: interruptedAt },
            interruptedAt,
          ),
        ],
      });
      yield* Deferred.succeed(releaseStaleStart, undefined);

      const staleResult = yield* Fiber.join(staleStartFiber);
      assert.isFalse(staleResult.committed);
      assert.isTrue(Option.isNone(yield* outbox.get(staleCaptureEffect.id)));
      assert.deepEqual(staleResult.storedEvents, []);
      assert.equal(yield* Ref.get(providerStartCount), 0);
      assert.equal(
        (yield* projectionStore.getThreadProjection(threadId)).runs[0]?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("refuses a run-current write once an unpaired interrupt request is stored", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-interrupt-guard");
      const runId = RunId.make("run:foundation-interrupt-guard");
      const attemptId = RunAttemptId.make("run-attempt:foundation-interrupt-guard");
      const requestId = TurnItemId.make("turn-item:foundation-interrupt-guard:request");
      const resultId = TurnItemId.make("turn-item:foundation-interrupt-guard:result");
      const run = makeRun(threadId, runId, now, { activeAttemptId: attemptId, status: "running" });

      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:foundation-interrupt-guard:thread", makeThread(threadId, now)),
          runEvent("event:foundation-interrupt-guard:run", "run.created", run),
        ],
      });
      const signalItem = (id: TurnItemId, type: "run_interrupt_request" | "run_interrupt_result") =>
        turnItemUpdatedEvent(`event:${id}`, {
          id,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Interrupt",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type,
          message: "Stopped",
        });
      const completeRun = (suffix: string) =>
        eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running",
          unlessInterruptRequested: { requestId, resultId },
          events: [
            runEvent(`event:foundation-interrupt-guard:waiting:${suffix}`, "run.updated", {
              ...run,
              status: "waiting",
            }),
          ],
        });

      yield* eventSink.write({ events: [signalItem(requestId, "run_interrupt_request")] });
      const refused = yield* completeRun("refused");
      assert.isFalse(refused.committed);
      assert.deepEqual(refused.storedEvents, []);

      yield* eventSink.write({ events: [signalItem(resultId, "run_interrupt_result")] });
      assert.isTrue((yield* completeRun("paired")).committed);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("guards post-terminal provider-thread writes by attempt and run ordinal", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-provider-thread-owner");
      const runId = RunId.make("run:foundation-provider-thread-owner");
      const attemptId = RunAttemptId.make("attempt:foundation-provider-thread-owner");
      const replacementAttemptId = RunAttemptId.make(
        "attempt:foundation-provider-thread-owner:replacement",
      );
      const rootNodeId = NodeId.make("node:foundation-provider-thread-owner");
      const providerThreadId = ProviderThreadId.make(
        "provider-thread:foundation-provider-thread-owner",
      );
      const run = makeRun(threadId, runId, now, {
        providerThreadId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "completed",
      });
      const baseProviderThread = makeProviderThread(threadId, providerThreadId, now, {
        pendingBackgroundTasks: [
          { taskId: "bg-owner", description: "sleep 20", kind: "command" as const },
        ],
      });

      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:foundation-provider-thread-owner:thread",
            makeThread(threadId, now),
          ),
          runEvent("event:foundation-provider-thread-owner:run", "run.created", run),
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:provider-thread",
            baseProviderThread,
          ),
        ],
      });

      const ownedClear = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: attemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadUpdatedEvent("event:foundation-provider-thread-owner:clear", {
            ...baseProviderThread,
            pendingBackgroundTasks: [],
          }),
        ],
      });
      assert.isTrue(ownedClear.committed);
      assert.lengthOf(ownedClear.storedEvents, 1);

      const afterReplacement = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          runEvent(
            "event:foundation-provider-thread-owner:replacement-attempt",
            "run.updated",
            { ...run, activeAttemptId: replacementAttemptId, status: "running" },
            afterReplacement,
          ),
        ],
      });

      const supersededAttemptWrite = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: attemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:superseded-attempt",
            {
              ...baseProviderThread,
              status: "active",
              pendingBackgroundTasks: [
                { taskId: "bg-superseded", description: "should not land", kind: "command" },
              ],
              updatedAt: afterReplacement,
            },
            afterReplacement,
          ),
        ],
      });
      assert.isFalse(supersededAttemptWrite.committed);
      assert.deepEqual(supersededAttemptWrite.storedEvents, []);

      yield* eventSink.write({
        events: [
          runEvent(
            "event:foundation-provider-thread-owner:replacement-completed",
            "run.updated",
            { ...run, activeAttemptId: replacementAttemptId },
            afterReplacement,
          ),
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:newer-run",
            {
              ...baseProviderThread,
              lastRunOrdinal: 2,
              status: "active",
              pendingBackgroundTasks: [],
              updatedAt: afterReplacement,
            },
            afterReplacement,
          ),
        ],
      });

      const staleOrdinalWrite = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: replacementAttemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:stale-ordinal",
            baseProviderThread,
            afterReplacement,
          ),
        ],
      });
      assert.isFalse(staleOrdinalWrite.committed);
      assert.deepEqual(staleOrdinalWrite.storedEvents, []);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      assert.isDefined(providerThread);
      assert.equal(providerThread?.lastRunOrdinal, 2);
      assert.equal(providerThread?.status, "active");
      assert.deepEqual(providerThread?.pendingBackgroundTasks ?? [], []);
    }),
  );
});

describe("EventSinkV2 commit ordering and interruption consistency", () => {
  it.effect.each(["direct", "provider-batch", "cancel-provider-batch"] as const)(
    "publishes live events in commit order across concurrent writers with %s",
    (mode) =>
      Effect.gen(function* () {
        const firstCommitted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const layerPausingOutbox = Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.gen(function* () {
            const delegate = yield* EffectOutbox.EffectOutboxV2;
            return EffectOutbox.EffectOutboxV2.of({
              ...delegate,
              notifyAvailable: (lanes, count) =>
                Deferred.succeed(firstCommitted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFirst)),
                  Effect.andThen(delegate.notifyAvailable(lanes, count)),
                ),
            });
          }),
        ).pipe(Layer.provide(layerEffectOutbox));
        const layerEventSink = EventSink.layerFromStores.pipe(
          Layer.provideMerge(layerStores),
          Layer.provide(
            Layer.mergeAll(
              layerPausingOutbox,
              layerCommandReceiptStore,
              ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
              TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
              ThreadViewers.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const now = yield* DateTime.now;
          const first = makeThread(ThreadId.make("thread:foundation-publish-order:first"), now);
          const second = makeThread(ThreadId.make("thread:foundation-publish-order:second"), now);
          const highWater = yield* eventSink.latestSequence();
          const published = yield* eventSink
            .stream({ afterSequence: highWater })
            .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));

          const firstWrite = yield* eventSink
            .writeWithEffects({
              events: [threadCreatedEvent("event:foundation-publish-order:first", first)],
              effects: [
                {
                  id: "effect:foundation-publish-order:first",
                  commandId: CommandId.make("command:foundation-publish-order:first"),
                  threadId: first.id,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(
              (write) => (mode === "direct" ? write : eventSink.withProviderBatch(write)),
              Effect.forkScoped,
            );
          yield* Deferred.await(firstCommitted);
          const secondWrite = yield* eventSink
            .write({
              events: [threadCreatedEvent("event:foundation-publish-order:second", second)],
            })
            .pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;
          const interrupted =
            mode === "cancel-provider-batch"
              ? yield* Fiber.interrupt(firstWrite).pipe(
                  Effect.forkScoped({ startImmediately: true }),
                )
              : undefined;
          yield* Deferred.succeed(releaseFirst, undefined);
          if (interrupted !== undefined) yield* Fiber.join(interrupted);
          else yield* Fiber.join(firstWrite);
          yield* Fiber.join(secondWrite);

          const delivered = Array.from(yield* Fiber.join(published));
          const persisted = Array.from(
            yield* eventStore.read({ afterSequence: highWater }).pipe(Stream.runCollect),
          );
          assert.deepEqual(
            delivered.map((stored) => [stored.sequence, stored.event.id]),
            persisted.map((stored) => [stored.sequence, stored.event.id]),
          );
          assert.deepEqual(
            new Set(persisted.map((stored) => stored.event.id)),
            new Set([
              "event:foundation-publish-order:first",
              "event:foundation-publish-order:second",
            ]),
          );
        }).pipe(Effect.provide(layerEventSink));
      }).pipe(Effect.provide(layerDatabase)),
  );

  it.effect.each(["cancel transaction", "fail transaction", "cancel publication"] as const)(
    "preserves event consistency and allows later writes after %s",
    (scenario) =>
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const committed = scenario === "cancel publication";
        const pause = Deferred.succeed(paused, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const layerPausingOutbox = Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.gen(function* () {
            const delegate = yield* EffectOutbox.EffectOutboxV2;
            return EffectOutbox.EffectOutboxV2.of({
              ...delegate,
              enqueue: (effects) =>
                delegate
                  .enqueue(effects)
                  .pipe(
                    Effect.andThen(!committed && effects.length > 0 ? pause : Effect.void),
                    Effect.andThen(
                      scenario === "fail transaction" && effects.length > 0
                        ? Effect.die("Injected transaction failure")
                        : Effect.void,
                    ),
                  ),
              notifyAvailable: (lanes, count) =>
                (committed ? pause : Effect.void).pipe(
                  Effect.andThen(delegate.notifyAvailable(lanes, count)),
                ),
            });
          }),
        ).pipe(Layer.provide(layerEffectOutbox));
        const layerEventSink = EventSink.layerFromStores.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerStores,
              layerPausingOutbox,
              layerCommandReceiptStore,
              ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
              TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
              ThreadViewers.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const now = yield* DateTime.now;
          const first = makeThread(ThreadId.make("thread:interrupted-publish:first"), now);
          const marker = makeThread(ThreadId.make("thread:interrupted-publish:marker"), now);
          const published = yield* eventSink
            .stream({ afterSequence: yield* eventSink.latestSequence() })
            .pipe(
              Stream.takeUntil((stored) => stored.event.threadId === marker.id),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );
          const writer = yield* eventSink
            .writeWithEffects({
              events: [threadCreatedEvent("event:interrupted-publish:first", first)],
              effects: [
                {
                  id: "effect:interrupted-publish:first",
                  commandId: CommandId.make("command:interrupted-publish:first"),
                  threadId: first.id,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(paused);
          if (scenario !== "fail transaction") writer.interruptUnsafe();
          if (scenario !== "cancel transaction") yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.await(writer))._tag, "Failure");
          assert.equal(
            (yield* projections.getThreadShell(first.id))?.id ?? null,
            committed ? first.id : null,
          );
          assert.equal(
            Option.isSome(yield* outbox.get("effect:interrupted-publish:first")),
            committed,
          );
          yield* eventSink.write({
            events: [threadCreatedEvent("event:interrupted-publish:marker", marker)],
          });
          assert.deepEqual(
            Array.from(yield* Fiber.join(published), (stored) => stored.event.threadId),
            committed ? [first.id, marker.id] : [marker.id],
          );
        }).pipe(Effect.provide(Layer.mergeAll(layerEventSink, layerStores, layerEffectOutbox)));
      }).pipe(Effect.provide(layerDatabase)),
  );
});
