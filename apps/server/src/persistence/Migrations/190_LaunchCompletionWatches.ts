import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_launch_completion_watches (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      caller_thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      link TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, run_id)
    )
  `;
});
