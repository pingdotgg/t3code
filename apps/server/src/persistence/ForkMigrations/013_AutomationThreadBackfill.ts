import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Threads started before thread.create carried `scheduledTaskId` take it from their first user
// message, which a task's fire names. Forks copy that message, so they are left out; a ledger
// repair can rerun this, and marked threads are skipped. Malformed payloads are skipped, not fatal.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const firstMessageTask = sql.literal(`(
    SELECT CASE WHEN json_valid(m.payload_json)
      THEN json_extract(m.payload_json, '$.scheduledTaskId') END
    FROM orchestration_v2_projection_messages m
    WHERE m.thread_id = orchestration_v2_projection_threads.thread_id AND m.role = 'user'
    ORDER BY m.created_at, m.message_id
    LIMIT 1
  )`);
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.scheduledTaskId', ${firstMessageTask})
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.scheduledTaskId') IS NULL
          AND json_extract(payload_json, '$.forkedFrom') IS NULL
        ELSE 0 END
      AND ${firstMessageTask} IS NOT NULL
  `;
});
