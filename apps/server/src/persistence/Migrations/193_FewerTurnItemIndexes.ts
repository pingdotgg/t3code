import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Reuse 139's covering indexes with their existing predicate. Rebuilding them as full
  // indexes would read every tool payload during an upgrade. 073 covers all active rows.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_thread_ordinal_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_run_ordinal_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_thread_run_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_active_run_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_recovery_idx`;

  // Items may arrive before their run. Seek by run even when it has no items yet.
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_thread_item_counts_run_insert`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_thread_item_counts_run_delete`;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_run_insert
    AFTER INSERT ON orchestration_v2_projection_runs
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
      SELECT thread_id, COUNT(*)
      FROM orchestration_v2_projection_turn_items
      WHERE inline_work_output >= 0 AND run_id = new.run_id
      GROUP BY thread_id
      ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_run_delete
    AFTER DELETE ON orchestration_v2_projection_runs
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET item_count = item_count - (
        SELECT COUNT(*)
        FROM orchestration_v2_projection_turn_items item
        WHERE item.inline_work_output >= 0 AND item.run_id = old.run_id
          AND item.thread_id = orchestration_v2_projection_thread_item_counts.thread_id
      )
      WHERE thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE inline_work_output >= 0 AND run_id = old.run_id
      );
      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE item_count <= 0 AND thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE inline_work_output >= 0 AND run_id = old.run_id
      );
    END
  `;
});
