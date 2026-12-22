import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  WorkspaceRevisionId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makePersistenceLayers,
  makeProviderThread,
  makeRun,
  makeThread as makeFixtureThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Turn item compaction",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function threadCreated(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    id: EventId.make("event:turn-item-compaction:thread"),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId,
    occurredAt: now,
    payload: thread,
  } satisfies OrchestrationV2DomainEvent;
}

const itemSpecs = [
  { key: "command", type: "command_execution", ordinal: 10 },
  { key: "reasoning", type: "reasoning", ordinal: 20 },
  { key: "todo", type: "todo_list", ordinal: 30 },
  { key: "commanded", type: "command_execution", ordinal: 40 },
] as const;

function itemEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  spec: (typeof itemSpecs)[number],
  revision: number,
  eventId = `event:turn-item-compaction:${spec.key}:${revision}`,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`turn-item:compaction:${spec.key}`);
  const growing = `${spec.key}:${revision}:` + "x".repeat((revision + 1) * 192);
  const completed = revision === 69;
  const base = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: spec.ordinal,
    status: completed ? ("completed" as const) : ("running" as const),
    title: spec.key,
    startedAt: now,
    completedAt: completed ? now : null,
    updatedAt: now,
  };
  let payload: OrchestrationV2TurnItem;
  switch (spec.type) {
    case "command_execution":
      payload = {
        ...base,
        type: "command_execution",
        input: `run ${spec.key}`,
        output: growing,
      };
      break;
    case "reasoning":
      payload = { ...base, type: "reasoning", text: growing, streaming: !completed };
      break;
    case "todo_list":
      payload = {
        ...base,
        type: "todo_list",
        planId: PlanId.make("plan:turn-item-compaction"),
        steps: [{ id: "step", text: growing, status: completed ? "completed" : "running" }],
        explanation: growing,
      };
      break;
  }
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  };
}

function subagentEvents(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
  eventSuffix = String(revision),
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = revision === 0 ? "Review prompt A. ".repeat(40) : "Review prompt B. ".repeat(40);
  const progress = `Review progress ${revision}`;
  return [
    {
      id: EventId.make(`event:turn-item-compaction:subagent:${eventSuffix}`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        prompt,
        progress,
        title: "Review",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`event:turn-item-compaction:subagent-item:${eventSuffix}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:compaction:subagent"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 50,
        status: "running",
        title: "Review",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver: providerDriver,
        providerInstanceId,
        childThreadId: null,
        prompt,
        progress,
        result: null,
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

const insertRunningRunUpdate = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      ) RETURNING sequence
    `,
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

it.effect.each([false, true])(
  "prunes events the projections cover once the retained day has passed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      for (const revision of [0, 1, 2]) {
        yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
      }
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      yield* insertRunningRunUpdate(threadId);
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[1], 0)] });

      // The first pass only marks the head; nothing is a day old yet.
      assert.equal((yield* prune()).deletedEventCount, 0);
      const markedThrough = yield* eventStore.latestSequence();

      // Repeating prompt A borrows it from the anchors written before the mark.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 3)] });
      const highWater = yield* eventStore.latestSequence();
      const projection = yield* projections.getThreadProjection(threadId);

      yield* TestClock.adjust("23 hours");
      assert.equal((yield* prune()).deletedEventCount, 0);
      yield* TestClock.adjust("1 hour");
      assert.equal((yield* prune()).deletedEventCount, 4);

      assert.deepEqual(yield* remainingEventIds(threadId), [
        "event:turn-item-compaction:thread",
        "event:turn-item-compaction:subagent:0",
        "event:turn-item-compaction:subagent-item:0",
        "event:prune:run-running",
        "event:turn-item-compaction:subagent:repeat",
        "event:turn-item-compaction:subagent-item:repeat",
        "event:turn-item-compaction:command:3",
      ]);
      assert.equal(yield* events.prunedThroughSequence, markedThrough);
      assert.equal(yield* eventStore.latestSequence(), highWater);
      assert.equal(yield* eventStore.latestSequence({ threadId }), highWater);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
      const repeated = yield* eventStore
        .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(repeated, (stored) =>
          stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
        ),
        ["Review prompt A. ".repeat(40)],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "keeps the anchor a retained stream head borrows from (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-head");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      // The stream's newest row borrows prompt A, so it is kept below the boundary.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* prune();
      yield* TestClock.adjust("1 day");
      assert.isAbove((yield* prune()).deletedEventCount, 0);

      assert.include(
        yield* remainingEventIds(threadId),
        "event:turn-item-compaction:subagent-item:0",
      );
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      const head = Array.from(stored).at(-1)?.event;
      assert.deepEqual(
        head?.type === "turn-item.updated" && head.payload.type === "subagent"
          ? head.payload.prompt
          : null,
        "Review prompt A. ".repeat(40),
      );
    }).pipe(Effect.provide(layerTest)),
);

function messageUpdated(threadId: ThreadId, now: DateTime.Utc, text: string) {
  return {
    id: EventId.make(`event:purge:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  } satisfies OrchestrationV2DomainEvent;
}

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    Effect.gen(function* () {
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:purge:${thread.id}`) }],
      });
      yield* sink.write({ events: [messageUpdated(thread.id, now, `secret in ${thread.id}`)] });
      yield* sink.write({
        events: [itemEvent(thread.id, now, itemSpecs[0], 0, `event:purge:${thread.id}:item`)],
      });
    }),
  );

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:purge:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

it.effect("a deleted thread keeps only its tombstone", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
    const live = makeThread(ThreadId.make("thread:purge-live"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(live, now);
    const liveProjection = yield* projections.getThreadProjection(live.id);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);

    yield* deleteThread(deleted, now);
    assert.isAbove(yield* maintenance.purgeDeletedThread(deleted.id), 0);

    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
    assert.deepEqual(yield* remainingEventIds(deleted.id), [
      "event:purge:thread:purge-deleted",
      "event:purge:thread:purge-deleted:deleted",
    ]);
    const tombstone = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly deleted_at: string | null; readonly title: string }>`
        SELECT deleted_at, title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${deleted.id}
      `,
    );
    assert.isNotNull(tombstone[0]?.deleted_at ?? null);
    assert.equal(tombstone[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    const leaked = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          + (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          AS count
      `,
    );
    assert.equal(leaked[0]?.count, 0);
    assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
    assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted run-fork source stays until its last live fork is deleted", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const source = makeThread(ThreadId.make("thread:purge-source"), now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:purge-fork"), now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);

    yield* deleteThread(source, now);
    assert.equal(yield* maintenance.purgeDeletedThread(source.id), 0);
    assert.isAbove(yield* contentRowCount(source.id), 0);

    yield* deleteThread(fork, now);
    yield* maintenance.purgeDeletedThread(fork.id);
    assert.equal(yield* contentRowCount(source.id), 0);
    assert.equal(yield* contentRowCount(fork.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a purge finds pending merge-backs without scanning every context transfer", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-merge-back-plan"), now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);

    const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const capture: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (query.includes("WITH RECURSIVE shown")) queries.push([query, params]);
      return Effect.succeed(statement);
    };
    yield* maintenance
      .purgeDeletedThread(deleted.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, capture));

    const [purgeable] = queries;
    assert.isDefined(purgeable);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${purgeable![0]}`,
      purgeable![1],
    )).map((row) => row.detail);
    // Walking a full index still visits every transfer ever made; only a partial index stays small.
    for (const step of plan.filter((detail) => detail.startsWith("SCAN transfer"))) {
      const index = /USING (?:COVERING )?INDEX (\S+)/.exec(step)?.[1];
      const [info] = yield* sql<{ readonly partial: number }>`
        SELECT partial FROM pragma_index_list('orchestration_v2_projection_context_transfers')
        WHERE name = ${index ?? ""}
      `;
      assert.equal(info?.partial, 1, step);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "the maintenance pass purges threads deleted before purging existed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("thread:purge-backfill"), now);
      // Renamed to the placeholder before deletion; its first title is still on record.
      const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
      yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
        sink.write({
          events: [{ ...threadCreated(renamed, now), id: EventId.make("event:purge:renamed") }],
        }),
      );
      yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
      yield* writeThread(deleted, now);
      yield* deleteThread(deleted, now);
      // A late transcript import leaves a content event as the stream head.
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [itemEvent(deleted.id, now, itemSpecs[1], 0, "event:purge:late-item")],
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES (
          'effect:purge-backfill', 'command:purge-backfill', ${deleted.id}, 'terminal.cleanup',
          '{"type":"terminal.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
        )
      `;

      // An earlier effect still reads the thread, so the pass waits for it.
      yield* prune();
      assert.isAbove(yield* contentRowCount(deleted.id), 0);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;

      assert.isAbove((yield* prune()).purgedRowCount, 0);
      assert.equal(yield* contentRowCount(deleted.id), 0);
      assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
      const stream = yield* EventStore.EventStoreV2.pipe(
        Effect.flatMap((store) => store.read({ threadId: deleted.id }).pipe(Stream.runCollect)),
      );
      assert.deepEqual(
        Array.from(stream, (stored) => stored.event.type),
        ["thread.created", "thread.deleted", "thread.deleted"],
      );
      const leaked = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${deleted.id}
          AND (payload_json LIKE '%reasoning:0%' OR payload_json LIKE ${`%${deleted.title}%`})
      `;
      assert.equal(leaked[0]?.count, 0);
      const renamedLeaks = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
      `;
      assert.equal(renamedLeaks[0]?.count, 0);
      assert.equal((yield* prune()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* sink.write({ events: [{ ...threadCreated(thread, now), id: EventId.make("event:i") }] });
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "anchor") });
    yield* deleteThread(thread, now);
    // A late update borrows the anchor's prompt and becomes the stream head.
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "borrower") });

    const failAfterEvents: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
        ? Effect.die("interrupted")
        : Effect.succeed(statement);
    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.isTrue(exit._tag === "Failure");

    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);

it("triggers early event-log pruning under volume pressure after 2 hours while keeping 24h default", () => {
  const hourMs = 60 * 60 * 1_000;
  assert.equal(
    ProjectionMaintenance.isEventLogMarkDue({
      markAgeMs: hourMs,
      markedPayloadBytes: ProjectionMaintenance.EVENT_LOG_PRESSURE_BYTES * 2,
    }),
    false,
  );
  assert.equal(
    ProjectionMaintenance.isEventLogMarkDue({
      markAgeMs: 2 * hourMs,
      markedPayloadBytes: ProjectionMaintenance.EVENT_LOG_PRESSURE_BYTES - 1,
    }),
    false,
  );
  assert.equal(
    ProjectionMaintenance.isEventLogMarkDue({
      markAgeMs: 2 * hourMs,
      markedPayloadBytes: ProjectionMaintenance.EVENT_LOG_PRESSURE_BYTES,
    }),
    true,
  );
  assert.equal(
    ProjectionMaintenance.isEventLogMarkDue({
      markAgeMs: 24 * hourMs,
      markedPayloadBytes: 0,
    }),
    true,
  );
});

it.effect("scans pressure bytes in bounded windows and stops once the threshold is reached", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const markUpdatedAt = DateTime.formatIso(DateTime.subtract(now, { hours: 3 }));

    for (const [index, sequence] of [1, 1500, 2600].entries()) {
      yield* sql`
        INSERT INTO orchestration_events (
          sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${sequence}, ${`event:pressure:${sequence}`}, 'thread', 'thread:pressure', ${index + 1},
          'thread.visited', ${markUpdatedAt}, 'server', '{}', '{}', 2
        )
      `;
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      ) VALUES
        ('event-log-prune-mark', 2, 2600, ${markUpdatedAt}),
        ('thread-projections', 2, 2600, ${markUpdatedAt})
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    const runObservedPass = Effect.gen(function* () {
      const timeline: Array<string> = [];
      let trackingPressureScan = false;
      let pressureScanFinished = false;
      const observer: Statement.Transformer = (statement) => {
        const [query, params] = statement.compile();
        if (query.includes("SUM(octet_length(payload_json))")) {
          trackingPressureScan = true;
          timeline.push(`sum:${String(params[0])}:${String(params[1])}`);
        } else if (trackingPressureScan) {
          pressureScanFinished = true;
        }
        return Effect.succeed(statement);
      };
      const betweenPages = Effect.sync(() => {
        if (trackingPressureScan && !pressureScanFinished) {
          timeline.push("page");
        }
      });
      const result = yield* maintenance
        .pruneEventStore(betweenPages)
        .pipe(Effect.provideService(Statement.CurrentTransformer, observer));
      return { result, timeline };
    });

    const belowThreshold = yield* runObservedPass;
    assert.equal(belowThreshold.result.deletedEventCount, 0);
    assert.deepEqual(belowThreshold.timeline, [
      "sum:0:1000",
      "page",
      "sum:1000:2000",
      "page",
      "sum:2000:2600",
    ]);

    yield* sql`
      UPDATE orchestration_events
      SET payload_json = '{"pad":"' || hex(zeroblob(34000000)) || '"}'
      WHERE sequence IN (1, 1500)
    `;

    const aboveThreshold = yield* runObservedPass;
    assert.equal(aboveThreshold.result.deletedEventCount, 2);
    assert.deepEqual(aboveThreshold.timeline, ["sum:0:1000", "page", "sum:1000:2000"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compacts oversized turn items on cold and archived threads while leaving recent active threads intact",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

      const initialNow = yield* DateTime.now;
      const coldThread = makeThread(ThreadId.make("thread:cold-compact"), initialNow);
      const archivedThread: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:archived-compact"), initialNow),
        archivedAt: initialNow,
      };
      const hugeOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
      const makeBigCommand = (threadId: ThreadId, idSuffix: string, at: DateTime.Utc) =>
        ({
          id: EventId.make(`event:big-cmd:${idSuffix}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: TurnItemId.make(`turn-item:big-cmd:${idSuffix}`),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "big command",
            type: "command_execution",
            input: "pnpm test",
            output: hugeOutput,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          },
        }) satisfies OrchestrationV2DomainEvent;

      yield* sink.write({
        events: [
          { ...threadCreated(coldThread, initialNow), id: EventId.make("event:cold:created") },
          makeBigCommand(coldThread.id, "cold", initialNow),
          { ...threadCreated(archivedThread, initialNow), id: EventId.make("event:arch:created") },
          makeBigCommand(archivedThread.id, "arch", initialNow),
        ],
      });

      // Advance 2 days: archived thread (>1d) is compacted, cold active thread (<7d) stays untouched.
      yield* TestClock.adjust("2 days");
      const afterTwoDays = yield* DateTime.now;
      const freshThread = makeThread(ThreadId.make("thread:fresh-active"), afterTwoDays);
      yield* sink.write({
        events: [
          { ...threadCreated(freshThread, afterTwoDays), id: EventId.make("event:fresh:created") },
          makeBigCommand(freshThread.id, "fresh", afterTwoDays),
        ],
      });

      const firstPass = yield* maintenance.pruneEventStore();
      assert.equal(firstPass.compactedTurnItemCount, 1);

      const archItem = (yield* projections.getThreadProjection(archivedThread.id)).turnItems[0];
      assert.equal(archItem?.type, "command_execution");
      if (archItem?.type === "command_execution") {
        assert.include(archItem.output ?? "", "HEADER");
        assert.include(archItem.output ?? "", "output compacted from history");
        assert.include(archItem.output ?? "", "TAIL_SUMMARY");
        assert.isBelow(Buffer.byteLength(archItem.output ?? "", "utf8"), 20_000);
      }

      const coldBefore7d = (yield* projections.getThreadProjection(coldThread.id)).turnItems[0];
      assert.equal(
        coldBefore7d?.type === "command_execution" ? coldBefore7d.output : null,
        hugeOutput,
      );

      // Advance another 6 days (total 8 days for coldThread, 6 days for freshThread).
      yield* TestClock.adjust("6 days");
      const secondPass = yield* maintenance.pruneEventStore();
      assert.equal(secondPass.compactedTurnItemCount, 1);

      const coldAfter8d = (yield* projections.getThreadProjection(coldThread.id)).turnItems[0];
      assert.equal(coldAfter8d?.type, "command_execution");
      if (coldAfter8d?.type === "command_execution") {
        assert.include(coldAfter8d.output ?? "", "output compacted from history");
      }

      const freshAfter6d = (yield* projections.getThreadProjection(freshThread.id)).turnItems[0];
      assert.equal(
        freshAfter6d?.type === "command_execution" ? freshAfter6d.output : null,
        hugeOutput,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("compacts a finished delegated subagent after the archive grace", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

    const initialNow = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:subagent-parent");
    const subagentThread: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:subagent-compact"), initialNow),
      createdBy: "agent",
      creationSource: "mcp",
      lineage: {
        rootThreadId: parentThreadId,
        parentThreadId,
        relationshipToParent: "subagent",
      },
    };
    const hugeOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
    yield* sink.write({
      events: [
        {
          ...threadCreated(subagentThread, initialNow),
          id: EventId.make("event:subagent:created"),
        },
        {
          id: EventId.make("event:subagent:command"),
          type: "turn-item.updated",
          threadId: subagentThread.id,
          occurredAt: initialNow,
          payload: {
            id: TurnItemId.make("turn-item:subagent:command"),
            threadId: subagentThread.id,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "subagent command",
            type: "command_execution",
            input: "pnpm test",
            output: hugeOutput,
            startedAt: initialNow,
            completedAt: initialNow,
            updatedAt: initialNow,
          },
        },
      ],
    });

    // Two days is inside the seven-day cold-active age but past the one-day archive grace.
    yield* TestClock.adjust("2 days");
    const pass = yield* maintenance.pruneEventStore();
    assert.equal(pass.compactedTurnItemCount, 1);

    const compacted = (yield* projections.getThreadProjection(subagentThread.id)).turnItems[0];
    assert.equal(compacted?.type, "command_execution");
    if (compacted?.type === "command_execution") {
      assert.include(compacted.output ?? "", "output compacted from history");
      assert.isBelow(Buffer.byteLength(compacted.output ?? "", "utf8"), 20_000);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "removes spent pairing links older than a day while keeping pending and recent ones",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const twoDaysAgo = DateTime.formatIso(DateTime.add(now, { days: -2 }));
      const thirtySixHoursAgo = DateTime.formatIso(DateTime.add(now, { hours: -36 }));
      const anHourAgo = DateTime.formatIso(DateTime.add(now, { hours: -1 }));
      const tomorrow = DateTime.formatIso(DateTime.add(now, { days: 1 }));
      const insertPairingLink = (
        id: string,
        createdAt: string,
        expiresAt: string,
        consumedAt: string | null,
      ) =>
        sql`
        INSERT INTO auth_pairing_links (
          id, credential, method, scopes, subject, created_at, expires_at, consumed_at, revoked_at
        ) VALUES (
          ${id}, ${`credential:${id}`}, 'one-time-token', '["environment:read"]', 'test',
          ${createdAt}, ${expiresAt}, ${consumedAt}, NULL
        )
      `;

      yield* insertPairingLink("stale-consumed", twoDaysAgo, tomorrow, twoDaysAgo);
      yield* insertPairingLink("stale-expired", twoDaysAgo, thirtySixHoursAgo, null);
      yield* insertPairingLink("recent-consumed", anHourAgo, tomorrow, anHourAgo);
      yield* insertPairingLink("pending-old", twoDaysAgo, tomorrow, null);
      yield* insertPairingLink("pending-recent", anHourAgo, tomorrow, null);

      yield* maintenance.pruneEventStore();

      const remaining = yield* sql<{ readonly id: string }>`
      SELECT id FROM auth_pairing_links ORDER BY id
    `;
      assert.deepEqual(
        remaining.map((row) => row.id),
        ["pending-old", "pending-recent", "recent-consumed"],
      );
    }).pipe(Effect.provide(layerTest)),
);

it("reclaims free pages only for incremental autovacuum with enough space", () => {
  const threshold = 64 * 1024 * 1024;
  assert.isFalse(
    ProjectionMaintenance.shouldReclaimFreelistPages({
      autoVacuum: 2,
      reclaimableBytes: threshold - 1,
    }),
  );
  assert.isFalse(
    ProjectionMaintenance.shouldReclaimFreelistPages({
      autoVacuum: 1,
      reclaimableBytes: threshold * 2,
    }),
  );
  assert.isTrue(
    ProjectionMaintenance.shouldReclaimFreelistPages({
      autoVacuum: 2,
      reclaimableBytes: threshold,
    }),
  );
});

it.effect("compacts a cold thread in bounded pages instead of one unbounded filtered scan", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

    const initialNow = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:cold-pages"), initialNow);
    const bigOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
    const commandEvent = (suffix: string, ordinal: number, output: string) =>
      ({
        id: EventId.make(`event:cold-pages:${suffix}`),
        type: "turn-item.updated",
        threadId: thread.id,
        occurredAt: initialNow,
        payload: {
          id: TurnItemId.make(`turn-item:cold-pages:${suffix}`),
          threadId: thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: `cold page ${suffix}`,
          type: "command_execution",
          input: "pnpm test",
          output,
          startedAt: initialNow,
          completedAt: initialNow,
          updatedAt: initialNow,
        },
      }) satisfies OrchestrationV2DomainEvent;

    yield* sink.write({
      events: [
        { ...threadCreated(thread, initialNow), id: EventId.make("event:cold-pages:created") },
        ...Array.from({ length: 131 }, (_, index) =>
          commandEvent(`small-${index}`, index + 1, "small output"),
        ),
        commandEvent("big", 132, bigOutput),
      ],
    });

    yield* TestClock.adjust("8 days");
    let pages = 0;
    const pass = yield* maintenance.pruneEventStore(
      Effect.sync(() => {
        pages += 1;
      }),
    );

    assert.equal(pass.compactedTurnItemCount, 1);
    // The page scan yields twice for 132 turn items; a WHERE byte filter would return just the
    // oversized row and stop after one. Two more yields come from the legacy-history loops.
    assert.isAtLeast(pages, 4);

    const big = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
      (item) => item.id === TurnItemId.make("turn-item:cold-pages:big"),
    );
    assert.equal(big?.type, "command_execution");
    if (big?.type === "command_execution") {
      assert.include(big.output ?? "", "output compacted from history");
      assert.isBelow(Buffer.byteLength(big.output ?? "", "utf8"), 20_000);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compacts a settled thread after the archive grace without waiting for the cold-active age",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

      const initialNow = yield* DateTime.now;
      const settledThread: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:settled-compact"), initialNow),
        settledAt: initialNow,
      };
      const hugeOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
      const bigCommand = (threadId: ThreadId, idSuffix: string, at: DateTime.Utc) =>
        ({
          id: EventId.make(`event:big-cmd:${idSuffix}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: TurnItemId.make(`turn-item:big-cmd:${idSuffix}`),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "big command",
            type: "command_execution",
            input: "pnpm test",
            output: hugeOutput,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          },
        }) satisfies OrchestrationV2DomainEvent;

      yield* sink.write({
        events: [
          {
            ...threadCreated(settledThread, initialNow),
            id: EventId.make("event:settled:created"),
          },
          bigCommand(settledThread.id, "settled", initialNow),
        ],
      });

      // Two days is well inside the seven-day cold-active age, but past the one-day archive grace.
      yield* TestClock.adjust("2 days");
      const now = yield* DateTime.now;
      const freshSettled: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:fresh-settled"), now),
        settledAt: now,
      };
      yield* sink.write({
        events: [
          { ...threadCreated(freshSettled, now), id: EventId.make("event:fresh-settled:created") },
          bigCommand(freshSettled.id, "fresh-settled", now),
        ],
      });

      const pass = yield* maintenance.pruneEventStore();
      assert.equal(pass.compactedTurnItemCount, 1);

      const compacted = (yield* projections.getThreadProjection(settledThread.id)).turnItems[0];
      assert.equal(compacted?.type, "command_execution");
      if (compacted?.type === "command_execution") {
        assert.include(compacted.output ?? "", "output compacted from history");
        assert.isBelow(Buffer.byteLength(compacted.output ?? "", "utf8"), 20_000);
      }
      const untouched = (yield* projections.getThreadProjection(freshSettled.id)).turnItems[0];
      assert.equal(untouched?.type === "command_execution" ? untouched.output : null, hugeOutput);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compacts 6 KB cold commands and strips inline screenshots older than the last two per thread",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

      const initialNow = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:cold-images"), initialNow);
      const makeShot = (ordinal: number, tag: string): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:shot:${ordinal}`),
        type: "turn-item.updated",
        threadId: thread.id,
        occurredAt: initialNow,
        payload: {
          id: TurnItemId.make(`turn-item:shot:${ordinal}`),
          threadId: thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: `shot ${ordinal}`,
          type: "dynamic_tool",
          toolName: "t3-code.preview_snapshot",
          input: {},
          output: {
            content: [
              { type: "text", text: `shot-meta-${tag}` },
              { type: "image", mimeType: "image/png", data: tag.repeat(20_000) },
            ],
          },
          startedAt: initialNow,
          completedAt: initialNow,
          updatedAt: initialNow,
        },
      });
      const mediumCommand: OrchestrationV2DomainEvent = {
        id: EventId.make("event:medium-cmd"),
        type: "turn-item.updated",
        threadId: thread.id,
        occurredAt: initialNow,
        payload: {
          id: TurnItemId.make("turn-item:medium-cmd"),
          threadId: thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 5,
          status: "completed",
          title: "medium command",
          type: "command_execution",
          input: "git status",
          output: `HEAD_6KB\n${"x".repeat(6_000)}\nTAIL_6KB`,
          startedAt: initialNow,
          completedAt: initialNow,
          updatedAt: initialNow,
        },
      };

      yield* sink.write({
        events: [
          { ...threadCreated(thread, initialNow), id: EventId.make("event:cold-images:created") },
          makeShot(1, "A"),
          makeShot(2, "B"),
          makeShot(3, "C"),
          makeShot(4, "D"),
          mediumCommand,
        ],
      });

      yield* TestClock.adjust("8 days");
      const firstPass = yield* maintenance.pruneEventStore();
      assert.equal(firstPass.compactedTurnItemCount, 3);

      const items = (yield* projections.getThreadProjection(thread.id)).turnItems;
      const byOrdinal = new Map(items.map((item) => [item.ordinal, item]));
      for (const oldOrdinal of [1, 2]) {
        const item = byOrdinal.get(oldOrdinal);
        assert.equal(item?.type, "dynamic_tool");
        if (item?.type === "dynamic_tool") {
          assert.include(JSON.stringify(item.output), "image compacted from history");
          assert.isBelow(Buffer.byteLength(JSON.stringify(item.output), "utf8"), 2_200);
        }
      }
      for (const [keptOrdinal, tag] of [
        [3, "C"],
        [4, "D"],
      ] as const) {
        const item = byOrdinal.get(keptOrdinal);
        assert.equal(item?.type, "dynamic_tool");
        if (item?.type === "dynamic_tool") {
          assert.include(JSON.stringify(item.output), tag.repeat(100));
        }
      }
      const cmd = byOrdinal.get(5);
      assert.equal(cmd?.type, "command_execution");
      if (cmd?.type === "command_execution") {
        assert.include(cmd.output ?? "", "HEAD_6KB");
        assert.include(cmd.output ?? "", "output compacted from history");
        assert.include(cmd.output ?? "", "TAIL_6KB");
        assert.isAtMost(Buffer.byteLength(cmd.output ?? "", "utf8"), 2_048);
      }

      // Repeated maintenance passes keep the last two screenshots intact and do no duplicate work.
      const secondPass = yield* maintenance.pruneEventStore();
      assert.equal(secondPass.compactedTurnItemCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "skips compacting reasoning/file_change under 32 KB and excludes rich dynamic tools from screenshot cap",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

      const initialNow = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:cold-thresholds"), initialNow);
      const baseItem = (ordinal: number, suffix: string) => ({
        id: TurnItemId.make(`turn-item:threshold:${suffix}`),
        threadId: thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: suffix,
        startedAt: initialNow,
        completedAt: initialNow,
        updatedAt: initialNow,
      });
      const wrapEvent = (
        suffix: string,
        payload: OrchestrationV2TurnItem,
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:threshold:${suffix}`),
        type: "turn-item.updated",
        threadId: thread.id,
        occurredAt: initialNow,
        payload,
      });

      const mediumReasoning = "r".repeat(10_000);
      const largeReasoning = "R".repeat(40_000);
      const mediumDiff = "d".repeat(10_000);
      const largeDiff = "D".repeat(40_000);

      yield* sink.write({
        events: [
          { ...threadCreated(thread, initialNow), id: EventId.make("event:threshold:created") },
          wrapEvent("reasoning-med", {
            ...baseItem(1, "reasoning-med"),
            type: "reasoning",
            text: mediumReasoning,
            streaming: false,
          }),
          wrapEvent("reasoning-big", {
            ...baseItem(2, "reasoning-big"),
            type: "reasoning",
            text: largeReasoning,
            streaming: false,
          }),
          wrapEvent("file-med", {
            ...baseItem(3, "file-med"),
            type: "file_change",
            fileName: "src/med.ts",
            additions: 10,
            deletions: 0,
            diffStr: mediumDiff,
          }),
          wrapEvent("file-big", {
            ...baseItem(4, "file-big"),
            type: "file_change",
            fileName: "src/big.ts",
            additions: 100,
            deletions: 0,
            diffStr: largeDiff,
          }),
          wrapEvent("shot-1", {
            ...baseItem(5, "shot-1"),
            type: "dynamic_tool",
            toolName: "t3-code.preview_snapshot",
            input: {},
            output: {
              content: [{ type: "image", mimeType: "image/png", data: "A".repeat(20_000) }],
            },
          }),
          wrapEvent("shot-2", {
            ...baseItem(6, "shot-2"),
            type: "dynamic_tool",
            toolName: "t3-code.preview_snapshot",
            input: {},
            output: {
              content: [{ type: "image", mimeType: "image/png", data: "B".repeat(20_000) }],
            },
          }),
          wrapEvent("shot-3", {
            ...baseItem(7, "shot-3"),
            type: "dynamic_tool",
            toolName: "t3-code.preview_snapshot",
            input: {},
            output: {
              content: [{ type: "image", mimeType: "image/png", data: "C".repeat(20_000) }],
            },
          }),
          wrapEvent("mcp-rich", {
            ...baseItem(8, "mcp-rich"),
            type: "dynamic_tool",
            toolName: "app.render",
            input: {},
            output: {
              t3McpApp: {
                attachmentId: "app-1",
                server: "app",
                tool: "render",
                resourceUri: "ui://app/index.html",
              },
              content: [{ type: "image", mimeType: "image/png", data: "M".repeat(20_000) }],
            },
          }),
        ],
      });

      yield* TestClock.adjust("8 days");
      const pass = yield* maintenance.pruneEventStore();
      // Only large reasoning, large file_change, and the oldest regular screenshot (shot-1) compact.
      assert.equal(pass.compactedTurnItemCount, 3);

      const items = (yield* projections.getThreadProjection(thread.id)).turnItems;
      const byOrdinal = new Map(items.map((item) => [item.ordinal, item]));

      const rMed = byOrdinal.get(1);
      assert.equal(rMed?.type, "reasoning");
      if (rMed?.type === "reasoning") assert.equal(rMed.text, mediumReasoning);

      const rBig = byOrdinal.get(2);
      assert.equal(rBig?.type, "reasoning");
      if (rBig?.type === "reasoning") {
        assert.isAtMost(Buffer.byteLength(rBig.text, "utf8"), 16_384);
      }

      const fMed = byOrdinal.get(3);
      assert.equal(fMed?.type, "file_change");
      if (fMed?.type === "file_change") assert.equal(fMed.diffStr, mediumDiff);

      const fBig = byOrdinal.get(4);
      assert.equal(fBig?.type, "file_change");
      if (fBig?.type === "file_change") {
        assert.isAtMost(Buffer.byteLength(fBig.diffStr ?? "", "utf8"), 32_768);
      }

      const shot1 = byOrdinal.get(5);
      if (shot1?.type === "dynamic_tool") {
        assert.include(JSON.stringify(shot1.output), "image compacted from history");
      }
      // Both shot-2 and shot-3 survive because mcp-rich (ordinal 8) did not consume the 2-shot cap.
      for (const [ordinal, tag] of [
        [6, "B"],
        [7, "C"],
        [8, "M"],
      ] as const) {
        const item = byOrdinal.get(ordinal);
        assert.equal(item?.type, "dynamic_tool");
        if (item?.type === "dynamic_tool") {
          assert.include(JSON.stringify(item.output), tag.repeat(100));
        }
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "skips previously compacted cold threads until new events arrive or threads cross the cold cutoff",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

      const initialNow = yield* DateTime.now;
      const coldThread = makeThread(ThreadId.make("thread:cold-incremental"), initialNow);
      const hugeOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
      const commandEvent = (
        threadId: ThreadId,
        suffix: string,
        ordinal: number,
        output: string,
        at: DateTime.Utc,
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:cold-inc:${threadId}:${suffix}`),
        type: "turn-item.updated",
        threadId,
        occurredAt: at,
        payload: {
          id: TurnItemId.make(`turn-item:cold-inc:${threadId}:${suffix}`),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: `cold inc ${suffix}`,
          type: "command_execution",
          input: "pnpm test",
          output,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      });

      yield* sink.write({
        events: [
          { ...threadCreated(coldThread, initialNow), id: EventId.make("event:cold-inc:created") },
          ...Array.from({ length: 104 }, (_, index) =>
            commandEvent(coldThread.id, `small-${index}`, index + 1, "small output", initialNow),
          ),
          commandEvent(coldThread.id, "big-1", 105, hugeOutput, initialNow),
        ],
      });

      yield* TestClock.adjust("36 hours");
      const agingNow = yield* DateTime.now;
      const agingThread = makeThread(ThreadId.make("thread:cold-incremental-aging"), agingNow);
      yield* sink.write({
        events: [
          {
            ...threadCreated(agingThread, agingNow),
            id: EventId.make("event:cold-inc-aging:created"),
          },
          commandEvent(agingThread.id, "aging-big", 1, hugeOutput, agingNow),
        ],
      });

      yield* TestClock.adjust("156 hours");
      let pages = 0;
      const countPages = Effect.sync(() => {
        pages += 1;
      });

      const pass1 = yield* maintenance.pruneEventStore(countPages);
      assert.equal(pass1.compactedTurnItemCount, 1);
      // 2 from pruneImportedLegacyHistory + 2 pages for 105 turn items on coldThread.
      assert.equal(pages, 4);

      pages = 0;
      const incrementalStatements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const observeIncremental: Statement.Transformer = (statement) => {
        incrementalStatements.push(statement.compile());
        return Effect.succeed(statement);
      };
      const pass2 = yield* maintenance
        .pruneEventStore(countPages)
        .pipe(Effect.provideService(Statement.CurrentTransformer, observeIncremental));
      assert.equal(pass2.compactedTurnItemCount, 0);
      assert.equal(pages, 2);

      const sql = yield* SqlClient.SqlClient;
      const coldDiscovery = incrementalStatements.find(([query]) =>
        query.includes("FROM orchestration_v2_projection_threads AS thread"),
      );
      assert.isDefined(coldDiscovery);
      const [coldQuery, coldParams] = coldDiscovery!;
      const coldPlan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${coldQuery}`,
        coldParams,
      );
      assert.isTrue(
        coldPlan.some((row) =>
          row.detail.includes(
            "USING COVERING INDEX idx_orchestration_events_agent_stream_sequence",
          ),
        ),
        `Expected covering index idx_orchestration_events_agent_stream_sequence. Plan was ${JSON.stringify(coldPlan)}`,
      );
      assert.isFalse(
        coldPlan.some((row) =>
          row.detail.includes("idx_orchestration_events_application_sequence"),
        ),
        `Did not expect non-covering index idx_orchestration_events_application_sequence. Plan was ${JSON.stringify(coldPlan)}`,
      );

      yield* TestClock.adjust("6 hours");
      pages = 0;
      const pass3 = yield* maintenance.pruneEventStore(countPages);
      assert.equal(pass3.compactedTurnItemCount, 0);
      assert.equal(pages, 2);

      yield* sink.write({
        events: [commandEvent(coldThread.id, "big-2", 106, hugeOutput, initialNow)],
      });

      pages = 0;
      const pass4 = yield* maintenance.pruneEventStore(countPages);
      assert.equal(pass4.compactedTurnItemCount, 1);
      assert.equal(pages, 4);

      const newItem = (yield* projections.getThreadProjection(coldThread.id)).turnItems.find(
        (item) => item.id === TurnItemId.make(`turn-item:cold-inc:${coldThread.id}:big-2`),
      );
      assert.equal(newItem?.type, "command_execution");
      if (newItem?.type === "command_execution") {
        assert.include(newItem.output ?? "", "output compacted from history");
      }

      // agingThread crosses the 7-day threshold without any new events written after creation.
      yield* TestClock.adjust("1 day");
      const pass5 = yield* maintenance.pruneEventStore();
      assert.equal(pass5.compactedTurnItemCount, 1);

      const agedItem = (yield* projections.getThreadProjection(agingThread.id)).turnItems[0];
      assert.equal(agedItem?.type, "command_execution");
      if (agedItem?.type === "command_execution") {
        assert.include(agedItem.output ?? "", "output compacted from history");
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("re-scans a cold thread once a pending merge_back transfer completes", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

    const initialNow = yield* DateTime.now;
    const sourceThread = makeThread(ThreadId.make("thread:cold-merge-back-source"), initialNow);
    const targetThread = makeThread(ThreadId.make("thread:cold-merge-back-target"), initialNow);
    const transferId = ContextTransferId.make("transfer:cold-merge-back");
    const hugeOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
    const baseTransfer = {
      id: transferId,
      type: "merge_back" as const,
      sourceThreadId: sourceThread.id,
      targetThreadId: targetThread.id,
      sourcePoint: { threadId: sourceThread.id },
      basePoint: null,
      sourceProviderInstanceId: providerInstanceId,
      targetProviderInstanceId: providerInstanceId,
      targetRunId: null,
      resolution: null,
      createdBy: "user" as const,
      error: null,
      createdAt: initialNow,
    };
    yield* sink.write({
      events: [
        {
          ...threadCreated(sourceThread, initialNow),
          id: EventId.make("event:cold-merge-back:source-created"),
        },
        {
          ...threadCreated(targetThread, initialNow),
          id: EventId.make("event:cold-merge-back:target-created"),
        },
        {
          id: EventId.make("event:cold-merge-back:cmd"),
          type: "turn-item.updated",
          threadId: sourceThread.id,
          occurredAt: initialNow,
          payload: {
            id: TurnItemId.make("turn-item:cold-merge-back:cmd"),
            threadId: sourceThread.id,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "big command",
            type: "command_execution",
            input: "pnpm test",
            output: hugeOutput,
            startedAt: initialNow,
            completedAt: initialNow,
            updatedAt: initialNow,
          },
        },
        {
          id: EventId.make("event:cold-merge-back:transfer-pending"),
          type: "context-transfer.created",
          threadId: targetThread.id,
          occurredAt: initialNow,
          payload: {
            ...baseTransfer,
            status: "pending",
            updatedAt: initialNow,
            consumedAt: null,
          },
        },
      ],
    });

    yield* TestClock.adjust("8 days");
    const pass1 = yield* maintenance.pruneEventStore();
    assert.equal(pass1.compactedTurnItemCount, 0);

    yield* TestClock.adjust("1 minute");
    const completedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:cold-merge-back:transfer-consumed"),
          type: "context-transfer.updated",
          threadId: targetThread.id,
          occurredAt: completedAt,
          payload: {
            ...baseTransfer,
            status: "consumed",
            updatedAt: completedAt,
            consumedAt: completedAt,
          },
        },
      ],
    });

    const pass2 = yield* maintenance.pruneEventStore();
    assert.equal(pass2.compactedTurnItemCount, 1);

    const compacted = (yield* projections.getThreadProjection(sourceThread.id)).turnItems[0];
    assert.equal(compacted?.type, "command_execution");
    if (compacted?.type === "command_execution") {
      assert.include(compacted.output ?? "", "output compacted from history");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "falls back to full scan and refreshes the cold compaction watermark when invalidated",
  () =>
    Effect.forEach(
      ["stale-schema", "pruned-past-watermark", "clock-rollback"] as const,
      (mode) =>
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          const sql = yield* SqlClient.SqlClient;

          const initialNow = yield* DateTime.now;
          const coldThread = makeThread(ThreadId.make(`thread:cold-fallback:${mode}`), initialNow);
          const otherThread = makeThread(
            ThreadId.make(`thread:cold-fallback-other:${mode}`),
            initialNow,
          );
          const hugeOutput = `HEADER\n${"x".repeat(60_000)}\nTAIL_SUMMARY`;
          yield* sink.write({
            events: [
              {
                ...threadCreated(coldThread, initialNow),
                id: EventId.make(`event:fallback:${mode}:created`),
              },
              {
                id: EventId.make(`event:fallback:${mode}:cmd`),
                type: "turn-item.updated",
                threadId: coldThread.id,
                occurredAt: initialNow,
                payload: {
                  id: TurnItemId.make(`turn-item:fallback:${mode}:cmd`),
                  threadId: coldThread.id,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: "big command",
                  type: "command_execution",
                  input: "pnpm test",
                  output: hugeOutput,
                  startedAt: initialNow,
                  completedAt: initialNow,
                  updatedAt: initialNow,
                },
              },
              {
                ...threadCreated(otherThread, initialNow),
                id: EventId.make(`event:fallback:${mode}:other-created`),
              },
            ],
          });

          yield* TestClock.adjust("8 days");
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const metaRows = yield* sql<{ readonly last_sequence: number }>`
            SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'thread-projections'
          `;
          const projected = metaRows[0]?.last_sequence ?? 0;

          const upsertMeta = (
            name: string,
            schemaVersion: number,
            seq: number,
            updatedAt: string,
          ) =>
            sql`
              INSERT INTO orchestration_v2_projection_metadata (
                projection_name, schema_version, last_sequence, updated_at
              ) VALUES (${name}, ${schemaVersion}, ${seq}, ${updatedAt})
              ON CONFLICT(projection_name) DO UPDATE SET
                schema_version = excluded.schema_version,
                last_sequence = excluded.last_sequence,
                updated_at = excluded.updated_at
            `;

          switch (mode) {
            case "stale-schema":
              yield* upsertMeta("cold-turn-item-compaction-through", 0, projected, nowIso);
              break;
            case "pruned-past-watermark":
              yield* upsertMeta(
                OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH,
                ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
                projected,
                nowIso,
              );
              yield* upsertMeta("cold-turn-item-compaction-through", 1, projected - 1, nowIso);
              break;
            case "clock-rollback":
              yield* upsertMeta(
                "cold-turn-item-compaction-through",
                1,
                projected,
                DateTime.formatIso(DateTime.add(now, { days: 1 })),
              );
              break;
          }

          const pass = yield* maintenance.pruneEventStore();
          assert.equal(pass.compactedTurnItemCount, 1);

          const compacted = (yield* projections.getThreadProjection(coldThread.id)).turnItems[0];
          assert.equal(compacted?.type, "command_execution");
          if (compacted?.type === "command_execution") {
            assert.include(compacted.output ?? "", "output compacted from history");
          }

          const watermarkRows = yield* sql<{
            readonly schema_version: number;
            readonly last_sequence: number;
            readonly updated_at: string;
          }>`
            SELECT schema_version, last_sequence, updated_at
            FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'cold-turn-item-compaction-through'
          `;
          assert.deepEqual(watermarkRows, [
            { schema_version: 1, last_sequence: projected, updated_at: nowIso },
          ]);
        }).pipe(Effect.provide(layerTest)),
      { discard: true },
    ),
);

const { layerAll: compactionReplayLayer } = makePersistenceLayers();

it.effect("retains historical workspace revisions through event pruning", () =>
  Effect.gen(function* () {
    const eventStore = yield* EventStore.EventStoreV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const original = workspaceFixture();
    const current = workspaceFixture({
      id: WorkspaceRevisionId.make("workspace:2"),
      previousRevisionId: original.id,
    });
    const thread = workspaceThreadFixture();
    const now = thread.createdAt;
    yield* eventStore.append({
      events: [
        threadCreated(thread, now),
        ...[original, original, current, current].map((workspace, index) => ({
          id: EventId.make(`workspace-history:${index}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, workspace, title: `Update ${index}` },
        })),
      ],
    });
    const replay = yield* ProjectionReplay.ProjectionReplay;
    assert.isTrue((yield* replay.rebuild).valid);
    yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("2 days");
    yield* maintenance.pruneEventStore();
    assert.deepEqual(yield* store.getWorkspaceRevision(thread.id, original.id), original);
    assert.deepEqual(yield* store.getWorkspaceRevision(thread.id, current.id), current);
    assert.deepEqual((yield* store.getThread(thread.id)).workspace, current);
  }).pipe(Effect.provide(compactionReplayLayer)),
);

it.effect("rebuilds event history one bounded page at a time", () =>
  Effect.gen(function* () {
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:foundation-paged-rebuild");
    const thread = makeThread(threadId, now);
    const eventCount = 1_005;
    yield* eventStore.append({
      events: [
        threadCreated(thread, now),
        ...Array.from({ length: eventCount - 1 }, (_, index) => ({
          id: EventId.make(`event:paged-rebuild:${index + 1}`),
          type: "thread.metadata-updated" as const,
          threadId,
          occurredAt: now,
          payload: { ...thread, title: `Rebuilt update ${index + 1}` },
        })),
      ],
    });
    let applied = 0;
    let failAfterFirstPage = false;
    const appliedAtRead: Array<number> = [];
    const layerObservedStores = Layer.mergeAll(
      Layer.succeed(EventStore.EventStoreV2, {
        ...eventStore,
        read: (input) =>
          Stream.suspend(() => {
            appliedAtRead.push(applied);
            if (failAfterFirstPage && applied >= 500) {
              return Stream.fail(
                new EventStore.EventStoreReadEventsError({ afterSequence: input?.afterSequence }),
              );
            }
            return eventStore.read(input);
          }),
      }),
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        ...projectionStore,
        apply: (event) =>
          projectionStore.apply(event).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                applied += 1;
              }),
            ),
          ),
      }),
    );
    const rebuild = Effect.gen(function* () {
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      return yield* maintenance.rebuild;
    }).pipe(
      Effect.provide(Layer.fresh(ProjectionReplay.layer.pipe(Layer.provide(layerObservedStores)))),
    );
    const rebuilt = yield* rebuild;
    assert.isTrue(rebuilt.valid);
    assert.equal(applied, eventCount);
    assert.deepEqual(appliedAtRead, [0, 500, 1_000]);
    assert.equal(
      (yield* projectionStore.getThreadProjection(threadId)).thread.title,
      "Rebuilt update 1004",
    );
    applied = 0;
    failAfterFirstPage = true;
    const failed = yield* Effect.exit(rebuild);
    assert.equal(failed._tag, "Failure");
    assert.equal(applied, 500);
    assert.equal(
      (yield* projectionStore.getThreadProjection(threadId)).thread.title,
      "Rebuilt update 1004",
    );
    const maintenance = yield* ProjectionReplay.ProjectionReplay;
    assert.isTrue((yield* maintenance.verify).valid);
  }).pipe(Effect.provide(compactionReplayLayer)),
);

const seedCompaction = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_legacy_imports (
    thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
  ) VALUES ('imported', '2026-10-17', '2026-10-17', '2026-10-17', 0)`;
  yield* sql`WITH RECURSIVE history(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 151
  ) INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type,
    occurred_at, actor_kind, payload_json, metadata_json, application_event_version
  ) SELECT 'event-' || n, 'thread', 'thread', n,
    CASE WHEN n IN (1, 51, 101) THEN 'message.updated' ELSE 'thread.visited' END,
    '2026-10-17', 'server', '{"id":"message"}', '{}', 2 FROM history`;
  yield* sql`INSERT INTO orchestration_v2_projection_metadata (
    projection_name, schema_version, last_sequence, updated_at
  ) VALUES
    ('event-log-prune-mark', 2, 151, '1969-12-30T00:00:00.000Z'),
    ('thread-projections', 2, 151, '1969-12-30T00:00:00.000Z')
  ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
  yield* sql`WITH RECURSIVE history(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 100
  ) INSERT INTO orchestration_command_receipts (
    rowid, command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
  ) SELECT n * 2, 'command-' || n, 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy' FROM history`;
});

it.effect("discovers on the reader worker and deletes on the writer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "fixture.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCompaction();
      // Establish the reader before recording statements.
      yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
      const recorded: Array<{ readonly span: Tracer.Span; readonly sql: string }> = [];
      const observer: Statement.Transformer = (statement, _sql, _fiber, span) => {
        const [query] = statement.compile();
        recorded.push({ span, sql: query });
        return Effect.succeed(statement);
      };
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const result = yield* maintenance
        .pruneEventStore()
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, observer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );
      assert.equal(result.deletedEventCount, 150);
      assert.equal(result.deletedReceiptCount, 100);
      const statements = recorded.map(({ span, sql }) => ({
        readOnly: span.attributes.get("db.connection") === "reader",
        sql,
      }));
      const writer = statements.filter((statement) => !statement.readOnly);
      // Cold-compaction and deleted-thread scans also run as read queries outside reader workers.
      assert.isTrue(
        statements.some(
          ({ readOnly, sql }) =>
            readOnly &&
            sql.includes("FROM orchestration_events AS event") &&
            /\bSELECT\b/.test(sql),
        ),
      );
      assert.isTrue(
        statements.some(
          ({ readOnly, sql }) =>
            readOnly && sql.includes("FROM orchestration_command_receipts AS receipt"),
        ),
      );
      assert.isTrue(
        writer.every(
          ({ sql }) =>
            !sql.includes("FROM orchestration_events AS event") &&
            !sql.includes("FROM orchestration_command_receipts AS receipt"),
        ),
      );
      assert.isTrue(writer.some(({ sql }) => sql.includes("DELETE FROM orchestration_events")));
      assert.isTrue(
        writer.some(({ sql }) => sql.includes("DELETE FROM orchestration_command_receipts")),
      );
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not reread receipts an earlier pass found nothing to prune in", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "fixture.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`WITH RECURSIVE receipts(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM receipts WHERE n < 120
      ) INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
      ) SELECT 'command-' || n, 'thread', 'thread', '2026-10-17', 0, 'accepted', 'thread.turn.start'
        FROM receipts`;
      yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
      const recorded: Array<{ readonly span: Tracer.Span; readonly sql: string }> = [];
      const observer: Statement.Transformer = (statement, _sql, _fiber, span) => {
        const [query] = statement.compile();
        recorded.push({ span, sql: query });
        return Effect.succeed(statement);
      };
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      recorded.length = 0;
      yield* maintenance
        .pruneEventStore()
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, observer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );
      const receiptPages = recorded.filter(
        ({ span, sql }) =>
          span.attributes.get("db.connection") === "reader" &&
          sql.includes("FROM orchestration_command_receipts AS receipt"),
      );
      assert.isAtMost(receiptPages.length, 1);
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("paces scheduled compaction while preserving retention state and fixed scan bounds", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const clock = yield* Clock.Clock;
    yield* seedCompaction();
    const completed = yield* Deferred.make<void>();
    const pauseStarted = yield* Deferred.make<void>();
    let activeNanos = 0n;
    let eventPages = 0;
    const pauses: number[] = [];
    const compactionSpans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionMaintenance.pruneEventStore") compactionSpans.push(span);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query !== "string" || !query.includes("LIMIT")) return;
          if (query.includes("FROM orchestration_events AS event")) {
            eventPages++;
          } else if (!query.includes("FROM orchestration_command_receipts AS receipt")) return;
          activeNanos += 30_000_000n;
        };
        return span;
      },
    });
    yield* Effect.gen(function* () {
      yield* DatabaseStorage.DatabaseStorage;
      yield* TestClock.adjust("1 minute");
      yield* Effect.raceFirst(Deferred.await(pauseStarted), Deferred.await(completed));
      yield* TestClock.adjust("269 millis");
      assert.equal(eventPages, 1);
      assert.deepEqual(pauses, [270]);
      assert.deepEqual(
        compactionSpans.map((span) => span.status._tag),
        ["Started"],
      );
      yield* sql`INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES ('after-start', 'thread', 'thread', 152, 'thread.visited', '2026-10-17', 'server', '{}', '{}', 2)`;
      yield* sql`INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        ) VALUES ('after-start', 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy')`;
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(completed);
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "compaction-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.withTracer(tracer),
      Effect.provideService(Clock.Clock, {
        ...clock,
        monotonicTimeNanos: Effect.sync(() => activeNanos),
        sleep: (duration) => {
          const millis = Duration.toMillis(duration);
          if (millis === 2) return Effect.yieldNow;
          if (millis < 60_000) {
            pauses.push(millis);
            Deferred.doneUnsafe(pauseStarted, Effect.void);
          } else if (millis === 6 * 60 * 60_000) {
            Deferred.doneUnsafe(completed, Effect.void);
          }
          return clock.sleep(duration);
        },
      }),
    );
    assert.deepEqual(pauses, Array(8).fill(270));
    assert.deepEqual(
      compactionSpans.map((span) => span.status._tag),
      ["Ended"],
    );
    assert.deepEqual(yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`, [
      { sequence: 152 },
    ]);
    assert.deepEqual(yield* sql`SELECT command_id FROM orchestration_command_receipts`, [
      { command_id: "after-start" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(compactionReplayLayer)),
);

it.layer(compactionReplayLayer)("ProjectionMaintenanceV2 and ProjectionReplay", (it) => {
  it.effect("prunes covered history, imported v1 events, and legacy receipts", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:maintenance-compact");
      const thread = makeFixtureThread(threadId, now);
      const messageId = MessageId.make("message:maintenance-compact");
      const nodeId = NodeId.make("node:maintenance-compact");

      const threadStateEvent = (
        suffix: string,
        type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:maintenance-compact:${suffix}`),
        type,
        threadId,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        occurredAt: now,
        payload: { ...thread, lastVisitedAt: now },
      });
      const userMessageEvent = (suffix: string, text: string) =>
        messageUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeMessage(threadId, messageId, now, { role: "user", text }),
        );
      const nodeStateEvent = (suffix: string, status: "running" | "completed") =>
        nodeUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeNode(threadId, nodeId, now, { status }),
        );
      const itemStateEvent = (suffix: string, text: string) =>
        turnItemUpdatedEvent(`event:maintenance-compact:${suffix}`, {
          id: TurnItemId.make("turn-item:maintenance-compact"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId,
          text,
          streaming: false,
        });

      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:maintenance-compact:create", thread),
          threadStateEvent("meta", "thread.metadata-updated"),
          threadStateEvent("visit-1", "thread.visited"),
          userMessageEvent("message-1", "streaming"),
          nodeStateEvent("node-1", "running"),
          itemStateEvent("item-1", "streaming"),
          itemStateEvent("item-middle", "still streaming"),
          ...Array.from({ length: 501 }, (_, index) =>
            threadStateEvent(`history-${index}`, "thread.visited"),
          ),
          threadStateEvent("tags-1", "thread.tags-updated"),
          threadStateEvent("visit-2", "thread.visited"),
          userMessageEvent("message-2", "final"),
          nodeStateEvent("node-2", "completed"),
          itemStateEvent("item-2", "final"),
          // Older clients skip tag events, so these must not remove the rename above.
          threadStateEvent("tags-2", "thread.tags-updated"),
        ],
      });
      const beforeCompaction = yield* projections.getThreadProjection(threadId);

      const importedV1ThreadId = "thread:maintenance-compact-v1-imported";
      const pendingV1ThreadId = "thread:maintenance-compact-v1-pending";
      const insertV1Event = (streamId: string, version: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        VALUES (
          ${`event:v1:${streamId}:${version}`}, 'thread', ${streamId}, ${version},
          'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1
        )
      `;
      yield* insertV1Event(importedV1ThreadId, 1);
      yield* insertV1Event(importedV1ThreadId, 2);
      yield* insertV1Event(pendingV1ThreadId, 1);
      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count, last_error
        )
        VALUES
          (${importedV1ThreadId}, ${nowIso}, ${nowIso}, ${nowIso}, 2, NULL),
          (${pendingV1ThreadId}, ${nowIso}, ${nowIso}, NULL, 0, NULL)
        ON CONFLICT(thread_id) DO NOTHING
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES
          ('command:maintenance-compact:legacy', 'thread', ${importedV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy'),
          ('command:maintenance-compact:pending', 'thread', ${pendingV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy')
        ON CONFLICT(command_id) DO NOTHING
      `;

      const marked = yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      const summary = yield* maintenance.pruneEventStore();
      assert.isAtLeast(summary.deletedEventCount, 504);
      assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);

      const remaining = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        remaining.map((row) => row.event_id),
        ["event:maintenance-compact:create", "event:maintenance-compact:tags-2"],
      );

      const remainingV1 = yield* sql<{ readonly stream_id: string }>`
        SELECT stream_id FROM orchestration_events
        WHERE application_event_version = 1
          AND stream_id IN (${importedV1ThreadId}, ${pendingV1ThreadId})
      `;
      assert.deepEqual(
        remainingV1.map((row) => row.stream_id),
        [pendingV1ThreadId],
      );

      const remainingReceipts = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts
        WHERE command_id IN ('command:maintenance-compact:legacy', 'command:maintenance-compact:pending')
      `;
      assert.deepEqual(
        remainingReceipts.map((row) => row.command_id),
        ["command:maintenance-compact:pending"],
      );

      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES ('command:maintenance-compact:ordinary', 'thread', ${threadId}, ${nowIso}, 1, 'accepted', 'thread.turn.start')
      `;
      yield* sql`
        UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${nowIso}
        WHERE thread_id = ${pendingV1ThreadId}
      `;
      const afterImport = yield* maintenance.pruneEventStore();
      assert.equal(afterImport.deletedReceiptCount, 1);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
    }),
  );

  it.effect("verifies and rebuilds projections with cross-thread subagent relations", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:maintenance-cross-thread:parent");
      const childThreadId = ThreadId.make("thread:maintenance-cross-thread:child");
      const childProviderThreadId = ProviderThreadId.make(
        "provider-thread:maintenance-cross-thread:child",
      );
      const subagentId = NodeId.make("subagent:maintenance-cross-thread");
      const spawnTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:spawn");
      const resultTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:result");

      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:maintenance-cross:parent",
            makeFixtureThread(parentThreadId, now),
          ),
          threadCreatedEvent(
            "event:maintenance-cross:child",
            makeFixtureThread(childThreadId, now, {
              createdBy: "agent",
              creationSource: "provider",
              lineage: {
                parentThreadId,
                relationshipToParent: "subagent",
                rootThreadId: parentThreadId,
              },
            }),
          ),
          {
            id: EventId.make("event:maintenance-cross:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            nodeId: subagentId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: subagentId,
              threadId: parentThreadId,
              runId: null,
              parentNodeId: NodeId.make("node:maintenance-cross:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: TEST_PROVIDER_DRIVER,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              providerThreadId: childProviderThreadId,
              childThreadId,
              nativeTaskRef: null,
              prompt: "Inspect the child flow",
              title: "Cross-thread child",
              model: TEST_MODEL_SELECTION.model,
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:maintenance-cross:spawn-transfer"),
            type: "context-transfer.created",
            threadId: childThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: spawnTransferId,
              type: "subagent_spawn",
              sourceThreadId: parentThreadId,
              targetThreadId: childThreadId,
              sourcePoint: { threadId: parentThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "agent",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          providerThreadUpdatedEvent(
            "event:maintenance-cross:provider-thread",
            makeProviderThread(childThreadId, childProviderThreadId, now),
            now,
            parentThreadId,
          ),
          {
            id: EventId.make("event:maintenance-cross:result-transfer"),
            type: "context-transfer.created",
            threadId: parentThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "system",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
        ],
      });

      const assertCrossThreadProjection = Effect.gen(function* () {
        const parent = yield* projectionStore.getThreadProjection(parentThreadId);
        const child = yield* projectionStore.getThreadProjection(childThreadId);
        const expectedTransferIds = [spawnTransferId, resultTransferId].toSorted();
        assert.deepEqual(
          parent.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          child.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          parent.providerThreads.map((providerThread) => providerThread.id),
          [childProviderThreadId],
        );
        assert.equal(child.thread.activeProviderThreadId, childProviderThreadId);
      });

      yield* assertCrossThreadProjection;
      assert.isTrue((yield* replay.verify).valid);
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
        WHERE provider_thread_id = ${childProviderThreadId}
      `;
      assert.deepEqual(
        new Set((yield* replay.verify).unreadableThreadIds),
        new Set([parentThreadId, childThreadId]),
      );
      assert.isTrue((yield* replay.rebuild).valid);
      yield* assertCrossThreadProjection;
    }),
  );

  it.effect(
    "allocates collision-free item positions beyond 100 items and rebuilds equivalently",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const replay = yield* ProjectionReplay.ProjectionReplay;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:maintenance-many-items");
        const runId = RunId.make("run:maintenance-many-items");
        const providerThreadId = ProviderThreadId.make("provider-thread:maintenance-many-items");

        const items = Array.from({ length: 151 }, (_, index) =>
          makeDynamicToolItem(threadId, TurnItemId.make(`turn-item:many:${index}`), now, {
            runId,
            ordinal: index % 3,
            toolName: `tool-${index}`,
            input: { index },
            output: { completed: true },
          }),
        );

        yield* eventSink.write({
          events: [
            threadCreatedEvent("event:maintenance-many:thread", makeFixtureThread(threadId, now)),
            providerThreadUpdatedEvent(
              "event:maintenance-many:provider-thread",
              makeProviderThread(threadId, providerThreadId, now, { status: "active" }),
            ),
            runEvent("event:maintenance-many:run", "run.created", makeRun(threadId, runId, now)),
            ...items.map((item, index) =>
              turnItemUpdatedEvent(`event:maintenance-many:item:${index}`, item),
            ),
          ],
        });

        const beforeUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(beforeUpdate.thread.activeProviderThreadId, providerThreadId);
        const ordinals = beforeUpdate.turnItems.map((item) => item.ordinal);
        assert.lengthOf(ordinals, 151);
        assert.equal(new Set(ordinals).size, 151);
        assert.isTrue(ordinals.every((ordinal) => ordinal > 1_000_000));
        assert.isTrue(
          ordinals.every((ordinal, index) => index === 0 || ordinal > ordinals[index - 1]!),
        );

        yield* eventSink.write({
          events: [
            turnItemUpdatedEvent("event:maintenance-many:update", {
              ...items[0]!,
              ordinal: 99_999_999,
              title: "Updated",
            }),
          ],
        });
        const afterUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(afterUpdate.turnItems[0]?.ordinal, ordinals[0]);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
        assert.isTrue((yield* replay.verify).valid);

        yield* sql`
          UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
          WHERE turn_item_id = ${items[75]!.id}
        `;
        const broken = yield* replay.verify;
        assert.isFalse(broken.valid);
        assert.deepEqual(broken.unreadableThreadIds, [threadId]);

        const rebuilt = yield* replay.rebuild;
        assert.isTrue(rebuilt.valid);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 151);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
      }),
  );
});

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits for the reader to discover obsolete %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      const maintenanceLayer = ProjectionMaintenance.layer.pipe(Layer.provideMerge(database));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
            imported_message_count, last_error
          ) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)
        `;
        for (const streamId of ["imported", "pending"]) {
          if (kind === "events") {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${streamId}, 'thread', ${streamId}, 1, 'thread.message-appended',
                ${now}, 'user', '{}', '{}', 1
              )
            `;
          } else {
            yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
                status, command_type
              ) VALUES (${streamId}, 'thread', ${streamId}, ${now}, 1, 'accepted', 'legacy')
            `;
          }
        }
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;

        const readerHeld = yield* Deferred.make<void>();
        const releaseReader = yield* Deferred.make<void>();
        const discoveryStarted = yield* Deferred.make<Tracer.Span>();
        const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          const pageQuery =
            kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
          return pageQuery.test(query)
            ? Deferred.succeed(discoveryStarted, span).pipe(
                Effect.andThen(Deferred.await(readerHeld)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };

        const compacted = yield* Deferred.make<void>();
        const compaction = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
          Effect.tap(() => Deferred.succeed(compacted, undefined)),
          Effect.forkChild,
        );
        const discoverySpan = yield* Deferred.await(discoveryStarted);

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

        if (kind === "events") {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              'after-bound', 'thread', 'imported', 2, 'thread.message-appended',
              ${now}, 'user', '{}', '{}', 1
            )
          `;
        } else {
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
              status, command_type
            ) VALUES ('after-bound', 'thread', 'imported', ${now}, 1, 'accepted', 'legacy')
          `;
        }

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
      }).pipe(Effect.provide(maintenanceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
