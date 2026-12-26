import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX idx_webhook_pending_task_due
    ON scheduled_task_webhook_pending(task_id, due_at)
  `;
});
