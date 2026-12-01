import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** SQLite's answer when the column is already there, however deep the error wraps it. */
const isDuplicateColumn = (error: unknown) => {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (current instanceof Error && current.message.includes("duplicate column")) return true;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
};

// Like thread folders and side tasks, the board lives outside the numbered migrations so this
// fork never claims an upstream migration id. Upstream builds ignore the tables.
export const ensureBoardSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS board_cards (
      card_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      column_key TEXT NOT NULL,
      project_id TEXT,
      due_date TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      sort_order REAL,
      side_task_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      archived_at TEXT
    )
  `;
  // The thread is the key: a thread sits on at most one card.
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_card_threads (
      thread_id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      attached_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_board_card_threads_card
    ON board_card_threads (card_id)
  `;
  // Where a card's work was done before its thread moved on to another card.
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_card_past_threads (
      card_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      left_at TEXT NOT NULL,
      PRIMARY KEY (card_id, thread_id)
    )
  `;
  // Requirements and tasks. SQLite has no ADD COLUMN IF NOT EXISTS, so add what is missing.
  const columns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(board_cards)`).map((column) => column.name),
  );
  // Services that share these tables check them at the same start; the one that loses the race
  // to add a column finds it there, which is what it wanted. True when this call added it.
  const addColumn = (name: string, definition: string) =>
    columns.has(name)
      ? Effect.succeed(false)
      : sql.unsafe(`ALTER TABLE board_cards ADD COLUMN ${name} ${definition}`).pipe(
          Effect.as(true),
          Effect.catchTags({
            SqlError: (error) =>
              isDuplicateColumn(error) ? Effect.succeed(false) : Effect.fail(error),
          }),
        );
  yield* addColumn("parent_card_id", "TEXT");
  yield* addColumn("executor", "TEXT NOT NULL DEFAULT 'agent'");
  yield* addColumn("acceptance", "TEXT NOT NULL DEFAULT ''");
  yield* addColumn("summary_headline", "TEXT");
  yield* addColumn("auto_advance", "INTEGER NOT NULL DEFAULT 0");
  yield* addColumn("task_workspace", "TEXT NOT NULL DEFAULT 'worktree'");
  yield* addColumn("doc_path", "TEXT");
  yield* addColumn("draft", "INTEGER NOT NULL DEFAULT 0");
  yield* addColumn("start_date", "TEXT");
  yield* addColumn("module_id", "TEXT");
  yield* addColumn("origin_card_id", "TEXT");
  yield* addColumn("added_by", "TEXT");
  yield* addColumn("steps", "TEXT");
  yield* addColumn("home_thread_id", "TEXT");
  yield* addColumn("part_of_card_id", "TEXT");
  if (yield* addColumn("started_at", "TEXT")) {
    // Cards already under way began no later than their last change.
    yield* sql`
      UPDATE board_cards SET started_at = COALESCE(completed_at, updated_at)
      WHERE column_key <> 'todo'
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_board_cards_parent
    ON board_cards (parent_card_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_card_deps (
      card_id TEXT NOT NULL,
      blocked_by_card_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (card_id, blocked_by_card_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_board_card_deps_blocker
    ON board_card_deps (blocked_by_card_id)
  `;
  // Append only: finishing a card again adds a row, and the newest one counts.
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_card_summaries (
      summary_id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      author TEXT NOT NULL,
      thread_id TEXT,
      headline TEXT NOT NULL,
      did TEXT NOT NULL,
      decisions TEXT NOT NULL DEFAULT '[]',
      rejected TEXT NOT NULL DEFAULT '',
      open_items TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  const summaryColumns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(board_card_summaries)`).map(
      (column) => column.name,
    ),
  );
  for (const [name, definition] of [
    ["outputs", "TEXT NOT NULL DEFAULT '[]'"],
    ["facts", "TEXT"],
  ] as const) {
    if (summaryColumns.has(name)) continue;
    yield* sql.unsafe(`ALTER TABLE board_card_summaries ADD COLUMN ${name} ${definition}`).pipe(
      Effect.catchTags({
        SqlError: (error) => (isDuplicateColumn(error) ? Effect.void : Effect.fail(error)),
      }),
    );
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_board_card_summaries_card
    ON board_card_summaries (card_id, created_at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_modules (
      module_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT,
      template TEXT NOT NULL DEFAULT 'general',
      sort_order REAL,
      created_at TEXT NOT NULL,
      archived_at TEXT
    )
  `;
  // One brief per day; items is JSON, input_hash says what it was written from.
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_briefs (
      day TEXT PRIMARY KEY,
      items TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      input_hash TEXT NOT NULL,
      generated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS board_prefs (
      pref_key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;
});
