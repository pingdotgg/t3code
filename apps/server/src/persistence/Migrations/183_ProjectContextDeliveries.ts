import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_context_deliveries (
      delivery_key TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      delivered_through_iso TEXT NOT NULL,
      instructions_fingerprint TEXT NOT NULL,
      memories_fingerprint TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_project_context_deliveries_project
    ON project_context_deliveries (project_id, updated_at DESC)
  `;
});
