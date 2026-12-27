import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Pending `notifyOnCompletion` watches for launched threads, so a restart still wakes callers.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pending_launch_notices (
      notice_key TEXT PRIMARY KEY,
      caller_thread_id TEXT NOT NULL,
      launched_thread_id TEXT NOT NULL,
      launched_project_id TEXT NOT NULL,
      launched_run_id TEXT NOT NULL,
      environment_id TEXT,
      link TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
});
