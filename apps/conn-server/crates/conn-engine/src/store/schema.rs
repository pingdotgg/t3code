//! The schema the store creates at open, the projection collections, and the upgrade steps.

use rusqlite::Connection;
use serde_json::json;

use super::search::{index_message, refold_message_search_once};
use super::{Draft, Store, StoreResult, err};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS mcp_app_model_context (
 thread_id TEXT NOT NULL, item_id TEXT NOT NULL, server TEXT NOT NULL, tool TEXT NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(thread_id,item_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS events (
  seq       INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  command_id TEXT,
  type      TEXT NOT NULL,
  streaming INTEGER NOT NULL DEFAULT 0,
  event     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_thread ON events(thread_id, seq);
CREATE INDEX IF NOT EXISTS events_streaming_by_seq ON events(seq) WHERE streaming = 1;
CREATE INDEX IF NOT EXISTS created_runs_by_command ON events(command_id, seq) WHERE type = 'run.created';
CREATE TABLE IF NOT EXISTS threads (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0,
  activity_at TEXT NOT NULL,
  thread      TEXT NOT NULL,
  shell       TEXT
);
CREATE INDEX IF NOT EXISTS threads_usage_limited ON threads(id)
WHERE deleted=0 AND json_extract(shell,'$.status')='failed' AND json_extract(shell,'$.lastErrorClass')='usage_limit';
CREATE INDEX IF NOT EXISTS threads_active_shell ON threads(deleted)
WHERE deleted = 0 AND shell IS NOT NULL AND json_extract(shell, '$.archivedAt') IS NULL;
CREATE TABLE IF NOT EXISTS fork_history (
  fork_id TEXT PRIMARY KEY,
  run_ids TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS entities (
  thread_id TEXT NOT NULL,
  kind      TEXT NOT NULL,
  id        TEXT NOT NULL,
  first_seq INTEGER NOT NULL,
  seq       INTEGER NOT NULL,
  ordinal   INTEGER,
  body      TEXT NOT NULL,
  PRIMARY KEY (thread_id, kind, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS entities_waiting_secrets
ON entities(thread_id, json_extract(body, '$.updatedAt') DESC, id DESC)
WHERE kind = 'turnItems' AND json_extract(body, '$.type') = 'secret_request'
  AND json_extract(body, '$.status') = 'waiting';
CREATE INDEX IF NOT EXISTS mcp_app_items ON entities(id, thread_id) WHERE kind='turnItems';
-- A thread's turn items in timeline order, read row by row (the transcript, projections).
CREATE INDEX IF NOT EXISTS turn_items_in_order ON entities(thread_id, ordinal, id)
WHERE kind = 'turnItems';
-- The runs with a Stop request, for the visibility rule.
CREATE INDEX IF NOT EXISTS turn_item_interrupts ON entities(thread_id, json_extract(body, '$.runId'))
WHERE kind = 'turnItems' AND json_extract(body, '$.type') = 'run_interrupt_request';
-- Active background turn items (`shell::background_items`).
CREATE INDEX IF NOT EXISTS entities_active_background_items
ON entities(thread_id, first_seq)
WHERE kind = 'turnItems'
  AND json_extract(body, '$.type') IN ('command_execution', 'dynamic_tool', 'subagent')
  AND json_extract(body, '$.status') IN ('pending', 'running', 'waiting');
-- Rolled-back runs (`shell::background_items`).
CREATE INDEX IF NOT EXISTS entities_rolled_back_runs
ON entities(thread_id, id)
WHERE kind = 'runs' AND json_valid(body) AND json_extract(body, '$.status') = 'rolled_back';
-- Failed compaction turn items (`shell::silent_run_sql`).
CREATE INDEX IF NOT EXISTS entities_failed_compactions
ON entities(thread_id, json_extract(body, '$.runId'))
WHERE kind = 'turnItems'
  AND json_extract(body, '$.type') = 'compaction'
  AND json_extract(body, '$.status') = 'failed';
-- Threads that own a task in a linked environment (`has_remote_tasks`), for the shell trim.
CREATE INDEX IF NOT EXISTS remote_task_owners ON entities(thread_id)
WHERE kind = 'subagents' AND json_type(body, '$.remoteChild') = 'object';
-- A thread's rows changed after a sequence (`thread_changes_after`).
CREATE INDEX IF NOT EXISTS entities_by_seq ON entities(thread_id, seq);
CREATE TABLE IF NOT EXISTS projects (
  id             TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL UNIQUE,
  body           TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shell_changes (
  seq  INTEGER PRIMARY KEY,
  item TEXT NOT NULL
);
-- Final message texts for `searchThreads` as they read (`readable_search_text`), case and
-- accents folded (`fold.rs`). Trigram tokens
-- make LIKE '%q%' an index lookup for queries of three or more characters. `message_keys`
-- gives each message a stable rowid.
CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(text, tokenize = 'trigram');
CREATE TABLE IF NOT EXISTS message_keys (
  id          INTEGER PRIMARY KEY,
  thread_id   TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  UNIQUE (thread_id, message_id)
);
CREATE TABLE IF NOT EXISTS turn_item_positions (
  thread_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (thread_id, item_id)
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
-- The No project's id, so it keeps its id and threads when its folder moves.
CREATE TABLE IF NOT EXISTS scratch_project (
  only       INTEGER PRIMARY KEY CHECK (only = 1),
  project_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receipts (
  command_id   TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  sequence     INTEGER NOT NULL
);
-- The store's high-water mark reads the newest receipt at open.
CREATE INDEX IF NOT EXISTS receipts_by_sequence ON receipts(sequence);
CREATE INDEX IF NOT EXISTS recovery_stops_by_sequence ON receipts(sequence)
WHERE command_type IN ('thread.stop', 'thread.settle', 'thread.auto-settle');
";

/// The projection collections of `OrchestrationV2ThreadProjection`, in its field order.
pub(super) const COLLECTIONS: [&str; 15] = [
    "runs",
    "attempts",
    "nodes",
    "subagents",
    "providerSessions",
    "providerThreads",
    "providerTurns",
    "runtimeRequests",
    "messages",
    "plans",
    "turnItems",
    "checkpointScopes",
    "checkpoints",
    "contextHandoffs",
    "contextTransfers",
];

/// Every event type [`collection_of`] maps to a row, as SQL, for the rowless-event reads. The
/// `rowless_events_by_thread` index is built from it at open; a test holds it to `collection_of`.
macro_rules! row_event_types {
    () => {
        "'run.created','run.updated','run-attempt.created','run-attempt.updated','node.updated',
  'subagent.updated','provider-session.attached','provider-session.updated',
  'provider-thread.updated','provider-turn.updated','runtime-request.updated',
  'message.updated','plan.updated','turn-item.updated','checkpoint-scope.created',
  'checkpoint.captured','context-handoff.updated','context-transfer.created',
  'context-transfer.updated'"
    };
}
pub(super) use row_event_types;

pub(super) const ROW_EVENT_TYPES: &str = row_event_types!();

/// The projection collection an event type replaces an entity in. One line per event kind.
pub(super) fn collection_of(event_type: &str) -> Option<&'static str> {
    Some(match event_type {
        "run.created" | "run.updated" => "runs",
        "run-attempt.created" | "run-attempt.updated" => "attempts",
        "node.updated" => "nodes",
        "subagent.updated" => "subagents",
        "provider-session.attached" | "provider-session.updated" => "providerSessions",
        "provider-thread.updated" => "providerThreads",
        "provider-turn.updated" => "providerTurns",
        "runtime-request.updated" => "runtimeRequests",
        "message.updated" => "messages",
        "plan.updated" => "plans",
        "turn-item.updated" => "turnItems",
        "checkpoint-scope.created" => "checkpointScopes",
        "checkpoint.captured" => "checkpoints",
        "context-handoff.updated" => "contextHandoffs",
        "context-transfer.created" | "context-transfer.updated" => "contextTransfers",
        _ => return None,
    })
}

/// Whether `table` has `column`; SQLite compares column names without case.
fn has_column(conn: &Connection, table: &str, column: &str) -> StoreResult<bool> {
    conn.prepare("SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2 COLLATE NOCASE")
        .and_then(|mut stmt| stmt.exists([table, column]))
        .map_err(err)
}

/// Schema steps beyond `CREATE ... IF NOT EXISTS`, by `PRAGMA user_version`.
pub(super) fn migrate(conn: &Connection) -> StoreResult<()> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(err)?;
    if version < 1 {
        // 1: index the messages a store written before search had.
        let rows: Vec<(String, String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT thread_id, id, COALESCE(json_extract(body, '$.text'), '') FROM entities
                     WHERE kind = 'messages' AND COALESCE(json_extract(body, '$.streaming'), 0) = 0",
                )
                .map_err(err)?;
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .map_err(err)?
                .collect::<rusqlite::Result<_>>()
                .map_err(err)?
        };
        for (thread_id, message_id, text) in rows {
            index_message(conn, &thread_id, &message_id, &text)?;
        }
        conn.execute_batch("PRAGMA user_version = 1").map_err(err)?;
    }
    if version < 2 {
        // 2: the streaming rows a turn end deletes (`compact_streaming`), without reading the
        // thread's other events.
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS events_streaming ON events(thread_id) WHERE streaming = 1;
             PRAGMA user_version = 2;",
        )
        .map_err(err)?;
    }
    if version < 3 {
        // 3: streaming rows stay in the log (T3's buffered delivery), so the index for their
        // deletion goes. A log written before keeps its gaps; nothing reads it as dense.
        conn.execute_batch(
            "DROP INDEX IF EXISTS events_streaming;
             PRAGMA user_version = 3;",
        )
        .map_err(err)?;
    }
    if version < 4 {
        // 4: backfill `subagentCount` on existing stored shells so idle parents show their
        // count immediately after an upgrade instead of waiting for their next write.
        conn.execute_batch(
            "UPDATE threads
             SET shell = json_set(
               shell,
               '$.subagentCount',
               (SELECT COUNT(*) FROM entities WHERE entities.thread_id = threads.id AND entities.kind = 'subagents')
             )
             WHERE deleted = 0
               AND shell IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM entities WHERE entities.thread_id = threads.id AND entities.kind = 'subagents'
               );
             PRAGMA user_version = 4;",
        )
        .map_err(err)?;
    }
    // A store a pre-merge build of the readable-search change wrote is at 6, with
    // `message_keys.search_text`. The index holds that text now, so the column goes and the
    // store is 5 again, and main's next step 6 runs on it. The refold below rebuilds its index.
    let version = if version == 6 && has_column(conn, "message_keys", "search_text")? {
        let tx = conn.unchecked_transaction().map_err(err)?;
        tx.execute_batch(
            "ALTER TABLE message_keys DROP COLUMN search_text;
             PRAGMA user_version = 5;",
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        5
    } else {
        version
    };
    if version <= 5 {
        // 5: a receipt names what it answers for and records a refusal (T3's
        // `CommandReceiptV2`). A receipt from before names no owner, so a retry of it is
        // refused rather than replayed for a thread nothing proves. A store a pre-merge build
        // wrote may lack them at 5, so each column is added where it is missing. One
        // transaction: the columns and the version land together or not at all.
        let tx = conn.unchecked_transaction().map_err(err)?;
        for column in ["owner_kind", "owner_id", "error"] {
            if !has_column(&tx, "receipts", column)? {
                tx.execute_batch(&format!("ALTER TABLE receipts ADD COLUMN {column} TEXT"))
                    .map_err(err)?;
            }
        }
        if version < 5 {
            tx.execute_batch("PRAGMA user_version = 5").map_err(err)?;
        }
        tx.commit().map_err(err)?;
    }
    // The index holds folded text as it reads, so a search without accents finds an accented
    // message written before the upgrade (T3 indexes `remove_diacritics(readableSearchText)`).
    refold_message_search_once(conn, &mut |event| {
        eprintln!("conn-engine: {}", event.line())
    })?;
    Ok(())
}

impl Store {
    /// Older native subagents had a provider row and a parent link, but no active
    /// provider pointer. Only restore an unambiguous, untouched native child.
    pub(super) fn restore_native_child_threads(&mut self) -> StoreResult<()> {
        const KEY: &str = "native_child_active_provider_v1";
        if self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM meta WHERE key = ?1)",
                [KEY],
                |r| r.get::<_, bool>(0),
            )
            .map_err(err)?
        {
            return Ok(());
        }
        let mut tx = self.tx()?;
        let children = {
            let mut stmt = tx.tx.prepare(
                "WITH children AS MATERIALIZED (
                     SELECT id, json_extract(thread, '$.lineage.parentThreadId') AS parent_id FROM threads
                     WHERE deleted = 0 AND json_extract(thread, '$.activeProviderThreadId') IS NULL
                       AND json_extract(thread, '$.lineage.relationshipToParent') = 'subagent'
                 )
                 SELECT child.id, provider.id FROM children child
                 JOIN entities link ON link.thread_id = child.parent_id AND link.kind = 'subagents'
                     AND json_extract(link.body, '$.childThreadId') = child.id
                 JOIN entities provider ON provider.thread_id = child.id AND provider.kind = 'providerThreads'
                     AND provider.id = json_extract(link.body, '$.providerThreadId')
                 WHERE json_extract(link.body, '$.origin') = 'provider_native'
                   AND json_extract(provider.body, '$.appThreadId') = child.id
                   AND json_extract(provider.body, '$.nativeThreadRef.nativeId') IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM entities other WHERE other.thread_id = child.id
                       AND (other.kind = 'runs' OR (other.kind = 'providerThreads' AND other.id != provider.id
                           AND json_extract(other.body, '$.appThreadId') = child.id
                           AND json_extract(other.body, '$.nativeThreadRef.nativeId') IS NOT NULL)))
                   AND NOT EXISTS (SELECT 1 FROM events e WHERE e.thread_id = child.id AND e.type = 'thread.provider-switched')"
            ).map_err(err)?;
            stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?
        };
        for (child, provider) in children {
            if let Some(mut thread) = tx.thread(&child)? {
                thread["activeProviderThreadId"] = json!(provider);
                // Existing clients resuming an event cursor must see the repair too.
                tx.append(
                    Draft::new(&child, "thread.metadata-updated", thread).payload_instance(),
                )?;
            }
        }
        tx.tx
            .execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, 1)",
                [KEY],
            )
            .map_err(err)?;
        tx.commit(None)?;
        Ok(())
    }
}
