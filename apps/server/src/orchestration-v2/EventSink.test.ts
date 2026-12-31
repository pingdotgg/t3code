import * as NodeSqlite from "node:sqlite";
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
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import * as SqlError from "effect/sql/SqlError";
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
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";

const {
  layerDatabase,
  layerStores,
  layerEffectOutbox,
  layerCommandReceiptStore,
  layerAll: layerTest,
} = makePersistenceLayers();

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source = makeThread(sourceId, now, {
      projectId: ProjectId.make("project"),
      title: "Source",
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      snoozedUntil: null,
      snoozedAt: null,
    });
    yield* sink.write({
      events: [threadCreatedEvent("source-created", source)],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        threadCreatedEvent("fork-created", {
          ...source,
          id: targetId,
          forkedFrom: { type: "run", threadId: sourceId, runId: RunId.make("run") },
        }),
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
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("guards sparse provider rows without ignoring changes or unknown fields", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const id = ThreadId.make("guard");
    const empty = makeProviderThread(id, ProviderThreadId.make("guard-source"), now);
    yield* sink.write({
      events: [
        threadCreatedEvent("create", makeThread(id, now)),
        providerThreadUpdatedEvent("source", {
          ...empty,
          pendingBackgroundTasks: [{ taskId: "work", kind: "background_task" }],
        }),
      ],
    });
    const {
      providerThreads: [expected],
    } = yield* store.getThreadRecords(id, ["providerThreads"]);
    assert.isDefined(expected);
    const clearTasks = sink.writeIfProviderThreadUnchanged({
      expected,
      events: [providerThreadUpdatedEvent("cleared", empty)],
    });
    const readPayload = sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_provider_threads
      WHERE provider_thread_id = ${empty.id}
    `.pipe(Effect.map((rows) => rows[0]?.payload_json));
    const original = yield* readPayload;
    assert.isDefined(original);
    assert.doesNotHaveAnyKeys(JSON.parse(original), ["contextUsage", "nativeMetadata", "goal"]);
    assert.isNull(expected.nativeMetadata);
    for (const field of [
      "$.future",
      "$.nativeMetadata.title",
      "$.pendingBackgroundTasks[0].kind",
    ]) {
      yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json =
        json_set(${original}, ${field}, 'new') WHERE provider_thread_id = ${empty.id}`;
      const changed = yield* readPayload;
      assert.notEqual(changed, original, field);
      assert.isFalse((yield* clearTasks).committed, field);
      assert.equal(yield* readPayload, changed);
    }
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json =
      ${original} WHERE provider_thread_id = ${empty.id}`;
    assert.isTrue((yield* clearTasks).committed);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("keeps usage reported after a turn settled over the run's older snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settledAt = yield* DateTime.now;
    const threadId = ThreadId.make("late-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const providerThread = makeProviderThread(
      threadId,
      ProviderThreadId.make("late-usage-provider-thread"),
      settledAt,
      {
        driver,
        providerInstanceId,
        status: "active",
        contextUsage: { usedTokens: 22_468 },
        nativeMetadata: {
          deliveredInstructions: { nativeThreadId: "late-usage-native", instructions: "digest" },
        },
      },
    );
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
        threadCreatedEvent(
          "late-usage-thread-created",
          makeThread(threadId, settledAt, {
            projectId: ProjectId.make("project"),
            title: "Late usage",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "kimi" },
            snoozedUntil: null,
            snoozedAt: null,
          }),
        ),
      ],
    });
    const at = (milliseconds: number) => DateTime.add(settledAt, { milliseconds });
    // The run snapshots the thread while active (t=0) and at its close (t=10), both with
    // 22,468 tokens; the agent reports 22,521 at t=11, after a compaction dropped T3's delivered
    // instructions; the run settles at t=15.
    const runTurn = (name: string) => {
      const thread = { ...providerThread, id: ProviderThreadId.make(name) };
      const write = (id: string, payload: OrchestrationV2ProviderThread, fromRun: boolean) =>
        sink.write({ events: [providerThreadUpdate(`${name}-${id}`, payload, fromRun)] });
      return {
        report: write(
          "report",
          {
            ...thread,
            status: "idle",
            contextUsage: { usedTokens: 22_521 },
            nativeMetadata: null,
            updatedAt: at(11),
          },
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
        stored: projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map(({ providerThreads }) =>
              providerThreads.find((candidate) => candidate.id === thread.id),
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
    const storedFirst = yield* reportFirst.stored;
    assert.equal(storedFirst?.contextUsage?.usedTokens, 22_521);
    assert.isUndefined(storedFirst?.nativeMetadata?.deliveredInstructions);

    // The run settles before the report is stored.
    const reportLast = runTurn("report-last");
    yield* reportLast.active;
    yield* reportLast.closing;
    yield* reportLast.settle;
    yield* reportLast.report;
    assert.equal((yield* reportLast.stored)?.contextUsage?.usedTokens, 22_521);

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
    assert.isUndefined((yield* compacted.stored)?.contextUsage?.usedTokens);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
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
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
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
    const node = makeNode(threadId, nodeId, now, {
      kind: "user_input_request",
      status: "waiting",
      providerThreadId,
      providerTurnId,
      runtimeRequestId: request.id,
      completedAt: null,
    });
    const item = makeTurnItem(threadId, TurnItemId.make("item:question-race"), now, {
      type: "user_input_request",
      nodeId,
      providerThreadId,
      providerTurnId,
      status: "waiting",
      title: "Which option?",
      completedAt: null,
      requestId: request.id,
      questions: [],
    });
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
    const thread = makeThread(threadId, now, {
      projectId: ProjectId.make("project"),
      title: "Question race",
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      snoozedUntil: null,
      snoozedAt: null,
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("question-race:thread", thread),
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
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

describe("EventSinkV2 batching and isolation", () => {
  it.effect("does not start a provider batch while another process locks the database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-batch-" });
      const filename = path.join(directory, "statev2.sqlite");
      const layerDatabase = SqlitePersistence.layerFromPath(filename);
      const layerSink = EventSink.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            EventStore.layer,
            ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          ),
        ),
        Layer.provideMerge(layerDatabase),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA busy_timeout = 0`;
        const other = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
          (database) => Effect.sync(() => database.close()),
        );
        yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
        let runs = 0;
        const batch = sink.withProviderBatch(Effect.sync(() => ++runs));
        const error = yield* Effect.flip(batch);
        assert.isTrue(
          SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError",
        );
        // Normalization mutates run-local state, so a retry is only safe before it starts.
        assert.equal(runs, 0);
        yield* Effect.sync(() => other.exec("ROLLBACK"));
        assert.equal(yield* batch, 1);
      }).pipe(Effect.provide(layerSink));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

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
          // The same event again must not read its payload from another insert.
          assert.deepEqual(yield* writeProgress(first), []);
          assert.isTrue(yield* projections.isNodeStored(first.payload));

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

          // Settling keeps the node's IDs. A late parent changes one, so it takes the full update.
          // Cleanup is not thread activity.
          for (const [minutes, parentNodeId, cleanup] of [
            [2, null, false],
            [3, NodeId.make("node:late-parent"), false],
            [4, null, true],
          ] as const) {
            const at = DateTime.add(now, { minutes });
            const settled = {
              ...first,
              id: EventId.make(`settled:${minutes}`),
              occurredAt: at,
              ...(cleanup ? { cleanup } : {}),
              payload: {
                ...first.payload,
                status: "completed" as const,
                completedAt: at,
                parentNodeId,
              },
            };
            assert.lengthOf(yield* writeProgress(settled), 1);
            assert.isTrue(yield* projections.isNodeStored(settled.payload));
            assert.deepEqual(
              yield* sql`SELECT status, completed_at, parent_node_id
                FROM orchestration_v2_projection_nodes WHERE node_id = ${first.payload.id}`,
              [
                {
                  status: "completed",
                  completed_at: DateTime.formatIso(at),
                  parent_node_id: parentNodeId,
                },
              ],
            );
            assert.deepEqual(
              (yield* projections.getThread(first.threadId)).updatedAt,
              cleanup ? DateTime.add(now, { minutes: 3 }) : at,
            );
          }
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
                          messageUpdatedEvent(
                            failure === "duplicate" && index === failedIndex
                              ? "created:0"
                              : `shared-event:${index}`,
                            raw.message,
                            DateTime.add(now, { minutes: index + 1 }),
                          ),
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

  it.effect("streams reactors every event they read in commit order across replay and live", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:reactor-stream"), now);
      const run = makeRun(thread.id, RunId.make("run:reactor-stream"), now);
      const message = (id: string) =>
        messageUpdatedEvent(
          `event:reactor-stream:${id}`,
          makeMessage(thread.id, MessageId.make("reactor-stream-message"), now, {
            text: id,
            streaming: true,
          }),
          now,
        );
      const node = (id: string) =>
        nodeUpdatedEvent(
          `event:reactor-stream:${id}`,
          makeNode(thread.id, NodeId.make("node:reactor-stream"), now),
          now,
        );
      const tool = (id: string) =>
        turnItemUpdatedEvent(
          `event:reactor-stream:${id}`,
          makeDynamicToolItem(thread.id, TurnItemId.make("tool:reactor-stream"), now, {
            title: id,
          }),
        );
      const [created] = yield* sink.write({
        events: [threadCreatedEvent("event:reactor-stream:created", thread)],
      });
      const afterSequence = created!.sequence;
      // A replay page holding only streaming progress must not end the catch-up.
      const history = [
        ...(yield* sink.write({
          events: Array.from({ length: 300 }, (_, index) =>
            index % 2 === 0 ? message(`history:${index}`) : node(`history:${index}`),
          ),
        })),
        ...(yield* sink.write({
          events: [
            tool("history:tool"),
            runEvent("event:reactor-stream:history-run", "run.updated", run),
          ],
        })),
      ];
      // The trailing singletons check a skipped one-event batch is not delivered.
      const liveBatches = [
        [
          message("live:message"),
          tool("live:tool"),
          node("live:node"),
          runEvent("event:reactor-stream:live-run", "run.updated", { ...run, status: "completed" }),
        ],
        [message("live:singleton")],
        [
          {
            id: EventId.make("event:reactor-stream:renamed"),
            type: "thread.metadata-updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, title: "Renamed" },
          },
        ],
      ];
      const readTypes = {
        withTurnItems: new Set(["run.updated", "turn-item.updated", "thread.metadata-updated"]),
        lifecycle: new Set(["run.updated", "thread.metadata-updated"]),
      };
      const reads = (reactor: EventSink.ReactorEventStream, events: typeof history) =>
        events
          .filter((stored) => readTypes[reactor].has(stored.event.type))
          .map((stored) => stored.sequence);
      // Drain each replay before writing so every live event arrives through the subscription.
      const readers = {
        withTurnItems: yield* Stream.toPull(
          sink.stream({ afterSequence, reactor: "withTurnItems" }),
        ),
        lifecycle: yield* Stream.toPull(sink.stream({ afterSequence, reactor: "lifecycle" })),
      };
      const take = Effect.fnUntraced(function* (
        reactor: EventSink.ReactorEventStream,
        count: number,
      ) {
        const sequences: Array<number> = [];
        while (sequences.length < count) {
          sequences.push(...(yield* readers[reactor]).map((stored) => stored.sequence));
        }
        return sequences;
      });
      for (const reactor of ["withTurnItems", "lifecycle"] as const) {
        const expected = reads(reactor, history);
        assert.deepEqual(yield* take(reactor, expected.length), expected);
      }
      const live = [];
      for (const events of liveBatches) live.push(...(yield* sink.write({ events })));
      // Live events skip the stream's own filter, so full fan-out would deliver streaming progress here.
      for (const reactor of ["withTurnItems", "lifecycle"] as const) {
        const expected = reads(reactor, live);
        assert.deepEqual(yield* take(reactor, expected.length), expected);
      }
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

  it.effect("keeps a prompt whose provider completion is already being stored", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:stopped-history");
      const runId = RunId.make("run:checked-start");
      const activeAttemptId = RunAttemptId.make("attempt:checked-start");
      const oldRun = RunId.make("run:previous");
      const stopped = {
        id: ProviderTurnId.make("turn:stopped"),
        providerThreadId: ProviderThreadId.make("provider-thread:stopped"),
        nodeId: NodeId.make("node:stopped"),
        runAttemptId: RunAttemptId.make("attempt:stopped"),
        nativeTurnRef: null,
        ordinal: 1,
        status: "interrupted" as const,
        startedAt: now,
        completedAt: now,
      };
      const prior = {
        id: EventId.make("event:stopped"),
        type: "provider-turn.updated" as const,
        threadId,
        runId: oldRun,
        occurredAt: now,
        payload: stopped,
      };
      yield* sink.write({
        events: [
          threadCreatedEvent("stopped:thread", makeThread(threadId, now)),
          runEvent(
            "stopped:previous",
            "run.created",
            makeRun(threadId, oldRun, now, {
              status: "interrupted",
              activeAttemptId: stopped.runAttemptId,
              completedAt: now,
            }),
          ),
          runEvent(
            "stopped:current",
            "run.created",
            makeRun(threadId, runId, now, { status: "starting", ordinal: 2, activeAttemptId }),
          ),
          prior,
        ],
      });
      const received = yield* Deferred.make<void>();
      const store = yield* Deferred.make<void>();
      const finished = { ...stopped, status: "completed" as const };
      const consumer = yield* sink
        .consumeProviderEvents(
          Stream.make({
            type: "provider_turn.updated",
            driver: TEST_PROVIDER_DRIVER,
            providerTurn: finished,
          } satisfies ProviderAdapter.ProviderAdapterEvent),
          ({ providerTurn }) =>
            Deferred.succeed(received, undefined).pipe(
              Effect.andThen(Deferred.await(store)),
              Effect.andThen(
                sink.write({
                  events: [
                    { ...prior, id: EventId.make("event:completed"), payload: providerTurn },
                  ],
                }),
              ),
              Effect.asVoid,
            ),
          Effect.succeed(true),
          Effect.succeed(true),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(received);
      // Start recovery before letting the provider store the completion.
      const marking = yield* sink
        .writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId,
          expectedStatus: "starting",
          whileProviderTurnsStopped: [stopped.id],
          events: [
            {
              ...prior,
              id: EventId.make("event:lost"),
              payload: { ...stopped, promptDropped: true },
            },
          ],
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(store, undefined);
      yield* Fiber.join(consumer);
      assert.isFalse((yield* Fiber.join(marking)).committed);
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
        turnItemUpdatedEvent(
          `event:${id}`,
          makeTurnItem(threadId, id, now, { type, runId, title: "Interrupt", message: "Stopped" }),
        );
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

describe("EventSinkV2 background roster before a newer turn", () => {
  it.effect("stores only the older run's roster, and only until the newer turn exists", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:roster-before-turn");
      const providerThreadId = ProviderThreadId.make("provider-thread:roster-before-turn");
      const rootNodeId = NodeId.make("node:roster-before-turn");
      const oldAttemptId = RunAttemptId.make("attempt:roster-before-turn:1");
      const newAttemptId = RunAttemptId.make("attempt:roster-before-turn:2");
      const oldRun = makeRun(threadId, RunId.make("run:roster-before-turn:1"), now, {
        providerThreadId,
        activeAttemptId: oldAttemptId,
        status: "completed",
      });
      const newRun = makeRun(threadId, RunId.make("run:roster-before-turn:2"), now, {
        ordinal: 2,
        providerThreadId,
        activeAttemptId: newAttemptId,
        status: "running",
      });
      const task = { taskId: "build", kind: "command" as const, runId: oldRun.id };
      const claimed = makeProviderThread(threadId, providerThreadId, now, {
        status: "active",
        lastRunOrdinal: 2,
        pendingBackgroundTasks: [task],
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:roster-before-turn:thread", makeThread(threadId, now)),
          runEvent("event:roster-before-turn:run-1", "run.created", oldRun),
          runEvent("event:roster-before-turn:run-2", "run.created", newRun),
          providerThreadUpdatedEvent("event:roster-before-turn:claimed", claimed),
        ],
      });
      const writeFromOldRun = (
        suffix: string,
        pendingBackgroundTasks: ReadonlyArray<typeof task>,
      ) =>
        eventSink.writeIfProviderThreadOwner({
          providerThreadId,
          runId: oldRun.id,
          activeAttemptId: oldAttemptId,
          expectedLastRunOrdinal: 1,
          events: [
            providerThreadUpdatedEvent(`event:roster-before-turn:${suffix}`, {
              ...claimed,
              status: "idle",
              lastRunOrdinal: 1,
              pendingBackgroundTasks,
            }),
          ],
        });
      const stored = projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.map((projection) => projection.providerThreads[0]));

      assert.isTrue((yield* writeFromOldRun("clear", [])).committed);
      const cleared = yield* stored;
      assert.deepEqual(cleared?.pendingBackgroundTasks, []);
      assert.equal(cleared?.lastRunOrdinal, 2);
      assert.equal(cleared?.status, "active");

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:roster-before-turn:turn"),
            type: "provider-turn.updated",
            threadId,
            runId: newRun.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("provider-turn:roster-before-turn"),
              providerThreadId,
              nodeId: rootNodeId,
              runAttemptId: newAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      assert.isFalse((yield* writeFromOldRun("late", [task])).committed);
      assert.deepEqual((yield* stored)?.pendingBackgroundTasks, []);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );
});

describe("EventSinkV2 background roster of a starting run", () => {
  it.effect("applies what the provider load found and dropped to the stored roster", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:roster-load");
      const providerThreadId = ProviderThreadId.make("provider-thread:roster-load");
      const attemptId = RunAttemptId.make("attempt:roster-load");
      const run = makeRun(threadId, RunId.make("run:roster-load"), now, {
        providerThreadId,
        activeAttemptId: attemptId,
        status: "starting",
      });
      const task = (taskId: string) => ({ taskId, kind: "command" as const, runId: run.id });
      const stored = makeProviderThread(threadId, providerThreadId, now, {
        pendingBackgroundTasks: [task("kept"), task("dropped"), task("reported-since")],
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:roster-load:thread", makeThread(threadId, now)),
          runEvent("event:roster-load:run", "run.created", run),
          providerThreadUpdatedEvent("event:roster-load:stored", stored),
        ],
      });

      const written = yield* eventSink.writeIfRunCurrent({
        threadId,
        runId: run.id,
        activeAttemptId: attemptId,
        expectedStatus: "starting",
        loadedFromBackgroundTasks: [task("kept"), task("dropped"), task("ended-since")],
        events: [
          providerThreadUpdatedEvent("event:roster-load:running", {
            ...stored,
            pendingBackgroundTasks: [task("kept"), task("ended-since"), task("found")],
          }),
        ],
      });
      assert.isTrue(written.committed);
      const { providerThreads } = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(
        providerThreads[0]?.pendingBackgroundTasks?.map((entry) => entry.taskId),
        ["kept", "reported-since", "found"],
      );

      yield* eventSink.writeIfRunCurrent({
        threadId,
        runId: run.id,
        activeAttemptId: attemptId,
        expectedStatus: "starting",
        loadedFromBackgroundTasks: [],
        events: [
          providerThreadUpdatedEvent("event:roster-load:empty", {
            ...stored,
            pendingBackgroundTasks: [],
          }),
        ],
      });
      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(threadId)).providerThreads[0]
          ?.pendingBackgroundTasks ?? [],
        3,
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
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

  it.effect(
    "batches post-append projections, outbox effects, and receipt upsert and preserves thread fields",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "commit-batch-" });
        const dbLayer = SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"));
        const fullLayer = EventSink.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              EventStore.layer,
              ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
              CommandReceiptStore.layer,
              EffectOutbox.layer,
              ProjectStore.layer,
              TurnItemPositionStore.layer,
              ThreadViewers.layer,
            ),
          ),
          Layer.provideMerge(dbLayer),
        );

        const posted: Array<{
          readonly sql?: string;
          readonly batch?: ReadonlyArray<{ readonly sql: string }>;
        }> = [];
        const originalPost = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (
                this: NodeWorkerThreads.Worker,
                ...args: Parameters<NodeWorkerThreads.Worker["postMessage"]>
              ) {
                const msg = args[0] as {
                  readonly type?: string;
                  readonly sql?: string;
                  readonly batch?: ReadonlyArray<{ readonly sql: string }>;
                };
                if (msg && msg.type !== "close" && msg.type !== "check") {
                  posted.push(msg);
                }
                return originalPost.apply(this, args);
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const later = DateTime.add(now, { seconds: 5 });
          const threadId = ThreadId.make("thread:batch-commit");
          const ptId = ProviderThreadId.make("provider-thread:batch-commit");
          const thread = makeThread(threadId, now, {
            title: "Keep Me",
            branch: "feat/keep-branch",
            tags: ["important"],
          });
          const providerThread = makeProviderThread(threadId, ptId, later);

          yield* sink.write({
            events: [threadCreatedEvent("event:batch-commit:init", thread)],
          });

          posted.length = 0;
          const commandId = CommandId.make("command:batch-commit:1");
          const res = yield* sink.commitCommand({
            commandId,
            threadId,
            commandType: "thread.turn.start",
            acceptedAt: now,
            events: [providerThreadUpdatedEvent("event:batch-commit:pt", providerThread)],
            effects: [
              {
                id: "effect:batch-commit:1",
                commandId,
                threadId,
                request: { type: "terminal.cleanup" },
              },
              {
                id: "effect:batch-commit:2",
                commandId,
                threadId,
                request: { type: "preview.cleanup" },
              },
            ],
          });
          assert.isTrue(res.committed);
          // Single atomic worker batch: BEGIN IMMEDIATE + reserve + insert + projections + json_set + 2 effects + settle + COMMIT.
          assert.equal(posted.length, 1);
          assert.isDefined(posted[0]?.batch);

          // Duplicate commandId hits UniqueViolation inside the atomic batch, rolls back, and returns existing receipt.
          const dup = yield* sink.commitCommand({
            commandId,
            threadId,
            commandType: "thread.turn.start",
            acceptedAt: now,
            events: [providerThreadUpdatedEvent("event:batch-commit:pt-dup", providerThread)],
            effects: [],
          });
          assert.isFalse(dup.committed);
          assert.equal(dup.receipt.resultSequence, res.receipt.resultSequence);
          assert.equal(dup.storedEvents.length, res.storedEvents.length);

          // Multi-event writeWithEffects also commits in 1 atomic worker round trip.
          posted.length = 0;
          const runId = RunId.make("run:batch-commit:1");
          const writeRes = yield* sink.writeWithEffects({
            events: [
              providerThreadUpdatedEvent(
                "event:batch-commit:pt2",
                makeProviderThread(threadId, ptId, DateTime.add(later, { seconds: 1 })),
              ),
              runEvent(
                "event:batch-commit:run",
                "run.created",
                makeRun(threadId, runId, DateTime.add(later, { seconds: 1 })),
              ),
            ],
            effects: [
              {
                id: "effect:batch-commit:3",
                commandId: CommandId.make("command:batch-commit:write"),
                threadId,
                request: { type: "preview.cleanup" },
              },
            ],
          });
          assert.equal(writeRes.length, 2);
          assert.equal(posted.length, 1);
          assert.isDefined(posted[0]?.batch);

          const storedThread = yield* projections.getThread(threadId);
          assert.equal(storedThread.activeProviderThreadId, ptId);
          assert.equal(
            DateTime.toEpochMillis(storedThread.updatedAt),
            DateTime.toEpochMillis(DateTime.add(later, { seconds: 1 })),
          );
          assert.equal(storedThread.title, "Keep Me");
          assert.equal(storedThread.branch, "feat/keep-branch");
          assert.deepEqual(storedThread.tags, ["important"]);
          assert.isTrue(Option.isSome(yield* outbox.get("effect:batch-commit:1")));
          assert.isTrue(Option.isSome(yield* outbox.get("effect:batch-commit:2")));
          assert.isTrue(Option.isSome(yield* outbox.get("effect:batch-commit:3")));
          assert.equal(
            (yield* receipts.getByCommandId(commandId)).pipe(Option.getOrUndefined)?.resultSequence,
            res.receipt.resultSequence,
          );

          // A failing trailing write in the combined batch rolls back event, projection, and receipt together.
          yield* sql.unsafe(`
            CREATE TRIGGER fail_batch_outbox BEFORE INSERT ON orchestration_v2_effect_outbox
            WHEN NEW.effect_id = 'effect:batch-commit:fail'
            BEGIN
              SELECT RAISE(ABORT, 'simulated outbox failure');
            END;
          `);
          const failedCmdId = CommandId.make("command:batch-commit:fail");
          const failedPtId = ProviderThreadId.make("provider-thread:batch-commit:fail");
          const failed = yield* sink
            .commitCommand({
              commandId: failedCmdId,
              threadId,
              commandType: "thread.turn.start",
              acceptedAt: later,
              events: [
                providerThreadUpdatedEvent(
                  "event:batch-commit:fail",
                  makeProviderThread(threadId, failedPtId, DateTime.add(later, { seconds: 5 })),
                ),
              ],
              effects: [
                {
                  id: "effect:batch-commit:fail",
                  commandId: failedCmdId,
                  threadId,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(failed));
          assert.equal((yield* projections.getThread(threadId)).activeProviderThreadId, ptId);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(failedCmdId)));
          assert.isEmpty(
            yield* sink.readByCommandId({ commandId: failedCmdId }).pipe(Stream.runCollect),
          );
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves subagent prompts, provider-batch watermarks and timestamps, runless ordinals, and command constraint errors across atomic paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "atomic-regressions-" });
        const dbLayer = SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"));
        const fullLayer = EventSink.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              EventStore.layer,
              ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
              CommandReceiptStore.layer,
              EffectOutbox.layer,
              ProjectStore.layer,
              TurnItemPositionStore.layer,
              ThreadViewers.layer,
            ),
          ),
          Layer.provideMerge(dbLayer),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:atomic-reg");
          const run1Id = RunId.make("run:atomic-reg:1");
          const attempt1Id = RunAttemptId.make("attempt:atomic-reg:1");
          const run1 = makeRun(threadId, run1Id, now, {
            status: "running",
            ordinal: 1,
            activeAttemptId: attempt1Id,
          });
          const ptId = ProviderThreadId.make("pt:atomic-reg");

          yield* sink.write({
            events: [
              threadCreatedEvent("ev:reg:thread", makeThread(threadId, now)),
              runEvent("ev:reg:run1", "run.created", run1),
            ],
          });

          // #1: Repeated subagent turn-item updates keep the full prompt in projections, return value, and replay.
          const subagentItemId = TurnItemId.make("item:reg:subagent");
          const prompt = "Audit the repository.";
          const makeSubagentUpdate = (suffix: string, progress: string) =>
            ({
              id: EventId.make(`ev:reg:subagent:${suffix}`),
              type: "turn-item.updated" as const,
              threadId,
              occurredAt: now,
              payload: {
                id: subagentItemId,
                type: "subagent" as const,
                threadId,
                runId: run1Id,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running" as const,
                title: "Audit",
                subagentId: "subagent:reg:1" as never,
                origin: "provider_native" as const,
                driver: TEST_PROVIDER_DRIVER,
                providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
                childThreadId: null,
                prompt,
                progress,
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            }) satisfies OrchestrationV2DomainEvent;

          const sub1 = yield* sink.write({ events: [makeSubagentUpdate("1", "Reading files")] });
          const sub2 = yield* sink.write({ events: [makeSubagentUpdate("2", "Running tests")] });
          assert.equal(sub1[0]?.event.type, "turn-item.updated");
          assert.equal(sub2[0]?.event.type, "turn-item.updated");
          if (
            sub2[0]?.event.type === "turn-item.updated" &&
            sub2[0].event.payload.type === "subagent"
          ) {
            assert.equal(sub2[0].event.payload.prompt, prompt);
          }
          const projectedSubagent = yield* projections.getTurnItem({
            threadId,
            itemId: subagentItemId,
          });
          assert.equal(projectedSubagent?.type, "subagent");
          if (projectedSubagent?.type === "subagent") {
            assert.equal(projectedSubagent.prompt, prompt);
            assert.equal(projectedSubagent.progress, "Running tests");
          }
          const replayed = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
          const replayedSecond = Array.from(replayed).find(
            (stored) => stored.event.id === EventId.make("ev:reg:subagent:2"),
          );
          assert.isDefined(replayedSecond);
          if (
            replayedSecond?.event.type === "turn-item.updated" &&
            replayedSecond.event.payload.type === "subagent"
          ) {
            assert.equal(replayedSecond.event.payload.prompt, prompt);
          }

          // #2 & #3: Inside withProviderBatch, writeIfRunCurrent keeps high-water sequence current
          // and node.updated timestamps are not overwritten by earlier deferred thread touches.
          const t1 = DateTime.add(now, { seconds: 10 });
          const t2 = DateTime.add(now, { seconds: 20 });
          const nodeId = NodeId.make("node:reg:1");
          let lastBatchSeq = 0;
          yield* sink.withProviderBatch(
            Effect.gen(function* () {
              yield* sink.write({
                events: [
                  runEvent(
                    "ev:reg:pb-run",
                    "run.updated",
                    makeRun(threadId, run1Id, t1, {
                      status: "running",
                      ordinal: 1,
                      activeAttemptId: attempt1Id,
                    }),
                  ),
                ],
              });
              const nodeStored = yield* sink.write({
                events: [
                  nodeUpdatedEvent(
                    "ev:reg:pb-node",
                    makeNode(threadId, nodeId, t2, { runId: run1Id, status: "running" }),
                  ),
                ],
              });
              const guarded = yield* sink.writeIfRunCurrent({
                threadId,
                runId: run1Id,
                expectedStatus: "running",
                activeAttemptId: attempt1Id,
                events: [
                  providerThreadUpdatedEvent(
                    "ev:reg:pb-guarded",
                    makeProviderThread(threadId, ptId, t2),
                  ),
                ],
              });
              assert.isTrue(guarded.committed);
              lastBatchSeq = Math.max(
                nodeStored.at(-1)?.sequence ?? 0,
                guarded.storedEvents.at(-1)?.sequence ?? 0,
              );
            }),
          );
          const metaRows = yield* sql<{ readonly last_sequence: number }>`
            SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'thread-projections'
          `;
          assert.equal(metaRows[0]?.last_sequence, lastBatchSeq);
          assert.equal(
            DateTime.toEpochMillis((yield* projections.getThread(threadId)).updatedAt),
            DateTime.toEpochMillis(t2),
          );

          // #5: Batch combining run.created (ordinal 2) + runless node-associated user_message keeps
          // the pre-batch newest_run allocation (run 1's range, < 2_000_000).
          const run2Id = RunId.make("run:atomic-reg:2");
          const msgItemId = TurnItemId.make("item:reg:runless-user-msg");
          const combined = yield* sink.write({
            events: [
              runEvent(
                "ev:reg:run2",
                "run.created",
                makeRun(threadId, run2Id, DateTime.add(now, { seconds: 30 }), {
                  status: "running",
                  ordinal: 2,
                }),
              ),
              turnItemUpdatedEvent(
                "ev:reg:runless-msg",
                makeTurnItem(threadId, msgItemId, DateTime.add(now, { seconds: 30 }), {
                  type: "user_message",
                  runId: null,
                  nodeId,
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("msg:reg:runless"),
                  inputIntent: "turn_start",
                  text: "hello",
                  attachments: [],
                }),
              ),
            ],
          });
          const msgEvent = combined.find((s) => s.event.id === EventId.make("ev:reg:runless-msg"));
          assert.isDefined(msgEvent);
          if (msgEvent?.event.type === "turn-item.updated") {
            assert.isBelow(msgEvent.event.payload.ordinal, 2_000_000);
            assert.isAtLeast(msgEvent.event.payload.ordinal, 1_000_000);
          }

          // #4: Unrelated constraint failure in commitCommand fails directly instead of duplicate recovery.
          const dupOrdinalCmd = CommandId.make("cmd:reg:dup-ordinal");
          const dupOrdinalExit = yield* sink
            .commitCommand({
              commandId: dupOrdinalCmd,
              threadId,
              commandType: "thread.turn.start",
              acceptedAt: now,
              events: [
                runEvent(
                  "ev:reg:dup-ordinal",
                  "run.created",
                  makeRun(threadId, RunId.make("run:atomic-reg:dup-ord"), now, {
                    status: "running",
                    ordinal: 1,
                  }),
                ),
              ],
              effects: [],
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(dupOrdinalExit));

          // #7: Project command collision in commitCommand returns the explicit project-command error.
          const sharedProjectCmd = CommandId.make("cmd:reg:project-collision");
          const projectId = ProjectId.make("project:reg:collision");
          const plannedProject = planProjectCommand({
            command: {
              type: "project.create",
              commandId: sharedProjectCmd,
              projectId,
              title: "Collision",
              workspaceRoot: "/tmp/collision",
            },
            state: { project: undefined, workspaceOwner: undefined },
            eventId: EventId.make("ev:reg:project-created"),
            now,
          });
          assert.isTrue(Result.isSuccess(plannedProject));
          if (Result.isSuccess(plannedProject)) {
            yield* sink.commitProjectCommand({
              commandId: sharedProjectCmd,
              projectId,
              commandType: "project.create",
              acceptedAt: now,
              event: plannedProject.success,
            });
            const collisionExit = yield* sink
              .commitCommand({
                commandId: sharedProjectCmd,
                threadId,
                commandType: "thread.turn.start",
                acceptedAt: now,
                events: [
                  providerThreadUpdatedEvent(
                    "ev:reg:project-collision",
                    makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 40 })),
                  ),
                ],
                effects: [],
              })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(collisionExit));
            if (Exit.isFailure(collisionExit)) {
              assert.include(
                Cause.pretty(collisionExit.cause),
                "already used by a project command",
              );
            }
          }
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("respects EventStore.append overrides on single-event provider-session writes", () =>
    Effect.gen(function* () {
      let customAppendCalls = 0;
      const wrappedEventStore = Layer.effect(
        EventStore.EventStoreV2,
        Effect.gen(function* () {
          const base = yield* EventStore.EventStoreV2;
          return EventStore.EventStoreV2.of({
            ...base,
            append: (input) =>
              Effect.sync(() => {
                customAppendCalls += 1;
              }).pipe(Effect.andThen(base.append(input))),
          });
        }),
      ).pipe(Layer.provide(EventStore.layer));
      const customLayer = EventSink.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            wrappedEventStore,
            ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
            CommandReceiptStore.layer,
            EffectOutbox.layer,
            ProjectStore.layer,
            TurnItemPositionStore.layer,
            ThreadViewers.layer,
          ),
        ),
        Layer.provideMerge(layerDatabase),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:override-guard");
        yield* sink.write({
          events: [threadCreatedEvent("ev:og:thread", makeThread(threadId, now))],
        });
        customAppendCalls = 0;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:og:session"),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: makeProviderSession(ProviderSessionId.make("ps:og:1"), now),
            },
          ],
        });
        assert.equal(customAppendCalls, 1);
      }).pipe(Effect.provide(customLayer));
    }),
  );

  it.effect(
    "does not commit cancelled atomic writes waiting for SQLite and rejects spoofed trigger constraint messages",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "atomic-cancel-" });
        const dbLayer = SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"));
        const fullLayer = EventSink.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              EventStore.layer,
              ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
              CommandReceiptStore.layer,
              EffectOutbox.layer,
              ProjectStore.layer,
              TurnItemPositionStore.layer,
              ThreadViewers.layer,
            ),
          ),
          Layer.provideMerge(dbLayer),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:atomic-cancel");
          const ptId = ProviderThreadId.make("pt:atomic-cancel");

          yield* sink.write({
            events: [threadCreatedEvent("ev:cancel:init", makeThread(threadId, now))],
          });

          // Hold the writer connection, start atomic writes, interrupt them before release, verify nothing commits.
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Deferred.succeed(held, undefined);
                yield* Deferred.await(release);
              }),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(held);

          const cancelledCmdId = CommandId.make("cmd:cancel:1");
          const f1 = yield* sink
            .commitCommand({
              commandId: cancelledCmdId,
              threadId,
              commandType: "thread.turn.start",
              acceptedAt: now,
              events: [
                providerThreadUpdatedEvent(
                  "ev:cancel:cmd",
                  makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 1 })),
                ),
              ],
              effects: [
                {
                  id: "eff:cancel:cmd",
                  commandId: cancelledCmdId,
                  threadId,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(Effect.forkChild);
          const f2 = yield* sink
            .writeWithEffects({
              events: [
                providerThreadUpdatedEvent(
                  "ev:cancel:wwe",
                  makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 2 })),
                ),
              ],
              effects: [
                {
                  id: "eff:cancel:wwe",
                  commandId: CommandId.make("cmd:cancel:wwe"),
                  threadId,
                  request: { type: "preview.cleanup" },
                },
              ],
            })
            .pipe(Effect.forkChild);
          const f3 = yield* sink
            .write({
              events: [
                {
                  id: EventId.make("ev:cancel:ps"),
                  type: "provider-session.attached",
                  threadId,
                  occurredAt: now,
                  payload: makeProviderSession(ProviderSessionId.make("ps:cancel:1"), now),
                },
              ],
            })
            .pipe(Effect.forkChild);

          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(f1);
          yield* Fiber.interrupt(f2);
          yield* Fiber.interrupt(f3);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);

          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(cancelledCmdId)));
          assert.isTrue(Option.isNone(yield* outbox.get("eff:cancel:cmd")));
          assert.isTrue(Option.isNone(yield* outbox.get("eff:cancel:wwe")));
          const allEvents = Array.from(
            yield* eventStore.read({ threadId }).pipe(Stream.runCollect),
          );
          assert.equal(allEvents.length, 1);

          // Trigger mentioning orchestration_command_receipts.command_id must NOT trigger duplicate recovery.
          yield* sql.unsafe(`
            CREATE TRIGGER spoof_receipt_pk BEFORE INSERT ON orchestration_v2_effect_outbox
            WHEN NEW.effect_id = 'eff:cancel:spoof'
            BEGIN
              SELECT RAISE(ABORT, 'unrelated failure involving orchestration_command_receipts.command_id');
            END;
          `);
          const spoofCmdId = CommandId.make("cmd:cancel:spoof");
          const spoofExit = yield* sink
            .commitCommand({
              commandId: spoofCmdId,
              threadId,
              commandType: "thread.turn.start",
              acceptedAt: now,
              events: [
                providerThreadUpdatedEvent(
                  "ev:cancel:spoof",
                  makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 3 })),
                ),
              ],
              effects: [
                {
                  id: "eff:cancel:spoof",
                  commandId: spoofCmdId,
                  threadId,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(spoofExit));
          if (Exit.isFailure(spoofExit)) {
            assert.notInclude(Cause.pretty(spoofExit.cause), "disappeared");
          }
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "still publishes live events and notifies outbox when interrupted immediately after atomic batch dispatch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "atomic-post-dispatch-" });
        const dbLayer = SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"));
        let notifyCalls = 0;
        const wrappedOutbox = Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.gen(function* () {
            const base = yield* EffectOutbox.EffectOutboxV2;
            return EffectOutbox.EffectOutboxV2.of({
              ...base,
              notifyAvailable: (lanes, count) =>
                Effect.sync(() => {
                  notifyCalls += 1;
                }).pipe(Effect.andThen(base.notifyAvailable(lanes, count))),
            });
          }),
        ).pipe(Layer.provide(EffectOutbox.layer));
        const fullLayer = EventSink.layerFromStores.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              EventStore.layer,
              ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
              CommandReceiptStore.layer,
              wrappedOutbox,
              ProjectStore.layer,
              TurnItemPositionStore.layer,
              ThreadViewers.layer,
            ),
          ),
          Layer.provideMerge(dbLayer),
        );

        let onAtomicBatchPosted: (() => void) | undefined;
        const originalPost = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (
                this: NodeWorkerThreads.Worker,
                ...args: Parameters<NodeWorkerThreads.Worker["postMessage"]>
              ) {
                const msg = args[0] as { readonly atomic?: boolean } | undefined;
                const result = originalPost.apply(this, args);
                if (msg?.atomic === true && onAtomicBatchPosted !== undefined) {
                  const cb = onAtomicBatchPosted;
                  onAtomicBatchPosted = undefined;
                  cb();
                }
                return result;
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:post-dispatch");
          const ptId = ProviderThreadId.make("pt:post-dispatch");

          yield* sink.write({
            events: [threadCreatedEvent("ev:pd:init", makeThread(threadId, now))],
          });

          const markerEventId = EventId.make("ev:pd:marker");
          const published = yield* sink
            .stream({ afterSequence: yield* sink.latestSequence() })
            .pipe(
              Stream.takeUntil((stored) => stored.event.id === markerEventId),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );

          const runInterruptedAfterDispatch = <A, E>(effect: Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              let fiber: Fiber.Fiber<A, E> | undefined;
              onAtomicBatchPosted = () => {
                fiber?.interruptUnsafe();
              };
              fiber = yield* effect.pipe(Effect.forkChild);
              const exit = yield* Fiber.await(fiber);
              assert.isTrue(Exit.isFailure(exit));
              assert.isUndefined(onAtomicBatchPosted);
            });

          notifyCalls = 0;
          const cmdId = CommandId.make("cmd:pd:1");
          yield* runInterruptedAfterDispatch(
            sink.commitCommand({
              commandId: cmdId,
              threadId,
              commandType: "thread.turn.start",
              acceptedAt: now,
              events: [
                providerThreadUpdatedEvent(
                  "ev:pd:cmd",
                  makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 1 })),
                ),
              ],
              effects: [
                {
                  id: "eff:pd:cmd",
                  commandId: cmdId,
                  threadId,
                  request: { type: "terminal.cleanup" },
                },
              ],
            }),
          );
          yield* runInterruptedAfterDispatch(
            sink.writeWithEffects({
              events: [
                providerThreadUpdatedEvent(
                  "ev:pd:wwe",
                  makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 2 })),
                ),
              ],
              effects: [
                {
                  id: "eff:pd:wwe",
                  commandId: CommandId.make("cmd:pd:wwe"),
                  threadId,
                  request: { type: "preview.cleanup" },
                },
              ],
            }),
          );
          yield* runInterruptedAfterDispatch(
            sink.write({
              events: [
                {
                  id: EventId.make("ev:pd:ps"),
                  type: "provider-session.attached",
                  threadId,
                  occurredAt: now,
                  payload: makeProviderSession(ProviderSessionId.make("ps:pd:1"), now),
                },
              ],
            }),
          );

          yield* sink.write({
            events: [
              providerThreadUpdatedEvent(
                "ev:pd:marker",
                makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 3 })),
              ),
            ],
          });

          const receivedIds = Array.from(yield* Fiber.join(published), (stored) => stored.event.id);
          assert.deepEqual(receivedIds, [
            EventId.make("ev:pd:cmd"),
            EventId.make("ev:pd:wwe"),
            EventId.make("ev:pd:ps"),
            markerEventId,
          ]);
          assert.equal(notifyCalls, 2);
          const persistedIds = Array.from(
            yield* (yield* EventStore.EventStoreV2).read({ threadId }).pipe(Stream.runCollect),
            (stored) => stored.event.id,
          );
          assert.deepEqual(persistedIds, [
            EventId.make("ev:pd:init"),
            EventId.make("ev:pd:cmd"),
            EventId.make("ev:pd:wwe"),
            EventId.make("ev:pd:ps"),
            markerEventId,
          ]);
          assert.isTrue(
            Option.isSome(
              yield* (yield* CommandReceiptStore.CommandReceiptStoreV2).getByCommandId(cmdId),
            ),
          );
          assert.isTrue(
            Option.isSome(yield* (yield* EffectOutbox.EffectOutboxV2).get("eff:pd:cmd")),
          );
          assert.isTrue(
            Option.isSome(yield* (yield* EffectOutbox.EffectOutboxV2).get("eff:pd:wwe")),
          );
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not publish rolled-back atomic writes when a non-worker outer COMMIT fails", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:deferred-commit-fail");
      const ptId = ProviderThreadId.make("pt:deferred-commit-fail");

      yield* sink.write({
        events: [threadCreatedEvent("ev:dcf:init", makeThread(threadId, now))],
      });

      yield* sql.unsafe("PRAGMA foreign_keys = ON");
      yield* sql.unsafe("CREATE TABLE dcf_parent (id INTEGER PRIMARY KEY)");
      yield* sql.unsafe(
        "CREATE TABLE dcf_child (parent_id INTEGER REFERENCES dcf_parent(id) DEFERRABLE INITIALLY DEFERRED)",
      );
      yield* sql.unsafe(`
        CREATE TRIGGER dcf_trigger AFTER INSERT ON orchestration_events
        WHEN NEW.event_id IN ('ev:dcf:write', 'ev:dcf:wwe', 'ev:dcf:cmd')
        BEGIN
          INSERT INTO dcf_child (parent_id) VALUES (999999);
        END
      `);

      const markerEventId = EventId.make("ev:dcf:marker");
      const published = yield* sink.stream({ afterSequence: yield* sink.latestSequence() }).pipe(
        Stream.takeUntil((stored) => stored.event.id === markerEventId),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );

      const r1 = yield* sink
        .write({
          events: [
            providerThreadUpdatedEvent(
              "ev:dcf:write",
              makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 1 })),
            ),
          ],
        })
        .pipe(Effect.exit);
      const r2 = yield* sink
        .writeWithEffects({
          events: [
            providerThreadUpdatedEvent(
              "ev:dcf:wwe",
              makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 2 })),
            ),
          ],
          effects: [
            {
              id: "eff:dcf:wwe",
              commandId: CommandId.make("cmd:dcf:wwe"),
              threadId,
              request: { type: "preview.cleanup" },
            },
          ],
        })
        .pipe(Effect.exit);
      const r3 = yield* sink
        .commitCommand({
          commandId: CommandId.make("cmd:dcf:cmd"),
          threadId,
          commandType: "thread.turn.start",
          acceptedAt: now,
          events: [
            providerThreadUpdatedEvent(
              "ev:dcf:cmd",
              makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 3 })),
            ),
          ],
          effects: [],
        })
        .pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(r1));
      assert.isTrue(Exit.isFailure(r2));
      assert.isTrue(Exit.isFailure(r3));

      yield* sink.write({
        events: [
          providerThreadUpdatedEvent(
            "ev:dcf:marker",
            makeProviderThread(threadId, ptId, DateTime.add(now, { seconds: 4 })),
          ),
        ],
      });

      const receivedIds = Array.from(yield* Fiber.join(published), (stored) => stored.event.id);
      assert.deepEqual(receivedIds, [markerEventId]);
    }).pipe(Effect.provide(layerTest)),
  );
});
