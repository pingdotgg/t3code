import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Persists Thread Continuity contracts, workspace leases, diagnostic episodes,
 * and deduplicated decisions. Lives in `mncode_migrations` so upstream ids stay
 * collision-free. Indexes use `idx_continuity_*` rather than `mncode_*`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_continuity_contracts (
      contract_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL,
      objective TEXT NOT NULL,
      exit_criteria TEXT NOT NULL,
      next_step TEXT NOT NULL,
      allowed_action TEXT NOT NULL,
      allowed_paths_json TEXT NOT NULL,
      require_isolated_worktree INTEGER NOT NULL DEFAULT 1,
      base_head_sha TEXT,
      base_status_digest TEXT,
      max_auto_resumes INTEGER NOT NULL DEFAULT 1,
      max_extra_minutes INTEGER NOT NULL DEFAULT 10,
      max_cost_usd REAL,
      attempts_used INTEGER NOT NULL DEFAULT 0,
      revocation_generation INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_continuity_contracts_status
    ON thread_continuity_contracts(status, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_continuity_workspace_leases (
      canonical_root TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      contract_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      admitted_run_id TEXT,
      acquired_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      released_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_continuity_leases_active
    ON thread_continuity_workspace_leases(thread_id, expires_at)
    WHERE released_at IS NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_continuity_episodes (
      episode_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      root_thread_id TEXT NOT NULL,
      contract_id TEXT,
      contract_revision INTEGER,
      first_observed_run_id TEXT,
      primary_cause TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      next_action_kind TEXT,
      mechanical_interventions INTEGER NOT NULL DEFAULT 0,
      stalled_seconds INTEGER NOT NULL DEFAULT 0,
      opened_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution_kind TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_continuity_episodes_thread_open
    ON thread_continuity_episodes(thread_id, resolved_at, opened_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_continuity_episodes_opened
    ON thread_continuity_episodes(opened_at DESC, primary_cause)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_continuity_decisions (
      decision_id TEXT PRIMARY KEY NOT NULL,
      episode_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      contract_id TEXT,
      contract_revision INTEGER,
      observed_run_id TEXT,
      causal_key TEXT NOT NULL UNIQUE,
      policy_version TEXT NOT NULL,
      mode TEXT NOT NULL,
      destination TEXT NOT NULL,
      primary_cause TEXT NOT NULL,
      primary_reason TEXT NOT NULL,
      secondary_reasons_json TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      outcome TEXT NOT NULL,
      admitted_run_id TEXT,
      attempt_number INTEGER,
      explanation TEXT NOT NULL,
      feedback_verdict TEXT,
      feedback_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_continuity_decisions_thread_created
    ON thread_continuity_decisions(thread_id, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_continuity_decisions_created
    ON thread_continuity_decisions(created_at DESC)
  `;
});
