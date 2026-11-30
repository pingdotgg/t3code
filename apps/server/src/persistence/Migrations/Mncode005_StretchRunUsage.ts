import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Durable per-stretch run ledger for stretch budget accounting.
 * A terminal run event that is redelivered after a restart must not count twice,
 * so the claim lives in SQLite instead of a bounded in-memory set.
 * Lives in `mncode_migrations` so upstream `effect_sql_migrations` ids never collide.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_stretch_run_usage (
      stretch_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (stretch_id, run_id)
    )
  `;
  // Retention pruning scans by recorded_at.
  yield* sql`
    CREATE INDEX IF NOT EXISTS mncode_stretch_run_usage_recorded_idx
    ON orchestration_v2_stretch_run_usage (recorded_at)
  `;
});
