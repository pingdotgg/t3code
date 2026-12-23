import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The threads in linked environments that are watched for a run started in them after their
  // delegated task ended. `seen_run_id` is the last run there known here, so only later runs
  // become follow-ups; NULL takes the latest run at the next look. Startup reads the active
  // rows through the partial index and never the task history.
  yield* sql`
    CREATE TABLE IF NOT EXISTS remote_task_watches (
      parent_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      seen_run_id TEXT,
      ended_at INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (parent_thread_id, environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS remote_task_watches_active_idx
    ON remote_task_watches(parent_thread_id)
    WHERE active = 1
  `;
});
