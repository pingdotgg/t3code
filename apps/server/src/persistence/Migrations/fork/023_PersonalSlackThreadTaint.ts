import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Threads that have read personal Slack content, so neither they nor forks of them can later be
// shared with a guest or over Team Relay.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS personal_slack_thread_taint (
      thread_id TEXT PRIMARY KEY,
      marked_at TEXT NOT NULL
    )
  `;
});
