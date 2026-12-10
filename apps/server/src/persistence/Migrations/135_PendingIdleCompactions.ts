import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Pending idle-compaction deadlines persisted so a server restart restores waiting timers.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pending_idle_compactions (
      thread_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      compact_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_completed_compaction_idx
      ON orchestration_v2_projection_turn_items(thread_id, ordinal DESC, turn_item_id DESC)
      WHERE type = 'compaction' AND status = 'completed'
  `;
});
