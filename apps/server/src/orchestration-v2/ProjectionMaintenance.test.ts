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
import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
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
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type * as Tracer from "effect/Tracer";

import { BUILD_MIGRATION_HEAD, runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  encodeThreadHistoryCursor,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
} from "./threadHistoryPaging.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";
import * as TurnBlobStore from "./TurnBlobStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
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

const layerOn = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) => {
  const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
  const projectionStoreProvided = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(database),
  );
  const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
  return Layer.mergeAll(
    stores,
    OrchestrationEventStore.layer.pipe(Layer.provide(database)),
    EventSink.layer.pipe(Layer.provide(stores)),
    ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
  );
};
const layerTest = layerOn(SqlitePersistence.layerMemory);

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
    const step = (name: string, attempt: number, ordinal: number, parentNodeId = root(attempt)) => {
      const nodeId = NodeId.make(`node:${name}`);
      return [
        nodeUpdatedEvent(
          `event:node:${name}`,
          makeNode(threadId, nodeId, now, {
            runId,
            parentNodeId,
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
      ...step("nested", 2, 3, NodeId.make("node:current")),
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = Effect.map(projections.getThreadProjection(threadId), (projection) => ({
      ...projection,
      nodes: projection.nodes.toSorted((left, right) => left.id.localeCompare(right.id)),
    }));
    const before = yield* read;
    // Only the current top-level step can recover its parent from the run.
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

const encodeTurnItemJson = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

const blobGraceMs = 5 * 60 * 1000;

const layerWithBlobs = (
  directory: string,
  overrides: Partial<TurnBlobStore.TurnBlobPolicy> = { orphanGraceMs: blobGraceMs },
) =>
  layerTest.pipe(
    Layer.provide(TurnBlobStore.layerAt(directory, overrides)),
    Layer.provide(NodeServices.layer),
  );

const withBlobDirectory = <A, E, R>(use: (directory: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const directory = yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.makeTempDirectoryScoped({ prefix: "turn-blobs-" }),
    );
    return yield* use(directory);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const blobFileCount = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readDirectory(directory, { recursive: true }),
  ).pipe(Effect.map((entries) => entries.filter((entry) => entry.endsWith(".blob")).length));

/** Blob files and the temporary files a write renames into them. */
const blobFileNames = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readDirectory(directory, { recursive: true }),
  ).pipe(Effect.map((entries) => entries.filter((entry) => entry.includes(".blob")).toSorted()));

function bodyEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  key: string,
  body:
    | { readonly output: string }
    | { readonly prompt: string }
    | { readonly toolOutput: unknown },
): OrchestrationV2DomainEvent {
  const base = {
    id: TurnItemId.make(`turn-item:blob:${key}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 10,
    status: "completed" as const,
    title: key,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
  return {
    id: EventId.make(`event:blob:${key}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload:
      "output" in body
        ? { ...base, type: "command_execution", input: `run ${key}`, output: body.output }
        : "toolOutput" in body
          ? {
              ...base,
              type: "dynamic_tool",
              toolName: "lookup",
              input: {},
              output: body.toolOutput,
            }
          : {
              ...base,
              type: "subagent",
              subagentId: NodeId.make(`subagent:blob:${key}`),
              origin: "provider_native",
              driver: providerDriver,
              providerInstanceId,
              childThreadId: null,
              prompt: body.prompt,
              result: null,
            },
  };
}

const storedRow = (itemId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly bytes: number; readonly blob_refs_json: string | null }>`
      SELECT octet_length(payload_json) AS bytes, blob_refs_json
      FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}
    `,
  ).pipe(Effect.map((rows) => rows[0]));

const commandOutput = (threadId: ThreadId, key: string) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getTurnItem({ threadId, itemId: TurnItemId.make(`turn-item:blob:${key}`) }),
  ).pipe(Effect.map((item) => (item?.type === "command_execution" ? item.output : undefined)));

it.effect("keeps large bodies in blob files that expire unless a pinned thread shares them", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const open = makeThread(ThreadId.make("thread:blob-open"), now);
      const pinned = { ...makeThread(ThreadId.make("thread:blob-pinned"), now), pinnedAt: now };
      const own = "own output line\n".repeat(1_000);
      const shared = "shared body line\n".repeat(1_000);
      yield* sink.write({ events: [{ ...threadCreated(open, now), id: EventId.make("e:open") }] });
      yield* sink.write({ events: [{ ...threadCreated(pinned, now), id: EventId.make("e:pin") }] });
      yield* sink.write({ events: [bodyEvent(open.id, now, "own", { output: own })] });
      yield* sink.write({ events: [bodyEvent(open.id, now, "agent", { prompt: shared })] });
      yield* sink.write({ events: [bodyEvent(pinned.id, now, "pinned", { output: shared })] });

      for (const key of ["own", "agent", "pinned"]) {
        const row = yield* storedRow(`turn-item:blob:${key}`);
        assert.isBelow(row?.bytes ?? Infinity, 4_096);
        assert.isNotNull(row?.blob_refs_json);
      }
      assert.equal(yield* blobFileCount(directory), 2);
      assert.equal(yield* commandOutput(open.id, "own"), own);
      const records = yield* projections.getThreadRecords(open.id, ["turnItems"]);
      assert.deepEqual(
        records.turnItems.map((item) => (item.type === "subagent" ? item.prompt : null)),
        [null, shared],
      );
      const snapshot = yield* projections.getThreadSnapshot(open.id);
      const history = yield* projections.getThreadHistoryPage(
        open.id,
        encodeThreadHistoryCursor({
          snapshotSequence: snapshot.snapshotSequence,
          sourceThreadId: open.id,
          sourceItemId: "absent",
          position: 2,
        }),
      );
      assert.include(
        history.items.map((row) => (row.item.type === "subagent" ? row.item.prompt : null)),
        shared,
      );

      yield* TestClock.adjust("8 days");
      assert.equal((yield* maintenance.pruneEventStore()).expiredTurnBlobCount, 2);
      yield* TestClock.adjust(blobGraceMs);
      yield* maintenance.pruneEventStore();
      assert.equal(yield* blobFileCount(directory), 1);
      assert.equal(
        yield* commandOutput(open.id, "own"),
        `${own.slice(0, 1_024)}\n\n[Output expired after 7 days (${own.length} bytes)]`,
      );
      assert.equal(yield* commandOutput(pinned.id, "pinned"), shared);
      // The pinned thread keeps the same content's file, which the expired prompt must not read.
      const expired = yield* projections.getThreadRecords(open.id, ["turnItems"]);
      assert.deepEqual(
        expired.turnItems.map((item) => (item.type === "subagent" ? item.prompt : null)),
        [
          null,
          `${shared.slice(0, 1_024)}\n\n[Output expired after 7 days (${shared.length} bytes)]`,
        ],
      );

      yield* deleteThread(pinned, now);
      yield* maintenance.purgeDeletedThread(pinned.id);
      yield* TestClock.adjust(blobGraceMs);
      yield* maintenance.pruneEventStore();
      assert.equal(yield* blobFileCount(directory), 0);
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("moves the bodies of rows stored before blob files existed", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-legacy"), now);
      const output = "legacy output line\n".repeat(1_000);
      const event = bodyEvent(thread.id, now, "legacy", { output });
      yield* sink.write({ events: [threadCreated(thread, now), event] });
      // How a row looked before turn blobs existed.
      const legacyJson = encodeTurnItemJson(
        event.type === "turn-item.updated" ? event.payload : assert.fail("not a turn item"),
      );
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${legacyJson}, blob_refs_json = NULL
        WHERE turn_item_id = 'turn-item:blob:legacy'
      `;
      yield* sql`DELETE FROM orchestration_v2_turn_item_blobs`;

      assert.equal((yield* maintenance.pruneEventStore()).offloadedTurnItemCount, 1);
      const row = yield* storedRow("turn-item:blob:legacy");
      assert.isBelow(row?.bytes ?? Infinity, 4_096);
      assert.isNotNull(row?.blob_refs_json);
      assert.equal(yield* blobFileCount(directory), 1);
      assert.equal(yield* commandOutput(thread.id, "legacy"), output);
      assert.equal((yield* maintenance.pruneEventStore()).offloadedTurnItemCount, 0);
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("a pinned run fork keeps the bodies it shows from its source", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const source = makeThread(ThreadId.make("thread:blob-source"), now);
      const fork: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:blob-fork"), now),
        pinnedAt: now,
        forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:blob-source") },
      };
      const other = makeThread(ThreadId.make("thread:blob-other"), now);
      for (const thread of [source, fork, other]) {
        yield* sink.write({
          events: [{ ...threadCreated(thread, now), id: EventId.make(`e:${thread.id}`) }],
        });
      }
      const inherited = "inherited line\n".repeat(1_000);
      yield* sink.write({
        events: [bodyEvent(source.id, now, "inherited", { output: inherited })],
      });
      yield* sink.write({
        events: [bodyEvent(other.id, now, "other", { output: "other line\n".repeat(1_000) })],
      });

      yield* TestClock.adjust("8 days");
      assert.equal((yield* maintenance.pruneEventStore()).expiredTurnBlobCount, 1);
      assert.equal(yield* commandOutput(source.id, "inherited"), inherited);
      assert.include(yield* commandOutput(other.id, "other"), "[Output expired after 7 days");
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("a write that rolls back keeps the body it would have replaced", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-rollback"), now);
      const before = "before line\n".repeat(1_000);
      const after = "after line\n".repeat(1_000);
      yield* sink.write({
        events: [
          threadCreated(thread, now),
          bodyEvent(thread.id, now, "rollback", { output: before }),
        ],
      });
      const replace = {
        ...bodyEvent(thread.id, now, "rollback", { output: after }),
        id: EventId.make("event:blob:rollback:after"),
      };
      yield* sql`
        CREATE TEMP TRIGGER fail_late BEFORE UPDATE ON orchestration_v2_projection_metadata
        BEGIN SELECT RAISE(ABORT, 'late failure'); END
      `;
      assert.equal((yield* Effect.exit(sink.write({ events: [replace] })))._tag, "Failure");
      assert.equal(yield* commandOutput(thread.id, "rollback"), before);

      yield* sql`DROP TRIGGER fail_late`;
      yield* sink.write({ events: [replace] });
      assert.equal(yield* commandOutput(thread.id, "rollback"), after);
      yield* TestClock.adjust(blobGraceMs);
      yield* (yield* ProjectionMaintenance.ProjectionMaintenanceV2).pruneEventStore();
      assert.equal(yield* blobFileCount(directory), 1);
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("a conditional turn item write compares whole bodies, in blobs or inline", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-cas"), now);
      const head = "same head line\n".repeat(1_000);
      const update = (output: string, suffix: string) => ({
        ...bodyEvent(thread.id, now, "cas", { output }),
        id: EventId.make(`event:blob:cas:${suffix}`),
      });
      const read = projections.getTurnItem({
        threadId: thread.id,
        itemId: TurnItemId.make("turn-item:blob:cas"),
      });
      yield* sink.write({ events: [threadCreated(thread, now), update(`${head}A`, "a")] });
      const stale = yield* read;
      // Same preview and timestamp; only the tail of the body differs.
      yield* sink.write({ events: [update(`${head}B`, "b")] });
      const writeIfUnchanged = (expected: typeof stale, output: string, suffix: string) =>
        sink.writeIfTurnItemUnchanged({ expected: expected!, events: [update(output, suffix)] });

      assert.isFalse((yield* writeIfUnchanged(stale, "stale", "stale")).committed);
      assert.isTrue((yield* writeIfUnchanged(yield* read, `${head}C`, "c")).committed);
      const current = yield* read;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${encodeTurnItemJson(current!)}, blob_refs_json = NULL
        WHERE turn_item_id = 'turn-item:blob:cas'
      `;
      assert.isTrue((yield* writeIfUnchanged(current, "closed", "closed")).committed);
      assert.equal(yield* commandOutput(thread.id, "cas"), "closed");
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("an export's size floor counts what offloaded outputs read back as", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const now = yield* DateTime.now;
      const text = "x".repeat(10_001);
      const lost = makeThread(ThreadId.make("thread:blob-lost"), now);
      yield* sink.write({ events: [threadCreated(lost, now)] });
      yield* sink.write({ events: [bodyEvent(lost.id, now, "lost", { output: text })] });
      for (const file of yield* fs.readDirectory(directory, { recursive: true })) {
        if (file.endsWith(".blob")) yield* fs.remove(`${directory}/${file}`);
      }
      const structured = makeThread(ThreadId.make("thread:blob-structured"), now);
      yield* sink.write({
        events: [
          { ...threadCreated(structured, now), id: EventId.make("e:structured") },
          bodyEvent(structured.id, now, "structured", { toolOutput: { text } }),
        ],
      });

      assert.equal(yield* projections.getTranscriptByteFloor(structured.id, 9_000), 10_001);
      const lostOutput = yield* commandOutput(lost.id, "lost");
      const lostFloor = yield* projections.getTranscriptByteFloor(lost.id, 9_000);
      assert.isBelow(lostFloor, 9_000);
      assert.isAtMost(lostFloor, Buffer.byteLength(lostOutput ?? "", "utf8"));
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("a wire snapshot skips stripped command blobs and preserves failure hints", () =>
  withBlobDirectory((directory) => {
    let reads = 0;
    const counted = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        readFile: (path: string) => {
          if (path.endsWith(".blob")) reads++;
          return fs.readFile(path);
        },
      })),
    ).pipe(Layer.provide(NodeServices.layer));
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:wire-blobs"), now);
      const output = "x".repeat(65_536);
      yield* sink.write({
        events: [
          threadCreated(thread, now),
          ...Array.from({ length: 8 }, (_, i) =>
            bodyEvent(thread.id, now, `command-${i}`, {
              output: `${output}
exit code: ${i}`,
            }),
          ),
        ],
      });
      const options = { rowLimit: 16, forWire: true };
      reads = 0;
      const wire = yield* projections.getThreadSnapshotWindow(thread.id, options);
      const wireReads = reads;
      const full = yield* projections.getThreadSnapshotWindow(thread.id, { rowLimit: 16 });
      assert.lengthOf(full.projection.turnItems, 8);
      assert.equal(reads - wireReads, 8);
      assert.deepEqual(
        projectThreadProjectionForWire(wire.projection),
        projectThreadProjectionForWire(full.projection),
      );
      assert.equal(wireReads, 0);
    }).pipe(
      Effect.provide(
        layerTest.pipe(
          Layer.provide(TurnBlobStore.layerAt(directory, {})),
          Layer.provide(counted),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);

it.effect("a history page reads offloaded bodies back within its byte budget", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-page"), now);
      const promptBytes = 700_000;
      yield* sink.write({
        events: [
          threadCreated(thread, now),
          ...Array.from({ length: 8 }, (_, index) =>
            bodyEvent(thread.id, now, `page-${index}`, {
              prompt: `${"x".repeat(promptBytes)}${index}`,
            }),
          ),
        ],
      });
      const snapshot = yield* projections.getThreadSnapshot(thread.id);
      const batches: Array<number> = [];
      const countBatches: Statement.Transformer = (statement) => {
        const [query, params] = statement.compile();
        if (query.includes("item.turn_item_id, item.payload_json, item.blob_refs_json")) {
          batches.push(JSON.parse(String(params[0])).length);
        }
        return Effect.succeed(statement);
      };
      const page = yield* projections
        .getThreadHistoryPage(
          thread.id,
          encodeThreadHistoryCursor({
            snapshotSequence: snapshot.snapshotSequence,
            sourceThreadId: thread.id,
            sourceItemId: "absent",
            position: 8,
          }),
        )
        .pipe(Effect.provideService(Statement.CurrentTransformer, countBatches));

      assert.isNotEmpty(page.items);
      assert.isNotEmpty(batches);
      assert.isAtMost(
        Math.max(...batches) * promptBytes,
        OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

/** A blob store that runs one effect between a reader's row and its first blob read. */
const interleavedBlobStore = (
  directory: string,
  overrides: Partial<TurnBlobStore.TurnBlobPolicy>,
) => {
  let beforeNextRead: Effect.Effect<unknown> = Effect.void;
  return {
    layer: Layer.effect(
      TurnBlobStore.TurnBlobStore,
      Effect.map(TurnBlobStore.TurnBlobStore, (store) => ({
        ...store,
        hydrate: (item: OrchestrationV2TurnItem, refsJson: string) =>
          Effect.suspend(() => {
            const between = beforeNextRead;
            beforeNextRead = Effect.void;
            return Effect.andThen(between, store.hydrate(item, refsJson));
          }),
      })),
    ).pipe(Layer.provide(TurnBlobStore.layerAt(directory, overrides))),
    beforeNextRead: (effect: Effect.Effect<unknown>) =>
      Effect.sync(() => {
        beforeNextRead = effect;
      }),
  };
};

it.effect("a read that races a write returns a body, never an early expiry notice", () =>
  Effect.forEach(
    [
      // The replaced file outlives the write, so the reader gets the body its row named.
      { overrides: { orphanGraceMs: blobGraceMs }, expected: "old" },
      // Without a grace window the read itself holds the file until it ends.
      { overrides: { orphanGraceMs: 0 }, expected: "old" },
    ] as const,
    ({ overrides, expected }) =>
      withBlobDirectory((directory) => {
        const blobs = interleavedBlobStore(directory, overrides);
        return Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const thread = makeThread(ThreadId.make("thread:blob-race"), now);
          const bodies = { old: `${"a".repeat(10_000)}A`, new: `${"a".repeat(10_000)}B` };
          yield* sink.write({
            events: [
              threadCreated(thread, now),
              bodyEvent(thread.id, now, "race", { output: bodies.old }),
            ],
          });
          const replace = {
            ...bodyEvent(thread.id, now, "race", { output: bodies.new }),
            id: EventId.make("event:blob:race:new"),
          };
          yield* blobs.beforeNextRead(Effect.orDie(sink.write({ events: [replace] })));
          assert.equal(yield* commandOutput(thread.id, "race"), bodies[expected]);
          assert.equal(yield* commandOutput(thread.id, "race"), bodies.new);
        }).pipe(
          Effect.provide(
            layerTest.pipe(Layer.provide(blobs.layer), Layer.provide(NodeServices.layer)),
          ),
        );
      }),
    { discard: true },
  ),
);

it.effect("a conditional write accepts an unchanged offloaded row however it was stored", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-cas-stored"), now);
      const body = `${"a".repeat(10_000)}A`;
      yield* sink.write({
        events: [
          threadCreated(thread, now),
          bodyEvent(thread.id, now, "raised", { output: body }),
          bodyEvent(thread.id, now, "legacy-ref", { toolOutput: { text: body } }),
        ],
      });
      const before = yield* blobFileNames(directory);
      yield* sink.write({
        events: [bodyEvent(thread.id, now, "lost", { output: `lost ${body}` })],
      });
      for (const file of yield* blobFileNames(directory)) {
        if (!before.includes(file)) yield* fs.remove(`${directory}/${file}`);
      }
      // A reference row from before refs recorded the text bytes of a json body.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET blob_refs_json = json_remove(blob_refs_json, '$.output.textBytes')
        WHERE turn_item_id = 'turn-item:blob:legacy-ref'
      `;
      const read = (key: string) =>
        projections.getTurnItem({
          threadId: thread.id,
          itemId: TurnItemId.make(`turn-item:blob:${key}`),
        });
      const close = (
        writer: EventSink.EventSinkV2["Service"],
        key: string,
        closed: Parameters<typeof bodyEvent>[3],
      ) =>
        Effect.flatMap(read(key), (expected) =>
          writer.writeIfTurnItemUnchanged({
            expected: expected!,
            events: [
              {
                ...bodyEvent(thread.id, now, key, closed),
                id: EventId.make(`event:blob:${key}:closed`),
              },
            ],
          }),
        );

      // The same database reopened with a threshold the body no longer exceeds.
      const shared = Layer.succeed(SqlClient.SqlClient, sql);
      const reopened = Layer.fresh(EventSink.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            shared,
            Layer.fresh(EventStore.layer).pipe(Layer.provide(shared)),
            Layer.fresh(ProjectionStore.layer).pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(shared),
            ),
          ),
        ),
        Layer.provide(TurnBlobStore.layerAt(directory, { thresholdBytes: 16_384 })),
      );
      const raised = yield* Effect.flatMap(EventSink.EventSinkV2, (raisedSink) =>
        close(raisedSink, "raised", { output: "closed" }),
      ).pipe(Effect.provide(reopened));
      assert.isTrue(raised.committed, "threshold raised");
      assert.isTrue(
        (yield* close(sink, "legacy-ref", { toolOutput: "closed" })).committed,
        "ref without text bytes",
      );
      assert.include(yield* commandOutput(thread.id, "lost"), "[Output expired after 7 days");
      assert.isTrue((yield* close(sink, "lost", { output: "closed" })).committed, "lost file");
      assert.equal(yield* commandOutput(thread.id, "lost"), "closed");
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

const runCreated = (thread: OrchestrationV2AppThread, now: DateTime.Utc, ordinal: number) => {
  const id = RunId.make(`run:${thread.id}:${ordinal}`);
  return {
    id: EventId.make(`event:${id}`),
    type: "run.created",
    threadId: thread.id,
    occurredAt: now,
    payload: {
      id,
      threadId: thread.id,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: ProviderThreadId.make(`provider:${thread.id}`),
      userMessageId: MessageId.make(`message:${id}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      queuePosition: null,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    },
  } satisfies OrchestrationV2DomainEvent;
};

const runBodyEvent = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  ordinal: number,
  key: string,
): OrchestrationV2DomainEvent => {
  const runId = RunId.make(`run:${thread.id}:${ordinal}`);
  const event = bodyEvent(thread.id, now, key, { output: `${key} line\n`.repeat(1_000) });
  return event.type === "turn-item.updated"
    ? { ...event, runId, payload: { ...event.payload, runId } }
    : event;
};

it.effect("a pinned run fork keeps only the source runs it shows, through a chain of forks", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const source = makeThread(ThreadId.make("thread:bound-source"), now);
      const fork: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:bound-fork"), now),
        forkedFrom: { type: "run", threadId: source.id, runId: RunId.make(`run:${source.id}:1`) },
      };
      const pinned: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:bound-pinned"), now),
        pinnedAt: now,
        forkedFrom: { type: "run", threadId: fork.id, runId: RunId.make(`run:${fork.id}:1`) },
      };
      // Each fork records the runs it shows when it is created, after the run it forks at.
      for (const [thread, prefix] of [
        [source, "source"],
        [fork, "fork"],
      ] as const) {
        yield* sink.write({
          events: [{ ...threadCreated(thread, now), id: EventId.make(`e:${thread.id}`) }],
        });
        for (const ordinal of [1, 2]) {
          yield* sink.write({
            events: [
              runCreated(thread, now, ordinal),
              runBodyEvent(thread, now, ordinal, `${prefix}-run-${ordinal}`),
            ],
          });
        }
      }
      yield* sink.write({
        events: [{ ...threadCreated(pinned, now), id: EventId.make(`e:${pinned.id}`) }],
      });

      yield* TestClock.adjust("8 days");
      assert.equal((yield* maintenance.pruneEventStore()).expiredTurnBlobCount, 2);
      assert.equal(
        yield* commandOutput(source.id, "source-run-1"),
        "source-run-1 line\n".repeat(1_000),
      );
      assert.equal(yield* commandOutput(fork.id, "fork-run-1"), "fork-run-1 line\n".repeat(1_000));
      assert.include(
        yield* commandOutput(source.id, "source-run-2"),
        "[Output expired after 7 days",
      );
      assert.include(yield* commandOutput(fork.id, "fork-run-2"), "[Output expired after 7 days");
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("an upgrade from the first turn blob build expires the refs that build expired", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const open = makeThread(ThreadId.make("thread:blob-upgrade-open"), now);
      const pinned = {
        ...makeThread(ThreadId.make("thread:blob-upgrade-pinned"), now),
        pinnedAt: now,
      };
      const shared = "shared upgrade line\n".repeat(1_000);
      for (const thread of [open, pinned]) {
        yield* sink.write({
          events: [{ ...threadCreated(thread, now), id: EventId.make(`e:${thread.id}`) }],
        });
      }
      yield* sink.write({
        events: [
          bodyEvent(open.id, now, "upgrade-open", { output: shared }),
          bodyEvent(pinned.id, now, "upgrade-pinned", { output: shared }),
        ],
      });
      yield* maintenance.pruneEventStore();
      // The first turn blob build expired a body by deleting its reference row alone, and
      // recorded its migration in upstream's ledger, in the slot after upstream's latest.
      yield* sql`
        DELETE FROM orchestration_v2_turn_item_blobs
        WHERE turn_item_id = 'turn-item:blob:upgrade-open'
      `;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 14`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${BUILD_MIGRATION_HEAD + 1}, 'TurnItemBlobs')`;

      yield* runMigrations();
      assert.equal(
        yield* commandOutput(open.id, "upgrade-open"),
        `${shared.slice(0, 1_024)}\n\n[Output expired after 7 days (${shared.length} bytes)]`,
      );
      assert.equal(yield* commandOutput(pinned.id, "upgrade-pinned"), shared);
      assert.isNull((yield* storedRow("turn-item:blob:upgrade-open"))?.blob_refs_json ?? null);
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("an export's size floor skips outputs whose shared file is damaged", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-damaged"), now);
      const keys = ["damaged-0", "damaged-1", "damaged-2"];
      yield* sink.write({
        events: [
          threadCreated(thread, now),
          ...keys.map((key) => bodyEvent(thread.id, now, key, { output: "x".repeat(10_001) })),
        ],
      });
      const [file] = yield* blobFileNames(directory);
      const path = `${directory}/${file}`;
      yield* fs.writeFileString(path, `y${(yield* fs.readFileString(path)).slice(1)}`);

      const exported = yield* Effect.forEach(keys, (key) => commandOutput(thread.id, key));
      const exportedBytes = exported.reduce(
        (sum, output) => sum + Buffer.byteLength(output ?? "", "utf8"),
        0,
      );
      const floor = yield* projections.getTranscriptByteFloor(thread.id, 9_000);
      assert.isBelow(floor, 9_000);
      assert.isAtMost(floor, exportedBytes);
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("a maintenance pass removes blob files no row names once the grace window passes", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      // Files this test writes are past the grace window by the clock; a release is not.
      yield* fs.writeFileString(`${directory}/clock`, "");
      const writtenAt = Option.getOrThrow((yield* fs.stat(`${directory}/clock`)).mtime);
      yield* TestClock.setTime(writtenAt.getTime() + blobGraceMs + 60_000);
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blob-orphans"), now);
      yield* sink.write({
        events: [
          threadCreated(thread, now),
          bodyEvent(thread.id, now, "orphans", { output: "first line\n".repeat(1_000) }),
        ],
      });
      const [first] = yield* blobFileNames(directory);
      // A write that fails after writing its blob leaves a file no row names, as a crash does.
      yield* sql`
        CREATE TEMP TRIGGER fail_late BEFORE UPDATE ON orchestration_v2_projection_metadata
        BEGIN SELECT RAISE(ABORT, 'late failure'); END
      `;
      const lost = bodyEvent(thread.id, now, "orphans-lost", {
        output: "lost line\n".repeat(1_000),
      });
      assert.equal((yield* Effect.exit(sink.write({ events: [lost] })))._tag, "Failure");
      yield* sql`DROP TRIGGER fail_late`;
      const temporary = `${directory}/00/${"0".repeat(64)}.blob.tmp.1.crashed`;
      yield* fs.makeDirectory(`${directory}/00`, { recursive: true });
      yield* fs.writeFileString(temporary, "partial");
      const withLeaks = yield* blobFileNames(directory);
      yield* sink.write({
        events: [
          {
            ...bodyEvent(thread.id, now, "orphans", { output: "second line\n".repeat(1_000) }),
            id: EventId.make("event:blob:orphans:second"),
          },
        ],
      });
      const second = (yield* blobFileNames(directory)).filter((file) => !withLeaks.includes(file));
      assert.lengthOf(second, 1);

      yield* maintenance.pruneEventStore();
      assert.deepEqual(yield* blobFileNames(directory), [first!, ...second].toSorted());
      yield* TestClock.adjust(blobGraceMs);
      yield* maintenance.pruneEventStore();
      assert.deepEqual(yield* blobFileNames(directory), second);
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect(
  "a snapshot read keeps the files it names through a replacement and the grace window",
  () =>
    withBlobDirectory((directory) => {
      const blobs = interleavedBlobStore(directory, { orphanGraceMs: blobGraceMs });
      return Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const store = yield* TurnBlobStore.TurnBlobStore;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:blob-snapshot"), now);
        const bodies = { old: `${"a".repeat(10_000)}A`, new: `${"a".repeat(10_000)}B` };
        yield* sink.write({
          events: [
            threadCreated(thread, now),
            bodyEvent(thread.id, now, "snapshot", { output: bodies.old }),
          ],
        });
        const reading = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        yield* blobs.beforeNextRead(
          Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(resume)),
        );
        const snapshot = yield* Effect.forkChild(projections.getThreadSnapshot(thread.id));
        // While the snapshot's SQLite read stays open, a write replaces the body and the grace
        // window passes before every cleanup runs.
        yield* Deferred.await(reading);
        yield* sink.write({
          events: [
            {
              ...bodyEvent(thread.id, now, "snapshot", { output: bodies.new }),
              id: EventId.make("event:blob:snapshot:new"),
            },
          ],
        });
        yield* TestClock.adjust(blobGraceMs);
        yield* store.sweep(sql);
        yield* store.collectOrphans(sql);
        yield* Deferred.succeed(resume, undefined);

        const { projection } = yield* Fiber.join(snapshot);
        const item = projection.turnItems.find((row) => row.id === "turn-item:blob:snapshot");
        assert.equal(item?.type === "command_execution" ? item.output : undefined, bodies.old);
        yield* store.sweep(sql);
        assert.equal(yield* blobFileCount(directory), 1);
        assert.equal(yield* commandOutput(thread.id, "snapshot"), bodies.new);
      }).pipe(
        Effect.provide(
          layerOn(SqlitePersistence.layerFromPath(`${directory}/statev2.sqlite`)).pipe(
            Layer.provideMerge(blobs.layer),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    }),
);

it.effect("a pinned run fork keeps no source run that rolled back before it forked", () =>
  withBlobDirectory((directory) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const source = makeThread(ThreadId.make("thread:rollback-source"), now);
      const keptRun = RunId.make(`run:${source.id}:2`);
      const fork: OrchestrationV2AppThread = {
        ...makeThread(ThreadId.make("thread:rollback-fork"), now),
        pinnedAt: now,
        forkedFrom: { type: "run", threadId: source.id, runId: keptRun },
      };
      const rolledBack = runCreated(source, now, 1);
      yield* sink.write({
        events: [{ ...threadCreated(source, now), id: EventId.make(`e:${source.id}`) }],
      });
      yield* sink.write({
        events: [
          { ...rolledBack, payload: { ...rolledBack.payload, status: "rolled_back" } },
          runBodyEvent(source, now, 1, "rolled-back-run"),
        ],
      });
      yield* sink.write({
        events: [runCreated(source, now, 2), runBodyEvent(source, now, 2, "kept-run")],
      });
      yield* sink.write({
        events: [{ ...threadCreated(fork, now), id: EventId.make(`e:${fork.id}`) }],
      });
      assert.deepEqual(yield* projections.getForkSourceRunIds(fork.id), [keptRun]);

      yield* TestClock.adjust("8 days");
      assert.equal((yield* maintenance.pruneEventStore()).expiredTurnBlobCount, 1);
      assert.include(
        yield* commandOutput(source.id, "rolled-back-run"),
        "[Output expired after 7 days",
      );
      assert.equal(yield* commandOutput(source.id, "kept-run"), "kept-run line\n".repeat(1_000));
    }).pipe(Effect.provide(layerWithBlobs(directory))),
  ),
);

it.effect("an export's size floor stops reading files once it passes the limit", () =>
  withBlobDirectory((directory) => {
    let blobReads = 0;
    const countingFs = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        readFile: (path: string) => {
          if (path.endsWith(".blob")) blobReads++;
          return fs.readFile(path);
        },
      })),
    );
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const outputs = (threadId: ThreadId, prefix: string, count: number, bytes: number) =>
        Array.from({ length: count }, (_, index) =>
          bodyEvent(threadId, now, `${prefix}-${index}`, {
            output: `${prefix}-${index}`.padEnd(bytes, "y"),
          }),
        );
      const inline = makeThread(ThreadId.make("thread:floor-inline"), now);
      const offloaded = makeThread(ThreadId.make("thread:floor-offloaded"), now);
      yield* sink.write({
        events: [
          { ...threadCreated(inline, now), id: EventId.make("e:floor-inline") },
          ...outputs(inline.id, "inline", 2, 8_000),
          ...outputs(inline.id, "inline-file", 24, 9_000),
        ],
      });
      yield* sink.write({
        events: [
          { ...threadCreated(offloaded, now), id: EventId.make("e:floor-offloaded") },
          ...outputs(offloaded.id, "offloaded", 24, 9_000),
        ],
      });

      blobReads = 0;
      assert.isAbove(yield* projections.getTranscriptByteFloor(inline.id, 10_000), 10_000);
      assert.equal(blobReads, 0, "inline output alone passes the limit");
      assert.isAbove(yield* projections.getTranscriptByteFloor(offloaded.id, 10_000), 10_000);
      assert.equal(blobReads, 2, "two whole files pass the limit");
    }).pipe(
      Effect.provide(
        layerTest.pipe(
          Layer.provide(
            TurnBlobStore.layerAt(directory, { orphanGraceMs: blobGraceMs }).pipe(
              Layer.provide(countingFs),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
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

const blankPayload = {
  "recent item event": `UPDATE orchestration_events SET payload_json = '' WHERE event_id = 'event:turn-item-compaction:command:2'`,
  "old run event": `UPDATE orchestration_events SET payload_json = '' WHERE event_id = 'event:prune:run-running'`,
  "event of a thread left to purge": `UPDATE orchestration_events SET payload_json = '' WHERE event_id = 'event:purge:thread:interrupted'`,
  "purged deleted thread": `UPDATE orchestration_v2_projection_threads SET payload_json = '' WHERE thread_id = 'thread:purged'`,
};

it.effect.each(
  Object.entries(blankPayload).flatMap(([damaged, damage]) =>
    [false, true].map((offline) => ({ damaged, damage, offline })),
  ),
)("history cleanup survives a blank $damaged (offline=$offline)", ({ damage, offline }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune");
    const purged = makeThread(ThreadId.make("thread:purged"), now);
    const interrupted = makeThread(ThreadId.make("thread:interrupted"), now);
    yield* ingest([threadCreated(makeThread(threadId, now), now)]);
    yield* ingest([itemEvent(threadId, now, itemSpecs[0], 0)]);
    yield* insertRunningRunUpdate(threadId);
    yield* ingest([itemEvent(threadId, now, itemSpecs[0], 1)]);
    yield* writeThread(purged, now);
    yield* deleteThread(purged, now);
    yield* maintenance.purgeDeletedThread(purged.id);
    yield* prune();
    yield* ingest([itemEvent(threadId, now, itemSpecs[0], 2)]);
    // Deleted, but its own purge never ran, so the pass has to remove its content.
    yield* writeThread(interrupted, now);
    yield* deleteThread(interrupted, now);

    yield* sql.unsafe(damage);
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* prune()).deletedEventCount, 0);
    assert.equal(yield* contentRowCount(interrupted.id), 0);
    assert.equal((yield* prune()).purgedRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a live fork keeps its history when the deleted fork between them is damaged", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const forkOf = (id: string, source: ThreadId): OrchestrationV2AppThread => ({
      ...makeThread(ThreadId.make(id), now),
      forkedFrom: { type: "run", threadId: source, runId: RunId.make(`run:${source}`) },
    });
    const source = makeThread(ThreadId.make("thread:source"), now);
    const middle = forkOf("thread:middle", source.id);
    yield* writeThread(source, now);
    yield* writeThread(middle, now);
    yield* writeThread(forkOf("thread:leaf", middle.id), now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_context_transfers (
        context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
        payload_json
      ) VALUES (
        'transfer:middle', ${source.id}, ${middle.id}, 'fork', 'consumed',
        ${DateTime.formatIso(now)}, '{}'
      )
    `;
    yield* deleteThread(source, now);
    yield* deleteThread(middle, now);
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = ''
      WHERE thread_id = ${middle.id}
    `;

    yield* maintenance.pruneEventStore();
    assert.isAbove(yield* contentRowCount(source.id), 0);
  }).pipe(Effect.provide(layerTest)),
);
