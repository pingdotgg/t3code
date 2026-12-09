import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // ProjectionStore.listActiveShellIndex finds shared threads through this index instead of
  // parsing every thread's payload. Keep the expression identical to that query's.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_guest_share_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.guestShare') = 'object'
      ELSE 0 END
  `;
});
