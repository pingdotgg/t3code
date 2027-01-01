import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** SQLite schema for MiniMax Bunny Mode (config, spaces, working state, tasks, inbox, claims, deliverables). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      main_thread_id TEXT,
      default_project_id TEXT,
      chief_model_json TEXT,
      worker_model_json TEXT,
      enforce_asymmetric_routing INTEGER NOT NULL DEFAULT 1,
      max_concurrent_workers INTEGER NOT NULL DEFAULT 20,
      last_user_verbatim TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_spaces (
      space_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      goal TEXT,
      project_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_working_state (
      entry_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      space_id TEXT,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      expires_at TEXT,
      superseded_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_working_state_status_idx
    ON bunny_working_state(status, kind, space_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_tasks (
      task_id TEXT PRIMARY KEY,
      space_id TEXT,
      worker_thread_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      acceptance_criteria TEXT NOT NULL,
      user_verbatim TEXT NOT NULL,
      injected_constraints TEXT NOT NULL,
      workspace_strategy TEXT NOT NULL,
      worktree_path TEXT,
      branch_name TEXT,
      model_selection_json TEXT,
      status TEXT NOT NULL,
      latest_summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_tasks_space_status_idx
    ON bunny_tasks(space_id, status)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_tasks_status_idx
    ON bunny_tasks(status, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_inbox (
      item_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      worker_thread_id TEXT NOT NULL,
      severity TEXT NOT NULL,
      runtime_request_id TEXT,
      summary TEXT NOT NULL,
      detail TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_inbox_status_idx
    ON bunny_inbox(status, severity, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_inbox_task_idx
    ON bunny_inbox(task_id, runtime_request_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_claims (
      claim_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      space_id TEXT,
      worker_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      verification_summary TEXT NOT NULL,
      acceptance_checklist_json TEXT NOT NULL,
      status TEXT NOT NULL,
      feedback TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_claims_status_idx
    ON bunny_claims(status, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_claims_task_idx
    ON bunny_claims(task_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bunny_deliverables (
      deliverable_id TEXT PRIMARY KEY,
      claim_id TEXT,
      task_id TEXT NOT NULL,
      space_id TEXT,
      project_id TEXT NOT NULL,
      worker_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      path TEXT,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_deliverables_space_idx
    ON bunny_deliverables(space_id, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bunny_deliverables_claim_idx
    ON bunny_deliverables(claim_id)
  `;
});
