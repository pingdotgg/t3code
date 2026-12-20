import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves ProjectionStore.getWatchdogCandidateThreadIds without scanning every thread payload.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_watchdog_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.watchdog') END = 'object'
  `;
});
