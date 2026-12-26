import { CommandId, EventId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const layerEventStore = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const occurredAt = "2026-09-03T00:00:00.000Z";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function eventRow(
  ordinal: number,
  aggregateKind: "project" | "thread",
  version: number,
  streamId = `${aggregateKind}:${ordinal}`,
  commandId: string | null = null,
) {
  return {
    event_id: `event:${ordinal}`,
    aggregate_kind: aggregateKind,
    stream_id: streamId,
    stream_version: ordinal,
    event_type: aggregateKind === "project" ? "project.created" : "provider-session.detached",
    occurred_at: occurredAt,
    command_id: commandId,
    causation_event_id: null,
    correlation_id: null,
    actor_kind: "server",
    payload_json: encodeJson(
      aggregateKind === "project"
        ? {
            projectId: streamId,
            title: "Sequence fixture",
            workspaceRoot: "/tmp/sequence-fixture",
            defaultModelSelection: null,
            scripts: [],
            createdAt: occurredAt,
            updatedAt: occurredAt,
          }
        : { providerSessionId: `session:${ordinal}`, detachedAt: occurredAt },
    ),
    metadata_json: "{}",
    application_event_version: version,
  };
}

const seedEvents = Effect.fn("test.seedSequenceEvents")(function* (
  rows: Arr.NonEmptyReadonlyArray<ReturnType<typeof eventRow>>,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly sequence: number;
    readonly aggregate_kind: string;
    readonly application_event_version: number;
    readonly stream_id: string;
    readonly command_id: string | null;
  }>`
    INSERT INTO orchestration_events ${sql.insert(rows)}
    RETURNING sequence, aggregate_kind, application_event_version, stream_id, command_id
  `;
});

it.effect("keeps application and scoped agent high-water marks separate from legacy history", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const target = ThreadId.make("target");
    assert.equal(yield* store.latestApplicationSequence, 0);
    assert.equal(yield* store.latestAgentSequence(), 0);
    assert.equal(yield* store.latestAgentSequence(target), 0);

    yield* seedEvents([eventRow(1, "thread", 1, "legacy-only")]);
    assert.equal(yield* store.latestApplicationSequence, 0);
    assert.equal(yield* store.latestAgentSequence(ThreadId.make("legacy-only")), 0);

    const [legacyProject, targetEvent, otherEvent] = yield* seedEvents([
      eventRow(2, "project", 1),
      eventRow(3, "thread", 2, target),
      eventRow(4, "thread", 2, "other"),
    ]);
    assert.ok(legacyProject);
    assert.ok(targetEvent);
    assert.ok(otherEvent);
    assert.equal(yield* store.latestApplicationSequence, otherEvent.sequence);
    assert.equal(yield* store.latestAgentSequence(), otherEvent.sequence);
    assert.equal(yield* store.latestAgentSequence(target), targetEvent.sequence);

    const [projectEvent] = yield* seedEvents([
      eventRow(5, "project", 2),
      eventRow(6, "thread", 1, target),
      eventRow(7, "thread", 3, target),
    ]);
    assert.ok(projectEvent);
    assert.equal(yield* store.latestApplicationSequence, projectEvent.sequence);
    assert.equal(yield* store.latestAgentSequence(), otherEvent.sequence);
    assert.equal(yield* store.latestAgentSequence(target), targetEvent.sequence);
    assert.equal(yield* store.latestAgentSequence(ThreadId.make("missing")), 0);

    yield* sql`DELETE FROM orchestration_events WHERE sequence > ${legacyProject.sequence}`;
    assert.equal(yield* store.latestApplicationSequence, legacyProject.sequence);
    assert.equal(yield* store.latestAgentSequence(), 0);
    assert.equal(yield* store.latestAgentSequence(target), 0);
  }).pipe(Effect.provide(Layer.fresh(layerEventStore))),
);

it.effect(
  "preserves mixed application paging, scoped replay, and the catch-up to live boundary",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const rows = yield* seedEvents(
        Arr.makeBy(1_560, (index) => {
          const kind = index % 3 === 1 ? "project" : "thread";
          return eventRow(
            index,
            kind,
            index % 3 === 0 ? 1 : 2,
            kind === "project" ? `project:${index}` : index % 2 === 0 ? "target" : "other",
            index % 5 === 0 ? "selected-command" : "other-command",
          );
        }),
      );
      const afterSequence = rows[25]!.sequence;
      const throughSequence = rows[1_525]!.sequence;
      const retained = rows.filter(
        (row) => row.aggregate_kind === "project" || row.application_event_version === 2,
      );
      const replay = yield* store
        .readApplicationEvents({ afterSequence, throughSequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        replay.map((event) => event.sequence),
        retained
          .filter((row) => row.sequence > afterSequence && row.sequence <= throughSequence)
          .map((row) => row.sequence),
      );

      const scoped = yield* store
        .readAgentEvents({
          afterSequence,
          throughSequence,
          threadId: ThreadId.make("target"),
          commandId: CommandId.make("selected-command"),
          limit: 17,
        })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        scoped.map((event) => event.sequence),
        retained
          .filter(
            (row) =>
              row.sequence > afterSequence &&
              row.sequence <= throughSequence &&
              row.aggregate_kind === "thread" &&
              row.stream_id === "target" &&
              row.command_id === "selected-command",
          )
          .slice(0, 17)
          .map((row) => row.sequence),
      );

      const catchUp = retained.filter((row) => row.sequence > afterSequence);
      const highWater = catchUp.at(-1)!.sequence;
      let liveSequence = 0;
      const streamed = yield* store.streamApplicationEvents({ afterSequence }).pipe(
        Stream.tap((event) =>
          event.sequence !== highWater
            ? Effect.void
            : Effect.gen(function* () {
                const [stored] = yield* store.appendAgentEvents({
                  events: [
                    {
                      id: EventId.make("live-after-catch-up"),
                      type: "provider-session.detached",
                      threadId: ThreadId.make("target"),
                      occurredAt: DateTime.makeUnsafe(occurredAt),
                      payload: {
                        providerSessionId: ProviderSessionId.make("live-session"),
                        detachedAt: DateTime.makeUnsafe(occurredAt),
                      },
                    },
                  ],
                });
                assert.ok(stored);
                liveSequence = stored.sequence;
                yield* store.publishCommitted([stored]);
              }),
        ),
        Stream.take(catchUp.length + 1),
        Stream.runCollect,
      );
      assert.deepEqual(
        streamed.map((event) => event.sequence),
        [...catchUp.map((row) => row.sequence), liveSequence],
      );
      assert.isAbove(liveSequence, highWater);
    }).pipe(Effect.provide(Layer.fresh(layerEventStore))),
);

it.effect("holds a cursor across a restart, but not one a restored backup never reached", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const start = Effect.map(
      Layer.build(Layer.fresh(OrchestrationEventStore.layer)),
      Context.get(OrchestrationEventStore.OrchestrationEventStore),
    );
    const append = (ordinal: number) =>
      Effect.map(seedEvents([eventRow(ordinal, "thread", 2)]), (rows) => rows[0]!.sequence);

    const backedUp = yield* start;
    const kept = yield* append(1);
    const live = yield* start;
    const lost = yield* append(2);
    const liveCursor = { sequence: lost, eventLogId: live.eventLogId };
    assert.isTrue((yield* start).holdsCursor(liveCursor));

    // The backup was taken before the live run started; the restored server passes its cursor.
    yield* sql`DELETE FROM orchestration_events WHERE sequence > ${kept}`;
    yield* sql`
      DELETE FROM orchestration_v2_projection_metadata
      WHERE projection_name LIKE 'event-log-run:%'
        AND projection_name <> ${`event-log-run:${backedUp.eventLogId}`}
    `;
    const restored = yield* start;
    yield* append(3);
    yield* append(4);
    assert.isFalse(restored.holdsCursor(liveCursor));
    assert.isTrue(restored.holdsCursor({ sequence: kept, eventLogId: backedUp.eventLogId }));
    // A backup copied while its run was still going holds only the start of that run.
    assert.isFalse(restored.holdsCursor({ sequence: lost, eventLogId: backedUp.eventLogId }));
    assert.isTrue(restored.holdsCursor({ sequence: lost, eventLogId: undefined }));
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(SqlitePersistence.layerMemory))),
);

it.effect("uses high-water and legacy V1 partial indexes without sqlite_stat1", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;

    yield* seedEvents([
      eventRow(1, "thread", 1, "legacy:1"),
      eventRow(2, "project", 1, "project:1"),
      eventRow(3, "thread", 2, "thread:1"),
      eventRow(4, "project", 1, "project:2"),
    ]);

    const indexes = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND tbl_name = 'orchestration_events'
    `;
    const indexNames = new Set(indexes.map((row) => row.name));
    assert.isFalse(indexNames.has("idx_orchestration_events_application_sequence"));
    assert.isTrue(indexNames.has("idx_orchestration_events_application_high_water"));
    assert.isTrue(indexNames.has("idx_orchestration_events_legacy_v1_sequence"));

    // Verify query plans without ANALYZE statistics (startup clears sqlite_stat1).
    const planDetails = (rows: ReadonlyArray<{ readonly detail: string }>) =>
      rows.map((row) => row.detail).join("\n");

    const maxV2Plan = planDetails(
      yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
        WHERE (
            aggregate_kind = 'project'
            OR (application_event_version = 2 AND aggregate_kind = 'thread')
          )
          AND application_event_version = 2
          AND aggregate_kind = 'thread'
      `,
    );
    assert.include(
      maxV2Plan,
      "SEARCH orchestration_events USING INDEX idx_orchestration_events_application_high_water",
    );

    const rangeV2Plan = planDetails(
      yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
        WHERE sequence > 0
          AND sequence <= 100
          AND (
            aggregate_kind = 'project'
            OR (application_event_version = 2 AND aggregate_kind = 'thread')
          )
          AND application_event_version = 2
          AND aggregate_kind = 'thread'
        ORDER BY sequence ASC
        LIMIT 10
      `,
    );
    assert.include(
      rangeV2Plan,
      "SEARCH orchestration_events USING INDEX idx_orchestration_events_application_high_water",
    );

    const legacyV1Plan = planDetails(
      yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_legacy_v1_sequence
        WHERE application_event_version = 1
          AND sequence > 0
          AND sequence <= 100
        ORDER BY sequence ASC
        LIMIT 50
      `,
    );
    assert.include(
      legacyV1Plan,
      "SEARCH orchestration_events USING COVERING INDEX idx_orchestration_events_legacy_v1_sequence",
    );

    const offlineLegacyDeletePlan = planDetails(
      yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        DELETE FROM orchestration_events
          INDEXED BY idx_orchestration_events_legacy_v1_sequence
        WHERE application_event_version = 1
          AND sequence <= 100
          AND aggregate_kind = 'thread'
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
            WHERE legacy_import.thread_id = orchestration_events.stream_id
              AND legacy_import.transcript_imported_at IS NOT NULL
          )
      `,
    );
    assert.include(
      offlineLegacyDeletePlan,
      "SEARCH orchestration_events USING INDEX idx_orchestration_events_legacy_v1_sequence",
    );

    // Trailing project event must not mask the latest V2 agent sequence.
    assert.equal(yield* store.latestAgentSequence(), 3);
    assert.equal(yield* store.latestApplicationSequence, 4);
  }).pipe(Effect.provide(Layer.fresh(layerEventStore))),
);
