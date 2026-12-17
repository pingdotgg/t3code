import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

// Bucket sizes must match the `>> 10` / `>> 26` trigger shifts in 161_TimelineHistoryReadIndexes.ts.
const ORDINAL_FINE_BUCKET_SIZE = 1024;
const ORDINAL_FINE_BUCKETS_PER_COARSE = 65_536;

layer("161_TimelineHistoryReadIndexes", (it) => {
  it.effect(
    "keeps ordinal buckets exact across backfill, inserts, ordinal/thread moves, and deletes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 160 });

        const upsertItem = (
          id: string,
          threadId: string,
          ordinal: number,
          status = "completed",
        ) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          ${id}, ${threadId}, NULL, ${ordinal}, 'dynamic_tool', ${status},
          '2026-12-17T00:00:00.000Z', '{}'
        )
        ON CONFLICT(turn_item_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          ordinal = excluded.ordinal,
          status = excluded.status
      `;

        const bucketCountBefore = (threadId: string, ordinal: number, itemId: string) => {
          const fine = Math.floor(ordinal / ORDINAL_FINE_BUCKET_SIZE);
          const coarse = Math.floor(fine / ORDINAL_FINE_BUCKETS_PER_COARSE);
          return sql<{ readonly count: number }>`
          SELECT
            COALESCE((
              SELECT SUM(item_count)
              FROM orchestration_v2_projection_turn_item_ordinal_buckets
              WHERE thread_id = ${threadId} AND level = 1 AND bucket < ${coarse}
            ), 0)
            + COALESCE((
              SELECT SUM(item_count)
              FROM orchestration_v2_projection_turn_item_ordinal_buckets
              WHERE thread_id = ${threadId} AND level = 2
                AND bucket >= ${coarse * ORDINAL_FINE_BUCKETS_PER_COARSE} AND bucket < ${fine}
            ), 0)
            + (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId}
                AND ordinal >= ${fine * ORDINAL_FINE_BUCKET_SIZE}
                AND (ordinal, turn_item_id) < (${ordinal}, ${itemId})
            ) AS count
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));
        };

        const assertExact = (threadId: string, probes: ReadonlyArray<readonly [number, string]>) =>
          Effect.gen(function* () {
            const [totalRow] = yield* sql<{ readonly count: number }>`
            SELECT COALESCE(SUM(item_count), 0) AS count
            FROM orchestration_v2_projection_turn_item_ordinal_buckets
            WHERE thread_id = ${threadId} AND level = 1
          `;
            const [actualTotal] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId}
          `;
            assert.strictEqual(totalRow?.count ?? 0, actualTotal?.count ?? 0);

            const [negativeRows] = yield* sql<{ readonly n: number }>`
            SELECT COUNT(*) AS n FROM orchestration_v2_projection_turn_item_ordinal_buckets
            WHERE item_count <= 0
          `;
            assert.strictEqual(negativeRows?.n ?? 0, 0);

            for (const [ordinal, itemId] of probes) {
              const [expected] = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND (ordinal, turn_item_id) < (${ordinal}, ${itemId})
            `;
              assert.strictEqual(
                yield* bucketCountBefore(threadId, ordinal, itemId),
                expected?.count ?? 0,
                `mismatch for ${threadId} (${ordinal}, ${itemId})`,
              );
            }
          });

        const boundaryOrdinals = [
          -67_108_865, -67_108_864, -1025, -1024, -1, 0, 1023, 1024, 1_000_001, 67_108_863,
          67_108_864, 3_462_000_027, 3_466_000_051,
        ];
        for (const [i, ordinal] of boundaryOrdinals.entries()) {
          yield* upsertItem(`t1-${i}`, "thread-1", ordinal);
        }
        // Tied ordinals on a single bucket boundary.
        yield* upsertItem("t1-tie-a", "thread-1", 1024);
        yield* upsertItem("t1-tie-z", "thread-1", 1024);
        yield* upsertItem("t2-0", "thread-2", 2_000_001);

        yield* runMigrations();

        const probes: ReadonlyArray<readonly [number, string]> = [
          ...boundaryOrdinals.map((ordinal) => [ordinal, ""] as const),
          [1024, "t1-tie-a"],
          [1024, "t1-tie-b"],
          [1024, "t1-tie-z"],
          [3_466_000_052, ""],
        ];
        yield* assertExact("thread-1", probes);
        yield* assertExact("thread-2", [
          [2_000_001, ""],
          [2_000_002, ""],
        ]);

        // Status-only update does not corrupt counts; ordinal/thread moves keep buckets exact.
        yield* upsertItem("t1-0", "thread-1", -67_108_865, "running");
        yield* upsertItem("t1-5", "thread-1", 3_462_000_028);
        yield* upsertItem("t1-6", "thread-2", 67_108_864);
        yield* assertExact("thread-1", probes);
        yield* assertExact("thread-2", [
          [2_000_001, ""],
          [67_108_864, ""],
          [67_108_865, ""],
        ]);

        // Deleting rows clears empty buckets completely.
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = 'thread-1'`;
        yield* assertExact("thread-1", probes);
        const remainingT1 = yield* sql`
        SELECT * FROM orchestration_v2_projection_turn_item_ordinal_buckets
        WHERE thread_id = 'thread-1'
      `;
        assert.lengthOf(remainingT1, 0);
        yield* assertExact("thread-2", [
          [2_000_001, ""],
          [67_108_864, ""],
          [67_108_865, ""],
        ]);
      }),
  );
});
