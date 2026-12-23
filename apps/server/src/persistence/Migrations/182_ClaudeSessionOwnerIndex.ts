import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Cage sessions can be shared across provider instances. An unreadable open
// record must also block archival, so give it a searchable empty key.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_claude_session_owner_idx
    ON orchestration_v2_projection_provider_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') ELSE '' END,
      thread_id
    )
    WHERE driver = 'claudeAgent'
  `;
});
