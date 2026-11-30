//! The device database: the server's rows for the kept threads, one line per thread with the
//! sequence its rows are current to, and the image cache. One connection per file, shared by
//! every environment; each environment reads and writes through its one task ([`crate::engine`]).

use std::collections::HashMap;
use std::path::Path;

use conn_contract::OrchestrationV2ThreadHistoryPage;
use serde_json::Value;
use sqlx::sqlite::{
    SqliteAutoVacuum, SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous,
};
use sqlx::{Executor as _, Row as _, SqlitePool};

use crate::rows::{self, Row};

/// Bumped when the tables change; an older file is dropped and refetched (`open`), except a
/// version [`open_file`] upgrades in place.
const SCHEMA_VERSION: i64 = 2;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS rows (
  env TEXT NOT NULL, thread TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
  ord REAL, run TEXT, live INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  PRIMARY KEY (env, thread, kind, id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS rows_timeline ON rows(env, thread, ord) WHERE ord IS NOT NULL;
CREATE INDEX IF NOT EXISTS rows_by_run ON rows(env, thread, kind, run);
CREATE INDEX IF NOT EXISTS rows_control_run ON rows(env, thread, run) WHERE ord IS NULL;
CREATE INDEX IF NOT EXISTS rows_control_live ON rows(env, thread) WHERE ord IS NULL AND live = 1;
CREATE TABLE IF NOT EXISTS threads (
  env TEXT NOT NULL, thread TEXT NOT NULL,
  cursor INTEGER, older TEXT, record TEXT,
  opened_at INTEGER NOT NULL DEFAULT 0, active_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (env, thread)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS shells (
  env TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS attachment_images (
  position INTEGER PRIMARY KEY, environment TEXT NOT NULL, thread TEXT NOT NULL,
  version TEXT NOT NULL, bytes BLOB NOT NULL, UNIQUE(environment,thread,version));
";

/// Window bounds: whole turns, until 5 user turns or 40 rows, never past 75 rows or 1 MiB.
const MIN_ROWS: usize = 40;
const MIN_TURNS: usize = 5;
const MAX_ROWS: usize = 75;
const MAX_BYTES: usize = 1024 * 1024;

/// What the device holds for one thread.
#[derive(Clone, Debug, Default)]
pub struct ThreadIndex {
    /// The server sequence the stored rows are current to; `None` before the first window.
    pub cursor: Option<i64>,
    /// The server's cursor for rows older than the oldest stored one.
    pub older: Option<String>,
    pub record: Option<Value>,
    pub opened_at: i64,
    pub active_at: i64,
    /// The lowest timeline place stored: rows below it are not on the device, so an update
    /// of one is not written (it would sit above a gap).
    pub floor: Option<f64>,
}

/// A window of stored rows, oldest first.
#[derive(Debug, Default)]
pub struct Window {
    pub(crate) record: Value,
    pub(crate) timeline: Vec<Row>,
    pub(crate) control: Vec<Row>,
    /// The device holds older timeline rows than these.
    pub(crate) more_local: bool,
    pub(crate) older: Option<String>,
    pub(crate) cursor: Option<i64>,
    /// An older server page, drawn as sent instead of `timeline` and `control`.
    pub(crate) page: Option<ServerPage>,
}

/// A server history page is shown, never stored, so it never becomes rows.
#[derive(Debug)]
pub(crate) struct ServerPage {
    /// The place its oldest row would have as a row ([`rows::page_floor`]).
    pub floor: Option<f64>,
    pub page: OrchestrationV2ThreadHistoryPage,
}

/// One thread's pending write. Later changes of the same row replace earlier ones.
#[derive(Debug, Default)]
pub(crate) struct ThreadWrite {
    /// Drop the thread's rows first: a fresh window.
    pub reset: bool,
    /// Drop the thread from the device.
    pub forget: bool,
    pub rows: HashMap<(String, String), Option<Row>>,
    pub record: Option<Value>,
    pub record_fields: Option<Value>,
    /// The sequence these rows are current to, once committed.
    pub seq: Option<i64>,
    pub older: Option<Option<String>>,
    pub opened_at: Option<i64>,
}

impl ThreadWrite {
    pub(crate) fn put(&mut self, row: Row) {
        self.rows
            .insert((row.kind.clone(), row.id.clone()), Some(row));
    }

    /// Folds a later write of the same thread into this one.
    pub(crate) fn merge(&mut self, later: Self) {
        if later.reset || later.forget {
            *self = Self {
                opened_at: later.opened_at.or(self.opened_at),
                ..later
            };
            return;
        }
        self.rows.extend(later.rows);
        if later.record.is_some() {
            self.record = later.record;
            self.record_fields = None;
        }
        if let Some(fields) = later.record_fields {
            match &mut self.record {
                Some(record) => json_merge(record, fields),
                None => match &mut self.record_fields {
                    Some(earlier) => json_merge(earlier, fields),
                    None => self.record_fields = Some(fields),
                },
            }
        }
        self.seq = self.seq.max(later.seq);
        if later.older.is_some() {
            self.older = later.older;
        }
        if later.opened_at.is_some() {
            self.opened_at = later.opened_at;
        }
    }
}

fn json_merge(into: &mut Value, fields: Value) {
    if let (Value::Object(into), Value::Object(fields)) = (into, fields) {
        into.extend(fields);
    }
}

fn ms_of(record: &Value) -> i64 {
    record["updatedAt"]
        .as_str()
        .and_then(conn_state::parse_iso8601_epoch_ms)
        .unwrap_or(0)
}

/// Opens (or creates) the device database. A file from another schema version is emptied:
/// the first catch-up downloads the kept windows again.
/// The path [`open`] reads as "a database in memory".
pub(crate) const IN_MEMORY: &str = ":memory:";

/// One pool per file for the whole process: every environment's task shares its one
/// connection, so their writes queue in the pool instead of failing on `SQLITE_BUSY`.
static POOLS: std::sync::Mutex<Vec<(std::path::PathBuf, SqlitePool)>> =
    std::sync::Mutex::new(Vec::new());

/// Bound WAL growth on the device database (4 MiB).
const JOURNAL_SIZE_LIMIT_BYTES: &str = "4194304";
/// Most free pages one incremental vacuum pass reclaims (4 MiB of 4 KiB pages), so a large
/// eviction never holds the connection long; later passes take the rest.
pub(crate) const INCREMENTAL_VACUUM_PAGES: i64 = 1024;

pub(crate) async fn open(path: &Path) -> Result<SqlitePool, sqlx::Error> {
    if path == Path::new(IN_MEMORY) {
        // One connection, so every query sees the same in-memory database.
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .min_connections(1)
            .idle_timeout(None)
            .max_lifetime(None)
            .connect_with(
                SqliteConnectOptions::new()
                    .in_memory(true)
                    .auto_vacuum(SqliteAutoVacuum::Incremental)
                    .pragma("journal_size_limit", JOURNAL_SIZE_LIMIT_BYTES),
            )
            .await?;
        pool.execute(SCHEMA).await?;
        return Ok(pool);
    }
    if let Some(pool) = shared(path) {
        return Ok(pool);
    }
    let pool = open_file(path).await?;
    // Another environment may have opened the file meanwhile: keep the first pool.
    let first = {
        let mut pools = POOLS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        pools.retain(|(_, pool)| !pool.is_closed());
        let first = pools
            .iter()
            .find(|(p, _)| p == path)
            .map(|(_, pool)| pool.clone());
        if first.is_none() {
            pools.push((path.to_owned(), pool.clone()));
        }
        first
    };
    match first {
        Some(first) => {
            pool.close().await;
            Ok(first)
        }
        None => Ok(pool),
    }
}

fn shared(path: &Path) -> Option<SqlitePool> {
    POOLS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .find(|(p, pool)| p == path && !pool.is_closed())
        .map(|(_, pool)| pool.clone())
}

async fn open_file(path: &Path) -> Result<SqlitePool, sqlx::Error> {
    let mut file = std::fs::OpenOptions::new();
    file.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        file.mode(0o600);
    }
    file.open(path)?;
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .journal_mode(SqliteJournalMode::Wal)
                // A lost last batch is replayed by the next catch-up.
                .synchronous(SqliteSynchronous::Normal)
                .auto_vacuum(SqliteAutoVacuum::Incremental)
                .pragma("journal_size_limit", JOURNAL_SIZE_LIMIT_BYTES)
                .busy_timeout(std::time::Duration::from_secs(5)),
        )
        .await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&pool)
        .await?;
    if version != SCHEMA_VERSION {
        // Version 2 only added indexes: `SCHEMA` creates them, and the rows stay.
        if version != 1 {
            pool.execute(
                "DROP TABLE IF EXISTS rows; DROP TABLE IF EXISTS threads;
             DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS thread_views;
             DROP TABLE IF EXISTS thread_task_links; DROP TABLE IF EXISTS thread_outlines;",
            )
            .await?;
        }
        pool.execute(SCHEMA).await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "PRAGMA user_version = {SCHEMA_VERSION}"
        )))
        .execute(&pool)
        .await?;
    }
    // Switching an existing database from `auto_vacuum = NONE` to `INCREMENTAL` only takes
    // effect after a one-time `VACUUM`; brand-new files are already in mode 2 (`INCREMENTAL`).
    // Best-effort: a nearly full device or busy lock must never prevent the cache from opening.
    if let Ok(auto_vacuum) = sqlx::query_scalar::<_, i64>("PRAGMA auto_vacuum")
        .fetch_one(&pool)
        .await
        && auto_vacuum != 2
    {
        let _ = pool
            .execute("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")
            .await;
    }
    Ok(pool)
}

/// One pass of `auto_vacuum = INCREMENTAL`: reclaims the free pages, at most
/// [`INCREMENTAL_VACUUM_PAGES`]. True when free pages remain that another pass can reclaim.
pub(crate) async fn incremental_vacuum(pool: &SqlitePool) -> Result<bool, sqlx::Error> {
    let free = freelist_count(pool).await?;
    // `incremental_vacuum(0)` would empty the whole freelist in one pass.
    if free <= 0 {
        return Ok(false);
    }
    let pages = free.min(INCREMENTAL_VACUUM_PAGES);
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "PRAGMA incremental_vacuum({pages})"
    )))
    .execute(pool)
    .await?;
    // A file whose switch to `INCREMENTAL` failed frees nothing: no pass after this one.
    let left = freelist_count(pool).await?;
    Ok(left > 0 && left < free)
}

async fn freelist_count(pool: &SqlitePool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("PRAGMA freelist_count")
        .fetch_one(pool)
        .await
}

/// Opens an existing database of this schema to read, without creating or migrating it. True
/// when it has the indexes of [`CONTROL_ROWS`]; a version 1 file reads with [`CONTROL_ROWS_SCAN`].
pub(crate) async fn open_existing(path: &Path) -> Result<(SqlitePool, bool), sqlx::Error> {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(false)
                .busy_timeout(std::time::Duration::from_secs(1)),
        )
        .await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&pool)
        .await?;
    // Version 1 has the same tables, only fewer indexes.
    if version != SCHEMA_VERSION && version != 1 {
        pool.close().await;
        return Err(sqlx::Error::RowNotFound);
    }
    Ok((pool, version == SCHEMA_VERSION))
}

pub(crate) async fn read_index(
    pool: &SqlitePool,
    env: &str,
) -> Result<HashMap<String, ThreadIndex>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT thread, cursor, older, record, opened_at, active_at,
           (SELECT MIN(ord) FROM rows r WHERE r.env = t.env AND r.thread = t.thread AND r.ord IS NOT NULL)
         FROM threads t WHERE env = ?",
    )
    .bind(env)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let record: Option<String> = row.get(3);
            (
                row.get(0),
                ThreadIndex {
                    cursor: row.get(1),
                    older: row.get(2),
                    record: record.and_then(|text| serde_json::from_str(&text).ok()),
                    opened_at: row.get(4),
                    active_at: row.get(5),
                    floor: row.get(6),
                },
            )
        })
        .collect())
}

/// Commits a batch in one transaction. Returns each thread's committed sequence.
pub(crate) async fn commit(
    pool: &SqlitePool,
    env: &str,
    batch: HashMap<String, ThreadWrite>,
) -> Result<Vec<(String, i64)>, sqlx::Error> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut committed = vec![];
    for (thread, write) in batch {
        if write.forget || write.reset {
            sqlx::query("DELETE FROM rows WHERE env = ? AND thread = ?")
                .bind(env)
                .bind(&thread)
                .execute(&mut *tx)
                .await?;
        }
        if write.forget {
            sqlx::query("DELETE FROM threads WHERE env = ? AND thread = ?")
                .bind(env)
                .bind(&thread)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM attachment_images WHERE environment = ? AND thread = ?")
                .bind(env)
                .bind(&thread)
                .execute(&mut *tx)
                .await?;
            continue;
        }
        let seq = write.seq.unwrap_or(0);
        for ((kind, id), row) in &write.rows {
            match row {
                Some(row) => {
                    sqlx::query(
                        "INSERT OR REPLACE INTO rows (env, thread, kind, id, ord, run, live, seq, body)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    )
                    .bind(env)
                    .bind(&thread)
                    .bind(kind)
                    .bind(id)
                    .bind(row.ord)
                    .bind(&row.run)
                    .bind(row.live)
                    .bind(seq)
                    .bind(row.body.to_string())
                    .execute(&mut *tx)
                    .await?;
                }
                None => {
                    sqlx::query(
                        "DELETE FROM rows WHERE env = ? AND thread = ? AND kind = ? AND id = ?",
                    )
                    .bind(env)
                    .bind(&thread)
                    .bind(kind)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }
        // A whole record takes in fields that came with it; fields alone patch a stored record.
        let (record, fields) = match (write.record, write.record_fields) {
            (Some(mut record), Some(fields)) => {
                json_merge(&mut record, fields);
                (Some(record), None)
            }
            other => other,
        };
        // One statement for the thread's line; a fresh window sets the sequence, changes only
        // move it forward.
        sqlx::query(
            "INSERT INTO threads (env, thread, cursor, older, record, opened_at, active_at)
             VALUES (?1, ?2, ?3, ?4, ?5, COALESCE(?6, 0), COALESCE(?7, 0))
             ON CONFLICT (env, thread) DO UPDATE SET
               record = CASE WHEN ?5 IS NOT NULL THEN ?5
                 WHEN ?8 IS NOT NULL AND record IS NOT NULL THEN json_patch(record, ?8)
                 ELSE record END,
               active_at = CASE WHEN ?5 IS NOT NULL THEN MAX(active_at, ?7) ELSE active_at END,
               older = CASE WHEN ?9 THEN ?4 ELSE older END,
               opened_at = COALESCE(?6, opened_at),
               cursor = CASE WHEN ?3 IS NULL THEN cursor WHEN ?10 THEN ?3
                 ELSE MAX(COALESCE(cursor, 0), ?3) END",
        )
        .bind(env)
        .bind(&thread)
        .bind(write.seq)
        .bind(write.older.clone().flatten())
        .bind(record.as_ref().map(Value::to_string))
        .bind(write.opened_at)
        .bind(record.as_ref().map(ms_of))
        .bind(fields.as_ref().map(Value::to_string))
        .bind(write.older.is_some())
        .bind(write.reset)
        .execute(&mut *tx)
        .await?;
        if let Some(seq) = write.seq {
            committed.push((thread, seq));
        }
    }
    tx.commit().await?;
    Ok(committed)
}

/// The control rows a window needs, found through small indexes (the key, `rows_control_run`,
/// `rows_control_live`) so the thread's timeline rows and their bodies are never scanned.
/// Binds: env, thread, the kinds loaded whole, the runs in scope, the message ids in view.
const CONTROL_ROWS: &str = "
WITH wanted(kind, id) AS (
  SELECT kind, id FROM rows WHERE env = ?1 AND thread = ?2
    AND kind IN (SELECT value FROM json_each(?3))
  UNION SELECT kind, id FROM rows INDEXED BY rows_control_live
    WHERE env = ?1 AND thread = ?2 AND ord IS NULL AND live = 1
  UNION SELECT kind, id FROM rows INDEXED BY rows_control_run
    WHERE env = ?1 AND thread = ?2 AND ord IS NULL AND run IN (SELECT value FROM json_each(?4))
  UNION SELECT 'messages', value FROM json_each(?5)
  -- A queued run has no row yet: its prompt and files live in its message.
  UNION SELECT 'messages', json_extract(body, '$.userMessageId') FROM rows INDEXED BY rows_control_live
    WHERE env = ?1 AND thread = ?2 AND ord IS NULL AND live = 1 AND kind = 'runs')
SELECT r.kind, r.id, r.ord, r.run, r.live, r.body FROM wanted w CROSS JOIN rows r
WHERE r.env = ?1 AND r.thread = ?2 AND r.kind = w.kind AND r.id = w.id AND r.ord IS NULL";

/// [`CONTROL_ROWS`] without its indexes: a scan of the thread, for a version 1 file read
/// without upgrading it.
pub(crate) const CONTROL_ROWS_SCAN: &str = "
SELECT kind, id, ord, run, live, body FROM rows
WHERE env = ?1 AND thread = ?2 AND ord IS NULL AND (
  kind IN (SELECT value FROM json_each(?3)) OR live = 1
  OR run IN (SELECT value FROM json_each(?4))
  OR (kind = 'messages' AND id IN (SELECT value FROM json_each(?5)))
  OR (kind = 'messages' AND id IN (SELECT json_extract(body, '$.userMessageId')
      FROM rows WHERE env = ?1 AND thread = ?2 AND kind = 'runs' AND live = 1)))";

/// The newest window of a thread's stored rows older than `before` (all when `None`), and the
/// control rows it needs: runs, requests and sessions whole; the rest of its runs, or live.
pub(crate) async fn read_window(
    pool: &SqlitePool,
    env: &str,
    thread: &str,
    before: Option<f64>,
    indexed: bool,
) -> Result<Option<Window>, sqlx::Error> {
    let head =
        sqlx::query("SELECT record, older, cursor FROM threads WHERE env = ? AND thread = ?")
            .bind(env)
            .bind(thread)
            .fetch_optional(pool)
            .await?;
    let Some(head) = head else {
        return Ok(None);
    };
    let record: Option<String> = head.get(0);
    let Some(record) = record.and_then(|text| serde_json::from_str::<Value>(&text).ok()) else {
        return Ok(None);
    };
    let newest = sqlx::query(
        "SELECT kind, id, ord, run, live, body FROM rows
         WHERE env = ? AND thread = ? AND ord IS NOT NULL AND ord < ?
         ORDER BY ord DESC LIMIT ?",
    )
    .bind(env)
    .bind(thread)
    .bind(before.unwrap_or(f64::MAX))
    .bind((MAX_ROWS + 1) as i64)
    .fetch_all(pool)
    .await?;
    let newest: Vec<(Row, usize)> = newest.iter().filter_map(stored_row).collect();
    let take = rows::window_len(&newest, MIN_ROWS, MIN_TURNS, MAX_ROWS, MAX_BYTES);
    let more_local = newest.len() > take;
    let mut timeline: Vec<Row> = newest.into_iter().take(take).map(|(row, _)| row).collect();
    timeline.reverse();

    let mut runs: Vec<String> = timeline.iter().filter_map(|row| row.run.clone()).collect();
    runs.sort();
    runs.dedup();
    let message_ids: Vec<&str> = timeline
        .iter()
        .filter_map(|row| row.body["messageId"].as_str())
        .collect();
    let cohort = serde_json::to_string(&runs).unwrap_or_default();
    let control = if before.is_none() {
        let attempts: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM rows WHERE env = ? AND thread = ? AND kind = 'attempts'
             AND run IN (SELECT value FROM json_each(?))",
        )
        .bind(env)
        .bind(thread)
        .bind(&cohort)
        .fetch_all(pool)
        .await?;
        let mut scope = runs.clone();
        scope.extend(attempts);
        let always = serde_json::to_string(&rows::ALWAYS).unwrap_or_default();
        sqlx::query(if indexed {
            CONTROL_ROWS
        } else {
            CONTROL_ROWS_SCAN
        })
        .bind(env)
        .bind(thread)
        .bind(always)
        .bind(serde_json::to_string(&scope).unwrap_or_default())
        .bind(serde_json::to_string(&message_ids).unwrap_or_default())
        .fetch_all(pool)
        .await?
    } else {
        // An older page needs only its subagent records, as a server history page.
        sqlx::query(
            "SELECT kind, id, ord, run, live, body FROM rows
             WHERE env = ? AND thread = ? AND kind = 'subagents' AND run IN (SELECT value FROM json_each(?))",
        )
        .bind(env)
        .bind(thread)
        .bind(&cohort)
        .fetch_all(pool)
        .await?
    };
    Ok(Some(Window {
        record,
        timeline,
        control: control
            .iter()
            .filter_map(stored_row)
            .map(|(row, _)| row)
            .collect(),
        more_local,
        older: head.get(1),
        cursor: head.get(2),
        page: None,
    }))
}

fn stored_row(row: &sqlx::sqlite::SqliteRow) -> Option<(Row, usize)> {
    let body: String = row.get(5);
    let size = body.len();
    Some((
        Row {
            kind: row.get(0),
            id: row.get(1),
            ord: row.get(2),
            run: row.get(3),
            live: row.get(4),
            body: serde_json::from_str(&body).ok()?,
        },
        size,
    ))
}

/// The thread list saved for `env`, as `LinkedShellSnapshot` JSON.
/// A subagent of one of this device's threads that runs on another machine and is still at work
/// (pending, running or waiting), from the stored `subagents` rows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteChildWork {
    /// The thread that delegated it, on this row's environment.
    pub parent_thread_id: String,
    /// The environment it runs in, as the parent's server named it.
    pub environment_id: String,
    /// Its thread there.
    pub thread_id: String,
}

/// The remote subagents still at work that the device holds, for every environment it stored
/// threads of: a parent whose own machine sleeps (its engine stopped) still counts. The rows
/// persist, so this answers across a relaunch and while the child's machine is not connected.
pub(crate) async fn active_remote_children(
    pool: &SqlitePool,
) -> Result<Vec<RemoteChildWork>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT thread,
                json_extract(body, '$.remoteChild.environmentId'),
                json_extract(body, '$.remoteChild.threadId')
         FROM rows
         WHERE kind = 'subagents'
           AND json_extract(body, '$.status') IN ('pending', 'running', 'waiting')
           AND json_extract(body, '$.remoteChild.environmentId') IS NOT NULL
           AND json_extract(body, '$.remoteChild.threadId') IS NOT NULL",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|row| RemoteChildWork {
            parent_thread_id: row.get(0),
            environment_id: row.get(1),
            thread_id: row.get(2),
        })
        .collect())
}

pub(crate) async fn read_shell(
    pool: &SqlitePool,
    env: &str,
) -> Result<Option<Vec<u8>>, sqlx::Error> {
    sqlx::query_scalar("SELECT body FROM shells WHERE env = ?")
        .bind(env)
        .fetch_optional(pool)
        .await
}

pub(crate) async fn write_shell(
    pool: &SqlitePool,
    env: &str,
    body: &[u8],
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT OR REPLACE INTO shells (env, body) VALUES (?, ?)")
        .bind(env)
        .bind(body)
        .execute(pool)
        .await
        .map(|_| ())
}

pub(crate) async fn image(
    pool: &SqlitePool,
    env: &str,
    thread: &str,
    version: &str,
) -> Result<Option<Vec<u8>>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT bytes FROM attachment_images WHERE environment=? AND thread=? AND version=?",
    )
    .bind(env)
    .bind(thread)
    .bind(version)
    .fetch_optional(pool)
    .await
}

pub(crate) async fn save_image(
    pool: &SqlitePool,
    env: &str,
    thread: &str,
    version: &str,
    bytes: &[u8],
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("INSERT OR REPLACE INTO attachment_images(environment,thread,version,bytes) VALUES(?,?,?,?)")
        .bind(env).bind(thread).bind(version).bind(bytes).execute(&mut *tx).await?;
    let evicted = sqlx::query("DELETE FROM attachment_images WHERE position IN (SELECT position FROM (
        SELECT position, SUM(length(bytes)) OVER (ORDER BY position DESC) AS total FROM attachment_images
        ) WHERE total > 134217728)").execute(&mut *tx).await?.rows_affected();
    tx.commit().await?;
    if evicted > 0 {
        let _ = incremental_vacuum(pool).await;
    }
    Ok(())
}

pub(crate) async fn forget_image(
    pool: &SqlitePool,
    env: &str,
    thread: &str,
    version: &str,
) -> Result<(), sqlx::Error> {
    let removed =
        sqlx::query("DELETE FROM attachment_images WHERE environment=? AND thread=? AND version=?")
            .bind(env)
            .bind(thread)
            .bind(version)
            .execute(pool)
            .await?
            .rows_affected();
    if removed > 0 {
        let _ = incremental_vacuum(pool).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn free_pages(pool: &SqlitePool, rows: i64) {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE TABLE IF NOT EXISTS junk (b BLOB);
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {rows})
             INSERT INTO junk SELECT zeroblob(3000) FROM n;
             DELETE FROM junk;"
        )))
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    }

    /// A pass reclaims what the freelist holds, at most [`INCREMENTAL_VACUUM_PAGES`]; passes
    /// stop once it is empty, or when a file that is not `INCREMENTAL` frees nothing.
    #[tokio::test(flavor = "current_thread")]
    async fn incremental_vacuum_is_sized_from_the_freelist_and_bounded() {
        let pool = open(Path::new(IN_MEMORY))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let count = |pool: SqlitePool| async move {
            freelist_count(&pool)
                .await
                .unwrap_or_else(|e| panic!("{e}"))
        };
        free_pages(&pool, 1500).await;
        let free = count(pool.clone()).await;
        assert!(free > INCREMENTAL_VACUUM_PAGES, "{free} free pages");
        assert!(
            incremental_vacuum(&pool)
                .await
                .unwrap_or_else(|e| panic!("{e}"))
        );
        assert_eq!(
            count(pool.clone()).await,
            free - INCREMENTAL_VACUUM_PAGES,
            "bounded"
        );
        assert!(
            !incremental_vacuum(&pool)
                .await
                .unwrap_or_else(|e| panic!("{e}"))
        );
        assert_eq!(count(pool.clone()).await, 0, "the rest in the next pass");
        assert!(
            !incremental_vacuum(&pool)
                .await
                .unwrap_or_else(|e| panic!("{e}"))
        );

        let none = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().in_memory(true))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        free_pages(&none, 100).await;
        assert!(count(none.clone()).await > 0);
        assert!(
            !incremental_vacuum(&none)
                .await
                .unwrap_or_else(|e| panic!("{e}")),
            "no progress, no next pass"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn active_remote_children_lists_only_live_children_on_other_machines() {
        let pool = open(Path::new(IN_MEMORY))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let insert = |thread: &str, id: &str, body: serde_json::Value| {
            sqlx::query("INSERT INTO rows (env, thread, kind, id, body) VALUES ('agent', ?, 'subagents', ?, ?)")
                .bind(thread.to_owned())
                .bind(id.to_owned())
                .bind(body.to_string())
        };
        let remote =
            |env: &str, thread: &str| serde_json::json!({"environmentId": env, "threadId": thread});
        for (thread, id, body) in [
            (
                "parent-a",
                "s1",
                serde_json::json!({"status": "running", "remoteChild": remote("inst-dlf", "child-1")}),
            ),
            (
                "parent-b",
                "s2",
                serde_json::json!({"status": "waiting", "remoteChild": remote("inst-dlf", "child-2")}),
            ),
            (
                "parent-a",
                "s3",
                serde_json::json!({"status": "completed", "remoteChild": remote("inst-dlf", "child-3")}),
            ),
            ("parent-a", "s4", serde_json::json!({"status": "running"})),
        ] {
            insert(thread, id, body)
                .execute(&pool)
                .await
                .unwrap_or_else(|e| panic!("{e}"));
        }
        let mut found = active_remote_children(&pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        found.sort_by(|a, b| a.thread_id.cmp(&b.thread_id));
        let ids: Vec<(&str, &str, &str)> = found
            .iter()
            .map(|w| {
                (
                    w.parent_thread_id.as_str(),
                    w.environment_id.as_str(),
                    w.thread_id.as_str(),
                )
            })
            .collect();
        assert_eq!(
            ids,
            [
                ("parent-a", "inst-dlf", "child-1"),
                ("parent-b", "inst-dlf", "child-2")
            ]
        );
        // Another environment's rows count too: its engine may be stopped while it sleeps.
        sqlx::query(
            "INSERT INTO rows (env, thread, kind, id, body) VALUES ('sleeping', 'parent-c', 'subagents', 's5', ?)",
        )
        .bind(
            serde_json::json!({"status": "running", "remoteChild": remote("inst-b", "child-5")})
                .to_string(),
        )
        .execute(&pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
        let all = active_remote_children(&pool).await.unwrap_or_default();
        assert!(all.iter().any(|w| w.thread_id == "child-5"), "{all:?}");
    }
}
