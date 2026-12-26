import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Covers ProjectionStore.selectShellForkRuns, so a fork's shell opens no run row of its source.
// The condition always holds, but limits the index to reads that name an ordinal. SQLite would
// otherwise prefer it for lookups by status too, and walk every run of the thread.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_ordinal_range_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal, run_id, status, completed_at)
    WHERE ordinal IS NOT NULL
  `;
});
