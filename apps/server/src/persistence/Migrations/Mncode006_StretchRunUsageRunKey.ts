import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Rebuild the run receipts table around `run_id`.
 * `Mncode005` created it with a composite `(stretch_id, run_id)` key; a run must be claimed once
 * for its lifetime, so databases that already applied the old shape are migrated in place.
 * Lives in `mncode_migrations` so upstream `effect_sql_migrations` ids never collide.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string; readonly pk: number }>`
    SELECT name, pk FROM pragma_table_info('orchestration_v2_stretch_run_usage')
  `;
  if (columns.length === 0) return;
  const runIdIsPrimaryKey = columns.some((column) => column.name === "run_id" && column.pk === 1);
  if (runIdIsPrimaryKey) return;

  yield* sql`DROP TABLE IF EXISTS orchestration_v2_stretch_run_usage_v2`;
  yield* sql`
    CREATE TABLE orchestration_v2_stretch_run_usage_v2 (
      run_id TEXT PRIMARY KEY,
      stretch_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_stretch_run_usage_v2 (run_id, stretch_id, recorded_at)
    SELECT run_id, stretch_id, recorded_at
    FROM orchestration_v2_stretch_run_usage
    ORDER BY recorded_at ASC
  `;
  yield* sql`DROP TABLE orchestration_v2_stretch_run_usage`;
  yield* sql`ALTER TABLE orchestration_v2_stretch_run_usage_v2 RENAME TO orchestration_v2_stretch_run_usage`;
});
