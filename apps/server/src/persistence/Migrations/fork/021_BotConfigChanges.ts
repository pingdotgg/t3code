import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What each change a bot made to The Hub replaced, so its owner can undo it. Values are stored as
// clients see them: secrets only as set or unset.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_config_change (
      change_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      at TEXT NOT NULL,
      thread_id TEXT,
      asker TEXT,
      area TEXT NOT NULL,
      summary TEXT NOT NULL,
      reason TEXT,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      undo_json TEXT,
      undone_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_config_change_bot_idx ON bot_config_change (bot_id, at)
  `;
});
