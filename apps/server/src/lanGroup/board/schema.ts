import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The group board lives in the shared SQLite outside the numbered migrations, like the personal
// board. Lists and objects are JSON columns; a group's tasks keep their insertion order.
export const ensureLanGroupBoardSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_tasks (
      task_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      requirement TEXT,
      draft_id TEXT,
      title TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      acceptance_criteria TEXT NOT NULL DEFAULT '[]',
      kind TEXT NOT NULL,
      assignee TEXT NOT NULL,
      waits_on TEXT NOT NULL DEFAULT '[]',
      reviews TEXT NOT NULL DEFAULT '[]',
      column_key TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      round_no INTEGER NOT NULL DEFAULT 0,
      return_reason TEXT,
      progress TEXT,
      source_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lan_group_tasks_group
    ON lan_group_tasks (group_id, created_at)
  `;
  // Round 2: files and hand-off chains, the assignee's model pick, why the round started and who
  // asked for it (the reviewer who sent it back, the person who retried it), and removal.
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(lan_group_tasks)`).map(
      (column) => column.name,
    ),
  );
  for (const [name, definition] of [
    ["attachments", "TEXT NOT NULL DEFAULT '[]'"],
    ["origin", "TEXT"],
    ["ai_model", "TEXT"],
    ["round_kind", "TEXT NOT NULL DEFAULT 'first'"],
    ["round_requested_by", "TEXT"],
    ["archived_at", "TEXT"],
    ["handed_on_by", "TEXT"],
  ] as const) {
    if (!columns.has(name)) {
      yield* sql.unsafe(`ALTER TABLE lan_group_tasks ADD COLUMN ${name} ${definition}`);
    }
  }
  // Before round kinds, every later round was a review sending the work back.
  if (!columns.has("round_kind")) {
    yield* sql`UPDATE lan_group_tasks SET round_kind = 'returned' WHERE round_no > 0`;
  }
  // Failed rounds used to stay in progress; they wait in to-do for a retry now.
  yield* sql`
    UPDATE lan_group_tasks SET column_key = 'todo'
    WHERE column_key = 'doing' AND progress IS NOT NULL
      AND json_extract(progress, '$.stage') = 'failed'
      AND json_extract(progress, '$.round') = round_no
  `;
  // One task per tool call of an AI handing out work, so a retried call makes no second task.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_delegations (
      group_id TEXT NOT NULL,
      parent_job_id TEXT NOT NULL,
      call_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      PRIMARY KEY (group_id, parent_job_id, call_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_drafts (
      draft_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      title TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      source_message_id TEXT,
      tasks TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lan_group_drafts_group
    ON lan_group_drafts (group_id, created_at)
  `;
});
