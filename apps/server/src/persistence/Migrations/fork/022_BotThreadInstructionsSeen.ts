import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The version of its bot's standing instructions each bot thread last saw, so a live thread is told
// once when its owner changes them. Holds a digest of the text, never the text.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_thread_instructions_seen (
      thread_id TEXT PRIMARY KEY,
      revision TEXT NOT NULL,
      seen_at TEXT NOT NULL
    )
  `;
});
