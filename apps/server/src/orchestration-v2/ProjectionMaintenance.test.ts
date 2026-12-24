import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as CodexUsageHistory from "../usage/CodexUsageHistory.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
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
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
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
  CodexUsageHistory.layer.pipe(Layer.provide(database)),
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
  "prunes repeated running run.updated rows while keeping the first per attempt and stream head (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const codexUsageHistory = yield* CodexUsageHistory.CodexUsageHistory;
      const sql = yield* SqlClient.SqlClient;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-run-updated");
      const run1 = RunId.make("run:prune-1");
      const run2 = RunId.make("run:prune-2");
      const attempt1 = RunAttemptId.make("attempt:prune-1");
      const attempt2 = RunAttemptId.make("attempt:prune-2");
      const attempt3 = RunAttemptId.make("attempt:prune-3");
      const providerThreadId = ProviderThreadId.make("provider-thread:prune-codex");
      const isoNow = DateTime.formatIso(now);

      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });

      const insertRunUpdated = (input: {
        readonly eventId: string;
        readonly runId: RunId;
        readonly attemptId: RunAttemptId;
        readonly status: "running" | "completed";
        readonly serviceTier: string;
        readonly tick: number;
      }) =>
        sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${input.eventId}, 'thread', ${threadId},
            (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
            'run.updated', ${isoNow}, 'server',
            ${JSON.stringify({
              id: input.runId,
              activeAttemptId: input.attemptId,
              status: input.status,
              tick: input.tick,
              modelSelection: {
                instanceId: "codex",
                model: "gpt-6-astra",
                options: [{ id: "serviceTier", value: input.serviceTier }],
              },
            })},
            '{}', 2
          )
        `;

      // Run 1 attempt 1: 4 running updates (first is fast, later ones repeat) then completed.
      for (const tick of [1, 2, 3, 4]) {
        yield* insertRunUpdated({
          eventId: `event:run1:att1:running:${tick}`,
          runId: run1,
          attemptId: attempt1,
          status: "running",
          serviceTier: tick === 1 ? "fast" : "standard",
          tick,
        });
      }
      yield* insertRunUpdated({
        eventId: "event:run1:att1:completed",
        runId: run1,
        attemptId: attempt1,
        status: "completed",
        serviceTier: "standard",
        tick: 5,
      });

      // Run 1 attempt 2: 3 running updates (first is ultrafast) then completed.
      for (const tick of [1, 2, 3]) {
        yield* insertRunUpdated({
          eventId: `event:run1:att2:running:${tick}`,
          runId: run1,
          attemptId: attempt2,
          status: "running",
          serviceTier: tick === 1 ? "ultrafast" : "standard",
          tick,
        });
      }
      yield* insertRunUpdated({
        eventId: "event:run1:att2:completed",
        runId: run1,
        attemptId: attempt2,
        status: "completed",
        serviceTier: "standard",
        tick: 4,
      });

      // Run 2 attempt 3: 3 running updates where copy 3 is also the stream head.
      for (const tick of [1, 2, 3]) {
        yield* insertRunUpdated({
          eventId: `event:run2:att3:running:${tick}`,
          runId: run2,
          attemptId: attempt3,
          status: "running",
          serviceTier: "standard",
          tick,
        });
      }

      // Advance the projection watermark past our raw event rows and seed Codex usage history rows.
      const [maxRow] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_metadata
        SET last_sequence = ${maxRow!.seq}
        WHERE projection_name = 'thread-projections'
      `;
      for (const [ordinal, attemptId, nativeTurnId] of [
        [1, attempt1, "native-turn-1"],
        [2, attempt2, "native-turn-2"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
          attempt_id: attemptId,
          thread_id: threadId,
          run_id: run1,
          attempt_ordinal: ordinal,
          root_node_id: `node:${attemptId}`,
          provider: "codex",
          provider_thread_id: providerThreadId,
          provider_turn_id: `turn:${attemptId}`,
          status: "completed",
          payload_json: JSON.stringify({ nativeThreadId: "native-session" }),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
          provider_turn_id: `turn:${attemptId}`,
          thread_id: threadId,
          provider_thread_id: providerThreadId,
          node_id: `node:${attemptId}`,
          run_attempt_id: attemptId,
          ordinal,
          status: "completed",
          payload_json: JSON.stringify({
            nativeTurnRef: { driver: "codex", nativeId: nativeTurnId, strength: "strong" },
          }),
        })}`;
      }

      const requests = [
        { sessionId: "native-session", nativeTurnId: "native-turn-1", model: "gpt-6-astra" },
        { sessionId: "native-session", nativeTurnId: "native-turn-2", model: "gpt-6-astra" },
      ] as const;
      const beforeSpeeds = yield* codexUsageHistory.resolve(requests);
      assert.deepEqual(
        requests.map((item) => beforeSpeeds.get(item)),
        ["fast", "ultrafast"],
      );

      yield* prune();
      yield* TestClock.adjust("1 day");
      // Deletes: 3 duplicate running + 1 completed (att1), 2 duplicate running + 1 completed (att2), 1 duplicate running (att3).
      assert.equal((yield* prune()).deletedEventCount, 8);

      assert.deepEqual(yield* remainingEventIds(threadId), [
        "event:turn-item-compaction:thread",
        "event:run1:att1:running:1",
        "event:run1:att2:running:1",
        "event:run2:att3:running:1",
        "event:run2:att3:running:3",
      ]);
      const afterSpeeds = yield* codexUsageHistory.resolve(requests);
      assert.deepEqual(
        requests.map((item) => afterSpeeds.get(item)),
        ["fast", "ultrafast"],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "purges duplicate running run.updated rows on deleted threads and stays idempotent (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const isoNow = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:purge-dup-running");
      const thread = makeThread(threadId, now);

      yield* writeThread(thread, now);
      yield* deleteThread(thread, now);
      // Finish the initial purge first so only duplicate running rows trigger the backfill below.
      assert.isAbove((yield* prune()).purgedRowCount, 0);
      assert.equal((yield* prune()).purgedRowCount, 0);
      // Insert more than PURGE_BATCH_SIZE (50) duplicate running rows so online paging crosses a page.
      const totalCopies = 55;
      for (let tick = 1; tick <= totalCopies; tick++) {
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${`event:purge-dup:${tick}`}, 'thread', ${threadId},
            (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
            'run.updated', ${isoNow}, 'server',
            ${JSON.stringify({
              id: "run:deleted-1",
              activeAttemptId: "attempt:deleted-1",
              status: "running",
              tick,
            })},
            '{}', 2
          )
        `;
      }
      // Backfill deletes copies 2..54 and tombstones copy 55 (duplicate head), keeping copy 1.
      assert.equal((yield* prune()).purgedRowCount, totalCopies - 2);
      const remaining = yield* sql<{ readonly event_id: string; readonly event_type: string }>`
        SELECT event_id, event_type FROM orchestration_events
        WHERE stream_id = ${threadId}
        ORDER BY sequence
      `;
      assert.deepEqual(remaining, [
        { event_id: `event:purge:${threadId}`, event_type: "thread.created" },
        { event_id: `event:purge:${threadId}:deleted`, event_type: "thread.deleted" },
        { event_id: "event:purge-dup:1", event_type: "run.updated" },
        { event_id: `event:purge-dup:${totalCopies}`, event_type: "thread.deleted" },
      ]);
      // A second pass finds nothing left to purge.
      assert.equal((yield* prune()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { offline: false, otherStreams: 0 },
  { offline: true, otherStreams: 0 },
  // Online cleanup reads stream heads a page at a time, newest stream key first.
  { offline: false, otherStreams: 600 },
])(
  "keeps the anchor a retained stream head borrows from (offline=$offline, other streams=$otherStreams)",
  ({ offline, otherStreams }) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-head");
      // Half sort above the thread kind and half above this stream, so the walk crosses both.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${otherStreams})
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        SELECT
          'event:other-stream:' || i, CASE WHEN i % 2 = 0 THEN 'zz-other' ELSE 'thread' END,
          'thread:zz-other-' || i, 1, 'message.updated', ${DateTime.formatIso(now)}, 'server',
          '{}', '{}', 2
        FROM n
        WHERE ${otherStreams} > 0
      `;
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

const ingest = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events }));

const pruneSteps = Effect.flatMap(ProjectionMaintenance.ProjectionMaintenanceV2, (maintenance) =>
  maintenance.pruneSteps(),
);

const itemIds = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThreadProjection(threadId),
  ).pipe(Effect.map((projection) => projection.turnItems.map((item) => String(item.id))));

it.effect("steps of idle threads go and everything a person reads stays", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const start = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => {
      const threadId = ThreadId.make(`thread:${id}`);
      const step = (name: string, ordinal: number, more: object = {}) =>
        turnItemUpdatedEvent(
          `event:${id}:${name}`,
          makeDynamicToolItem(threadId, TurnItemId.make(`${id}/${name}`), now, {
            ordinal,
            ...more,
          }),
        );
      return ingest([
        threadCreatedEvent(`event:${id}`, makeFixtureThread(threadId, now, overrides)),
        step("read", 1),
        step("unnamed", 2, { toolName: null }),
        step("failed", 3, { status: "failed" }),
        step("page", 4, { output: { htmlRender: { attachmentId: "page" } } }),
        step("recording", 5, { toolName: "mcp__t3-code__preview_recording_stop" }),
        turnItemUpdatedEvent(`event:${id}:answer`, {
          ...makeDynamicToolItem(threadId, TurnItemId.make(`${id}/answer`), now, { ordinal: 6 }),
          type: "assistant_message",
          messageId: MessageId.make(`message:${id}`),
          text: "Done",
          attachments: [],
          streaming: false,
        } as OrchestrationV2TurnItem),
      ]);
    };
    const lineage = (sideChat: boolean): OrchestrationV2AppThread["lineage"] => ({
      parentThreadId: ThreadId.make("thread:main"),
      rootThreadId: ThreadId.make("thread:main"),
      relationshipToParent: sideChat ? "fork" : "subagent",
      ...(sideChat ? { sideChat: true } : {}),
    });
    yield* start("main");
    yield* start("child", { lineage: lineage(false) });
    yield* start("side", { lineage: lineage(true) });
    yield* start("working", { lineage: lineage(false) });
    yield* start("forked");
    const forkOf = (source: string, id: string, deletedAt: DateTime.Utc | null) =>
      threadCreatedEvent(
        `event:${id}`,
        makeFixtureThread(ThreadId.make(`thread:${id}`), now, {
          deletedAt,
          forkedFrom: {
            type: "run",
            threadId: ThreadId.make(`thread:${source}`),
            runId: RunId.make(`run:${source}`),
          },
        }),
      );
    yield* ingest([forkOf("forked", "fork", now), forkOf("fork", "fork-of-fork", null)]);
    yield* start("native", { lineage: lineage(false) });
    yield* ingest([
      nodeUpdatedEvent(
        "event:native:root",
        makeNode(ThreadId.make("thread:native"), NodeId.make("node:native"), now, {
          kind: "root_turn",
          status: "running",
        }),
      ),
    ]);
    const working = ThreadId.make("thread:working");
    yield* ingest([
      runEvent(
        "event:working:run",
        "run.created",
        makeRun(working, RunId.make("run:working"), now, { status: "running" }),
      ),
    ]);
    const all = ["read", "unnamed", "failed", "page", "recording", "answer"];
    const kept = all.slice(2);
    const remaining = Effect.forEach(
      ["child", "main", "side", "working", "forked", "native"],
      (id) =>
        Effect.map(itemIds(ThreadId.make(`thread:${id}`)), (ids) =>
          ids.map((itemId) => itemId.slice(id.length + 1)),
        ),
    );

    yield* TestClock.adjust("47 hours");
    yield* pruneSteps;
    assert.deepEqual(yield* remaining, [all, all, all, all, all, all]);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* pruneSteps).deletedStepCount, 2);
    assert.deepEqual(yield* remaining, [kept, all, all, all, all, all]);
    yield* TestClock.adjust("28 days");
    yield* pruneSteps;
    // A file restore reads a side chat's steps, a running thread is not idle, and a live fork of a
    // deleted fork still shows the first thread's steps.
    assert.deepEqual(yield* remaining, [kept, kept, all, all, all, all]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("output from before a compaction shrinks two days later, once", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:compacted");
    const base = (name: string, ordinal: number) => {
      const {
        toolName: _toolName,
        input: _input,
        output: _output,
        type: _type,
        ...item
      } = makeDynamicToolItem(threadId, TurnItemId.make(name), now, { ordinal });
      return item;
    };
    const log = `${"line\n".repeat(4_000)}exited with exit code 2`;
    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      { ...base("command", 1), type: "command_execution", input: "make", output: log },
      makeDynamicToolItem(threadId, TurnItemId.make("tool"), now, {
        ordinal: 2,
        input: { path: "a.ts", content: "x".repeat(20_000) },
        output: { threadId: "thread:linked", text: log },
      }),
      makeDynamicToolItem(threadId, TurnItemId.make("recording"), now, {
        ordinal: 3,
        toolName: "mcp__t3-code__preview_recording_stop",
        output: { id: "recording", note: log },
      }),
      makeDynamicToolItem(threadId, TurnItemId.make("other-conversation"), now, {
        ordinal: 4,
        providerThreadId: ProviderThreadId.make("provider-thread:other"),
        output: log,
      }),
      {
        ...base("finished-after", 5),
        type: "command_execution",
        input: "make",
        output: log,
        updatedAt: DateTime.add(now, { minutes: 1 }),
      },
      { ...base("compaction", 6), type: "compaction", driver: TEST_PROVIDER_DRIVER },
      { ...base("later", 7), type: "command_execution", input: "make", output: log },
    ];
    yield* ingest([
      threadCreatedEvent("event:compacted", makeFixtureThread(threadId, now)),
      ...items.map((item) => turnItemUpdatedEvent(`event:${item.id}`, item)),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = Effect.map(
      projections.getThreadProjection(threadId),
      (projection) => projection.turnItems,
    );
    const before = yield* read;
    const side = ThreadId.make("thread:compacted-side");
    yield* ingest([
      threadCreatedEvent(
        "event:compacted-side",
        makeFixtureThread(side, now, {
          lineage: {
            parentThreadId: threadId,
            rootThreadId: threadId,
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
      ),
      ...items.map((item) =>
        turnItemUpdatedEvent(`event:side:${item.id}`, {
          ...item,
          id: TurnItemId.make(`side:${item.id}`),
          threadId: side,
        }),
      ),
    ]);
    const sideRead = Effect.map(
      projections.getThreadProjection(side),
      (projection) => projection.turnItems,
    );
    const sideBefore = yield* sideRead;
    const handoff = (item: OrchestrationV2TurnItem) => historicalMessage(limitCommandOutput(item));

    yield* TestClock.adjust("47 hours");
    assert.equal((yield* pruneSteps).expiredOutputCount, 0);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* pruneSteps).expiredOutputCount, 2);
    const [command, tool, ...rest] = yield* read;
    assert.deepEqual(rest, before.slice(2));
    assert.deepEqual(yield* sideRead, sideBefore);
    // Another provider gets the same text, and the red mark outlives the output it was read from.
    assert.deepEqual(handoff(command!), handoff(before[0]!));
    assert.deepInclude(command, { outputIndicatesFailure: true });
    assert.deepInclude(tool, { output: { threadId: "thread:linked" }, outputExpired: true });
    assert.isBelow(JSON.stringify(tool).length, 6_000);
    assert.equal((yield* pruneSteps).expiredOutputCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("clients see the same thread after finished step nodes are dropped", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:nodes");
    const runId = RunId.make("run:nodes");
    const root = (attempt: number) => NodeId.make(`node:root:${attempt}`);
    const attempts = [1, 2].map((attemptOrdinal): OrchestrationV2DomainEvent => ({
      id: EventId.make(`event:attempt:${attemptOrdinal}`),
      type: "run-attempt.created",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: RunAttemptId.make(`attempt:${attemptOrdinal}`),
        runId,
        attemptOrdinal,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        providerThreadId: ProviderThreadId.make("provider-thread:nodes"),
        providerTurnId: null,
        rootNodeId: root(attemptOrdinal),
        reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
        status: attemptOrdinal === 1 ? "superseded" : "completed",
        startedAt: now,
        completedAt: now,
      },
    }));
    const step = (name: string, attempt: number, ordinal: number) => {
      const nodeId = NodeId.make(`node:${name}`);
      return [
        nodeUpdatedEvent(
          `event:node:${name}`,
          makeNode(threadId, nodeId, now, {
            runId,
            parentNodeId: root(attempt),
            rootNodeId: root(attempt),
            kind: "tool_call",
            status: "completed",
          }),
        ),
        turnItemUpdatedEvent(
          `event:item:${name}`,
          makeDynamicToolItem(threadId, TurnItemId.make(name), now, { runId, nodeId, ordinal }),
        ),
      ];
    };
    yield* ingest([
      threadCreatedEvent("event:nodes", makeFixtureThread(threadId, now)),
      runEvent("event:run", "run.created", makeRun(threadId, runId, now)),
      ...attempts,
      ...[1, 2].map((attempt) =>
        nodeUpdatedEvent(
          `event:root:${attempt}`,
          makeNode(threadId, root(attempt), now, { runId, kind: "root_turn", status: "completed" }),
        ),
      ),
      ...step("superseded", 1, 1),
      ...step("current", 2, 2),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = Effect.map(projections.getThreadProjection(threadId), (projection) => ({
      ...projection,
      nodes: projection.nodes.toSorted((left, right) => left.id.localeCompare(right.id)),
    }));
    const before = yield* read;
    // Only the last attempt can be told from the run alone, so the superseded step keeps its node.
    assert.equal((yield* pruneSteps).deletedNodeCount, 1);
    assert.deepEqual(yield* read, before);
    assert.equal((yield* pruneSteps).deletedNodeCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a subagent that ended without an answer keeps its status", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:cancelled-child");
    const root = NodeId.make("node:child-root");
    const nodeId = NodeId.make("node:child-step");
    const node = (id: NodeId, kind: "root_turn" | "tool_call") =>
      nodeUpdatedEvent(
        `event:${id}`,
        makeNode(threadId, id, now, { rootNodeId: root, kind, status: "cancelled" }),
      );
    yield* ingest([
      threadCreatedEvent("event:child", makeFixtureThread(threadId, now)),
      node(root, "root_turn"),
      node(nodeId, "tool_call"),
      // Claude's child tools name neither a run nor a provider turn.
      turnItemUpdatedEvent(
        "event:child-item",
        makeDynamicToolItem(threadId, TurnItemId.make("child-step"), now, {
          nodeId,
          status: "cancelled",
        }),
      ),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const rootStatus = Effect.map(
      projections.getThreadSnapshotWindow(threadId, { rowLimit: 75 }),
      ({ projection }) => projection.nodes.find((entry) => entry.id === root)?.status,
    );
    assert.equal(yield* rootStatus, "cancelled");
    assert.equal((yield* pruneSteps).deletedNodeCount, 1);
    assert.equal(yield* rootStatus, "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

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

const { layerAll: compactionReplayLayer } = makePersistenceLayers();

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
