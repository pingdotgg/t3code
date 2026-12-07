import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_sender_thread_idx
    ON orchestration_v2_projection_messages(json_extract(payload_json,'$.senderThreadId'), created_at, message_id)
    WHERE json_valid(payload_json) AND json_extract(payload_json,'$.senderThreadId') IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_delegated_completion_parent_run_idx
    ON orchestration_v2_projection_messages(
      thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedCompletion.parentRunId') END,
      created_at,
      message_id
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedCompletion.parentRunId') END IS NOT NULL
  `;
});
