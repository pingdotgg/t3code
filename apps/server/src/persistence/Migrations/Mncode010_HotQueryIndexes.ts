import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Composite and partial indexes that eliminate table scans and temp B-tree sorts
 * across hot fork-owned tables (verified via EXPLAIN QUERY PLAN).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `;
  const existingTables = new Set(rows.map((row) => row.name));

  if (existingTables.has("mcp_audit")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_mcp_audit_occurred_id_idx
      ON mcp_audit (occurred_at DESC, audit_id DESC)
    `;
  }

  if (existingTables.has("orchestration_v2_stretch_budgets")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_stretch_budgets_paused_idx
      ON orchestration_v2_stretch_budgets (paused_at DESC, stretch_id ASC)
      WHERE paused_at IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_stretch_budgets_root_created_idx
      ON orchestration_v2_stretch_budgets (root_thread_id, created_at ASC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_stretch_budgets_live_delegates_idx
      ON orchestration_v2_stretch_budgets (root_thread_id DESC, created_at ASC)
      WHERE live_delegates > 0
    `;
  }

  if (existingTables.has("bots")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bots_active_updated_idx
      ON bots (updated_at DESC, id ASC)
      WHERE archived_at IS NULL
    `;
  }

  if (existingTables.has("bot_inbox_items")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_inbox_bot_created_idx
      ON bot_inbox_items (bot_id, created_at DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_inbox_created_idx
      ON bot_inbox_items (created_at DESC)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_inbox_pending_questions_idx
      ON bot_inbox_items (created_at ASC, id ASC)
      WHERE status = 'pending' AND kind = 'user_question' AND runtime_request_id IS NOT NULL
    `;
  }

  if (existingTables.has("bot_handoffs")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_handoffs_created_idx
      ON bot_handoffs (created_at DESC)
    `;
  }

  if (existingTables.has("bot_thread_links")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_bot_thread_links_bot_created_idx
      ON bot_thread_links (bot_id, created_at DESC)
    `;
  }
});
