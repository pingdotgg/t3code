import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keep this predicate identical to ProjectionStore's usage-limit recovery filter.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_subagent_limit_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE status = 'completed'
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.subagentLimitResetAt') END IS NOT NULL
  `;
});
