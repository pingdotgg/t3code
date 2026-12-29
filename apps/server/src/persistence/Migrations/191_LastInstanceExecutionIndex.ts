import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Use the same execution order as the thread window, scoped to one provider instance.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_last_instance_execution_idx
    ON orchestration_v2_projection_runs(
      thread_id, provider_instance_id,
      (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
    )
    WHERE status <> 'queued'
      AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
  `;
});
