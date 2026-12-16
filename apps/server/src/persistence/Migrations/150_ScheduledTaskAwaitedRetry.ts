import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN awaited_retry INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX scheduled_task_awaited_retries ON scheduled_tasks(thread_id, task_id)
    WHERE awaited_retry = 1 AND enabled = 1 AND next_run_at IS NOT NULL`;
  yield* sql`CREATE INDEX thread_awaited_retries ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.awaitedRetries[0]') END IS NOT NULL`;
});
