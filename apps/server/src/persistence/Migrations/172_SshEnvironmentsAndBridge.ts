import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS ssh_environments (
      id TEXT PRIMARY KEY,
      alias TEXT NOT NULL,
      hostname TEXT NOT NULL,
      username TEXT,
      port INTEGER,
      environment_id TEXT,
      label TEXT NOT NULL,
      machine TEXT,
      bridge_enabled INTEGER NOT NULL DEFAULT 0,
      password_secret_name TEXT,
      host_session_secret_name TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_reached_at TEXT,
      last_error TEXT
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ssh_environments_target
    ON ssh_environments (hostname, COALESCE(username, ''), COALESCE(port, 22))
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_ssh_environments_environment_id
    ON ssh_environments (environment_id)
    WHERE environment_id IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS ssh_bridge_tokens (
      id TEXT PRIMARY KEY,
      ssh_environment_id TEXT NOT NULL REFERENCES ssh_environments(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      route_class TEXT NOT NULL DEFAULT 'peer-link',
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_ssh_bridge_tokens_env
    ON ssh_bridge_tokens (ssh_environment_id)
  `;

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(peer_environment_links)
  `;
  if (!columns.some((column) => column.name === "bridge_secret_name")) {
    yield* sql`ALTER TABLE peer_environment_links ADD COLUMN bridge_secret_name TEXT`;
  }
});
