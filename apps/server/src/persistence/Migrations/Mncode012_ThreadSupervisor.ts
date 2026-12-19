import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Thread supervisor ledger: current state per thread plus an append-only decision log. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_supervisor_state (
      thread_id TEXT PRIMARY KEY NOT NULL,
      classification TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      latest_run_id TEXT,
      human_marker TEXT,
      nudged_run_id TEXT,
      nudges_since_human INTEGER NOT NULL DEFAULT 0,
      alert_fingerprint TEXT,
      alert_open INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_supervisor_state_alert_idx
    ON thread_supervisor_state (updated_at DESC, thread_id ASC)
    WHERE alert_open = 1
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_supervisor_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      classification TEXT NOT NULL,
      action TEXT NOT NULL,
      applied INTEGER NOT NULL,
      reason TEXT NOT NULL,
      latest_run_id TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_supervisor_events_created_idx
    ON thread_supervisor_events (created_at)
  `;
});
