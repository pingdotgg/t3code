import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Settle scripts queued but whose command has not reached a shell yet, so a restart still runs them.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pending_settle_scripts (
      thread_id TEXT PRIMARY KEY,
      settled_at TEXT NOT NULL
    )
  `;
});
