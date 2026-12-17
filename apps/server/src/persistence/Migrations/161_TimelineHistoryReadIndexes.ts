import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Two-level ordinal bucket counts (`>> 10` fine, `>> 26` coarse, matching `ProjectionStore.ts`)
 * and covering run-attempt / node indexes for bounded history pagination reads.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id TEXT NOT NULL,
      level INTEGER NOT NULL,
      bucket INTEGER NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, level, bucket)
    ) WITHOUT ROWID
  `;

  // Backfill fine buckets in one covering-index pass over turn_items, then roll up coarse buckets.
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id, level, bucket, item_count
    )
    SELECT thread_id, 2, ordinal >> 10, COUNT(*)
    FROM orchestration_v2_projection_turn_items
    GROUP BY thread_id, ordinal >> 10
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id, level, bucket, item_count
    )
    SELECT thread_id, 1, bucket >> 16, SUM(item_count)
    FROM orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE level = 2
    GROUP BY thread_id, bucket >> 16
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
        thread_id, level, bucket, item_count
      )
      VALUES
        (new.thread_id, 1, new.ordinal >> 26, 1),
        (new.thread_id, 2, new.ordinal >> 10, 1)
      ON CONFLICT (thread_id, level, bucket) DO UPDATE SET item_count = item_count + 1;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_update
    AFTER UPDATE OF thread_id, ordinal ON orchestration_v2_projection_turn_items
    WHEN old.thread_id IS NOT new.thread_id OR old.ordinal IS NOT new.ordinal
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26 AND item_count <= 0;
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10 AND item_count <= 0;
      INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
        thread_id, level, bucket, item_count
      )
      VALUES
        (new.thread_id, 1, new.ordinal >> 26, 1),
        (new.thread_id, 2, new.ordinal >> 10, 1)
      ON CONFLICT (thread_id, level, bucket) DO UPDATE SET item_count = item_count + 1;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26 AND item_count <= 0;
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10 AND item_count <= 0;
    END
  `;

  // Covers latest-attempt resolution per (run_id, root_node_id) without touching attempt payloads.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_root_latest_idx
    ON orchestration_v2_projection_run_attempts(
      run_id, root_node_id, attempt_ordinal DESC, attempt_id, status
    )
  `;

  // Extends the (thread_id, run_id) index under the same name so window node-root lookups cluster
  // by run while existing INDEXED BY hints keep resolving.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_nodes_thread_run_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_nodes_thread_run_idx
    ON orchestration_v2_projection_nodes(thread_id, run_id, node_id, root_node_id)
  `;
});
