import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const statements = [
  `CREATE TABLE IF NOT EXISTS bot_usage_events (
    id TEXT PRIMARY KEY,
    occurred_at TEXT NOT NULL,
    surface TEXT NOT NULL CHECK (surface IN ('web', 'desktop', 'mobile', 'server', 'mcp')),
    category TEXT NOT NULL CHECK (category IN ('bot', 'turn', 'memory', 'mcp', 'decision', 'autonomy', 'cockpit', 'loop', 'worker', 'ui')),
    event_type TEXT NOT NULL,
    bot_id TEXT,
    session_id TEXT,
    thread_id TEXT,
    duration_ms INTEGER,
    outcome TEXT CHECK (outcome IN ('ok', 'error', 'approval_required', 'skipped', 'cancelled')),
    payload_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bot_usage_events_occurred_idx
    ON bot_usage_events (occurred_at DESC)`,
  `CREATE INDEX IF NOT EXISTS bot_usage_events_bot_occurred_idx
    ON bot_usage_events (bot_id, occurred_at DESC)`,
  `CREATE INDEX IF NOT EXISTS bot_usage_events_category_type_occurred_idx
    ON bot_usage_events (category, event_type, occurred_at DESC)`,
] as const;

/** Creates the bot usage event table. Safe to run at every service construction and after restarts. */
export const ensureBotUsageLogSchema = Effect.fn("BotUsageLog.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
