import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Keep the predicate in sync with captainMessagesQuery so searches skip ordinary threads.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_captain_search_idx
    ON orchestration_v2_projection_threads(project_id, thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
    AND CASE WHEN json_valid(payload_json) THEN
      json_type(payload_json, '$.captain') = 'object'
      OR json_type(payload_json, '$.captainEndedAt') = 'text'
    END
  `;
});
