import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The shell index and the awareness catch-up list threads with a blocked goal. Without this they
// would read a provider thread's payload for every thread on each connect.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_blocked_goal_idx
    ON orchestration_v2_projection_provider_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.goal.status') = 'blocked'
      ELSE 0 END
  `;
});
