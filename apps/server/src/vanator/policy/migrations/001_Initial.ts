import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS desktop_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      provider_instance_id TEXT,
      tool TEXT NOT NULL,
      mode TEXT,
      risk_class TEXT NOT NULL,
      args_digest TEXT NOT NULL,
      target_process TEXT,
      decision TEXT NOT NULL,
      floor_rule TEXT,
      approver TEXT NOT NULL,
      outcome TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      row_hash TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS desktop_actions_thread_id_idx
      ON desktop_actions (thread_id, id)
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS desktop_actions_no_update
      BEFORE UPDATE ON desktop_actions
    BEGIN
      SELECT RAISE(ABORT, 'desktop_actions is append-only');
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS desktop_actions_no_delete
      BEFORE DELETE ON desktop_actions
    BEGIN
      SELECT RAISE(ABORT, 'desktop_actions is append-only');
    END
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS desktop_policy (
      scope TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      allowlist TEXT NOT NULL DEFAULT '[]',
      sensitive_apps TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS consents (
      thread_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      revoked_at TEXT,
      PRIMARY KEY (thread_id, scope)
    )
  `;
});
