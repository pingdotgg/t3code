import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The thread the last run dispatched to. `thread_id` stays null for
  // new_thread tasks by design, but the inbox needs to know which thread a
  // failure happened in — otherwise it shows the task and the thread twice.
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_thread_id TEXT`;
  yield* sql`
    UPDATE scheduled_tasks
    SET last_run_thread_id = thread_id
    WHERE thread_id IS NOT NULL
  `;
});
