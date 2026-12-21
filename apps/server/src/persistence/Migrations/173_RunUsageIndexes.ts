import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_overlap_idx
    ON orchestration_v2_projection_runs(provider_instance_id, COALESCE(completed_at, 'infinity'))
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_native_overlap_idx
    ON orchestration_v2_projection_subagents(provider_instance_id, COALESCE(completed_at, 'infinity'))
    WHERE origin = 'provider_native' AND child_thread_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_usage_pending_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE status IN ('completed','failed','cancelled','interrupted')
      AND json_valid(payload_json)
      AND json_type(payload_json, '$.usageLimitsAtStart') IS NOT NULL
      AND json_type(payload_json, '$.usage') IS NULL
  `;
});
