import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Every run change checks whether a provider CLI is in use. Without this index, that check scans
// every subagent ever started.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_active_native_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native'
      AND status IN ('pending', 'running', 'waiting')
      AND run_id IS NOT NULL
  `;
});
