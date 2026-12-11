import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** One row per calling thread and watched run; see `mcp/ThreadCompletionWatches.ts`. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_completion_watches (
      caller_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      caller_run_id TEXT NOT NULL,
      caller_sequence INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      notice_json TEXT,
      delivery_command_id TEXT,
      delivered_at TEXT,
      PRIMARY KEY (caller_thread_id, environment_id, thread_id, run_id)
    )
  `;
  // Delivered rows stay as markers for command replay, so pending reads skip them.
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_completion_watches_pending_idx
    ON thread_completion_watches (caller_thread_id) WHERE delivered_at IS NULL
  `;
});
