import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Creates the Jira agent tables. Like `LinearAgentSchema.ts` it runs after the numbered migrations
 * and never takes an id in their ladder, so an upstream migration cannot collide with it. Every
 * statement is idempotent. An account is keyed by its issue tracker account id, with "" standing
 * for the tracker's first account (which has no id).
 */
export const ensureJiraAgentSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_accounts (
      account_key TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      jira_user_id TEXT,
      jira_user_name TEXT,
      jira_user_key TEXT,
      site TEXT NOT NULL,
      site_url TEXT,
      bot_only INTEGER NOT NULL,
      status TEXT NOT NULL,
      webhook_mode TEXT NOT NULL DEFAULT 'none',
      hook_token TEXT,
      webhook_secret TEXT,
      webhook_id TEXT,
      webhook_registered INTEGER NOT NULL DEFAULT 0,
      last_public_url TEXT,
      last_delivery_at INTEGER,
      last_polled_at INTEGER,
      added_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_routes (
      account_key TEXT NOT NULL,
      project_key TEXT NOT NULL,
      project_name TEXT NOT NULL,
      project_id TEXT,
      default_pipeline_id TEXT,
      runtime_mode TEXT,
      enabled INTEGER NOT NULL,
      allowed_people_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (account_key, project_key)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_sessions (
      session_id TEXT PRIMARY KEY,
      account_key TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      thread_id TEXT,
      pipeline_run_id TEXT,
      state TEXT NOT NULL,
      started_by TEXT NOT NULL,
      trigger_person_id TEXT,
      trigger_person_name TEXT,
      pending_json TEXT,
      outbox_seq INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT,
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_sessions_issue
    ON jira_agent_sessions(account_key, issue_key, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_sessions_thread
    ON jira_agent_sessions(thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_sessions_run
    ON jira_agent_sessions(pipeline_run_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_sessions_updated
    ON jira_agent_sessions(updated_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_sessions_state
    ON jira_agent_sessions(state, updated_at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_cursors (
      account_key TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      last_history_id TEXT,
      last_comment_id TEXT,
      last_comment_created TEXT,
      seeded_at INTEGER NOT NULL,
      issue_updated TEXT,
      PRIMARY KEY (account_key, issue_key)
    )
  `;
  // Only the issue key of a delivery is kept; the issue itself is always read from Jira.
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_deliveries (
      delivery_id TEXT PRIMARY KEY,
      account_key TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      processed_at INTEGER
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_deliveries_pending
    ON jira_agent_deliveries(processed_at, received_at)
  `;
  // `next_attempt_at`: when a pending row is due; when a sent or failed row was finished.
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_outbox (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      marker_id TEXT NOT NULL,
      mirror_key TEXT,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      jira_comment_id TEXT,
      PRIMARY KEY (session_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_jira_agent_outbox_pending
    ON jira_agent_outbox(status, session_id, seq)
  `;
  // The mirror cursor: each plan, question, answer or settle already turned into a comment.
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_mirrored (
      session_id TEXT NOT NULL,
      mirror_key TEXT NOT NULL,
      jira_comment_id TEXT,
      last_edited_at INTEGER,
      last_body_hash TEXT,
      PRIMARY KEY (session_id, mirror_key)
    )
  `;
  // A comment whose id is stored here is the agent's own and never a trigger, whoever its author.
  yield* sql`
    CREATE TABLE IF NOT EXISTS jira_agent_own_comments (
      account_key TEXT NOT NULL,
      comment_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      PRIMARY KEY (account_key, comment_id)
    )
  `;
});
