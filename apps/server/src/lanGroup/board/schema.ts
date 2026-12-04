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
