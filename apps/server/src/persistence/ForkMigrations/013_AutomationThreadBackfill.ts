import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Threads started before thread.create carried `scheduledTaskId` take it from their first user
// message, which a task's fire names. Forks copy that message, so they are left out; a ledger
// repair can rerun this, and marked threads are skipped.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.scheduledTaskId', (
      SELECT json_extract(m.payload_json, '$.scheduledTaskId')
      FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = orchestration_v2_projection_threads.thread_id AND m.role = 'user'
      ORDER BY m.created_at, m.message_id
      LIMIT 1
    ))
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(payload_json, '$.forkedFrom') IS NULL
      AND (
        SELECT json_extract(m.payload_json, '$.scheduledTaskId')
        FROM orchestration_v2_projection_messages m
        WHERE m.thread_id = orchestration_v2_projection_threads.thread_id AND m.role = 'user'
        ORDER BY m.created_at, m.message_id
        LIMIT 1
      ) IS NOT NULL
  `;
});
