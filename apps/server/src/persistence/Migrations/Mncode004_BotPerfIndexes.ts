import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Partial and composite indexes for hot BotStore.listBotLiveStats queries.
 * Lives in `mncode_migrations` so upstream `effect_sql_migrations` ids never collide.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `;
  const existingTables = new Set(rows.map((row) => row.name));

  if (existingTables.has("bot_inbox_items")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_inbox_pending_idx
      ON bot_inbox_items (bot_id, kind)
      WHERE status = 'pending'
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_inbox_latest_run_idx
      ON bot_inbox_items (bot_id, created_at DESC, updated_at DESC, kind, status)
      WHERE kind IN ('run_completed', 'run_failed')
    `;
  }

  if (existingTables.has("bot_handoffs")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_handoffs_working_idx
      ON bot_handoffs (to_bot_id)
      WHERE status = 'working'
    `;
  }

  if (existingTables.has("bot_thread_links")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_thread_links_bot_idx
      ON bot_thread_links (bot_id)
    `;
  }
});
