import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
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
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { LIVE_STREAM_MAX_ITEMS, LiveStreamBufferError } from "./LiveStreamBudget.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

type MessageRecord = OrchestrationV2ThreadProjection["messages"][number];
type NodeRecord = OrchestrationV2ThreadProjection["nodes"][number];

let evSeq = 0;
const nextEv = () => `ev:${++evSeq}`;
const cid = CommandId.make;
const eid = EventId.make;
const mid = MessageId.make;
const nid = NodeId.make;
const ptid = ProviderThreadId.make;
const psid = ProviderSessionId.make;
const pturnId = ProviderTurnId.make;
const rid = RunId.make;
const raid = RunAttemptId.make;
const tid = ThreadId.make;
const tiid = TurnItemId.make;
const ckid = CheckpointId.make;
const ckref = CheckpointRef.make;
const cksid = CheckpointScopeId.make;
const ctid = ContextTransferId.make;

const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const layerDatabase = SqlitePersistence.layerMemory;
const layerEventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(layerDatabase),
);
const layerStoresProvided = Layer.mergeAll(
  layerDatabase,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
);
const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
  Layer.provide(layerDatabase),
);
const layerIsolatedOutbox = Layer.fresh(EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase)));
const layerTest = Layer.mergeAll(
  layerStoresProvided,
  layerEventSinkProvided,
  layerEffectOutboxProvided,
  layerCommandReceiptStoreProvided,
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionReplay.layer.pipe(Layer.provide(layerStoresProvided)),
).pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const noopEffectWorker = EffectWorker.OrchestrationEffectWorkerV2.of({
  awaitWork: Effect.void,
  runRecoveryOnce: Effect.succeed(false),
  runOnce: () => Effect.succeed(false),
  nextClaimableAt: () => Effect.succeedNone,
  drain: () => Effect.succeed(0),
});

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

const testEnv = Effect.fn("test.env")(function* () {
  return {
    sink: yield* EventSink.EventSinkV2,
    projections: yield* ProjectionStore.ProjectionStoreV2,
    store: yield* EventStore.EventStoreV2,
    outbox: yield* EffectOutbox.EffectOutboxV2,
    receipts: yield* CommandReceiptStore.CommandReceiptStoreV2,
    sql: yield* SqlClient.SqlClient,
    maintenance: yield* ProjectionMaintenance.ProjectionMaintenanceV2,
    replay: yield* ProjectionReplay.ProjectionReplay,
    now: yield* DateTime.now,
  };
});

const makeGate = Deferred.make<void>();
const writeEv = Effect.fn("test.writeEv")(function* (
  ...events: ReadonlyArray<OrchestrationV2DomainEvent>
) {
  return yield* (yield* EventSink.EventSinkV2).write({ events });
});
const enqueue = Effect.fn("test.enqueue")(function* (
  ...effects: Parameters<EffectOutbox.EffectOutboxV2["Service"]["enqueue"]>[0]
) {
  return yield* (yield* EffectOutbox.EffectOutboxV2).enqueue(effects);
});
const claim = Effect.fn("test.claim")(function* (
  workerId: string,
  opts?: Omit<Parameters<EffectOutbox.EffectOutboxV2["Service"]["claimNext"]>[0], "workerId">,
) {
  return yield* (yield* EffectOutbox.EffectOutboxV2).claimNext({ workerId, ...opts });
});
const outboxStatus = Effect.fn("test.outboxStatus")(function* (id: string) {
  return Option.getOrThrow(yield* (yield* EffectOutbox.EffectOutboxV2).get(id)).status;
});
const withTempDb = <A, E, R>(
  prefix: string,
  body: (db: ReturnType<typeof SqlitePersistence.layerFromPath>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix });
    return yield* body(
      SqlitePersistence.layerFromPath((yield* Path.Path).join(dir, "statev2.sqlite")),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const makeThread = (
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId: ProjectId.make(`project:${threadId}`),
  title: `Thread ${threadId}`,
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const makeRun = (
  id: RunId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: mid(`message:${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  queuePosition: null,
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeProviderSession = (
  id: ProviderSessionId,
  now: DateTime.Utc,
  status: OrchestrationV2ProviderSession["status"] = "ready",
): OrchestrationV2ProviderSession => ({
  id,
  driver: providerDriver,
  providerInstanceId,
  status,
  cwd: process.cwd(),
  model: modelSelection.model,
  capabilities: CodexProviderCapabilitiesV2,
  createdAt: now,
  updatedAt: now,
  lastError: null,
});

const makeProviderThread = (
  id: ProviderThreadId,
  appThreadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id,
  driver: providerDriver,
  providerInstanceId,
  providerSessionId: null,
  appThreadId,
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
  ...overrides,
});

const makeNode = (
  id: NodeId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<NodeRecord> = {},
): NodeRecord => ({
  id,
  threadId,
  runId: null,
  parentNodeId: null,
  rootNodeId: id,
  kind: "assistant_message",
  status: "running",
  countsForRun: false,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: now,
  completedAt: null,
  ...overrides,
});

const makeMessage = (
  id: MessageId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<MessageRecord> = {},
): MessageRecord => ({
  id,
  threadId,
  runId: null,
  nodeId: null,
  createdBy: "agent",
  creationSource: "provider",
  role: "assistant",
  text: String(id),
  streaming: true,
  attachments: [],
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

interface TurnItemBaseOverrides {
  readonly runId?: RunId | null;
  readonly nodeId?: NodeId | null;
  readonly ordinal?: number;
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly title?: string | null;
  readonly completedAt?: DateTime.Utc | null;
}

const makeTurnItemBase = (
  id: TurnItemId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: TurnItemBaseOverrides = {},
) => ({
  id,
  threadId,
  runId: overrides.runId ?? null,
  nodeId: overrides.nodeId ?? null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: overrides.ordinal ?? 1,
  status: overrides.status ?? ("completed" as const),
  title: overrides.title ?? null,
  startedAt: now,
  completedAt: overrides.completedAt === undefined ? now : overrides.completedAt,
  updatedAt: now,
});

const makeSubagent = (
  id: NodeId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id,
  threadId,
  runId: null,
  parentNodeId: id,
  origin: "app_owned",
  createdBy: "agent",
  driver: providerDriver,
  providerInstanceId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Inspect the child flow",
  title: null,
  model: null,
  status: "completed",
  result: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  ...overrides,
});

const threadEv = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  type:
    | "thread.created"
    | "thread.visited"
    | "thread.metadata-updated"
    | "thread.tags-updated" = "thread.created",
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type,
  threadId: thread.id,
  providerInstanceId,
  occurredAt: now,
  payload: thread,
});
const msgEv = (
  payload: MessageRecord,
  now: DateTime.Utc,
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "message.updated",
  threadId: payload.threadId,
  occurredAt: now,
  payload,
});
const subagentEv = (
  payload: OrchestrationV2Subagent,
  now: DateTime.Utc,
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "subagent.updated",
  threadId: payload.threadId,
  ...(payload.runId ? { runId: payload.runId } : {}),
  nodeId: payload.id,
  driver: providerDriver,
  providerInstanceId,
  occurredAt: now,
  payload,
});
const runEv = (
  payload: OrchestrationV2Run,
  now: DateTime.Utc,
  type: "run.created" | "run.updated" = "run.updated",
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type,
  threadId: payload.threadId,
  runId: payload.id,
  ...(payload.rootNodeId ? { nodeId: payload.rootNodeId } : {}),
  providerInstanceId,
  occurredAt: now,
  payload,
});
const ptEv = (
  threadId: ThreadId,
  payload: OrchestrationV2ProviderThread,
  now: DateTime.Utc,
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "provider-thread.updated",
  threadId,
  driver: providerDriver,
  providerInstanceId,
  occurredAt: now,
  payload,
});
const nodeEv = (
  payload: NodeRecord,
  now: DateTime.Utc,
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "node.updated",
  threadId: payload.threadId,
  ...(payload.runId ? { runId: payload.runId } : {}),
  nodeId: payload.id,
  occurredAt: now,
  payload,
});
const itemEv = (
  payload: OrchestrationV2TurnItem,
  now: DateTime.Utc,
  id = nextEv(),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "turn-item.updated",
  threadId: payload.threadId,
  ...(payload.runId ? { runId: payload.runId } : {}),
  ...(payload.nodeId ? { nodeId: payload.nodeId } : {}),
  providerInstanceId,
  occurredAt: now,
  payload,
});

const metadataUpdates = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  count: number,
  label = "Updated",
): ReadonlyArray<OrchestrationV2DomainEvent> =>
  Array.from({ length: count }, (_, i) =>
    threadEv({ ...thread, title: `${label} ${i}` }, now, "thread.metadata-updated"),
  );

const nodeComparisonEvent = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  ({
    id: eid(`node-cache:${thread.id}`),
    type: "node.updated" as const,
    threadId: thread.id,
    occurredAt: now,
    payload: makeNode(nid(`node:${thread.id}`), thread.id, now),
  }) satisfies OrchestrationV2DomainEvent;

const effectItem = (
  id: string,
  threadId: ThreadId,
  request: EffectOutbox.OrchestrationEffectRequestV2,
  commandId = cid(`cmd:${id}`),
) => ({ id, commandId, threadId, request });
const turnStart = (id: string, threadId: ThreadId, runId = rid(`r:${id}`), commandId?: CommandId) =>
  effectItem(id, threadId, { type: "provider-turn.start", runId }, commandId);
const cleanupEff = (id: string, threadId: ThreadId) =>
  effectItem(id, threadId, { type: "terminal.cleanup" });

const makeSpanEndTracer = (
  onEnd: (span: Tracer.NativeSpan, exit: Exit.Exit<unknown, unknown>) => void,
) =>
  Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        onEnd(span, exit);
      };
      return span;
    },
  });

const makeWorkerLayer = (
  outbox: EffectOutbox.EffectOutboxV2["Service"],
  workerId: string,
  execute: EffectWorker.OrchestrationEffectExecutorV2["Service"]["execute"],
) =>
  EffectWorker.layerWithOptions({ workerId }).pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({ execute }),
        ),
      ),
    ),
  );

const makeRecoveryService = Effect.fn("test.makeRecoveryService")(function* (
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly outbox?: EffectOutbox.EffectOutboxV2["Service"];
  } = {},
) {
  return yield* ProviderRuntimeRecovery.make.pipe(
    Effect.provide(ServerSettings.layerTest(options.settings)),
    Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, noopEffectWorker),
    options.outbox
      ? Effect.provideService(EffectOutbox.EffectOutboxV2, options.outbox)
      : (effect) => effect,
  );
});

const makeWrappedEventSinkLayer = (
  wrapOutbox: (
    delegate: EffectOutbox.EffectOutboxV2["Service"],
  ) => EffectOutbox.EffectOutboxV2["Service"],
) =>
  EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStoresProvided,
        Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, (d) =>
            EffectOutbox.EffectOutboxV2.of(wrapOutbox(d)),
          ),
        ).pipe(Layer.provide(layerEffectOutboxProvided)),
        layerCommandReceiptStoreProvided,
        ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
      ),
    ),
  );

it.effect(
  "commits an ordered provider batch atomically and publishes only after the outer commit",
  () =>
    Effect.gen(function* () {
      const { sink, projections, store, now } = yield* testEnv();
      const thread = makeThread(tid("single-stream-batch"), now);
      yield* writeEv(threadEv(thread, now));
      const msg = (id: string) =>
        msgEv(makeMessage(mid("batch-message"), thread.id, now, { text: id }), now, id);
      const highWater = yield* sink.latestSequence();
      const callerError = { _tag: "CallerError" } as const;
      assert.strictEqual(
        yield* sink.withProviderBatch(Effect.fail(callerError)).pipe(Effect.flip),
        callerError,
      );
      const failed = yield* sink
        .withProviderBatch(
          writeEv(msg("batch-duplicate")).pipe(Effect.andThen(writeEv(msg("batch-duplicate")))),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(yield* sink.latestSequence(), highWater);
      assert.isEmpty((yield* projections.getThreadRecords(thread.id, ["messages"])).messages);

      const [firstPublished, writesApplied, release] = [
        yield* makeGate,
        yield* makeGate,
        yield* makeGate,
      ];
      const live = yield* sink.stream({ afterSequence: highWater }).pipe(
        Stream.tap(() => Deferred.succeed(firstPublished, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const batch = yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            yield* writeEv(msg("batch-first"));
            yield* writeEv(msg("batch-second"));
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
        published.map((s) => s.event.id),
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
          vi.spyOn(NodeWorkerThreads.Worker.prototype, "postMessage").mockImplementation(function (
            this: NodeWorkerThreads.Worker,
            ...args
          ) {
            const [message] = args as [
              { readonly atomic?: boolean; readonly batch?: ReadonlyArray<{ params: unknown[] }> },
            ];
            if (message?.atomic === true && message.batch) {
              atomicBatches.push(new Set(message.batch.flatMap((statement) => statement.params)));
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
        const threads = ["repeat", "valid", "rejected"].map((id) => makeThread(tid(id), now));
        yield* sink.write({
          events: threads.map((thread) =>
            threadEv(thread, now, "thread.created", `created:${thread.id}`),
          ),
        });
        const nodes = threads.map((thread) => nodeComparisonEvent(thread, now));
        const first = nodes[0]!;
        yield* sink.write({ events: [first] });
        const before = yield* sink.latestSequence();
        const repeat = {
          ...first,
          id: eid("repeat"),
          occurredAt: DateTime.add(now, { minutes: 1 }),
        };
        const write = (event: typeof first) =>
          sink.write({ events: [event], skipUnchangedNode: true });
        assert.deepEqual(yield* write(repeat), []);
        const [acquired, release] = [yield* makeGate, yield* makeGate];
        const lock = yield* sql
          .withTransaction(
            Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(acquired);
        atomicBatches.length = 0;
        const writers = yield* Effect.forEach(
          [nodes[1]!, { ...nodes[2]!, id: first.id }, repeat],
          (event) => write(event).pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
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
    const { sink, store, now } = yield* testEnv();
    const [busy, independent] = [makeThread(tid("busy"), now), makeThread(tid("independent"), now)];
    yield* writeEv(threadEv(busy, now), threadEv(independent, now));
    const highWater = yield* sink.latestSequence();
    const busyNode = nodeComparisonEvent(busy, now);
    const snapshot = {
      type: "node.updated" as const,
      driver: providerDriver,
      node: busyNode.payload,
    };
    const [started, release, pulled] = [yield* makeGate, yield* makeGate, yield* makeGate];
    let [writes, pulls] = [0, 0];
    const input = yield* Queue.unbounded<typeof snapshot>();
    const provider = yield* sink
      .consumeProviderEvents(
        Stream.fromQueue(input).pipe(
          Stream.take(3),
          Stream.tap(() => (++pulls === 3 ? Deferred.succeed(pulled, undefined) : Effect.void)),
        ),
        () =>
          Effect.gen(function* () {
            yield* writeEv({ ...busyNode, id: eid(`busy-provider-${++writes}`) });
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
        node: { ...busyNode.payload, id: nid(`node:busy:${n}`) },
      })),
    );
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    const writeTo = (event: OrchestrationV2DomainEvent, id: string) =>
      writeEv({ ...event, id: eid(id) }).pipe(Effect.forkScoped({ startImmediately: true }));
    const fibers = [
      yield* writeTo(busyNode, "busy-command"),
      yield* writeTo(nodeComparisonEvent(independent, now), "independent"),
      yield* writeTo(
        ptEv(independent.id, makeProviderThread(ptid("busy-child"), busy.id, now), now),
        "busy-child",
      ),
    ];
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(provider);
    yield* Effect.forEach(fibers, Fiber.join);
    assert.deepEqual(
      (yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect)).map(
        (s) => s.event.id,
      ),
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

it.effect.each([
  { failure: "none", streams: 10 },
  { failure: "duplicate", streams: 1 },
  { failure: "duplicate", streams: 10 },
  { failure: "after-write", streams: 10 },
] as const)(
  "shares the writer and isolates failure=$failure across $streams independent consumers",
  ({ failure, streams }) => {
    const rollback = failure !== "none";
    const failedIndex = failure === "after-write" ? 0 : streams - 1;
    const jobError = { _tag: "InvalidUpdate" } as const;
    const writes: number[] = [];
    const tracer = makeSpanEndTracer((span, exit) => {
      if (span.name === "orchestrationV2.EventSink.providerBatch" && Exit.isSuccess(exit)) {
        writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
      }
    });
    return Effect.gen(function* () {
      const { sink, projections, store, sql, now } = yield* testEnv();
      const threads = Array.from({ length: streams }, (_, i) =>
        makeThread(tid(`shared:${i}`), now),
      );
      const node = nodeComparisonEvent(threads[0]!, now);
      yield* writeEv(
        ...threads.map((t, i) => threadEv(t, now, "thread.created", `created:${i}`)),
        node,
      );
      const highWater = yield* sink.latestSequence();
      const publications = yield* Queue.unbounded<EventId>();
      yield* sink.stream({ afterSequence: highWater }).pipe(
        Stream.runForEach((s) => Queue.offer(publications, s.event.id)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const pulled = yield* makeGate;
      let arrivals = 0;
      const inputs = yield* Effect.forEach(threads, () =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>(),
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
                    const isFailed = index === failedIndex;
                    if (failure === "after-write" && !isFailed) {
                      assert.isTrue(yield* projections.isNodeStored(node.payload));
                    }
                    yield* writeEv(
                      msgEv(
                        raw.message,
                        DateTime.add(now, { minutes: index + 1 }),
                        failure === "duplicate" && isFailed ? "created:0" : `shared-event:${index}`,
                      ),
                      ...(failure === "after-write" && isFailed
                        ? [
                            {
                              ...node,
                              id: eid("rolled-back-node"),
                              occurredAt: DateTime.add(now, { hours: 1 }),
                              payload: {
                                ...node.payload,
                                status: "completed" as const,
                                completedAt: now,
                              },
                            },
                          ]
                        : []),
                    );
                    if (failure === "after-write" && isFailed) return yield* Effect.fail(jobError);
                  })
                : Effect.void,
            Effect.succeed(false),
            Effect.succeed(true),
          )
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
      );
      for (let i = 0; i < threads.length; i++) {
        yield* Queue.offer(inputs[i]!, {
          type: "message.updated",
          driver: providerDriver,
          message: makeMessage(mid(`message:${i}`), threads[i]!.id, now, { text: `stream:${i}` }),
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
        replay.map((s) => s.event.id),
      );
      assert.equal(yield* Queue.size(publications), 0);
      assert.deepEqual(writes, rollback && streams === 1 ? [] : [streams - (rollback ? 1 : 0)]);
      assert.equal(yield* sink.latestSequence(), highWater + streams - (rollback ? 1 : 0));
      assert.deepEqual(
        yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'`,
        [{ last_sequence: yield* sink.latestSequence() }],
      );
      for (let i = 0; i < threads.length; i++) {
        const failed = rollback && i === failedIndex;
        assert.lengthOf(
          (yield* projections.getThreadRecords(threads[i]!.id, ["messages"])).messages,
          failed ? 0 : 1,
        );
        assert.equal(
          DateTime.toEpochMillis((yield* projections.getThread(threads[i]!.id)).updatedAt),
          DateTime.toEpochMillis(failed ? now : DateTime.add(now, { minutes: i + 1 })),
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
  const tracer = makeSpanEndTracer((span) => {
    if (span.name === "COMMIT") commits++;
  });
  return Effect.gen(function* () {
    const { sink, store, projections, sql, outbox, now } = yield* testEnv();
    const threads = Array.from({ length: 65 }, (_, i) =>
      tid(`shutdown-group:${String(i).padStart(2, "0")}`),
    );
    const sharedSession = makeProviderSession(psid("shutdown-shared"), now);
    yield* writeEv(
      ...threads.flatMap((threadId, i): OrchestrationV2DomainEvent[] => [
        threadEv(makeThread(threadId, now), now),
        ...(i < 2
          ? [
              {
                id: eid(nextEv()),
                type: "provider-session.attached" as const,
                threadId,
                occurredAt: now,
                payload: sharedSession,
              },
            ]
          : []),
        ptEv(
          threadId,
          makeProviderThread(ptid(`sd:${i}`), threadId, now, {
            providerSessionId: i < 2 ? sharedSession.id : null,
            status: i === 1 || i === 32 ? "idle" : "active",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
          }),
          now,
        ),
      ]),
    );
    yield* enqueue(
      ...threads.map((t, i) => turnStart(`sd-eff:${i}`, t, rid(`sd-r:${i}`), cid(`sd-c:${i}`))),
    );
    let eventlessNotifications = 0;
    const recovery = yield* makeRecoveryService({
      outbox: {
        ...outbox,
        signalCancellations: (ids) =>
          Effect.gen(function* () {
            assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
            eventlessNotifications += ids.length;
            yield* outbox.signalCancellations(ids);
          }),
      },
    });
    commits = 0;
    yield* recovery.reconcile("shutdown");
    assert.equal(commits, 3);
    const receipts =
      yield* sql`SELECT aggregate_id FROM orchestration_command_receipts WHERE command_type = 'provider-runtime.reconcile' ORDER BY aggregate_id`;
    assert.deepEqual(
      receipts.map((r) => r.aggregate_id),
      threads.filter((_, i) => i !== 1 && i !== 32),
    );
    assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    assert.equal(eventlessNotifications, 2);
    for (const [i] of threads.entries()) {
      assert.equal(yield* outboxStatus(`sd-eff:${i}`), "cancelled");
    }
    assert.equal(
      (yield* store.read({ afterSequence: 0 }).pipe(Stream.runCollect)).filter(
        (e) =>
          e.event.type === "provider-session.updated" && e.event.payload.id === sharedSession.id,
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

it.layer(layerTest)("orchestration V2 foundation persistence", (it) => {
  it.effect("projects oversized tool bodies once before replay and live RPC retention", () =>
    Effect.gen(function* () {
      const { sink, store, projections, now } = yield* testEnv();
      const thread = makeThread(tid("thread:large-stream-body"), now);
      const output = {
        content: [{ type: "text", text: "first line\n" + "x".repeat(9 * 1024 * 1024) }],
      };
      const tool: OrchestrationV2TurnItem = {
        ...makeTurnItemBase(tiid("tool:large-stream-body"), thread.id, now, {
          status: "running",
          title: "Large tool",
          completedAt: null,
        }),
        type: "dynamic_tool",
        toolName: "mcp__large_tool",
        input: { query: "details" },
        output,
      };
      const [created] = yield* writeEv(threadEv(thread, now), itemEv(tool, now));
      const subscribe = () =>
        Stream.toPull(
          sink.stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true }),
        );
      const [pull, other] = [yield* subscribe(), yield* subscribe()];
      const replay = yield* pull;
      assert.lengthOf(replay, 1);
      assert.lengthOf(yield* other, 1);
      assert.isBelow(Buffer.byteLength(yield* encodeJson(replay)), 4_000);
      const stringify = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(JSON, "stringify")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const [completed] = yield* writeEv(
        itemEv({ ...tool, status: "completed", completedAt: now }, now),
      );
      const [live, otherLive] = [yield* pull, yield* other];
      assert.deepEqual(
        live.map((s) => s.sequence),
        [completed!.sequence],
      );
      // Both subscribers get one shared projection, so the live budget sizes it once.
      assert.strictEqual(otherLive[0], live[0]);
      assert.lengthOf(
        stringify.mock.calls.filter(([v]) => v === live[0] || v === otherLive[0]),
        1,
      );
      assert.isBelow(Buffer.byteLength(yield* encodeJson(live)), 4_000);
      for (const s of [...replay, ...live]) {
        assert.equal(s.event.type, "turn-item.updated");
        if (s.event.type === "turn-item.updated" && s.event.payload.type === "dynamic_tool") {
          assert.notProperty(s.event.payload, "output");
        }
      }
      const persisted = yield* store.read({ threadId: thread.id }).pipe(Stream.runCollect);
      const fullEvent = persisted.find((s) => s.sequence === completed!.sequence)!.event;
      assert.equal(fullEvent.type, "turn-item.updated");
      if (fullEvent.type === "turn-item.updated" && fullEvent.payload.type === "dynamic_tool") {
        assert.deepEqual(fullEvent.payload.output, output);
      }
      const detail = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
        (i) => i.id === tool.id,
      )!;
      assert.equal(detail.type, "dynamic_tool");
      if (detail.type === "dynamic_tool") assert.deepEqual(detail.output, output);
    }),
  );

  it.effect(
    "bounds RPC streams and keeps internal streams subscribed while high-water query is blocked",
    () =>
      Effect.gen(function* () {
        const { sink, now } = yield* testEnv();
        const eventCount = LIVE_STREAM_MAX_ITEMS + 1;
        const blockHighWater =
          (started: Deferred.Deferred<void>, hold: Effect.Effect<void>): Statement.Transformer =>
          (statement) => {
            const [query] = statement.compile();
            return query.includes("FROM orchestration_events") && query.includes("MAX(sequence)")
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(hold),
                  Effect.as(statement),
                )
              : Effect.succeed(statement);
          };

        const boundedThread = makeThread(tid("blocked-hw"), now);
        const [boundedCreated] = yield* writeEv(threadEv(boundedThread, now));
        const [readStarted, readClosed] = [yield* makeGate, yield* makeGate];
        const boundedReader = yield* sink
          .stream({
            threadId: boundedThread.id,
            afterSequence: boundedCreated!.sequence,
            bounded: true,
          })
          .pipe(
            Stream.provideService(
              Statement.CurrentTransformer,
              blockHighWater(
                readStarted,
                Effect.never.pipe(Effect.ensuring(Deferred.succeed(readClosed, undefined))),
              ),
            ),
            Stream.runDrain,
            Effect.result,
            Effect.forkScoped,
          );
        yield* Deferred.await(readStarted);
        yield* writeEv(...metadataUpdates(boundedThread, now, eventCount));
        yield* Deferred.await(readClosed);
        const result = yield* Fiber.join(boundedReader);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "EventSinkStreamError");
          assert.isTrue(isLiveStreamBufferError(result.failure.cause));
        }

        const internalThread = makeThread(tid("internal-burst"), now);
        const [internalCreated] = yield* writeEv(threadEv(internalThread, now));
        const [internalStarted, releaseRead] = [yield* makeGate, yield* makeGate];
        const internalReader = yield* sink
          .stream({ threadId: internalThread.id, afterSequence: internalCreated!.sequence })
          .pipe(
            Stream.provideService(
              Statement.CurrentTransformer,
              blockHighWater(internalStarted, Deferred.await(releaseRead)),
            ),
            Stream.take(eventCount),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Deferred.await(internalStarted);
        const written = yield* writeEv(...metadataUpdates(internalThread, now, eventCount));
        yield* Deferred.succeed(releaseRead, undefined);
        assert.deepEqual(
          (yield* Fiber.join(internalReader)).map((e) => e.sequence),
          written.map((e) => e.sequence),
        );
      }),
  );

  it.effect("filters worker replay and live queues without losing matching events", () =>
    Effect.gen(function* () {
      const { sink, sql, now } = yield* testEnv();
      const thread = makeThread(tid("thread:filtered-worker"), now);
      const other = makeThread(tid("thread:filtered-worker-other"), now);
      const run = makeRun(rid("run:filtered-worker"), thread.id, now);
      const otherRun = { ...run, id: rid("run:filtered-worker-other"), threadId: other.id };
      const history = yield* writeEv(
        threadEv(thread, now),
        threadEv(other, now),
        runEv(run, now),
        runEv(otherRun, now),
      );
      const original = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM orchestration_events WHERE sequence = ${history[0]!.sequence}`;
      yield* Effect.acquireRelease(
        sql`UPDATE orchestration_events SET payload_json = 'unreadable unrelated payload' WHERE sequence = ${history[0]!.sequence}`,
        () =>
          sql`UPDATE orchestration_events SET payload_json = ${original[0]!.payload_json} WHERE sequence = ${history[0]!.sequence}`.pipe(
            Effect.orDie,
          ),
      );
      const pull = yield* Stream.toPull(
        sink.stream({ threadId: thread.id, eventType: "run.updated" }),
      );
      assert.deepEqual(
        (yield* pull).map((s) => s.sequence),
        [history[2]!.sequence],
      );
      // Closing a viewer must leave the worker subscribed to the same thread.
      yield* sink
        .stream({ threadId: thread.id, afterSequence: history[0]!.sequence, bounded: true })
        .pipe(Stream.runHead);
      yield* writeEv(...metadataUpdates(thread, now, LIVE_STREAM_MAX_ITEMS + 1, "Output"));
      const live = yield* writeEv(
        runEv({ ...run, status: "interrupted" }, now),
        runEv({ ...otherRun, status: "interrupted" }, now),
        runEv({ ...run, status: "failed" }, now),
      );
      assert.deepEqual(
        (yield* pull).map((s) => s.sequence),
        [live[0]!.sequence, live[2]!.sequence],
      );
    }),
  );

  it.effect("paginates catch-up beyond 1,000 events and hands off cleanly to live streaming", () =>
    Effect.gen(function* () {
      const { sink, now } = yield* testEnv();
      const catchUpThread = makeThread(tid("large-catch-up"), now);
      const eventCount = 1_005;
      yield* writeEv(
        threadEv(catchUpThread, now),
        ...metadataUpdates(catchUpThread, now, eventCount - 1, "Catch-up"),
      );
      const replayed = Array.from(
        yield* sink.stream({ afterSequence: 0 }).pipe(Stream.take(eventCount), Stream.runCollect),
      );
      assert.deepEqual(
        replayed.map((s) => s.sequence),
        Array.from({ length: eventCount }, (_, i) => i + 1),
      );

      const raceThread = makeThread(tid("stream-race"), now);
      const [created] = yield* writeEv(threadEv(raceThread, now));
      let afterSequence = created!.sequence;
      for (let i = 1; i <= 32; i++) {
        const event = threadEv(
          { ...raceThread, title: `Race ${i}` },
          now,
          "thread.metadata-updated",
        );
        const reader = yield* sink
          .stream({ threadId: raceThread.id, afterSequence })
          .pipe(Stream.runHead, Effect.forkChild);
        yield* Effect.yieldNow;
        const [written] = yield* writeEv(event);
        const received = Option.getOrThrow(yield* Fiber.join(reader));
        assert.equal(received.sequence, written?.sequence);
        assert.equal(received.event.id, event.id);
        afterSequence = received.sequence;
      }
    }),
  );

  it.effect("prunes covered history, imported v1 events, and legacy receipts", () =>
    Effect.gen(function* () {
      const { maintenance, sql, projections, now } = yield* testEnv();
      const nowIso = DateTime.formatIso(now);
      const threadId = tid("thread:foundation-compact");
      const thread = makeThread(threadId, now, { lastVisitedAt: now });
      const [messageId, nodeId] = [
        mid("message:foundation-compact"),
        nid("node:foundation-compact"),
      ];
      const tEv = (
        type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
        id?: string,
      ) => threadEv(thread, now, type, id);
      const mEv = (text: string) =>
        msgEv(
          makeMessage(messageId, threadId, now, {
            createdBy: "user",
            creationSource: "web",
            role: "user",
            text,
            streaming: false,
          }),
          now,
        );
      const makeItem = (text: string) =>
        itemEv(
          {
            ...makeTurnItemBase(tiid("compact-item"), threadId, now),
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
          },
          now,
        );

      yield* writeEv(
        threadEv(thread, now, "thread.created", "compact:create"),
        tEv("thread.metadata-updated"),
        tEv("thread.visited"),
        mEv("streaming"),
        nodeEv(makeNode(nodeId, threadId, now), now),
        makeItem("streaming"),
        makeItem("still streaming"),
        ...Array.from({ length: 501 }, () => tEv("thread.visited")),
        tEv("thread.tags-updated"),
        tEv("thread.visited"),
        mEv("final"),
        nodeEv(makeNode(nodeId, threadId, now, { status: "completed", completedAt: now }), now),
        makeItem("final"),
        // Older clients skip tag events, so these must not remove the rename above.
        tEv("thread.tags-updated", "compact:tags-2"),
      );
      const beforeCompaction = yield* projections.getThreadProjection(threadId);

      const [importedV1, pendingV1] = [
        "thread:foundation-compact-v1-imported",
        "thread:foundation-compact-v1-pending",
      ];
      for (const [streamId, version] of [
        [importedV1, 1],
        [importedV1, 2],
        [pendingV1, 1],
      ] as const) {
        yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version) VALUES (${`event:v1:${streamId}:${version}`}, 'thread', ${streamId}, ${version}, 'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1)`;
      }
      yield* sql`INSERT INTO orchestration_v2_legacy_imports (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count, last_error) VALUES (${importedV1}, ${nowIso}, ${nowIso}, ${nowIso}, 2, NULL), (${pendingV1}, ${nowIso}, ${nowIso}, NULL, 0, NULL) ON CONFLICT(thread_id) DO NOTHING`;
      yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES ('command:foundation-compact:legacy', 'thread', ${importedV1}, ${nowIso}, 1, 'accepted', 'legacy'), ('command:foundation-compact:pending', 'thread', ${pendingV1}, ${nowIso}, 1, 'accepted', 'legacy') ON CONFLICT(command_id) DO NOTHING`;

      // The first pass only marks the head and drops imported legacy rows.
      const marked = yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      const summary = yield* maintenance.pruneEventStore();
      assert.isAtLeast(summary.deletedEventCount, 504);
      assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);
      assert.deepEqual(
        (yield* sql<{
          readonly event_id: string;
        }>`SELECT event_id FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId} ORDER BY sequence ASC`).map(
          (r) => r.event_id,
        ),
        ["compact:create", "compact:tags-2"],
      );
      assert.deepEqual(
        (yield* sql<{
          readonly stream_id: string;
        }>`SELECT stream_id FROM orchestration_events WHERE application_event_version = 1 AND stream_id IN (${importedV1}, ${pendingV1})`).map(
          (r) => r.stream_id,
        ),
        [pendingV1],
      );
      assert.deepEqual(
        (yield* sql<{
          readonly command_id: string;
        }>`SELECT command_id FROM orchestration_command_receipts WHERE command_id IN ('command:foundation-compact:legacy', 'command:foundation-compact:pending')`).map(
          (r) => r.command_id,
        ),
        ["command:foundation-compact:pending"],
      );

      // A later pass still reaches a kept legacy receipt once its thread is imported.
      yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES ('command:foundation-compact:ordinary', 'thread', ${threadId}, ${nowIso}, 1, 'accepted', 'thread.turn.start')`;
      yield* sql`UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${nowIso} WHERE thread_id = ${pendingV1}`;
      assert.equal((yield* maintenance.pruneEventStore()).deletedReceiptCount, 1);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
    }),
  );

  it.effect("verifies and rebuilds projections with cross-thread subagent relations", () =>
    Effect.gen(function* () {
      const { projections, replay, sql, now } = yield* testEnv();
      const [parentId, childId] = [
        tid("thread:foundation-cross-thread:parent"),
        tid("thread:foundation-cross-thread:child"),
      ];
      const childPtId = ptid("provider-thread:foundation-cross-thread:child");
      const subagentId = nid("subagent:foundation-cross-thread");
      const [spawnId, resultId] = [
        ctid("transfer:foundation-cross-thread:spawn"),
        ctid("transfer:foundation-cross-thread:result"),
      ];
      const transfer = (
        id: ContextTransferId,
        type: "subagent_spawn" | "subagent_result",
        sourceThreadId: ThreadId,
        targetThreadId: ThreadId,
        createdBy: "agent" | "system",
      ): OrchestrationV2DomainEvent => ({
        id: eid(`event:foundation-cross-thread:${type}`),
        type: "context-transfer.created",
        threadId: targetThreadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          type,
          sourceThreadId,
          targetThreadId,
          sourcePoint: { threadId: sourceThreadId },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status: "consumed",
          resolution: null,
          createdBy,
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: now,
        },
      });

      yield* writeEv(
        threadEv(makeThread(parentId, now), now),
        threadEv(
          makeThread(childId, now, {
            createdBy: "agent",
            creationSource: "provider",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          }),
          now,
        ),
        subagentEv(
          makeSubagent(subagentId, parentId, now, {
            parentNodeId: nid("xthread-parent-node"),
            providerThreadId: childPtId,
            childThreadId: childId,
            title: "Cross-thread child",
            model: modelSelection.model,
            result: "done",
          }),
          now,
        ),
        transfer(spawnId, "subagent_spawn", parentId, childId, "agent"),
        ptEv(parentId, makeProviderThread(childPtId, childId, now), now),
        transfer(resultId, "subagent_result", childId, parentId, "system"),
      );

      const assertCrossThread = Effect.gen(function* () {
        const [parent, child] = [
          yield* projections.getThreadProjection(parentId),
          yield* projections.getThreadProjection(childId),
        ];
        const expected = [spawnId, resultId].toSorted();
        assert.deepEqual(parent.contextTransfers.map((t) => t.id).toSorted(), expected);
        assert.deepEqual(child.contextTransfers.map((t) => t.id).toSorted(), expected);
        assert.deepEqual(
          parent.providerThreads.map((pt) => pt.id),
          [childPtId],
        );
        assert.equal(child.thread.activeProviderThreadId, childPtId);
      });

      yield* assertCrossThread;
      assert.isTrue((yield* replay.verify).valid);
      yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}' WHERE provider_thread_id = ${childPtId}`;
      assert.deepEqual(
        new Set((yield* replay.verify).unreadableThreadIds),
        new Set([parentId, childId]),
      );
      assert.isTrue((yield* replay.rebuild).valid);
      yield* assertCrossThread;
    }),
  );

  it.effect(
    "rolls back failed commits atomically and deduplicates retried commands with durable effects",
    () =>
      Effect.gen(function* () {
        const { sink, store, receipts, outbox, sql, now } = yield* testEnv();
        const failCmd = cid("command:foundation-atomic-failure");
        const failThread = tid("thread:foundation-atomic-failure");
        const scopeId = cksid("scope:foundation-atomic-failure");
        const exit = yield* Effect.exit(
          sink.commitCommand({
            commandId: failCmd,
            threadId: failThread,
            commandType: "checkpoint.atomicity-test",
            acceptedAt: now,
            events: [1, 2].map((i): OrchestrationV2DomainEvent => ({
              id: eid(`event:foundation-atomic-failure:${i}`),
              type: "checkpoint.captured",
              threadId: failThread,
              occurredAt: now,
              payload: {
                id: ckid(`checkpoint:foundation-atomic-failure:${i}`),
                threadId: failThread,
                scopeId,
                runId: null,
                nodeId: nid("node:foundation-atomic-failure"),
                parentCheckpointId: null,
                ordinalWithinScope: 1,
                appRunOrdinal: null,
                ref: ckref(`checkpoint-ref:foundation-atomic-failure:${i}`),
                status: "ready",
                files: [],
                capturedAt: now,
              },
            })),
            effects: [turnStart("eff:atomic-fail", failThread, rid("r:atomic-fail"), failCmd)],
          }),
        );
        assert.equal(exit._tag, "Failure");
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(failCmd)));
        assert.deepEqual(yield* outbox.listByCommandId(failCmd), []);
        assert.deepEqual(
          Array.from(yield* store.readByCommandId({ commandId: failCmd }).pipe(Stream.runCollect)),
          [],
        );
        const rows = yield* sql<{
          readonly count: number;
        }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_checkpoints WHERE thread_id = ${failThread}`;
        assert.equal(rows[0]?.count, 0);

        const [retryCmd, retryThread] = [cid("cmd:eff-recovery"), tid("t:eff-recovery")];
        const commitInput = {
          commandId: retryCmd,
          threadId: retryThread,
          commandType: "foundation.effect-recovery",
          acceptedAt: now,
          events: [threadEv(makeThread(retryThread, now), now)],
          effects: [turnStart("eff:recovery", retryThread, rid("r:recovery"), retryCmd)],
        };
        const [first, retry] = [
          yield* sink.commitCommand(commitInput),
          yield* sink.commitCommand(commitInput),
        ];
        assert.isTrue(first.committed);
        assert.isFalse(retry.committed);
        assert.equal(retry.receipt.resultSequence, first.receipt.resultSequence);
        assert.lengthOf(retry.storedEvents, 1);
        assert.lengthOf(yield* outbox.listByCommandId(retryCmd), 1);

        const executionCount = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          assert.isTrue(yield* worker.runOnce());
          assert.isFalse(yield* worker.runOnce());
        }).pipe(
          Effect.provide(
            makeWorkerLayer(outbox, "recovery-worker", () =>
              Ref.update(executionCount, (n) => n + 1),
            ),
          ),
        );
        assert.equal(yield* Ref.get(executionCount), 1);
        assert.equal(yield* outboxStatus("eff:recovery"), "succeeded");
      }),
  );

  it.effect(
    "guards run-current writes against concurrent cancellation and unpaired interrupt requests",
    () =>
      Effect.gen(function* () {
        const { sink, projections, outbox, now } = yield* testEnv();
        const [threadId, runId, attemptId] = [
          tid("stale-start"),
          rid("stale-start"),
          raid("stale-start"),
        ];
        const startingRun = makeRun(runId, threadId, now, {
          activeAttemptId: attemptId,
          status: "starting",
          startedAt: null,
          completedAt: null,
        });
        yield* writeEv(
          threadEv(makeThread(threadId, now), now),
          runEv(startingRun, now, "run.created"),
        );

        const captureEffect = effectItem(
          "eff:current-capture",
          threadId,
          { type: "checkpoint.capture", runId, scopeId: cksid("scope:current-capture") },
          cid("cmd:current-capture"),
        );
        const writeIfStarting = (
          events: ReadonlyArray<OrchestrationV2DomainEvent>,
          effects: ReadonlyArray<typeof captureEffect>,
        ) =>
          sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId,
            expectedStatus: "starting",
            events,
            effects,
          });
        assert.isTrue((yield* writeIfStarting([], [captureEffect])).committed);
        assert.isTrue(Option.isSome(yield* outbox.get(captureEffect.id)));
        yield* outbox.awaitAvailable;
        const staleCapture = { ...captureEffect, id: "eff:stale-capture" };

        const [reachedGap, releaseStale] = [yield* makeGate, yield* makeGate];
        const staleFiber = yield* Deferred.succeed(reachedGap, undefined).pipe(
          Effect.andThen(Deferred.await(releaseStale)),
          Effect.andThen(
            writeIfStarting(
              [runEv({ ...startingRun, status: "running", startedAt: now }, now)],
              [staleCapture],
            ),
          ),
          Effect.forkChild,
        );

        yield* Deferred.await(reachedGap);
        const interruptedAt = yield* DateTime.now;
        yield* writeEv(
          runEv({ ...startingRun, status: "cancelled", completedAt: interruptedAt }, interruptedAt),
        );
        yield* Deferred.succeed(releaseStale, undefined);
        const staleResult = yield* Fiber.join(staleFiber);
        assert.isFalse(staleResult.committed);
        assert.isTrue(Option.isNone(yield* outbox.get(staleCapture.id)));
        assert.deepEqual(staleResult.storedEvents, []);
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).runs[0]?.status,
          "cancelled",
        );

        const [guardThread, guardRunId, guardAttemptId] = [
          tid("int-guard"),
          rid("int-guard"),
          raid("int-guard"),
        ];
        const [requestId, resultId] = [tiid("int-guard:req"), tiid("int-guard:res")];
        const guardRun = makeRun(guardRunId, guardThread, now, {
          activeAttemptId: guardAttemptId,
          status: "running",
          completedAt: null,
        });
        yield* writeEv(
          threadEv(makeThread(guardThread, now), now),
          runEv(guardRun, now, "run.created"),
        );
        const signalItem = (
          id: TurnItemId,
          type: "run_interrupt_request" | "run_interrupt_result",
        ) =>
          itemEv(
            {
              ...makeTurnItemBase(id, guardThread, now, { runId: guardRunId, title: "Interrupt" }),
              type,
              message: "Stopped",
            },
            now,
          );
        const completeGuard = () =>
          sink.writeIfRunCurrent({
            threadId: guardThread,
            runId: guardRunId,
            activeAttemptId: guardAttemptId,
            expectedStatus: "running",
            unlessInterruptRequested: { requestId, resultId },
            events: [runEv({ ...guardRun, status: "waiting" }, now)],
          });

        yield* writeEv(signalItem(requestId, "run_interrupt_request"));
        const refused = yield* completeGuard();
        assert.isFalse(refused.committed);
        assert.deepEqual(refused.storedEvents, []);
        yield* writeEv(signalItem(resultId, "run_interrupt_result"));
        assert.isTrue((yield* completeGuard()).committed);
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("guards post-terminal provider-thread writes by attempt and run ordinal", () =>
    Effect.gen(function* () {
      const { sink, projections, now } = yield* testEnv();
      const [threadId, runId, attemptId, replId, ptId] = [
        tid("pt-owner"),
        rid("pt-owner"),
        raid("pt-owner:1"),
        raid("pt-owner:2"),
        ptid("pt-owner"),
      ];
      const run = makeRun(runId, threadId, now, {
        providerThreadId: ptId,
        rootNodeId: nid("pt-owner"),
        activeAttemptId: attemptId,
      });
      const basePt = makeProviderThread(ptId, threadId, now, {
        pendingBackgroundTasks: [{ taskId: "bg-owner", description: "sleep 20", kind: "command" }],
      });
      yield* writeEv(
        threadEv(makeThread(threadId, now), now),
        runEv(run, now, "run.created"),
        ptEv(threadId, basePt, now),
      );
      const writeOwner = (active: RunAttemptId, event: OrchestrationV2DomainEvent) =>
        sink.writeIfProviderThreadOwner({
          providerThreadId: ptId,
          runId,
          activeAttemptId: active,
          expectedLastRunOrdinal: 1,
          events: [event],
        });

      const ownedClear = yield* writeOwner(
        attemptId,
        ptEv(threadId, { ...basePt, pendingBackgroundTasks: [] }, now),
      );
      assert.isTrue(ownedClear.committed);
      assert.equal(ownedClear.storedEvents.length, 1);

      const after = yield* DateTime.now;
      yield* writeEv(runEv({ ...run, activeAttemptId: replId, status: "running" }, after));
      const superseded = yield* writeOwner(
        attemptId,
        ptEv(
          threadId,
          {
            ...basePt,
            status: "active",
            pendingBackgroundTasks: [
              { taskId: "bg-superseded", description: "should not land", kind: "command" },
            ],
            updatedAt: after,
          },
          after,
        ),
      );
      assert.isFalse(superseded.committed);
      assert.deepEqual(superseded.storedEvents, []);

      yield* writeEv(
        runEv({ ...run, activeAttemptId: replId }, after),
        ptEv(
          threadId,
          {
            ...basePt,
            lastRunOrdinal: 2,
            status: "active",
            pendingBackgroundTasks: [],
            updatedAt: after,
          },
          after,
        ),
      );
      const staleOrdinal = yield* writeOwner(replId, ptEv(threadId, basePt, after));
      assert.isFalse(staleOrdinal.committed);
      assert.deepEqual(staleOrdinal.storedEvents, []);

      const pt = (yield* projections.getThreadProjection(threadId)).providerThreads.find(
        (c) => c.id === ptId,
      );
      assert.deepInclude(pt, { lastRunOrdinal: 2, status: "active" });
      assert.deepEqual(pt?.pendingBackgroundTasks ?? [], []);
    }),
  );

  it.effect(
    "interrupts running effects on cancel and skips effects cancelled during claim registration",
    () =>
      Effect.gen(function* () {
        const { outbox, now } = yield* testEnv();
        const threadId = tid("cancel-running");
        const effectId = "eff:cancel-running";
        const [started, interrupted] = [yield* makeGate, yield* makeGate];
        yield* enqueue(turnStart(effectId, threadId));
        yield* Effect.gen(function* () {
          const workerFiber = yield* (yield* EffectWorker.OrchestrationEffectWorkerV2)
            .runOnce()
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const cancelledIds = yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.start"],
            reason: "The owning run was interrupted.",
          });
          assert.deepEqual(cancelledIds, [effectId]);
          yield* outbox.signalCancellations(cancelledIds);
          assert.isTrue(yield* Fiber.join(workerFiber));
          yield* Deferred.await(interrupted);
        }).pipe(
          Effect.provide(
            makeWorkerLayer(outbox, "cancellation-worker", () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Deferred.succeed(interrupted, undefined).pipe(Effect.ignore),
                ),
              ),
            ),
          ),
        );
        assert.equal(yield* outboxStatus(effectId), "cancelled");

        const nowIso = DateTime.formatIso(now);
        const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
          id: "effect:foundation-cancelled-during-claim",
          commandId: cid("command:foundation-cancelled-during-claim"),
          threadId: tid("thread:foundation-cancelled-during-claim"),
          request: { type: "terminal.cleanup" },
          status: "running",
          attemptCount: 1,
          availableAt: nowIso,
          leaseOwner: "claim-cancellation-worker",
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: null,
          lastError: null,
        };
        const executionCount = yield* Ref.make(0);
        const claimWorker = makeWorkerLayer(
          EffectOutbox.EffectOutboxV2.of({
            ...outbox,
            claimNext: () => Effect.succeedSome(claimedEffect),
            get: () =>
              Effect.succeedSome({
                ...claimedEffect,
                status: "cancelled",
                leaseOwner: null,
                completedAt: nowIso,
              }),
            clearCancellation: () => Effect.void,
            awaitCancellation: () => Effect.never,
          }),
          "claim-cancellation-worker",
          () => Ref.update(executionCount, (n) => n + 1),
        );
        assert.isTrue(
          yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
            Effect.flatMap((w) => w.runOnce()),
            Effect.provide(claimWorker),
          ),
        );
        assert.equal(yield* Ref.get(executionCount), 0);
      }),
  );

  it.effect("claims exclusively and wakes settle waiters when effects finish", () =>
    Effect.gen(function* () {
      const { outbox } = yield* testEnv();
      yield* enqueue(turnStart("eff:excl-claim", tid("excl-claim")));
      const claims = yield* Effect.all([claim("worker-a"), claim("worker-b")], {
        concurrency: "unbounded",
      });
      assert.equal(claims.filter(Option.isSome).length, 1);
      assert.equal(claims.filter(Option.isNone).length, 1);
      for (const [i, c] of claims.entries()) {
        if (Option.isSome(c))
          yield* outbox.succeed({
            effectId: c.value.id,
            workerId: i === 0 ? "worker-a" : "worker-b",
          });
      }

      const effectId = "effect:foundation-await-settled";
      yield* enqueue(
        effectItem(effectId, tid("thread:foundation-await-settled"), {
          type: "provider-runtime.continue",
          sourceRunId: rid("run:foundation-await-settled"),
        }),
      );
      const waiter = yield* outbox.awaitSettled(effectId).pipe(Effect.forkChild);
      assert.isTrue(Option.isSome(yield* claim("settle-worker")));
      yield* Effect.yieldNow;
      assert.isUndefined(waiter.pollUnsafe());
      yield* outbox.succeed({ effectId, workerId: "settle-worker" });
      yield* Fiber.join(waiter);
      yield* outbox.awaitSettled(effectId);
    }),
  );

  it.effect("prunes settled effects past retention in batches and keeps the rest", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const insert = (
        prefix: string,
        count: number,
        status: EffectOutbox.OrchestrationEffectStatusV2,
        completedAgo: Duration.Duration | null,
      ) => {
        const completedAt =
          completedAgo === null
            ? null
            : DateTime.formatIso(DateTime.subtractDuration(now, completedAgo));
        const createdAt = DateTime.formatIso(now);
        return sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
          INSERT INTO orchestration_v2_effect_outbox (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at, completed_at)
          SELECT ${prefix} || i, 'command:prune', 'thread:prune', 'terminal.cleanup', '{"type":"terminal.cleanup"}', ${status}, ${createdAt}, ${createdAt}, ${createdAt}, ${completedAt} FROM n`;
      };
      const old = Duration.sum(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1));
      const recent = Duration.subtract(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1));
      yield* insert("succeeded-old:", 1_201, "succeeded", old);
      yield* insert("cancelled-old:", 2, "cancelled", old);
      yield* insert("succeeded-recent:", 1, "succeeded", recent);
      yield* insert("failed-old:", 1, "failed", old);
      yield* insert("pending:", 1, "pending", null);
      yield* insert("running:", 1, "running", null);

      assert.equal(yield* outbox.pruneSettled, 1_203);
      assert.deepEqual(
        (yield* sql<{
          readonly effect_id: string;
        }>`SELECT effect_id FROM orchestration_v2_effect_outbox ORDER BY effect_id`).map(
          (r) => r.effect_id,
        ),
        ["failed-old:1", "pending:1", "running:1", "succeeded-recent:1"],
      );
      assert.equal(yield* outbox.pruneSettled, 0);
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect("orders same-thread work across cancellation wakeups and delayed retries", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const cancelThread = tid("cancel-wake");
      yield* enqueue(turnStart("cw:a", cancelThread), cleanupEff("cw:b", cancelThread));
      assert.equal(Option.getOrThrow(yield* claim("w")).request.type, "provider-turn.start");
      const cancelledIds = yield* outbox.cancelUnsettled({
        threadId: cancelThread,
        effectTypes: ["provider-turn.start"],
        reason: "Test cancellation wakeup.",
      });
      yield* outbox.signalCancellations(cancelledIds);
      const wake = yield* outbox.awaitAvailable.pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.isDefined(wake.pollUnsafe());
      const unblocked = Option.getOrThrow(yield* claim("w"));
      assert.equal(unblocked.request.type, "terminal.cleanup");
      yield* outbox.succeed({ effectId: unblocked.id, workerId: "w" });

      const retryThread = tid("thread:foundation-retry-order");
      yield* enqueue(
        effectItem("effect:retry-order:z-rollback", retryThread, {
          type: "provider-thread.rollback",
          providerThreadId: ptid("provider-thread:foundation-retry-order"),
          checkpointId: ckid("checkpoint:foundation-retry-order"),
          scopeId: cksid("scope:foundation-retry-order"),
        }),
      );
      const rollback = Option.getOrThrow(yield* claim("w"));
      yield* outbox.retry({
        effectId: rollback.id,
        workerId: "w",
        error: "rollback failed once",
        delayMs: 60_000,
      });
      yield* enqueue(
        turnStart("ro:a", retryThread),
        effectItem("ro:b", retryThread, {
          type: "thread-title.generate",
          kind: { type: "regenerate" },
        }),
      );
      assert.equal(Option.getOrUndefined(yield* claim("w"))?.id, "ro:b");
      assert.isTrue(Option.isNone(yield* claim("w")));
      assert.equal(
        DateTime.formatIso(Option.getOrThrow(yield* outbox.nextClaimableAt())),
        Option.getOrThrow(yield* outbox.get(rollback.id)).availableAt,
      );
      yield* outbox.cancelUnsettled({
        threadId: retryThread,
        effectTypes: ["provider-thread.rollback"],
        reason: "Test cleanup.",
      });
      assert.equal(Option.getOrUndefined(yield* claim("w"))?.id, "ro:a");
      yield* outbox.succeed({ effectId: "ro:a", workerId: "w" });
      yield* outbox.succeed({ effectId: "ro:b", workerId: "w" });
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutboxProvided))),
  );

  it.effect("claims other threads' work ahead of a deleted thread's cleanup", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "deleted-cleanup-worker";
      const deletedThreadId = tid("thread:foundation-deleted-cleanup:deleted");
      const deleteCommandId = cid("command:foundation-deleted-cleanup:delete");
      yield* outbox.enqueue(
        (["scheduled-tasks.cleanup", "terminal.cleanup", "thread-content.purge"] as const).map(
          (type, index) => ({
            id: `effect:foundation-deleted-cleanup:a-${index}-${type}`,
            commandId: deleteCommandId,
            threadId: deletedThreadId,
            request: { type },
          }),
        ),
      );
      yield* outbox.enqueue([
        {
          id: "effect:foundation-deleted-cleanup:b-archive-cleanup",
          commandId: cid("command:foundation-deleted-cleanup:archive"),
          threadId: tid("thread:foundation-deleted-cleanup:archived"),
          request: { type: "terminal.cleanup" },
        },
        {
          id: "effect:foundation-deleted-cleanup:c-turn-start",
          commandId: cid("command:foundation-deleted-cleanup:turn"),
          threadId: tid("thread:foundation-deleted-cleanup:live"),
          request: {
            type: "provider-turn.start",
            runId: rid("run:foundation-deleted-cleanup"),
          },
        },
      ]);

      const claimed: Array<string> = [];
      while (true) {
        const next = yield* outbox.claimNext({ workerId });
        if (Option.isNone(next)) break;
        claimed.push(next.value.id);
        yield* outbox.succeed({ effectId: next.value.id, workerId });
      }
      assert.deepEqual(claimed, [
        "effect:foundation-deleted-cleanup:b-archive-cleanup",
        "effect:foundation-deleted-cleanup:c-turn-start",
        "effect:foundation-deleted-cleanup:a-0-scheduled-tasks.cleanup",
        "effect:foundation-deleted-cleanup:a-1-terminal.cleanup",
        "effect:foundation-deleted-cleanup:a-2-thread-content.purge",
      ]);
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutboxProvided))),
  );

  it.effect("runs distinct threads concurrently while serializing effects within a thread", () =>
    Effect.gen(function* () {
      const { outbox } = yield* testEnv();
      const commandId = cid("command:foundation-concurrent-effects");
      const [threadA, threadB] = [tid("thread:concurrent:a"), tid("thread:concurrent:b")];
      const ids = ["a1", "a2", "b1"].map((k) => `effect:concurrent:${k}`) as [
        string,
        string,
        string,
      ];
      const gates = new Map(
        yield* Effect.forEach(ids, (id) =>
          Effect.all({ started: makeGate, release: makeGate }).pipe(
            Effect.map((g) => [id, g] as const),
          ),
        ),
      );
      const settled = yield* makeGate;
      const completed = yield* Ref.make(0);
      const layerWorker = makeWorkerLayer(
        {
          ...outbox,
          succeed: (input) =>
            outbox
              .succeed(input)
              .pipe(
                Effect.tap(() =>
                  Ref.updateAndGet(completed, (n) => n + 1).pipe(
                    Effect.flatMap((n) =>
                      n === 3 ? Deferred.succeed(settled, undefined) : Effect.void,
                    ),
                  ),
                ),
              ),
        },
        "concurrency-worker",
        (effect) => {
          const gate = gates.get(effect.id);
          return gate
            ? Deferred.succeed(gate.started, undefined).pipe(
                Effect.andThen(Deferred.await(gate.release)),
              )
            : Effect.die(`Missing gate for ${effect.id}`);
        },
      );

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* enqueue(
          turnStart(ids[0], threadA, rid("r:a1"), commandId),
          turnStart(ids[1], threadA, rid("r:a2"), commandId),
          turnStart(ids[2], threadB, rid("r:b1"), commandId),
        );
        yield* outbox.notifyAvailable(3);
        yield* Effect.all([
          Deferred.await(gates.get(ids[0])!.started),
          Deferred.await(gates.get(ids[2])!.started),
        ]);
        assert.isFalse(yield* Deferred.isDone(gates.get(ids[1])!.started));
        yield* Deferred.succeed(gates.get(ids[0])!.release, undefined);
        yield* Deferred.succeed(gates.get(ids[2])!.release, undefined);
        yield* Deferred.await(gates.get(ids[1])!.started);
        yield* Deferred.succeed(gates.get(ids[1])!.release, undefined);
        yield* Deferred.await(settled);
        assert.isTrue(
          (yield* outbox.listByCommandId(commandId)).every((e) => e.status === "succeeded"),
        );
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }),
  );

  it.effect("keeps both turn slots available while limiting slow title generations", () =>
    Effect.gen(function* () {
      const { outbox } = yield* testEnv();
      const commandId = cid("command:foundation-title-starvation");
      const titleThreads = ["a", "b", "c"].map((s) => tid(`thread:title-starvation:${s}`));
      const started = yield* Queue.unbounded<EffectOutbox.OrchestrationEffectRequestV2["type"]>();
      const release = yield* makeGate;
      const layerWorker = makeWorkerLayer(outbox, "title-starvation-worker", (effect) =>
        Queue.offer(started, effect.request.type).pipe(Effect.andThen(Deferred.await(release))),
      );

      yield* Effect.gen(function* () {
        const effects = [
          ...titleThreads.map((t, i) =>
            effectItem(
              `effect:title-starvation:${i}-title`,
              t,
              { type: "thread-title.generate", kind: { type: "regenerate" } },
              commandId,
            ),
          ),
          ...titleThreads
            .slice(0, 2)
            .map((t, i) => turnStart(`ts:turn:${i}`, t, rid(`ts:${i}`), commandId)),
        ];
        yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
        yield* enqueue(...effects);
        yield* outbox.notifyAvailable(effects.length);
        assert.deepEqual((yield* Queue.takeN(started, 3)).toSorted(), [
          "provider-turn.start",
          "provider-turn.start",
          "thread-title.generate",
        ]);
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(effects, (e) => outbox.awaitSettled(e.id));
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }),
  );

  it.effect.each(["same-thread-delegated-stop", "all-workers-provider-starts"] as const)(
    "times out wedged effects so queued turn work can proceed (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { outbox } = yield* testEnv();
        const isSameThread = scenario === "same-thread-delegated-stop";
        const wedgedThreads = isSameThread
          ? [tid("thread:hung-stop")]
          : [tid("thread:hung-start:0"), tid("thread:hung-start:1")];
        const nextThread = isSameThread ? wedgedThreads[0]! : tid("thread:hung-start:other");
        const [wedgedStarted, nextStarted] = [yield* makeGate, yield* makeGate];
        const wedgedCount = yield* Ref.make(0);
        const wedgedIds = wedgedThreads.map((_, i) => `effect:${scenario}:wedged:${i}`);
        yield* enqueue(
          ...wedgedThreads.map((t, i) =>
            effectItem(
              wedgedIds[i]!,
              t,
              isSameThread
                ? { type: "delegated-tasks.stop" }
                : { type: "provider-turn.start", runId: rid(`run:${scenario}:wedged:${i}`) },
            ),
          ),
        );
        const layerWorker = makeWorkerLayer(outbox, `worker:${scenario}`, (effect) =>
          wedgedIds.includes(effect.id)
            ? Ref.updateAndGet(wedgedCount, (c) => c + 1).pipe(
                Effect.flatMap((c) =>
                  c === wedgedIds.length ? Deferred.succeed(wedgedStarted, undefined) : Effect.void,
                ),
                Effect.andThen(Effect.never),
              )
            : Deferred.succeed(nextStarted, undefined),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
          yield* Deferred.await(wedgedStarted);
          yield* enqueue(
            effectItem(`effect:${scenario}:next`, nextThread, {
              type: "provider-turn.start",
              runId: rid(`run:${scenario}:next`),
            }),
          );
          yield* outbox.notifyAvailable();
          const next = yield* Deferred.await(nextStarted).pipe(
            Effect.timeoutOption("1 hour"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 hour");
          assert.isTrue(Option.isSome(yield* Fiber.join(next)));
          if (isSameThread) {
            const stop = Option.getOrThrow(yield* outbox.get(wedgedIds[0]!));
            assert.equal(stop.status, "failed");
            assert.include(stop.lastError ?? "", "Timed out");
          }
        }).pipe(
          Effect.provide(layerWorker),
          Effect.scoped,
          Effect.ensuring(
            Effect.forEach(
              new Set([...wedgedThreads, nextThread]),
              (threadId) =>
                outbox.cancelUnsettled({
                  threadId,
                  effectTypes: ["delegated-tasks.stop", "provider-turn.start"],
                  reason: "fixture complete",
                }),
              { discard: true },
            ).pipe(Effect.orDie),
          ),
        );
      }),
  );

  it.effect(
    "persists shutdown continuation intent through the real event sink without domain events",
    () =>
      Effect.gen(function* () {
        const { sink, outbox, now } = yield* testEnv();
        const [threadId, runId, ptId, sessionId, attemptId, nodeId, turnId] = [
          tid("thread:shutdown-prepare"),
          rid("run:shutdown-prepare"),
          ptid("provider-thread:shutdown-prepare"),
          psid("session:shutdown-prepare"),
          raid("attempt:shutdown-prepare"),
          nid("node:shutdown-prepare"),
          pturnId("turn:shutdown-prepare"),
        ];
        yield* writeEv(
          threadEv(makeThread(threadId, now), now),
          {
            id: eid(nextEv()),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: makeProviderSession(sessionId, now, "running"),
          },
          ptEv(
            threadId,
            makeProviderThread(ptId, threadId, now, {
              providerSessionId: sessionId,
              status: "active",
              nativeThreadRef: {
                driver: providerDriver,
                nativeId: "saved-native-thread",
                strength: "strong",
              },
            }),
            now,
          ),
          runEv(
            makeRun(runId, threadId, now, {
              providerThreadId: ptId,
              activeAttemptId: attemptId,
              status: "running",
              completedAt: null,
            }),
            now,
            "run.created",
          ),
          {
            id: eid("event:shutdown-prepare:attempt"),
            type: "run-attempt.created",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: nodeId,
              providerInstanceId,
              providerThreadId: ptId,
              providerTurnId: turnId,
              reason: "initial",
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: eid("event:shutdown-prepare:turn"),
            type: "provider-turn.updated",
            threadId,
            runId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: turnId,
              providerThreadId: ptId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        );
        const highWater = yield* sink.latestSequence();
        const recovery = yield* makeRecoveryService({
          settings: { continueThreadsAfterServerUpdate: true },
        });
        yield* recovery.prepareForShutdown;
        yield* recovery.prepareForShutdown;
        assert.equal(yield* sink.latestSequence(), highWater);
        const effects = yield* outbox.listByCommandId(cid(`command:restart-prepare:${runId}`));
        assert.lengthOf(effects, 1);
        assert.equal(effects[0]?.status, "pending");
        assert.deepEqual(effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
          processLossCount: 0,
        });
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("holds restart continuations during recovery claims and reconciles process loss", () =>
    Effect.gen(function* () {
      const { outbox } = yield* testEnv();
      const threadId = tid("thread:activation-restart");
      yield* enqueue(
        effectItem("act:restart", threadId, {
          type: "provider-runtime.continue",
          sourceRunId: rid("act"),
        }),
        cleanupEff("act:cleanup", threadId),
      );
      const cleanup = Option.getOrThrow(
        yield* claim("recovery", { excludeRestartContinuations: true }),
      );
      assert.equal(cleanup.request.type, "terminal.cleanup");
      yield* outbox.succeed({ effectId: cleanup.id, workerId: "recovery" });
      assert.isTrue(Option.isNone(yield* claim("recovery", { excludeRestartContinuations: true })));
      assert.equal(yield* outboxStatus("act:restart"), "pending");
      const resumed = Option.getOrThrow(yield* claim("activated"));
      assert.equal(resumed.request.type, "provider-runtime.continue");
      yield* outbox.succeed({ effectId: resumed.id, workerId: "activated" });

      yield* enqueue(
        turnStart("reclaim:a", tid("reclaim-run")),
        cleanupEff("reclaim:b", tid("reclaim-cln")),
      );
      assert.isTrue(Option.isSome(yield* claim("crashed")));
      assert.isTrue(Option.isSome(yield* claim("crashed")));
      assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { cancelled: 1, requeued: 1 });
      assert.equal(yield* outboxStatus("reclaim:a"), "cancelled");
      const reclaimed = Option.getOrThrow(yield* claim("recovery"));
      assert.equal(reclaimed.request.type, "terminal.cleanup");
      assert.equal(reclaimed.attemptCount, 2);
      yield* outbox.succeed({ effectId: reclaimed.id, workerId: "recovery" });
    }),
  );

  it.effect("atomically cancels stale runs and their process-bound effects", () =>
    Effect.gen(function* () {
      const { sink, projections, now } = yield* testEnv();
      const [threadId, runId, commandId] = [tid("proc-loss"), rid("proc-loss"), cid("proc-loss")];
      yield* sink.commitCommand({
        commandId,
        threadId,
        commandType: "foundation.process-loss",
        acceptedAt: now,
        events: [
          threadEv(makeThread(threadId, now), now),
          runEv(
            makeRun(runId, threadId, now, {
              status: "starting",
              startedAt: null,
              completedAt: null,
            }),
            now,
            "run.created",
          ),
        ],
        effects: [turnStart("eff:proc-loss", threadId, runId, commandId)],
      });
      assert.isTrue(Option.isSome(yield* claim("crashed-worker")));
      const recovery = yield* makeRecoveryService();
      assert.deepInclude(yield* recovery.recover, { terminalizedRuns: 1, retiredEffects: 1 });
      assert.equal((yield* projections.getThreadProjection(threadId)).runs[0]?.status, "cancelled");
      assert.equal(yield* outboxStatus("eff:proc-loss"), "cancelled");
      assert.deepInclude(yield* recovery.recover, { terminalizedRuns: 0, retiredEffects: 0 });
    }),
  );

  it.effect("settles a native subagent's child thread when its provider process is gone", () =>
    Effect.gen(function* () {
      const { sink, projections, now } = yield* testEnv();
      const [parentId, childId, runId, subagentId, childRootId] = [
        tid("ns-parent"),
        tid("ns-child"),
        rid("ns-run"),
        nid("ns-node"),
        nid("ns-child-root"),
      ];
      yield* sink.commitCommand({
        commandId: cid("cmd:ns"),
        threadId: parentId,
        commandType: "foundation.native-subagent",
        acceptedAt: now,
        events: [
          threadEv(makeThread(parentId, now), now),
          threadEv(
            makeThread(childId, now, {
              createdBy: "agent",
              creationSource: "provider",
              lineage: {
                parentThreadId: parentId,
                relationshipToParent: "subagent",
                rootThreadId: parentId,
              },
              forkedFrom: { type: "node", nodeId: subagentId },
            }),
            now,
          ),
          runEv(makeRun(runId, parentId, now), now, "run.created"),
          nodeEv(makeNode(subagentId, parentId, now, { runId, kind: "subagent" }), now),
          nodeEv(makeNode(childRootId, childId, now, { kind: "root_turn" }), now),
          itemEv(
            {
              ...makeTurnItemBase(tiid("ns:progress"), childId, now, {
                nodeId: childRootId,
                ordinal: 101,
                status: "running",
                title: "Thinking",
                completedAt: null,
              }),
              type: "reasoning",
              text: "Checking the diff.",
              streaming: true,
            },
            now,
          ),
          subagentEv(
            makeSubagent(subagentId, parentId, now, {
              runId,
              origin: "provider_native",
              childThreadId: childId,
              prompt: "Audit the adapters",
              status: "running",
              completedAt: null,
            }),
            now,
          ),
          itemEv(
            {
              ...makeTurnItemBase(tiid("ns:item"), parentId, now, {
                runId,
                nodeId: subagentId,
                status: "interrupted",
                completedAt: null,
              }),
              type: "subagent",
              subagentId,
              origin: "provider_native",
              driver: providerDriver,
              providerInstanceId,
              childThreadId: childId,
              prompt: "Audit the adapters",
              result: null,
            },
            now,
          ),
        ],
        effects: [],
      });

      const recovery = yield* makeRecoveryService();
      assert.include(yield* projections.getRecoveryThreadIds("runtime"), childId);
      yield* recovery.recover;

      const [parentProj, childProj] = [
        yield* projections.getThreadProjection(parentId),
        yield* projections.getThreadProjection(childId),
      ];
      assert.equal(parentProj.subagents[0]?.status, "cancelled");
      assert.equal(parentProj.nodes.find((n) => n.id === subagentId)?.status, "cancelled");
      const childRoot = childProj.nodes.find((c) => c.id === childRootId);
      assert.equal(childRoot?.status, "cancelled");
      assert.isNotNull(childRoot?.completedAt ?? null);
      const progress = childProj.turnItems.find((i) => i.type === "reasoning");
      assert.equal(progress?.status, "cancelled");
      assert.isFalse(progress?.type === "reasoning" && progress.streaming);
      assert.isNotNull(progress?.completedAt ?? null);
      assert.notInclude(yield* projections.getRecoveryThreadIds("runtime"), childId);
    }),
  );

  it.effect("allocates collision-free positions beyond 100 items and rebuilds equivalently", () =>
    Effect.gen(function* () {
      const { projections, replay, sql, now } = yield* testEnv();
      const [threadId, runId, ptId] = [
        tid("thread:foundation-many-items"),
        rid("run:foundation-many-items"),
        ptid("provider-thread:foundation-many-items"),
      ];
      const items = Array.from({ length: 151 }, (_, i) => ({
        ...makeTurnItemBase(tiid(`turn-item:many:${i}`), threadId, now, { runId, ordinal: i % 3 }),
        type: "dynamic_tool" as const,
        toolName: `tool-${i}`,
        input: { index: i },
        output: { completed: true },
      }));

      yield* writeEv(
        threadEv(makeThread(threadId, now), now),
        ptEv(threadId, makeProviderThread(ptId, threadId, now, { status: "active" }), now),
        runEv(makeRun(runId, threadId, now), now, "run.created"),
        ...items.map((item) => itemEv(item, now)),
      );
      const before = yield* projections.getThreadProjection(threadId);
      assert.equal(before.thread.activeProviderThreadId, ptId);
      const ordinals = before.turnItems.map((i) => i.ordinal);
      assert.lengthOf(ordinals, 151);
      assert.equal(new Set(ordinals).size, 151);
      assert.isTrue(ordinals.every((o) => o > 1_000_000));
      assert.isTrue(ordinals.every((o, i) => i === 0 || o > ordinals[i - 1]!));

      yield* writeEv(itemEv({ ...items[0]!, ordinal: 99_999_999, title: "Updated" }, now));
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).turnItems[0]?.ordinal,
        ordinals[0],
      );
      assert.equal((yield* projections.getThreadShell(threadId))?.itemCount, 151);
      assert.isTrue((yield* replay.verify).valid);

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}' WHERE turn_item_id = ${items[75]!.id}`;
      const broken = yield* replay.verify;
      assert.isFalse(broken.valid);
      assert.deepEqual(broken.unreadableThreadIds, [threadId]);

      assert.isTrue((yield* replay.rebuild).valid);
      assert.lengthOf((yield* projections.getThreadProjection(threadId)).turnItems, 151);
      assert.equal((yield* projections.getThreadShell(threadId))?.itemCount, 151);
    }),
  );
});

it.effect.each(["direct", "provider-batch", "cancel-provider-batch"] as const)(
  "publishes live events in commit order across concurrent writers with %s",
  (mode) =>
    Effect.gen(function* () {
      const [firstCommitted, releaseFirst] = [yield* makeGate, yield* makeGate];
      const layerEventSink = makeWrappedEventSinkLayer((delegate) => ({
        ...delegate,
        notifyAvailable: (count) =>
          Deferred.succeed(firstCommitted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFirst)),
            Effect.andThen(delegate.notifyAvailable(count)),
          ),
      }));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const [first, second] = [
          makeThread(tid("thread:publish-order:first"), now),
          makeThread(tid("thread:publish-order:second"), now),
        ];
        const published = yield* sink
          .stream({ afterSequence: yield* sink.latestSequence() })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));

        const firstWrite = yield* sink
          .writeWithEffects({
            events: [threadEv(first, now)],
            effects: [cleanupEff("pub-order:first", first.id)],
          })
          .pipe(
            (write) => (mode === "direct" ? write : sink.withProviderBatch(write)),
            Effect.forkScoped,
          );
        yield* Deferred.await(firstCommitted);
        const secondWrite = yield* writeEv(threadEv(second, now)).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const interrupted =
          mode === "cancel-provider-batch"
            ? yield* Fiber.interrupt(firstWrite).pipe(Effect.forkScoped({ startImmediately: true }))
            : undefined;
        yield* Deferred.succeed(releaseFirst, undefined);
        if (interrupted !== undefined) yield* Fiber.join(interrupted);
        else yield* Fiber.join(firstWrite);
        yield* Fiber.join(secondWrite);

        const sequences = Array.from(yield* Fiber.join(published), (s) => s.sequence);
        assert.deepEqual(
          sequences,
          [...sequences].sort((a, b) => a - b),
        );
      }).pipe(Effect.provide(layerEventSink));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits for the reader to discover obsolete %s",
  (kind) =>
    withTempDb("compaction-reader-", (database) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        const insertRow = (id: string, streamId: string, version: number) =>
          kind === "events"
            ? sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version) VALUES (${id}, 'thread', ${streamId}, ${version}, 'thread.message-appended', ${now}, 'user', '{}', '{}', 1)`
            : sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES (${id}, 'thread', ${streamId}, ${now}, 1, 'accepted', 'legacy')`;
        yield* sql`INSERT INTO orchestration_v2_legacy_imports (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count, last_error) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)`;
        for (const id of ["imported", "pending"]) yield* insertRow(id, id, 1);
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;
        const [readerHeld, releaseReader, compacted] = [
          yield* makeGate,
          yield* makeGate,
          yield* makeGate,
        ];
        const discoveryStarted = yield* Deferred.make<Tracer.Span>();
        const pageQuery =
          kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
        const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) =>
          pageQuery.test(statement.compile()[0])
            ? Deferred.succeed(discoveryStarted, span).pipe(
                Effect.andThen(Deferred.await(readerHeld)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        const compaction = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
          Effect.tap(() => Deferred.succeed(compacted, undefined)),
          Effect.forkChild,
        );
        const discoverySpan = yield* Deferred.await(discoveryStarted);
        // Let the initial bounds read finish before holding the reader for this page.
        const reader = yield* sql
          .withTransaction(
            Deferred.succeed(readerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReader)),
            ),
          )
          .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
        yield* Deferred.await(readerHeld);
        yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
        assert.isFalse(yield* Deferred.isDone(compacted));
        assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);
        yield* insertRow("after-bound", "imported", 2);
        yield* Deferred.succeed(releaseReader, undefined);
        yield* Fiber.join(reader);
        const result = yield* Fiber.join(compaction);
        assert.equal(discoverySpan.attributes.get("db.connection"), "reader");
        assert.equal(result.deletedEventCount, kind === "events" ? 1 : 0);
        assert.equal(result.deletedReceiptCount, kind === "receipts" ? 1 : 0);
        const retained =
          kind === "events"
            ? yield* sql`SELECT event_id AS id FROM orchestration_events ORDER BY sequence`
            : yield* sql`SELECT command_id AS id FROM orchestration_command_receipts ORDER BY rowid`;
        assert.deepEqual(retained, [{ id: "pending" }, { id: "after-bound" }]);
      }).pipe(Effect.provide(ProjectionMaintenance.layer.pipe(Layer.provideMerge(database)))),
    ),
);

it.effect("loads a shell snapshot while the writer connection is occupied", () =>
  withTempDb("shell-reader-", (database) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const [held, release] = [yield* makeGate, yield* makeGate];
      const writer = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const snapshot = yield* projections.getShellSnapshot();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.deepEqual(snapshot.threads, []);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(database),
        ),
      ),
    ),
  ),
);

it.effect.each(["cancel transaction", "fail transaction", "cancel publication"] as const)(
  "preserves event consistency and allows later writes after %s",
  (scenario) =>
    Effect.gen(function* () {
      const [paused, release] = [yield* makeGate, yield* makeGate];
      const committed = scenario === "cancel publication";
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const layerEventSink = makeWrappedEventSinkLayer((delegate) => ({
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
        notifyAvailable: (count) =>
          (committed ? pause : Effect.void).pipe(Effect.andThen(delegate.notifyAvailable(count))),
      }));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const [first, marker] = [
          makeThread(tid("thread:interrupted-publish:first"), now),
          makeThread(tid("thread:interrupted-publish:marker"), now),
        ];
        const published = yield* sink.stream({ afterSequence: yield* sink.latestSequence() }).pipe(
          Stream.takeUntil((s) => s.event.threadId === marker.id),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const writer = yield* sink
          .writeWithEffects({
            events: [threadEv(first, now)],
            effects: [cleanupEff("int-pub:first", first.id)],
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
        assert.equal(Option.isSome(yield* outbox.get("int-pub:first")), committed);
        yield* writeEv(threadEv(marker, now));
        assert.deepEqual(
          Array.from(yield* Fiber.join(published), (s) => s.event.threadId),
          committed ? [first.id, marker.id] : [marker.id],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerEventSink, layerStoresProvided, layerEffectOutboxProvided),
        ),
      );
    }).pipe(Effect.provide(layerDatabase)),
);
