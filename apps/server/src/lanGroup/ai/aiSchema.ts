import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const isDuplicateColumn = (error: unknown) => {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (current instanceof Error && current.message.includes("duplicate column")) return true;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
};

// Like the board, outside the numbered migrations so this fork never claims an upstream id.
export const ensureLanGroupAiSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Host: each round of each AI task is offered once.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_job_offers (
      job_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      ai TEXT NOT NULL,
      job TEXT NOT NULL,
      stage TEXT NOT NULL,
      decision TEXT,
      report_seq INTEGER,
      offered_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // The machine running an AI: every job it was offered, recorded before it acts on it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_ai_jobs (
      job_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      job TEXT NOT NULL,
      status TEXT NOT NULL,
      rules_checked INTEGER NOT NULL DEFAULT 0,
      decision TEXT,
      decided_at TEXT,
      thread_id TEXT,
      last_report TEXT,
      report_seq INTEGER NOT NULL DEFAULT 0,
      report_pending INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lan_group_ai_jobs_task
    ON lan_group_ai_jobs (group_id, task_id, round)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_ai_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL,
      project_id TEXT,
      auto_accept_from TEXT NOT NULL
    )
  `;
  // Round 2: the default model and the per-group settings, as JSON; null on rows saved before.
  const settingsColumns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(lan_group_ai_settings)`).map(
      (column) => column.name,
    ),
  );
  for (const name of ["model_selection", "groups"]) {
    if (settingsColumns.has(name)) continue;
    yield* sql.unsafe(`ALTER TABLE lan_group_ai_settings ADD COLUMN ${name} TEXT`).pipe(
      Effect.catchTags({
        SqlError: (error) => (isDuplicateColumn(error) ? Effect.void : Effect.fail(error)),
      }),
    );
  }
  // The machine running an AI: what its job threads wait on a person for, as last sent to the
  // group. `delivered` is 0 until the host has the latest version.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_ai_job_requests (
      job_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      request TEXT NOT NULL,
      status TEXT NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (job_id, request_id)
    )
  `;
  // Host: the same requests as the group sees them.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_job_requests (
      group_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_id, job_id, request_id)
    )
  `;
  // Host: task changes AIs proposed. The id comes from the job and the tool call, so a retried
  // call files one.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_task_changes (
      group_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      proposal TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_id, proposal_id)
    )
  `;
});
