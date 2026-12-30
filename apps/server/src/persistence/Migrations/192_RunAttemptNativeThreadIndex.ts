import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Lists the native sessions of all run attempts without reading a payload. Keep both expressions
 * aligned with readT3Sessions in UsageService. A malformed payload stays in the index with a NULL
 * id, because that read must fail on it.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_native_thread_idx
    ON orchestration_v2_projection_run_attempts(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadId') END,
      provider_thread_id
    )
    WHERE CASE
      WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadId') IS NOT NULL
      ELSE 1
    END
  `;
});
