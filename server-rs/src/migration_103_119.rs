//! Migrations 103–119: issue tracker scopes and accounts, multi-repository projects and task
//! folders, agent feedback, layout command approvals, fork history membership, and the workflow
//! run tables.
use rusqlite::Transaction;

fn column_exists(tx: &Transaction<'_>, table: &str, column: &str) -> rusqlite::Result<bool> {
    let query = format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1)");
    tx.query_row(&query, [column], |row| row.get(0))
}

/// Every user message that may be a slash command defers context to the next turn. The partial
/// index is only used when a read spells this condition the same way.
pub const DEFERRED_COMMAND_MESSAGE_CONDITION: &str = "role = 'user' AND trim(json_extract(payload_json, '$.text'), ' \t\n\r\x0b\x0c\u{00a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}') GLOB '/*'";

fn apply_107(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(&format!(
        "DROP INDEX IF EXISTS orchestration_v2_projection_messages_deferred_command_idx;
         CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
         ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
         WHERE {DEFERRED_COMMAND_MESSAGE_CONDITION};"
    ))
}

const WORKFLOWS: &str = "
CREATE TABLE workflow_runs (
  run_id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  version INTEGER NOT NULL,
  engine_tag TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  result_json TEXT,
  pauses INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  input_json TEXT,
  parent_run_id TEXT,
  parent_wait TEXT,
  held INTEGER NOT NULL DEFAULT 0,
  engine_pruned_at TEXT
);
CREATE INDEX workflow_runs_status ON workflow_runs (status, updated_at);
CREATE INDEX workflow_runs_parent ON workflow_runs (parent_run_id);
CREATE UNIQUE INDEX workflow_runs_key ON workflow_runs (workflow, idempotency_key);
CREATE INDEX workflow_runs_unpruned ON workflow_runs (ended_at)
WHERE ended_at IS NOT NULL AND engine_pruned_at IS NULL;
CREATE TABLE workflow_steps (
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  thread_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  environment_id TEXT,
  result_json TEXT,
  said TEXT,
  turn_id TEXT,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE workflow_waits (
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  workflow TEXT NOT NULL,
  token TEXT NOT NULL,
  key TEXT,
  schema_json TEXT NOT NULL,
  request_json TEXT,
  deadline TEXT,
  opened_at TEXT NOT NULL,
  signalled_at TEXT,
  watch_json TEXT,
  woke_json TEXT,
  PRIMARY KEY (run_id, name)
);
CREATE INDEX workflow_waits_key ON workflow_waits (workflow, key);
CREATE TABLE workflow_mail (
  signal_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  value_json TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX workflow_mail_address ON workflow_mail (address);
CREATE TABLE workflow_marks (
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE workflow_signals (
  signal_id TEXT PRIMARY KEY,
  kept_until TEXT NOT NULL
);
CREATE TABLE workflow_triggers (
  trigger_id TEXT PRIMARY KEY,
  next_at TEXT NOT NULL
);
CREATE TABLE workflow_hooks (
  hook_id TEXT PRIMARY KEY,
  token TEXT NOT NULL
);
CREATE TABLE workflow_store (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_run_references (
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  address_json TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  state TEXT,
  steps_json TEXT NOT NULL,
  origin TEXT NOT NULL,
  noted_at TEXT NOT NULL,
  PRIMARY KEY (run_id, kind, key)
);";

pub fn apply_migration_103_119(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<()> {
    match id {
        103 => tx.execute_batch(
            "ALTER TABLE issue_tracker_bindings ADD COLUMN additional_scopes TEXT NOT NULL DEFAULT '[]';",
        ),
        // Earlier upstream builds shipped this column under another migration id.
        104 => {
            if column_exists(tx, "projection_projects", "tracked_folders_json")? {
                return Ok(());
            }
            tx.execute_batch(
                "ALTER TABLE projection_projects ADD COLUMN tracked_folders_json TEXT NOT NULL DEFAULT '[]';",
            )
        }
        // Keyed by folder: subagents, forks and reused worktrees share one path across threads.
        105 => tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS task_folders (
               root TEXT PRIMARY KEY,
               real_root TEXT NOT NULL,
               project_id TEXT NOT NULL,
               project_root TEXT NOT NULL,
               anchor TEXT NOT NULL,
               project_path TEXT NOT NULL,
               project_is_worktree INTEGER NOT NULL,
               repositories_json TEXT NOT NULL DEFAULT '[]',
               created_at TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_task_folders_real_root ON task_folders (real_root);",
        ),
        106 => tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_worktree_path_key_idx
             ON orchestration_v2_projection_threads(
               CASE WHEN json_valid(payload_json)
                 THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/'))
               END
             );",
        ),
        107 => apply_107(tx),
        108 => tx.execute_batch(
            "CREATE TABLE agent_feedback (
               id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, created_at TEXT NOT NULL,
               kind TEXT NOT NULL, subject TEXT NOT NULL, expected TEXT NOT NULL,
               actual TEXT NOT NULL, workaround TEXT NOT NULL,
               user_requested INTEGER NOT NULL DEFAULT 0, trace TEXT, source TEXT NOT NULL,
               sent INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX agent_feedback_run_idx ON agent_feedback(run_id, user_requested);",
        ),
        // The first account of a standalone tracker keeps no row and binds with a null
        // account_id, so bindings saved before this migration read the same.
        109 => tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS issue_tracker_accounts (
               tracker TEXT NOT NULL,
               account_id TEXT NOT NULL,
               created_at TEXT NOT NULL,
               PRIMARY KEY (tracker, account_id)
             ) WITHOUT ROWID;
             ALTER TABLE issue_tracker_bindings ADD COLUMN account_id TEXT;",
        ),
        110 => tx.execute_batch(WORKFLOWS),
        111 => tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_superseded_idx
             ON orchestration_v2_projection_run_attempts(thread_id, run_id, root_node_id)
             WHERE status = 'superseded';",
        ),
        // One approved text per project and command: approving a new text replaces the old one.
        112 => tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS layout_command_approvals (
               project_id TEXT NOT NULL,
               kind TEXT NOT NULL,
               command_hash TEXT NOT NULL,
               approved_at TEXT NOT NULL,
               PRIMARY KEY (project_id, kind)
             );",
        ),
        113 => tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS workflow_runs_skipped
             ON workflow_runs (workflow, started_at)
             WHERE status = 'skipped' AND parent_run_id IS NULL;
             UPDATE workflow_runs SET input_json = NULL
             WHERE status = 'skipped' AND parent_run_id IS NULL AND input_json IS NOT NULL;",
        ),
        114 => tx.execute_batch(
            "DROP INDEX IF EXISTS workflow_runs_status;
             CREATE INDEX IF NOT EXISTS workflow_runs_status_started ON workflow_runs (status, started_at);
             CREATE INDEX IF NOT EXISTS workflow_runs_listed ON workflow_runs (started_at)
             WHERE NOT (status = 'skipped' AND parent_run_id IS NULL);
             CREATE INDEX IF NOT EXISTS workflow_runs_unfinished ON workflow_runs (workflow, version)
             WHERE ended_at IS NULL;",
        ),
        115 => tx.execute_batch(
            "ALTER TABLE workflow_runs ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';",
        ),
        // Pruned lifecycle events cannot establish complete membership; historical forks keep the
        // timestamp fallback, so the column starts null.
        116 => tx.execute_batch(
            "ALTER TABLE orchestration_v2_projection_threads ADD COLUMN fork_run_ids_json TEXT;",
        ),
        117 => tx.execute_batch("ALTER TABLE workflow_mail ADD COLUMN sender_json TEXT;"),
        // `state` is `queued`, `held`, `away` (held when its run paused) or `returning`.
        118 => tx.execute_batch(
            "CREATE TABLE workflow_pool_places (
               seq INTEGER PRIMARY KEY AUTOINCREMENT,
               pool TEXT NOT NULL,
               size INTEGER NOT NULL,
               run_id TEXT NOT NULL,
               name TEXT NOT NULL,
               state TEXT NOT NULL,
               UNIQUE (run_id, name)
             );
             CREATE INDEX workflow_pool_places_pool ON workflow_pool_places (pool, state, seq);",
        ),
        119 => tx.execute_batch(
            "ALTER TABLE workflow_runs ADD COLUMN subject_kind TEXT;
             ALTER TABLE workflow_runs ADD COLUMN subject_key TEXT;
             ALTER TABLE workflow_runs ADD COLUMN subject_url TEXT;
             ALTER TABLE workflow_runs ADD COLUMN subject_json TEXT;
             CREATE INDEX IF NOT EXISTS workflow_runs_subject ON workflow_runs (subject_key)
             WHERE subject_key IS NOT NULL;
             CREATE INDEX IF NOT EXISTS workflow_runs_subject_url ON workflow_runs (subject_url)
             WHERE subject_url IS NOT NULL;",
        ),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

#[cfg(test)]
mod tests {
    use crate::migrations::run_ported_migrations_to;
    use rusqlite::{params, Connection};

    fn exists(db: &Connection, name: &str) -> bool {
        db.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name=?1",
            [name],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
            == 1
    }

    #[test]
    fn migrations_103_through_119_create_upstream_schema() {
        let mut db = Connection::open_in_memory().unwrap();
        run_ported_migrations_to(&mut db, 102).unwrap();
        run_ported_migrations_to(&mut db, 119).unwrap();
        for name in [
            "task_folders",
            "idx_task_folders_real_root",
            "orchestration_v2_projection_threads_worktree_path_key_idx",
            "agent_feedback",
            "agent_feedback_run_idx",
            "issue_tracker_accounts",
            "workflow_runs",
            "workflow_steps",
            "workflow_waits",
            "workflow_mail",
            "workflow_marks",
            "workflow_signals",
            "workflow_triggers",
            "workflow_hooks",
            "workflow_store",
            "workflow_run_references",
            "orchestration_v2_projection_run_attempts_superseded_idx",
            "layout_command_approvals",
            "workflow_runs_skipped",
            "workflow_runs_status_started",
            "workflow_runs_listed",
            "workflow_runs_unfinished",
            "workflow_pool_places",
            "workflow_runs_subject",
            "workflow_runs_subject_url",
        ] {
            assert!(exists(&db, name), "{name} missing");
        }
        assert!(!exists(&db, "workflow_runs_status"));
        for (table, column) in [
            ("issue_tracker_bindings", "additional_scopes"),
            ("issue_tracker_bindings", "account_id"),
            ("projection_projects", "tracked_folders_json"),
            ("workflow_runs", "tags_json"),
            ("workflow_runs", "subject_json"),
            ("workflow_mail", "sender_json"),
            ("orchestration_v2_projection_threads", "fork_run_ids_json"),
        ] {
            let found: bool = db
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1)"),
                    [column],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(found, "{table}.{column} missing");
        }
    }

    #[test]
    fn tracked_folders_column_from_an_earlier_build_is_kept() {
        let mut db = Connection::open_in_memory().unwrap();
        run_ported_migrations_to(&mut db, 103).unwrap();
        db.execute_batch(
            "ALTER TABLE projection_projects ADD COLUMN tracked_folders_json TEXT NOT NULL DEFAULT '[]'",
        )
        .unwrap();
        run_ported_migrations_to(&mut db, 104).unwrap();
    }

    #[test]
    fn deferred_command_index_covers_every_slash_command() {
        let mut db = Connection::open_in_memory().unwrap();
        run_ported_migrations_to(&mut db, 119).unwrap();
        let sql: String = db
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name='orchestration_v2_projection_messages_deferred_command_idx'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(sql.contains("GLOB '/*'"));
        assert!(!sql.contains("/compact"));
    }

    #[test]
    fn fork_history_membership_preserves_historical_boundary_runs() {
        let mut db = Connection::open_in_memory().unwrap();
        run_ported_migrations_to(&mut db, 96).unwrap();
        let forked_at = "2026-11-10T12:02:00.000Z";
        let rewound_at = "2026-11-10T12:03:00.000Z";
        for (id, status, ordinal) in [("kept", "completed", 1), ("boundary", "rolled_back", 2)] {
            db.execute(
                "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
                 VALUES (?1, 'source', ?2, 'codex', ?3, ?4, ?5, '{}')",
                params![id, ordinal, status, forked_at, rewound_at],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
             VALUES ('fork', 'project', 'fork', 'codex', 'full-access', 'default', ?1, ?1,
               '{\"forkedFrom\":{\"type\":\"run\",\"threadId\":\"source\",\"runId\":\"boundary\"}}')",
            [forked_at],
        )
        .unwrap();
        let fallback = |db: &Connection| -> Vec<String> {
            let mut statement = db
                .prepare(
                    "SELECT run_id FROM orchestration_v2_projection_runs
                     WHERE ordinal <= 2
                       AND NOT COALESCE(status = 'rolled_back' AND julianday(completed_at) < julianday(?1), 0)
                     ORDER BY ordinal",
                )
                .unwrap();
            statement
                .query_map([forked_at], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(fallback(&db), vec!["kept", "boundary"]);
        run_ported_migrations_to(&mut db, 119).unwrap();
        let membership: Option<String> = db
            .query_row(
                "SELECT fork_run_ids_json FROM orchestration_v2_projection_threads",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(membership, None);
        assert_eq!(fallback(&db), vec!["kept", "boundary"]);
    }
}
