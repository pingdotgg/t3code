import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const indexName = "idx_orchestration_events_payload_thread_sequence";
const expectedMigration = [[123, "OrchestrationEventPayloadThreadIndex"] as const];
const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

const insertEvent = Effect.fnUntraced(function* (
  eventId: string,
  streamId: string,
  payload: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      actor_kind, payload_json, metadata_json
    ) VALUES (
      ${eventId}, 'thread', ${streamId}, 1, 'run.updated', '2026-12-01T00:00:00.000Z',
      'server', ${payload}, '{}'
    )
  `;
});

const page = Effect.fnUntraced(function* (cursor: number) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly sequence: number; readonly event_id: string }>`
    SELECT sequence, event_id
    FROM orchestration_events
    WHERE sequence > ${cursor}
      AND json_extract(payload_json, '$.threadId') = 'target'
      AND event_type = 'run.updated'
    ORDER BY sequence ASC LIMIT 1
  `;
});

describe("123_OrchestrationEventPayloadThreadIndex", () => {
  it.effect("indexes the original payload predicate on an upgraded store", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* insertEvent("legacy", "mismatched-stream", '{"threadId":"target"}');
      yield* insertEvent("other", "other", '{"threadId":"other"}');
      const before = yield* page(0);
      assert.equal(before[0]?.event_id, "legacy");

      assert.deepEqual(yield* runMigrations(), expectedMigration);
      assert.deepEqual(yield* page(0), before);
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT sequence, event_id
        FROM orchestration_events
        WHERE sequence > 0 AND json_extract(payload_json, '$.threadId') = 'target'
        ORDER BY sequence ASC LIMIT 1
      `;
      assert.isTrue(plan.some(({ detail }) => detail.includes(indexName)));
      assert.isFalse(plan.some(({ detail }) => detail.includes("TEMP B-TREE")));

      yield* insertEvent("appended", "new-stream", '{"threadId":"target"}');
      assert.equal((yield* page(before[0]!.sequence))[0]?.event_id, "appended");
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("rolls back the index and migration ledger if old JSON cannot be indexed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* insertEvent("bad", "bad-stream", "{malformed");

      assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepEqual(yield* sql`SELECT name FROM sqlite_schema WHERE name = ${indexName}`, []);
      assert.deepEqual(
        yield* sql`SELECT migration_id FROM effect_sql_migrations WHERE migration_id = 123`,
        [],
      );
      assert.deepEqual(
        yield* sql`SELECT payload_json FROM orchestration_events WHERE event_id = 'bad'`,
        [{ payload_json: "{malformed" }],
      );
    }).pipe(Effect.provide(sqlite)),
  );
});
