import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep the predicate aligned with latestUserMessage(true) in ProjectionStore.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_authored_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.createdBy') = 'user'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
  `;
});
