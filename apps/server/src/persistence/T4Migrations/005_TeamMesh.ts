import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Reusable public join links. Raw secret tokens are never stored; only their SHA-256 digests.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_team_join_links (
      id TEXT PRIMARY KEY,
      company_project_id TEXT NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      default_role TEXT NOT NULL,
      approval_mode TEXT NOT NULL,
      default_machine_ids_json TEXT NOT NULL,
      default_access_level TEXT NOT NULL,
      default_quota_json TEXT NOT NULL,
      max_uses INTEGER,
      use_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_team_join_links_company
      ON t4_team_join_links (company_project_id, created_at DESC)
  `;

  // Pending or resolved requests from approval-gated join links.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_team_join_requests (
      id TEXT PRIMARY KEY,
      link_id TEXT NOT NULL REFERENCES t4_team_join_links(id),
      company_project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT,
      requested_role TEXT NOT NULL,
      claim_secret_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      member_id TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      resolved_by TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_team_join_requests_company
      ON t4_team_join_requests (company_project_id, status, created_at DESC)
  `;

  // Per-machine access level and resource quotas per member, role, or everyone.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_machine_access_grants (
      company_project_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      access_level TEXT NOT NULL,
      quota_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (company_project_id, environment_id, subject)
    )
  `;

  // One-time tokens for onboarding a teammate's machine into the Hub mesh.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_machine_onboard_tokens (
      id TEXT PRIMARY KEY,
      company_project_id TEXT NOT NULL,
      label TEXT,
      owner_member_id TEXT,
      share_with_team INTEGER NOT NULL DEFAULT 0,
      default_access_level TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    )
  `;

  // Registered outbound reverse-tunnel machines (NAT'd laptops/GPU boxes connecting to this Hub).
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_machine_tunnels (
      environment_id TEXT PRIMARY KEY,
      company_project_id TEXT NOT NULL,
      label TEXT NOT NULL,
      owner_member_id TEXT,
      tunnel_token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_connected_at TEXT
    )
  `;

  // Multiplayer thread sharing mode and named collaborators.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_thread_sharing (
      thread_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      collaborators_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  // Human-only side notes inside a thread that do not wake the agent.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_thread_notes (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      author_member_id TEXT,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      mentions_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_thread_notes_thread
      ON t4_thread_notes (thread_id, created_at ASC)
  `;

  // Direct "Send thread to @teammate" handoffs and mentions.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_thread_inbox (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      thread_title TEXT NOT NULL,
      from_member_id TEXT,
      from_name TEXT NOT NULL,
      to_member_id TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_thread_inbox_recipient
      ON t4_thread_inbox (to_member_id, resolved_at, created_at DESC)
  `;

  // Member Bring-Your-Own-Subscription (BYOS) provider accounts (secrets stay in ServerSecretStore).
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_member_provider_accounts (
      id TEXT PRIMARY KEY,
      member_id TEXT,
      driver TEXT NOT NULL,
      display_name TEXT NOT NULL,
      auth_kind TEXT NOT NULL,
      env_var_name TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
