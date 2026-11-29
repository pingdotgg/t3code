import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Bot-platform tables are deliberately separate from upstream T3 Code's migration ledger.
 * They are created idempotently by the feature that owns them and never store OAuth secrets.
 */
export const ensureBotMcpSchema = Effect.fn("BotMcp.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_mcp_connections (
      id TEXT PRIMARY KEY,
      service_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      server_url TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('needs_sign_in', 'connected', 'sign_in_expired', 'unreachable')),
      tools_json TEXT NOT NULL,
      auth_metadata_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_connected_at TEXT,
      last_error TEXT
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_mcp_bot_switches (
      bot_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (bot_id, connection_id)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_sign_in_cards (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      bot_id TEXT,
      thread_id TEXT,
      service_name TEXT NOT NULL,
      provider_domain TEXT,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'connected', 'cancelled', 'expired', 'failed')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      completed_at TEXT,
      error TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_mcp_bot_switches_connection_idx
    ON bot_mcp_bot_switches (connection_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_sign_in_cards_connection_state_idx
    ON bot_sign_in_cards (connection_id, state)
  `;
});
