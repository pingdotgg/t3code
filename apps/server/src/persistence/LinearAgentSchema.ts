import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Creates the Linear agent tables. Like `PipelineSchema.ts` it runs after the numbered
 * migrations and never takes an id in their ladder, so an upstream migration cannot collide with
 * it. Every statement is idempotent. Secrets are not stored here; see `ServerSecretStore`.
 */
export const ensureLinearAgentSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_installs (
      organization_id TEXT PRIMARY KEY,
      organization_name TEXT NOT NULL,
      url_key TEXT,
      app_user_id TEXT NOT NULL,
      app_user_name TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      status TEXT NOT NULL,
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_team_routes (
      organization_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      team_key TEXT NOT NULL,
      team_name TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      project_id TEXT,
      default_pipeline_id TEXT,
      runtime_mode TEXT,
      allowed_user_ids_json TEXT,
      access_removed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (organization_id, team_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_sessions (
      session_id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      issue_identifier TEXT NOT NULL,
      issue_url TEXT NOT NULL,
      team_id TEXT,
      kind TEXT NOT NULL,
      thread_id TEXT,
      pipeline_run_id TEXT,
      state TEXT NOT NULL,
      origin TEXT NOT NULL,
      pending_elicitation_json TEXT,
      pr_urls_json TEXT NOT NULL DEFAULT '[]',
      outbox_seq INTEGER NOT NULL DEFAULT 0,
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      test_json TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_linear_agent_sessions_thread
    ON linear_agent_sessions(thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_linear_agent_sessions_run
    ON linear_agent_sessions(pipeline_run_id)
  `;
  // The client list (newest first) and the active-session sweep.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_linear_agent_sessions_updated
    ON linear_agent_sessions(updated_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_linear_agent_sessions_state
    ON linear_agent_sessions(state, updated_at)
  `;
  // The mirror cursor: each thread item, request, plan or settle already turned into an activity.
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_mirrored (
      session_id TEXT NOT NULL,
      mirror_key TEXT NOT NULL,
      PRIMARY KEY (session_id, mirror_key)
    )
  `;
  // `next_attempt_at`: when a pending row is due; when a done or dropped row was finished.
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_outbox (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      ephemeral INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      activity_id TEXT,
      PRIMARY KEY (session_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_linear_agent_outbox_pending
    ON linear_agent_outbox(status, session_id, seq)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_linear_agent_outbox_due
    ON linear_agent_outbox(status, next_attempt_at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_deliveries (
      delivery_id TEXT PRIMARY KEY,
      received_at INTEGER NOT NULL,
      payload_json TEXT,
      processed INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_oauth_states (
      state TEXT PRIMARY KEY,
      verifier TEXT NOT NULL,
      callback TEXT NOT NULL,
      return_to TEXT,
      expires_at INTEGER NOT NULL
    )
  `;

  // Added after the table shipped: SQLite has no ADD COLUMN IF NOT EXISTS.
  const routeColumns = yield* sql<{
    readonly name: string;
  }>`PRAGMA table_info(linear_agent_team_routes)`;
  if (!routeColumns.some((column) => column.name === "mirror_linked_threads")) {
    yield* sql`ALTER TABLE linear_agent_team_routes ADD COLUMN mirror_linked_threads INTEGER NOT NULL DEFAULT 1`;
  }

  // The linked environment a chat runs on; NULL is this machine.
  const sessionColumns = yield* sql<{
    readonly name: string;
  }>`PRAGMA table_info(linear_agent_sessions)`;
  if (!sessionColumns.some((column) => column.name === "environment_id")) {
    yield* sql`ALTER TABLE linear_agent_sessions ADD COLUMN environment_id TEXT`;
  }

  // One row per issue while J4 creates a session there for a thread: the `created` webhook of that
  // session adopts the thread instead of launching work.
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_attach_intents (
      organization_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      issue_identifier TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, issue_id)
    )
  `;
  // Which links already got a session, or were declined (no session), so the automatic attach
  // decides each link once whatever replays the event.
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_attached_links (
      thread_id TEXT NOT NULL,
      issue_identifier TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      session_id TEXT,
      PRIMARY KEY (thread_id, issue_identifier, linked_at)
    )
  `;
  // The Linear project an issue belongs to, not a J4 project.
  yield* sql`
    CREATE TABLE IF NOT EXISTS linear_agent_project_defaults (
      organization_id TEXT NOT NULL,
      linear_project_id TEXT NOT NULL,
      linear_project_name TEXT NOT NULL,
      default_pipeline_id TEXT NOT NULL,
      PRIMARY KEY (organization_id, linear_project_id)
    )
  `;
});
