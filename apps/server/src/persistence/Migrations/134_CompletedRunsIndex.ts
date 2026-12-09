import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Idle compaction re-arms its timers at startup from the runs that completed in the last hour.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_completed_at_idx
    ON orchestration_v2_projection_runs(completed_at)
    WHERE status = 'completed'
  `;
});
