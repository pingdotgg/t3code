import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep the expressions and predicate identical to ProjectionStore.getLimitRecoveryWakeAt so
  // the index serves the wake times without reading thread payloads, while json_valid keeps
  // malformed payloads writable.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_wake_idx
    ON orchestration_v2_projection_threads(
      json_extract(payload_json, '$.limitRecovery.resetAt'),
      json_extract(payload_json, '$.snoozedUntil')
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.limitRecovery.autoResume') = 1
        ELSE 0 END
  `;
});
