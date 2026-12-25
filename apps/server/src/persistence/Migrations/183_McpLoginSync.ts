import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // What this environment holds of each shared MCP login. The sealed grant itself is in the
  // server secret store.
  yield* sql`
    CREATE TABLE IF NOT EXISTS mcp_login_sync_grants (
      server_key TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      updated_by_environment_id TEXT NOT NULL,
      share_login INTEGER NOT NULL DEFAULT 1
    )
  `;

  // Which sign-in each login came from, and the version a sign-out here refuses it up to.
  yield* sql`
    CREATE TABLE IF NOT EXISTS mcp_login_sync_logins (
      server_key TEXT PRIMARY KEY,
      signed_out INTEGER NOT NULL,
      floor_version INTEGER NOT NULL,
      sign_in_id TEXT,
      sign_in_version INTEGER,
      signed_in_at INTEGER,
      -- Names and revisions of its secrets, never their values.
      secrets TEXT NOT NULL DEFAULT '{}'
    )
  `;

  // The wrap public key each linked environment gave over its link.
  yield* sql`
    CREATE TABLE IF NOT EXISTS mcp_login_sync_peers (
      environment_id TEXT PRIMARY KEY,
      wrap_public_key TEXT NOT NULL
    )
  `;

  // The sync key this environment trusts, by digest. The key itself is in the secret store.
  yield* sql`
    CREATE TABLE IF NOT EXISTS mcp_login_sync_key (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      key_id TEXT NOT NULL,
      first_used_at INTEGER
    )
  `;
});
