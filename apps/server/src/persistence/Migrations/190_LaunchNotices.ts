import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Callers still owed a `notifyOnCompletion` message, so a restart keeps waiting for the launch.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE launch_notices (
      notice_key TEXT PRIMARY KEY,
      caller_thread_id TEXT NOT NULL,
      environment_id TEXT,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      link TEXT,
      expires_at TEXT NOT NULL
    )
  `;
});
