import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const indexName = "idx_orchestration_events_payload_thread_sequence";
const invalidIndexName = "idx_orchestration_events_invalid_payload_sequence";
const expectedMigration = [126, "OrchestrationEventPayloadThreadIndex"] as const;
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
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.threadId') = 'target'
      AND event_type = 'run.updated'
    ORDER BY sequence ASC LIMIT 1
  `;
});

describe("126_OrchestrationEventPayloadThreadIndex", () => {
  it.effect("indexes the original payload predicate on an upgraded store", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 125 });
      yield* insertEvent("legacy", "mismatched-stream", '{"threadId":"target"}');
      yield* insertEvent("other", "other", '{"threadId":"other"}');
      const before = yield* page(0);
      assert.equal(before[0]?.event_id, "legacy");

      assert.deepEqual(yield* runMigrations(), [expectedMigration]);
      assert.deepEqual(yield* page(0), before);
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT sequence, event_id
        FROM orchestration_events
        WHERE sequence > 0 AND json_valid(payload_json)
          AND json_extract(payload_json, '$.threadId') = 'target'
        ORDER BY sequence ASC LIMIT 1
      `;
      assert.isTrue(plan.some(({ detail }) => detail.includes(indexName)));
      assert.isFalse(plan.some(({ detail }) => detail.includes("TEMP B-TREE")));

      yield* insertEvent("appended", "new-stream", '{"threadId":"target"}');
      assert.equal((yield* page(before[0]!.sequence))[0]?.event_id, "appended");
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("upgrades a malformed store and keeps excluded events discoverable", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* insertEvent("valid", "different-stream", '{"threadId":"target"}');
      yield* insertEvent("bad", "bad-stream", "{malformed");
      const [first] = yield* page(0);
      assert.isDefined(first);
      assert.equal(first.event_id, "valid");

      assert.deepEqual(yield* runMigrations(), [
        [123, "WorkflowRunTagIndex"],
        [124, "PullRequestThreadIndex"],
        [125, "WorkflowRunReferenceLookup"],
        expectedMigration,
      ]);
      const coverage = (cursor: number) => sql<{ readonly invalid: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_events
          WHERE sequence > ${cursor} AND NOT json_valid(payload_json)
        ) AS invalid
      `;
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT EXISTS(
          SELECT 1 FROM orchestration_events WHERE sequence > 0 AND NOT json_valid(payload_json)
        )
      `;
      assert.isTrue(plan.some(({ detail }) => detail.includes(invalidIndexName)));
      assert.deepEqual(yield* coverage(0), [{ invalid: 1 }]);
      const [bad] = yield* sql<{ readonly sequence: number; readonly payload_json: string }>`
        SELECT sequence, payload_json FROM orchestration_events WHERE event_id = 'bad'
      `;
      assert.isDefined(bad);
      assert.equal(bad.payload_json, "{malformed");
      assert.deepEqual(yield* coverage(bad.sequence), [{ invalid: 0 }]);
      assert.deepEqual(yield* page(0), [first]);
      assert.deepEqual(yield* page(first.sequence), []);

      // If native maintenance repairs a payload, both indexes reflect it.
      yield* sql`
        UPDATE orchestration_events SET payload_json = '{"threadId":"target"}'
        WHERE event_id = 'bad'
      `;
      assert.deepEqual(yield* coverage(0), [{ invalid: 0 }]);
      assert.equal((yield* page(first.sequence))[0]?.event_id, "bad");
      yield* insertEvent("later-bad", "other-stream", "{malformed-again");
      assert.deepEqual(yield* coverage(bad.sequence), [{ invalid: 1 }]);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("excludes NULL payloads rather than counting them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // SQLite returns NULL from json_valid(NULL), so NOT json_valid(NULL) is
      // NULL, not TRUE. A NULL payload is neither admitted nor counted.
      const [semantics] = yield* sql<{
        readonly valid: number | null;
        readonly inverted: number | null;
      }>`SELECT json_valid(NULL) AS valid, NOT json_valid(NULL) AS inverted`;
      assert.isNull(semantics!.valid);
      assert.isNull(semantics!.inverted);

      yield* sql`CREATE TEMP TABLE nullable_payloads(payload_json TEXT)`;
      yield* sql`INSERT INTO nullable_payloads VALUES (NULL), ('{malformed'), ('{"threadId":"target"}')`;
      yield* sql`
        CREATE INDEX temp_invalid_payloads ON nullable_payloads(payload_json)
        WHERE NOT json_valid(payload_json)
      `;
      const excluded = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM nullable_payloads WHERE NOT json_valid(payload_json) ORDER BY rowid
      `;
      assert.deepEqual(
        excluded.map(({ rowid }) => rowid),
        [2],
      );
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT rowid FROM nullable_payloads
        WHERE NOT json_valid(payload_json)
      `;
      assert.isTrue(plan.some(({ detail }) => detail.includes("temp_invalid_payloads")));
    }).pipe(Effect.provide(sqlite)),
  );
});
