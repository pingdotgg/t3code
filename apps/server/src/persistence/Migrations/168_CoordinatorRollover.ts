import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_rolling_summaries (
      thread_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      open_items_json TEXT NOT NULL DEFAULT '[]',
      key_decisions_json TEXT NOT NULL DEFAULT '[]',
      user_preferences_json TEXT NOT NULL DEFAULT '[]',
      last_summarized_run_ordinal INTEGER NOT NULL DEFAULT 0,
      pending_manual_rollover INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'deterministic',
      summary_model_json TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordinator_rolling_summaries_project
    ON coordinator_rolling_summaries (project_id, updated_at DESC)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_rollover_seeds (
      message_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      seed_text TEXT NOT NULL,
      reason TEXT NOT NULL,
      before_token_count INTEGER,
      after_token_count INTEGER,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordinator_rollover_seeds_thread
    ON coordinator_rollover_seeds (thread_id, created_at DESC)
  `;
});
