import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep this predicate identical to ProjectionStore's pending-settlement recovery query.
  // json_valid keeps a malformed thread payload writable, as the other payload indexes do.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pending_settlement_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_type(payload_json, '$.pendingSettlement') = 'object'
        ELSE 0 END
  `;
});
