import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A queued delegate can target an instance absent from the recent run window. Keep 175's
// prefix and all statuses for the command floor, then order each instance's runs like 084.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_runs_thread_instance_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_thread_instance_idx
    ON orchestration_v2_projection_runs(
      thread_id, provider_instance_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
    )
  `;
});
