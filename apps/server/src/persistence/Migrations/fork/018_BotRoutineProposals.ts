import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Routines a bot proposed from a turn that may not change them; its owner approves or discards
 * each. `created_json` keeps the routine each approved item made, so a retried approval makes none
 * twice.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE bot_routine_proposal (
      proposal_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bot(bot_id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      reason TEXT,
      routines_json TEXT NOT NULL,
      created_json TEXT NOT NULL DEFAULT '[]',
      thread_id TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX bot_routine_proposal_bot_status ON bot_routine_proposal (bot_id, status)
  `;
});
