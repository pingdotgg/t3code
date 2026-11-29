import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Additive Agent Control Plane tables (Pillars 2, 4, 5).
 * Never mutates core orchestration projection tables so upstream merges stay cheap.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Pillar 2 — Atomic cross-thread stretch budgets + CAS Continue token
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_stretch_budgets (
      stretch_id TEXT PRIMARY KEY,
      root_thread_id TEXT NOT NULL,
      initiator TEXT NOT NULL,
      live_delegates INTEGER NOT NULL DEFAULT 0,
      total_delegates INTEGER NOT NULL DEFAULT 0,
      runs_count INTEGER NOT NULL DEFAULT 0,
      uncached_tokens_used INTEGER NOT NULL DEFAULT 0,
      reserved_uncached_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_micro_usd INTEGER NOT NULL DEFAULT 0,
      paused_at TEXT,
      pause_reason TEXT,
      pause_token TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_stretch_budgets_root_updated
    ON orchestration_v2_stretch_budgets(root_thread_id, updated_at DESC)
  `;

  // Pillar 4 — Audit-before-act MCP ledger
  yield* sql`
    CREATE TABLE IF NOT EXISTS mcp_audit (
      audit_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      thread_id TEXT,
      agent_profile_id TEXT,
      initiator TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      external_server INTEGER NOT NULL DEFAULT 0,
      decision TEXT NOT NULL,
      matched_rule_id TEXT,
      outcome TEXT NOT NULL,
      redacted_args_preview TEXT NOT NULL,
      reason TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_mcp_audit_occurred ON mcp_audit(occurred_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_mcp_audit_attempt ON mcp_audit(attempt_id)`;

  // Pillar 4 — Asynchronous durable exactly-once MCP approvals
  yield* sql`
    CREATE TABLE IF NOT EXISTS mcp_approvals (
      approval_id TEXT PRIMARY KEY,
      thread_id TEXT,
      agent_profile_id TEXT,
      initiator TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      action_hash TEXT NOT NULL,
      canonical_params_json TEXT NOT NULL,
      redacted_args_preview TEXT NOT NULL,
      why TEXT NOT NULL,
      counter_argument TEXT NOT NULL,
      matched_rule_id TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT,
      executed_at TEXT,
      decision_note TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_mcp_approvals_status_created ON mcp_approvals(status, created_at DESC)`;

  // Pillar 5 — File-first provenance-gated memory with FTS5 index & 1-click Undo
  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_memory_entries (
      entry_id TEXT PRIMARY KEY,
      agent_profile_id TEXT,
      project_id TEXT,
      kind TEXT NOT NULL,
      trust TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      source_thread_id TEXT,
      source_run_id TEXT,
      created_at TEXT NOT NULL,
      retracted_at TEXT,
      superseded_by TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_agent_memory_scope
    ON agent_memory_entries(agent_profile_id, project_id, created_at DESC)
    WHERE retracted_at IS NULL
  `;
  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS agent_memory_fts USING fts5(
      entry_id UNINDEXED,
      title,
      body
    )
  `;
});
