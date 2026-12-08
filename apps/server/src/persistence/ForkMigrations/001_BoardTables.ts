import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_boards (
      board_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_columns (
      column_id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES board_boards(board_id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      instruction TEXT,
      session_mode TEXT NOT NULL,
      tracker_state TEXT,
      model_selection_json TEXT,
      runtime_mode TEXT,
      interaction_mode TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_cards (
      card_id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES board_boards(board_id) ON DELETE CASCADE,
      column_id TEXT NOT NULL REFERENCES board_columns(column_id),
      position INTEGER NOT NULL,
      tracker TEXT NOT NULL,
      host TEXT NOT NULL,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      display_key TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      last_error TEXT,
      pending_move_id TEXT,
      pending_from_column_id TEXT,
      pending_from_position INTEGER,
      pending_effects_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (board_id, tracker, host, scope, key)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_card_sessions (
      card_id TEXT NOT NULL REFERENCES board_cards(card_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      column_id TEXT NOT NULL,
      launched_at TEXT NOT NULL,
      PRIMARY KEY (card_id, thread_id)
    )
  `;
});
