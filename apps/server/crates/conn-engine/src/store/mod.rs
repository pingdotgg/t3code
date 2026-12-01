//! The SQLite store: the event log, the projections the streams read, command receipts.
//!
//! One WAL writer connection plus a small pool of read-only WAL reader connections. Every write
//! runs inside a [`Tx`]: a command or a batch of provider events appends events, each event
//! updates the projection in the same transaction, and the commit recomputes the shell rows it
//! touched. Slow reads (`bounded_thread`, `searchThreads`, `shell_snapshot`, `thread_transcript`,
//! `thread_outline`) run on [`ReadPool`] so they never block live streaming commits. Nothing here
//! keeps a thread's history in memory; snapshots and replays read it back from SQLite.
//!
//! Settings: WAL, `synchronous=NORMAL` (no fsync per commit), 4 MiB writer / 2 MiB reader page
//! cache, no mmap, and per-connection prepared statement caching (`prepare_cached`).

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::Value;

mod changes;
mod lease;
mod projects;
mod read_pool;
mod read_shell;
mod read_thread;
mod receipts;
mod schema;
mod search;
mod starts;
mod timeline;
mod tx_read;
mod wakes;
mod write;

#[cfg(test)]
mod tests;

pub(crate) use lease::{Lease, NOT_OWNER, lease_guard, owns};
pub(crate) use projects::new_project;
pub(crate) use read_pool::ReadPool;
#[cfg(test)]
pub(crate) use receipts::RECEIPT_SQL;
pub(crate) use receipts::{Receipt, ReceiptKey, ReceiptOwner, StoredOwner};
pub(crate) use search::{readable_search_text, refold_message_search};
#[cfg(test)]
pub(crate) use timeline::TRANSCRIPT_INTERRUPTS_SQL;
pub(crate) use timeline::TRANSCRIPT_ITEMS_SQL;
pub(crate) use tx_read::CaptureFolder;
pub(crate) use wakes::ThreadWakes;
pub(crate) use write::{Draft, Instance};

use lease::Owner;
use schema::{ROW_EVENT_TYPES, SCHEMA, migrate};
use starts::StartLedger;

pub(crate) type StoreResult<T> = Result<T, String>;

/// Per-connection prepared statement cache capacity (`rusqlite` `cache` feature).
const STMT_CACHE_CAPACITY: usize = 64;

fn err(e: rusqlite::Error) -> String {
    format!("store: {e}")
}

/// A stored JSON column. The engine wrote it, so bad JSON is a broken store, not a value.
fn parse(text: String) -> StoreResult<Value> {
    serde_json::from_str(&text).map_err(|e| format!("store: a stored row is not JSON: {e}"))
}

/// Every row of a one-column JSON query; the first row error fails the read.
fn json_rows(rows: impl Iterator<Item = rusqlite::Result<String>>) -> StoreResult<Vec<Value>> {
    rows.map(|row| row.map_err(err).and_then(parse)).collect()
}

/// Every row of a text-and-JSON query.
fn keyed_rows(
    rows: impl Iterator<Item = rusqlite::Result<(String, String)>>,
) -> StoreResult<Vec<(String, Value)>> {
    rows.map(|row| {
        let (key, body) = row.map_err(err)?;
        Ok((key, parse(body)?))
    })
    .collect()
}

pub(crate) struct Store {
    conn: Connection,
    next_seq: u64,
    /// See [`Store::imported_through`].
    imported_through: u64,
    /// Every transaction's `now` (`EngineConfig::clock`).
    clock: std::sync::Arc<dyn crate::clock::Clock>,
    /// `EngineConfig::zone`.
    pub(crate) zone: jiff::tz::TimeZone,
    /// `EngineConfig::host`: the queue start asks it whether a run's provider is enabled.
    pub(crate) host: Option<std::sync::Arc<dyn crate::EngineHost>>,
    /// A title generator is configured, so commands may ask for titles.
    pub(crate) generates_titles: bool,
    /// The provider instances, so a command can tell an instance's driver ([`Tx::driver`]).
    pub(crate) providers: conn_provider::ProviderSet,
    /// Which runs' provider starts were accepted or abandoned. In memory: a restart starts
    /// every active run again, so nothing here outlives the process.
    starts: StartLedger,
    /// Set when attention events are on (`attention.rs`); raised after a commit that wrote one.
    pub(crate) attention: Option<std::sync::Arc<tokio::sync::Notify>>,
    /// Set when thread pushes are on (`thread_push.rs`); raised after a commit that wrote a row.
    pub(crate) thread_push: Option<std::sync::Arc<tokio::sync::Notify>>,
    /// Raised after a commit that wrote outbox rows (`outbox.rs`): the effect worker wakes.
    pub(crate) effects_wake: std::sync::Arc<tokio::sync::Notify>,
    /// The latest committed sequence, sent by the commit itself (T3's `EventSink` publishes
    /// after its transaction), so a caller that goes away cannot keep clients from seeing it.
    pub(crate) published: std::sync::Arc<tokio::sync::watch::Sender<u64>>,
    /// The sequence of the last commit that wrote a shell change, for shell streams: most
    /// commits (a streamed item, a node update) change no shell row.
    pub(crate) shell_published: std::sync::Arc<tokio::sync::watch::Sender<u64>>,
    /// One wake per subscribed thread, raised by a commit that appended to that thread.
    pub(crate) thread_wakes: std::sync::Arc<ThreadWakes>,
    pub(crate) limit_recovery_wake: std::sync::Arc<tokio::sync::Notify>,
    /// The engine that may write here ([`Store::take_ownership`]); `None` for a store opened
    /// without an engine.
    owner: Option<Owner>,
    /// Test hook: the next settlements fail with an I/O error.
    #[cfg(test)]
    pub(crate) settle_faults: std::cell::Cell<u32>,
}

/// The last sequence the database holds.
fn stored_high(conn: &Connection) -> StoreResult<u64> {
    let high: i64 = conn
        .prepare_cached(
            "SELECT MAX(COALESCE((SELECT MAX(seq) FROM events), 0),
                        COALESCE((SELECT MAX(seq) FROM shell_changes), 0),
                        COALESCE((SELECT MAX(sequence) FROM receipts), 0),
                        COALESCE((SELECT value FROM meta WHERE key = 'imported_through'), 0))",
        )
        .map_err(err)?
        .query_row([], |row| row.get(0))
        .map_err(err)?;
    Ok(high.max(0) as u64)
}

/// A read-only view of one consistent WAL snapshot (or the writer connection in tests).
pub(crate) struct StoreRead<'a> {
    conn: &'a Connection,
    high: u64,
    imported_through: u64,
    clock: &'a dyn crate::clock::Clock,
}

impl StoreRead<'_> {
    pub(crate) fn raw(&self) -> &Connection {
        self.conn
    }

    pub(crate) fn high_water(&self) -> u64 {
        self.high
    }

    pub(crate) fn imported_through(&self) -> u64 {
        self.imported_through
    }

    pub(crate) fn now_millis(&self) -> u64 {
        self.clock.now_millis()
    }

    /// One JSON column per row.
    pub(crate) fn query_json(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> StoreResult<Vec<Value>> {
        let mut stmt = self.conn.prepare_cached(sql).map_err(err)?;
        let rows = json_rows(
            stmt.query_map(args, |row| row.get::<_, String>(0))
                .map_err(err)?,
        )?;
        Ok(rows)
    }

    /// One text column per row.
    pub(crate) fn query_rows_text(&self, sql: &str) -> StoreResult<Vec<String>> {
        let mut stmt = self.conn.prepare_cached(sql).map_err(err)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(err)?;
        Ok(rows)
    }

    /// A text column and a JSON column per row.
    pub(crate) fn query_rows(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> StoreResult<Vec<(String, Value)>> {
        let mut stmt = self.conn.prepare_cached(sql).map_err(err)?;
        let rows = stmt
            .query_map(args, |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(err)?;
        keyed_rows(rows)
    }
}

/// One atomic write. Reads inside it see its own appends.
pub(crate) struct Tx<'a> {
    tx: Transaction<'a>,
    /// The store's counter. Written only after the commit succeeds, so a failed or dropped
    /// write gives back the sequences it took.
    store_seq: &'a mut u64,
    /// The next sequence inside this write.
    next_seq: u64,
    start: u64,
    now: String,
    /// Threads whose shell row may have changed, with the last sequence that touched them.
    touched: Vec<(String, u64)>,
    pub(crate) generates_titles: bool,
    providers: &'a conn_provider::ProviderSet,
    starts: &'a mut StartLedger,
    /// The ledger as this write changed it; it replaces the store's on commit only.
    starts_changed: Option<StartLedger>,
    /// See [`Store::attention`].
    attention: Option<std::sync::Arc<tokio::sync::Notify>>,
    attention_written: bool,
    /// See [`Store::thread_push`].
    thread_push: Option<std::sync::Arc<tokio::sync::Notify>>,
    thread_push_written: bool,
    effects_wake: std::sync::Arc<tokio::sync::Notify>,
    effects_written: bool,
    published: std::sync::Arc<tokio::sync::watch::Sender<u64>>,
    shell_published: std::sync::Arc<tokio::sync::watch::Sender<u64>>,
    shell_written: bool,
    thread_wakes: std::sync::Arc<ThreadWakes>,
    /// Threads this write appended an event to, for their wakes.
    appended: Vec<String>,
    limit_recovery_wake: std::sync::Arc<tokio::sync::Notify>,
    owner: Option<Owner>,
    now_ms: u64,
    zone: jiff::tz::TimeZone,
    host: Option<std::sync::Arc<dyn crate::EngineHost>>,
    /// The command id [`Tx::reserve`] took, whose receipt the commit completes.
    reserved: Option<String>,
}

impl Store {
    pub(crate) fn open(path: &Path) -> StoreResult<Self> {
        let conn = Connection::open(path).map_err(err)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA cache_size=-4096;
             PRAGMA mmap_size=0;
             PRAGMA journal_size_limit=4194304;",
        )
        .map_err(err)?;
        conn.set_prepared_statement_cache_capacity(STMT_CACHE_CAPACITY);
        conn.execute_batch(SCHEMA).map_err(err)?;
        // A thread's events that write no row (`thread_changes_after`).
        conn.execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS rowless_events_by_thread ON events(thread_id, seq)
             WHERE type NOT IN ({ROW_EVENT_TYPES})"
        ))
        .map_err(err)?;
        conn.execute_batch(crate::outline::CREATE_INDEX)
            .map_err(err)?;
        conn.execute_batch(crate::attention::SCHEMA).map_err(err)?;
        conn.execute_batch(crate::thread_push::SCHEMA)
            .map_err(err)?;
        conn.execute_batch(crate::outbox::SCHEMA).map_err(err)?;
        migrate(&conn)?;
        let high = stored_high(&conn)?;
        let imported_through: i64 = conn
            .query_row(
                "SELECT COALESCE((SELECT value FROM meta WHERE key = 'imported_through'), 0)",
                [],
                |row| row.get(0),
            )
            .map_err(err)?;
        Ok(Self {
            conn,
            imported_through: imported_through.max(0) as u64,
            next_seq: high + 1,
            clock: std::sync::Arc::new(crate::clock::SystemClock),
            zone: jiff::tz::TimeZone::UTC,
            host: None,
            generates_titles: false,
            providers: conn_provider::ProviderSet::default(),
            starts: StartLedger::default(),
            attention: None,
            thread_push: None,
            effects_wake: std::sync::Arc::default(),
            published: std::sync::Arc::new(tokio::sync::watch::Sender::new(high)),
            shell_published: std::sync::Arc::new(tokio::sync::watch::Sender::new(high)),
            thread_wakes: std::sync::Arc::default(),
            limit_recovery_wake: Default::default(),
            owner: None,
            #[cfg(test)]
            settle_faults: std::cell::Cell::new(0),
        })
    }

    /// `EXPLAIN QUERY PLAN` details, one per step, for tests that prove an index is used.
    #[cfg(test)]
    pub(crate) fn query_plan(&self, sql: &str, args: impl rusqlite::Params) -> Vec<String> {
        let explain = format!("EXPLAIN QUERY PLAN {sql}");
        let Ok(mut stmt) = self.conn.prepare(&explain) else {
            return vec![];
        };
        stmt.query_map(args, |row| row.get::<_, String>(3))
            .and_then(|rows| rows.collect())
            .unwrap_or_default()
    }

    /// The connection, outside any write: the attention outbox reads and deletes its own rows.
    pub(crate) fn raw(&self) -> &Connection {
        &self.conn
    }

    pub(crate) fn set_clock(&mut self, clock: std::sync::Arc<dyn crate::clock::Clock>) {
        self.clock = clock;
    }

    /// Now, by the engine's clock, in milliseconds since the epoch.
    pub(crate) fn now_millis(&self) -> u64 {
        self.clock.now_millis()
    }

    /// The sequence of the last committed change.
    pub(crate) fn high_water(&self) -> u64 {
        self.next_seq - 1
    }

    /// The T3 import boundary (`t3_import.rs`), 0 when this store was never imported. A cursor
    /// at or below it may come from the T3 server, whose rows have no events here.
    pub(crate) fn imported_through(&self) -> u64 {
        self.imported_through
    }

    pub(crate) fn tx(&mut self) -> StoreResult<Tx<'_>> {
        let start = self.next_seq;
        let generates_titles = self.generates_titles;
        let now_ms = self.clock.now_millis();
        Ok(Tx {
            zone: self.zone.clone(),
            host: self.host.clone(),
            reserved: None,
            attention: self.attention.clone(),
            attention_written: false,
            thread_push: self.thread_push.clone(),
            thread_push_written: false,
            effects_wake: self.effects_wake.clone(),
            effects_written: false,
            published: self.published.clone(),
            shell_published: self.shell_published.clone(),
            shell_written: false,
            thread_wakes: self.thread_wakes.clone(),
            appended: Vec::new(),
            limit_recovery_wake: self.limit_recovery_wake.clone(),
            owner: self.owner.clone(),
            now_ms,
            generates_titles,
            providers: &self.providers,
            starts: &mut self.starts,
            starts_changed: None,
            tx: self.conn.transaction().map_err(err)?,
            store_seq: &mut self.next_seq,
            next_seq: start,
            start,
            now: conn_support::time::iso_from_ms(now_ms),
            touched: Vec::new(),
        })
    }

    /// Read-only view backed by this writer connection at [`Self::high_water`].
    pub(crate) fn reader(&self) -> StoreRead<'_> {
        StoreRead {
            conn: &self.conn,
            high: self.high_water(),
            imported_through: self.imported_through,
            clock: self.clock.as_ref(),
        }
    }

    #[cfg(test)]
    pub(crate) fn query_json(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> StoreResult<Vec<Value>> {
        self.reader().query_json(sql, args)
    }

    pub(crate) fn query_rows_text(&self, sql: &str) -> StoreResult<Vec<String>> {
        self.reader().query_rows_text(sql)
    }

    /// Moves the write-ahead log into the file and empties it.
    pub(crate) fn checkpoint(&self) -> StoreResult<()> {
        self.conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(err)
    }
}

fn thread(conn: &Connection, thread_id: &str) -> StoreResult<Option<Value>> {
    conn.prepare_cached("SELECT thread FROM threads WHERE id = ?1 AND deleted = 0")
        .map_err(err)?
        .query_row([thread_id], |row| row.get::<_, String>(0))
        .optional()
        .map_err(err)?
        .map(parse)
        .transpose()
}

fn entities(conn: &Connection, thread_id: &str, kind: &str) -> StoreResult<Vec<Value>> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = ?2 ORDER BY first_seq",
        )
        .map_err(err)?;
    let rows = json_rows(
        stmt.query_map(params![thread_id, kind], |row| row.get::<_, String>(0))
            .map_err(err)?,
    )?;
    Ok(rows)
}
