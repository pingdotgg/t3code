import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const statements = [
  `CREATE TABLE IF NOT EXISTS bot_state (
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_by TEXT NOT NULL CHECK (updated_by IN ('bot', 'user', 'system')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, key)
  )`,
  `CREATE INDEX IF NOT EXISTS bot_state_bot_updated_idx
    ON bot_state (bot_id, updated_at)`,
] as const;

/** Creates the bot cockpit state table. Safe to run at every service construction and after restarts. */
export const ensureBotCockpitSchema = Effect.fn("BotCockpit.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
