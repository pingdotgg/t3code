import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_native_session_bindings_provider_thread_idx
    ON orchestration_v2_native_session_bindings(provider_thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_provider_thread_idx
    ON orchestration_v2_projection_run_attempts(provider_thread_id)
  `;
});
