import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { resumingMessageCondition } from "../../orchestration-v2/resumingMessage.ts";

// Every settlement check reads when a person or an agent last wrote to the thread. Without this
// index, a thread only a scheduled task drives parses each prompt the task ever sent.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_resuming_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user' AND ${resumingMessageCondition("payload_json")}
  `);
});
