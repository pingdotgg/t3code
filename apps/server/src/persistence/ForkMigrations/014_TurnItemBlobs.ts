import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_turn_items')
  `;
  if (!columns.some((column) => column.name === "blob_refs_json")) {
    yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN blob_refs_json TEXT`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_turn_item_blobs (
      turn_item_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      field_name TEXT NOT NULL,
      blob_key TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (turn_item_id, field_name)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_turn_item_blobs_thread_idx
      ON orchestration_v2_turn_item_blobs(thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_turn_item_blobs_blob_key_idx
      ON orchestration_v2_turn_item_blobs(blob_key)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_turn_item_blobs_updated_at_idx
      ON orchestration_v2_turn_item_blobs(updated_at)
  `;
});
