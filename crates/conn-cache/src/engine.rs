//! The one thread engine both native apps use. Per environment it owns the device rows (through
//! one database task), the kept set, catch-up, and the threads held in memory.
//!
//! - One event path: [`Engine::handle`] reduces a thread held in memory and always queues the
//!   change for the database task.
//! - The database task commits everything queued in one transaction, then moves each thread's
//!   resume cursor ([`Connection::set_thread_cursor`]); a cursor never runs ahead of its rows.
//! - Opening a thread reads its newest window from the device through the same task, after the
//!   writes queued before it, while later stream items wait in a buffer for the window.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;

use conn_client::Connection;
use conn_contract::{
    OrchestrationV2ThreadHistoryPage, OrchestrationV2ThreadStreamItem as Item, from_json,
};
use conn_state::{ShellState, ThreadActivity, ThreadState, parse_iso8601_epoch_ms};
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;
use tokio::sync::{mpsc, oneshot};

use crate::db::{self, ServerPage, ThreadIndex, ThreadWrite, Window};
use crate::rows::{self, Change, OWN};

/// How long the database task gathers writes before it commits them, unless a read comes.
const WRITE_WINDOW: std::time::Duration = std::time::Duration::from_millis(200);

/// Read turns the database task serves in a row while reads keep coming, before a queued shell
/// save, vacuum pass and flush get their turn.
const MAX_READ_TURNS: u32 = 4;

/// How often a changed thread list is saved at most. It is megabytes, and only a cache.
const SHELL_SAVE_EVERY: std::time::Duration = std::time::Duration::from_secs(30);

/// Default cap on live background kept-set subscriptions (non-open threads). Open threads
/// are always subscribed; older idle threads keep their device rows and catch up via
/// `changesAfterSequence` when opened.
const DEFAULT_MAX_BACKGROUND_SUBSCRIPTIONS: usize = 20;

/// Client-side retention and live-subscription limits.
#[derive(Clone, Copy, Debug)]
pub struct Settings {
    /// Threads kept in memory after they close; `None` keeps every kept thread.
    pub threads_in_memory: Option<usize>,
    /// Maximum non-open kept threads subscribed live in the background; `None` disables the cap.
    pub max_background_subscriptions: Option<usize>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            threads_in_memory: Some(3),
            max_background_subscriptions: Some(DEFAULT_MAX_BACKGROUND_SUBSCRIPTIONS),
        }
    }
}

/// Image bytes on the device, by environment, thread and version.
#[derive(Clone, Debug)]
pub struct Images {
    pool: SqlitePool,
    env: String,
}

impl Images {
    /// # Errors
    /// Returns the database read error.
    pub async fn get(&self, thread: &str, version: &str) -> Result<Option<Vec<u8>>, sqlx::Error> {
        db::image(&self.pool, &self.env, thread, version).await
    }

    /// # Errors
    /// Returns the database write error.
    pub async fn save(&self, thread: &str, version: &str, bytes: &[u8]) -> Result<(), sqlx::Error> {
        db::save_image(&self.pool, &self.env, thread, version, bytes).await
    }

    /// # Errors
    /// Returns the database write error.
    pub async fn forget(&self, thread: &str, version: &str) -> Result<(), sqlx::Error> {
        db::forget_image(&self.pool, &self.env, thread, version).await
    }
}

enum Job {
    Write(String, ThreadWrite),
    /// The thread list to save; the task writes it as `LinkedShellSnapshot` JSON.
    Shell(Box<ShellState>),
    Read {
        thread: String,
        before: Option<f64>,
        reply: oneshot::Sender<Option<Window>>,
    },
    /// Resolves after all writes, reads, and shell saves queued before it complete.
    Flush(oneshot::Sender<()>),
}

struct Held {
    state: ThreadState,
    /// The lowest timeline place in memory; rows below it stay on the device.
    floor: Option<f64>,
    more_local: bool,
    older: Option<String>,
    /// Where its first rows came from, for the `sync.open_drawn` line.
    source: &'static str,
    /// Changes when a fresh window replaces the rows, so an older page asked for before is
    /// not put on top of the new window.
    generation: u64,
}

struct BufferedItem {
    item: Item,
    snapshot_floor: Option<f64>,
    own_row: Option<(String, Option<f64>)>,
}

/// A window on its way from the device, for [`Engine::finish_open`] or [`Engine::finish_older`].
pub type Pending = oneshot::Receiver<Option<Window>>;

type Committed = std::sync::Arc<std::sync::Mutex<HashMap<String, i64>>>;

/// One environment's threads.
pub struct Engine {
    env: String,
    connection: Connection,
    jobs: mpsc::UnboundedSender<Job>,
    pool: SqlitePool,
    settings: Settings,
    index: HashMap<String, ThreadIndex>,
    held: HashMap<String, Held>,
    /// Stream items for threads whose window is being read, applied once it arrives, each
    /// carrying its snapshot floor and own timeline row identity/ordinal for floor filtering.
    loading: HashMap<String, Vec<BufferedItem>>,
    open: Vec<String>,
    /// Closed threads still in memory, newest first.
    recent: VecDeque<String>,
    /// Subscribed threads and their catch-up rank.
    subscribed: HashMap<String, u32>,
    /// Active subscription generation per thread: incremented whenever a thread's stream is
    /// started or replaced so stale in-flight items from an older stream cannot mutate state
    /// or clear `resetting`, `stale`, or `catching_up`.
    sub_generation: HashMap<String, u64>,
    next_sub_generation: u64,
    /// The threads the last [`Self::update_kept`] keeps on the device apart from being open;
    /// `None` before the first.
    kept: Option<HashSet<String>>,
    /// The capped subset of [`Self::kept`] that stays live-subscribed in the background; `None`
    /// before the first [`Self::update_kept`].
    live_kept: Option<HashSet<String>>,
    /// Thread IDs the server explicitly refused as missing/deleted; skipped by [`Self::update_kept`]
    /// so shell bursts never re-subscribe them until explicitly opened again.
    missing: HashSet<String>,
    /// Each thread's sequence as the database task last committed it: where a thread that left
    /// its stream resumes.
    committed: Committed,
    /// Threads whose stream sent something this client cannot read: their cursor stays put.
    stale: HashSet<String>,
    /// Threads whose rows a rollback hid: they wait for a fresh window.
    resetting: HashSet<String>,
    /// Threads (re)subscribed whose `synchronized` has not come yet.
    catching_up: HashSet<String>,
    /// Older pages on their way, by thread, with the window generation they were asked for.
    older_in_flight: HashMap<String, u64>,
    /// The thread list saved on the device, until the app takes it to draw before the server
    /// answers.
    saved_shell: Option<ShellState>,
    shell_saved_at: Option<std::time::Instant>,
    /// The shell sequence last saved: an unchanged list is not written again.
    shell_saved_sequence: Option<Option<i64>>,
    next_generation: u64,
    runtime: tokio::runtime::Handle,
    perf: Perf,
}

/// Bookkeeping for the `sync.open_current` and `sync.kept_current` lines (`conn_client::perf`).
#[derive(Default)]
struct Perf {
    /// Open threads whose `synchronized` waits for their window.
    current_on_load: HashSet<String>,
    synchronized: HashSet<String>,
    kept_ranked: bool,
    kept_logged: bool,
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Engine")
            .field("env", &self.env)
            .field("held", &self.held.len())
            .field("subscribed", &self.subscribed.len())
            .finish_non_exhaustive()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

impl Engine {
    /// Opens the device database at `path` for environment `env` and starts its task on the
    /// current Tokio runtime.
    ///
    /// # Errors
    /// Returns the filesystem or database error.
    pub async fn open(
        path: &Path,
        env: &str,
        connection: Connection,
        settings: Settings,
    ) -> Result<Self, sqlx::Error> {
        let pool = db::open(path).await?;
        let index = db::read_index(&pool, env).await?;
        let saved_shell = db::read_shell(&pool, env)
            .await?
            .and_then(|bytes| saved_shell(&bytes, env));
        let (jobs, rx) = mpsc::unbounded_channel();
        // The cursors on the device are committed: a thread resumes only from one of those.
        let committed: Committed = std::sync::Arc::new(std::sync::Mutex::new(
            index
                .iter()
                .filter_map(|(id, ix)| Some((id.clone(), ix.cursor?)))
                .collect(),
        ));
        tokio::spawn(run(
            pool.clone(),
            env.to_owned(),
            connection.clone(),
            rx,
            committed.clone(),
        ));
        Ok(Self {
            env: env.to_owned(),
            connection,
            jobs,
            pool,
            settings,
            index,
            saved_shell,
            shell_saved_at: None,
            shell_saved_sequence: None,
            held: HashMap::new(),
            loading: HashMap::new(),
            open: vec![],
            recent: VecDeque::new(),
            subscribed: HashMap::new(),
            sub_generation: HashMap::new(),
            next_sub_generation: 1,
            kept: None,
            live_kept: None,
            missing: HashSet::new(),
            committed,
            stale: HashSet::new(),
            resetting: HashSet::new(),
            catching_up: HashSet::new(),
            older_in_flight: HashMap::new(),
            next_generation: 1,
            runtime: tokio::runtime::Handle::current(),
            perf: Perf::default(),
        })
    }

    /// [`Self::open`] on a database in memory, for when the file cannot be opened: the app
    /// still draws and catches up its threads, and keeps nothing across a relaunch.
    ///
    /// # Errors
    /// Returns the database error.
    pub async fn open_in_memory(
        env: &str,
        connection: Connection,
        settings: Settings,
    ) -> Result<Self, sqlx::Error> {
        Self::open(Path::new(db::IN_MEMORY), env, connection, settings).await
    }

    /// The remote subagents still at work among the device's stored threads, of every
    /// environment (all engines share one database), so a parent whose machine sleeps still
    /// counts (see [`crate::RemoteChildWork`]). Runs on any Tokio runtime.
    pub fn active_remote_children(
        &self,
    ) -> impl std::future::Future<Output = Result<Vec<crate::RemoteChildWork>, sqlx::Error>>
    + Send
    + 'static
    + use<> {
        let pool = self.pool.clone();
        async move { db::active_remote_children(&pool).await }
    }

    #[must_use]
    pub fn images(&self) -> Images {
        Images {
            pool: self.pool.clone(),
            env: self.env.clone(),
        }
    }

    #[must_use]
    pub fn environment(&self) -> &str {
        &self.env
    }

    pub fn set_settings(&mut self, settings: Settings) {
        self.settings = settings;
        self.evict();
    }

    /// The thread as the screen draws it, when it is in memory.
    #[must_use]
    pub fn thread(&self, id: &str) -> Option<&ThreadState> {
        self.held.get(id).map(|held| &held.state)
    }

    pub fn thread_mut(&mut self, id: &str) -> Option<&mut ThreadState> {
        self.held.get_mut(id).map(|held| &mut held.state)
    }

    /// Threads in memory.
    pub fn threads(&self) -> impl Iterator<Item = (&String, &ThreadState)> {
        self.held.iter().map(|(id, held)| (id, &held.state))
    }

    /// Where a thread in memory got its first rows: `device` or `server`.
    #[must_use]
    pub fn source(&self, id: &str) -> Option<&'static str> {
        self.held.get(id).map(|held| held.source)
    }

    /// Whether the device holds rows for the thread.
    #[must_use]
    pub fn stored(&self, id: &str) -> bool {
        self.index.get(id).is_some_and(|ix| ix.cursor.is_some())
    }

    #[must_use]
    pub fn is_loading(&self, id: &str) -> bool {
        self.loading.contains_key(id)
    }

    fn write(&self, thread: &str, write: ThreadWrite) {
        let _ = self.jobs.send(Job::Write(thread.to_owned(), write));
    }

    fn allocate_sub_generation(&mut self, thread: &str) -> u64 {
        let generation = self.next_sub_generation;
        self.next_sub_generation = self.next_sub_generation.wrapping_add(1).max(1);
        self.sub_generation.insert(thread.to_owned(), generation);
        generation
    }

    /// Whether `generation` matches the active subscription of `thread` (`None` is always
    /// accepted for synthetic/untagged items).
    #[must_use]
    pub fn is_current_generation(&self, thread: &str, generation: Option<u64>) -> bool {
        generation.is_none_or(|expected| self.sub_generation.get(thread).copied() == Some(expected))
    }

    /// The one event path for untagged/synthetic items. Returns whether the thread in memory changed.
    pub fn handle(&mut self, thread: &str, item: Item) -> bool {
        self.handle_for(thread, None, item)
    }

    /// The one event path for stream items carrying their subscription `generation`.
    /// Stale items from a superseded stream are ignored and cannot clear `resetting`, `stale`,
    /// or `catching_up`. Returns whether the thread in memory changed.
    pub fn handle_for(&mut self, thread: &str, generation: Option<u64>, item: Item) -> bool {
        if !self.is_current_generation(thread, generation) {
            return false;
        }
        let mut write = ThreadWrite::default();
        let mut forget = false;
        let mut snapshot_floor: Option<f64> = None;
        // The thread's own timeline row this event replaces: its id and place.
        let mut own_row: Option<(String, Option<f64>)> = None;
        match &item {
            Item::Synchronized(_) => {}
            Item::Snapshot(snapshot) => {
                let mut projection =
                    serde_json::to_value(&snapshot.projection).unwrap_or(Value::Null);
                write.reset = true;
                write.record = Some(
                    projection
                        .get_mut("thread")
                        .map_or(Value::Null, Value::take),
                );
                for row in rows::snapshot_rows(thread, projection) {
                    snapshot_floor = match (snapshot_floor, row.ord) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (a, b) => a.or(b),
                    };
                    write.put(row);
                }
                write.seq = Some(snapshot.snapshot_sequence);
                write.older = Some(snapshot.history_cursor.clone().flatten());
            }
            Item::Event(event) => {
                let value = serde_json::to_value(&event.event).unwrap_or(Value::Null);
                write.seq = Some(event.sequence);
                match rows::change_of(value) {
                    Change::Row(row) => {
                        if row.kind == "runs" && row.body["status"] == "rolled_back" {
                            self.reset(thread);
                        }
                        if row.kind == OWN {
                            own_row = Some((row.id.clone(), row.ord));
                        }
                        let floor = self.index.get(thread).and_then(|ix| ix.floor);
                        let below = row.kind == OWN
                            && floor.is_some_and(|floor| row.ord.is_some_and(|ord| ord < floor));
                        if !below {
                            write.put(row);
                        }
                    }
                    Change::Delete { kind, id } => {
                        write.rows.insert((kind.to_owned(), id), None);
                    }
                    Change::Record(record) => write.record = Some(record),
                    Change::RecordFields(fields) => write.record_fields = Some(fields),
                    Change::ThreadDeleted => forget = true,
                    Change::Nothing => {}
                }
            }
            Item::Event2(event) => write.seq = Some(event.sequence),
        }
        if let Item::Snapshot(_) = &item {
            // A fresh window replaces everything: nothing hidden or unread is left.
            self.resetting.remove(thread);
            self.stale.remove(thread);
        }
        if forget {
            self.forget(thread, true);
        } else if !matches!(item, Item::Synchronized(_)) {
            if self.stale.contains(thread) {
                write.seq = None;
            }
            let entry = self.index.entry(thread.to_owned()).or_default();
            if let Some(record) = &write.record {
                entry.record = Some(record.clone());
            }
            if write.reset {
                entry.cursor = write.seq;
                entry.floor = snapshot_floor;
            } else if entry.floor.is_none() {
                entry.floor = write
                    .rows
                    .values()
                    .flatten()
                    .filter_map(|row| row.ord)
                    .reduce(f64::min);
            }
            self.write(thread, write);
        }
        let synchronized = matches!(item, Item::Synchronized(_));
        let caught_up = synchronized && self.catching_up.remove(thread);
        if synchronized && conn_client::perf::enabled() {
            self.note_synchronized(thread, caught_up);
        }
        if let Some(buffer) = self.loading.get_mut(thread) {
            buffer.push(BufferedItem {
                item,
                snapshot_floor,
                own_row,
            });
            return false;
        }
        let Some(held) = self.held.get_mut(thread) else {
            return false;
        };
        if let Item::Snapshot(snapshot) = &item {
            held.generation = self.next_generation;
            self.next_generation += 1;
            held.floor = snapshot_floor;
            held.more_local = false;
            held.older = snapshot.history_cursor.clone().flatten();
        }
        // An update of a row below the window stays on the device; drawing it at the end
        // would put an old row under the newest.
        if let Some(floor) = held.floor
            && let Some((id, ord)) = &own_row
            && ord.is_some_and(|ord| ord < floor)
            && !held.state.entries.iter().any(|entry| entry.id() == id)
        {
            return false;
        }
        let changed = held.state.apply(item);
        if self.perf.current_on_load.remove(thread) {
            conn_client::perf::open_current(thread);
        }
        changed
    }

    /// Notes a thread's `synchronized` for the `sync.*` lines. An open thread whose catch-up it
    /// ends is current once the item is applied: now, or when its window arrives.
    fn note_synchronized(&mut self, thread: &str, ended_catch_up: bool) {
        if !self.subscribed.contains_key(thread) {
            return;
        }
        self.perf.synchronized.insert(thread.to_owned());
        if ended_catch_up && self.open.iter().any(|open| open == thread) {
            self.perf.current_on_load.insert(thread.to_owned());
        }
        self.check_kept_current();
    }

    fn check_kept_current(&mut self) {
        let perf = &mut self.perf;
        if perf.kept_ranked
            && !perf.kept_logged
            && !self.subscribed.is_empty()
            && self
                .subscribed
                .keys()
                .all(|id| perf.synchronized.contains(id))
        {
            perf.kept_logged = true;
            conn_client::perf::kept_current(self.subscribed.len());
        }
    }

    /// A run of the thread was rolled back: the server now hides rows the device holds. Keep
    /// the cursor where it is and ask for a fresh window, which replaces them.
    fn reset(&mut self, thread: &str) {
        self.stale.insert(thread.to_owned());
        if !self.resetting.insert(thread.to_owned()) {
            return;
        }
        let rank = self.subscribed.get(thread).copied().unwrap_or(0);
        let generation = self.allocate_sub_generation(thread);
        self.connection.unsubscribe_thread(thread);
        self.connection
            .subscribe_thread_from(thread, None, rank, generation);
        self.subscribed.insert(thread.to_owned(), rank);
        self.catching_up.insert(thread.to_owned());
    }

    /// Subscribes a kept thread again after its stream ended, at its rank and committed cursor.
    /// False when the engine does not keep the thread.
    pub fn resubscribe(&mut self, id: &str) -> bool {
        let Some(rank) = self.subscribed.get(id).copied() else {
            return false;
        };
        let after = if self.resetting.contains(id) {
            None
        } else {
            self.cursor(id)
        };
        let generation = self.allocate_sub_generation(id);
        self.connection
            .subscribe_thread_from(id, after, rank, generation);
        self.catching_up.insert(id.to_owned());
        true
    }

    /// The stream sent an item this client cannot read: keep the thread's cursor where it is.
    pub fn mark_stale(&mut self, thread: &str) {
        self.mark_stale_for(thread, None);
    }

    /// Like [`Self::mark_stale`], ignoring stale notifications from a superseded stream.
    pub fn mark_stale_for(&mut self, thread: &str, generation: Option<u64>) {
        if self.is_current_generation(thread, generation) {
            self.stale.insert(thread.to_owned());
        }
    }

    /// Opens a thread. `None` when it is in memory already; otherwise its window is on its
    /// way from the device: pass it to [`Self::finish_open`].
    pub fn open_thread(&mut self, id: &str) -> Option<Pending> {
        self.missing.remove(id);
        if !self.open.iter().any(|open| open == id) {
            self.open.push(id.to_owned());
        }
        self.recent.retain(|recent| recent != id);
        self.write(
            id,
            ThreadWrite {
                opened_at: Some(now_ms()),
                ..ThreadWrite::default()
            },
        );
        if let Some(ix) = self.index.get_mut(id) {
            ix.opened_at = now_ms();
        }
        // The open thread catches up first.
        let after = if self.resetting.contains(id) {
            None
        } else {
            self.cursor(id)
        };
        if self.subscribed.get(id) != Some(&0) {
            let generation = if self.subscribed.contains_key(id) {
                self.sub_generation
                    .get(id)
                    .copied()
                    .unwrap_or_else(|| self.allocate_sub_generation(id))
            } else {
                self.catching_up.insert(id.to_owned());
                self.allocate_sub_generation(id)
            };
            self.connection
                .subscribe_thread_from(id, after, 0, generation);
            self.subscribed.insert(id.to_owned(), 0);
        }
        // A thread already current opens current: the line goes out once it is in memory.
        let current = conn_client::perf::enabled()
            && self.perf.synchronized.contains(id)
            && !self.catching_up.contains(id);
        if self.held.contains_key(id) && !self.loading.contains_key(id) {
            if current {
                conn_client::perf::open_current(id);
            }
            return None;
        }
        if current {
            self.perf.current_on_load.insert(id.to_owned());
        }
        if self.loading.contains_key(id) {
            return None;
        }
        self.loading.insert(id.to_owned(), vec![]);
        Some(self.read(id, None))
    }

    fn read(&self, id: &str, before: Option<f64>) -> Pending {
        let (reply, rx) = oneshot::channel();
        let _ = self.jobs.send(Job::Read {
            thread: id.to_owned(),
            before,
            reply,
        });
        rx
    }

    /// The window [`Self::open_thread`] asked for. A thread the device does not hold yet waits
    /// for its first snapshot. Returns whether the thread is now in memory.
    pub fn finish_open(&mut self, id: &str, window: Option<Window>) -> bool {
        let Some(buffer) = self.loading.remove(id) else {
            return self.held.contains_key(id);
        };
        let mut held = match window {
            Some(window) => held_from(id, window),
            None => Held {
                state: ThreadState::new(id),
                floor: None,
                more_local: false,
                older: None,
                source: "server",
                generation: 0,
            },
        };
        held.generation = self.next_generation;
        self.next_generation += 1;
        for buffered in buffer {
            if let Item::Snapshot(snapshot) = &buffered.item {
                held.floor = buffered.snapshot_floor;
                held.more_local = false;
                held.older = snapshot.history_cursor.clone().flatten();
            }
            // An update of a row below the window stays on the device; drawing it at the end
            // would put an old row under the newest.
            if let Some(floor) = held.floor
                && let Some((row_id, ord)) = &buffered.own_row
                && ord.is_some_and(|ord| ord < floor)
                && !held.state.entries.iter().any(|entry| entry.id() == row_id)
            {
                continue;
            }
            held.state.apply(buffered.item);
        }
        // A kept thread whose stream already caught up in the background gets no second marker:
        // its window from the device is current.
        if self.subscribed.contains_key(id) && !self.catching_up.contains(id) {
            held.state.synchronized = true;
        }
        self.held.insert(id.to_owned(), held);
        if self.perf.current_on_load.remove(id) {
            conn_client::perf::open_current(id);
        }
        true
    }

    /// Closes a thread. It stays in memory among the last few closed, then leaves. A thread
    /// outside the live background set leaves its stream now; a thread outside the kept set
    /// also drops its device rows once it leaves memory.
    pub fn close_thread(&mut self, id: &str) {
        self.open.retain(|open| open != id);
        if !self.is_live_kept(id) {
            self.unsubscribe_only(id);
            if !self.is_kept(id) && !self.held.contains_key(id) {
                self.forget(id, false);
            }
        } else if let Some(rank) = self.subscribed.get_mut(id) {
            // The driver learns it too, so after a reconnect the open thread catches up first.
            *rank = rank.saturating_add(1);
            self.connection.rank_thread(id, *rank);
        }
        if self.held.contains_key(id) {
            self.recent.retain(|recent| recent != id);
            self.recent.push_front(id.to_owned());
        }
        self.loading.remove(id);
        self.evict();
    }

    fn unsubscribe_only(&mut self, id: &str) {
        if self.subscribed.remove(id).is_some() {
            self.sub_generation.remove(id);
            self.catching_up.remove(id);
            self.resetting.remove(id);
            self.stale.remove(id);
            self.perf.current_on_load.remove(id);
            self.perf.synchronized.remove(id);
            self.connection.unsubscribe_thread(id);
        }
    }

    fn evict(&mut self) {
        let Some(limit) = self.settings.threads_in_memory else {
            return;
        };
        while self.recent.len() > limit {
            if let Some(id) = self.recent.pop_back() {
                self.held.remove(&id);
                if !self.is_kept(&id) && !self.subscribed.contains_key(&id) {
                    self.forget(&id, false);
                }
            }
        }
    }

    /// Where `id`'s stream resumes: the sequence its rows were last committed at. A thread
    /// with no committed window, or one the device dropped, starts cold.
    fn cursor(&self, id: &str) -> Option<i64> {
        self.index.get(id)?;
        self.committed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .copied()
    }

    /// Whether the kept set holds `id` on disk; every thread is kept until the first
    /// [`Self::update_kept`].
    fn is_kept(&self, id: &str) -> bool {
        self.kept.as_ref().is_none_or(|kept| kept.contains(id))
    }

    /// Whether `id` stays live-subscribed in the background; every thread is live-kept until
    /// the first [`Self::update_kept`].
    fn is_live_kept(&self, id: &str) -> bool {
        self.live_kept.as_ref().is_none_or(|live| live.contains(id))
    }

    /// Asks for older rows of an open thread: from the device while it holds them, else one
    /// server page, fetched outside the database task and shown without being stored. `None`
    /// when nothing older exists or a read is on its way.
    pub fn older(&mut self, id: &str) -> Option<Pending> {
        let held = self.held.get_mut(id)?;
        if !(held.more_local || held.older.is_some()) || self.older_in_flight.contains_key(id) {
            return None;
        }
        self.older_in_flight.insert(id.to_owned(), held.generation);
        held.state.loading_earlier = true;
        let (floor, local, cursor) = (held.floor, held.more_local, held.older.clone());
        let device = local.then(|| self.read(id, Some(floor.unwrap_or(f64::MAX))));
        let (reply, rx) = oneshot::channel();
        let (connection, thread) = (self.connection.clone(), id.to_owned());
        self.runtime.spawn(async move {
            if let Some(device) = device
                && let Ok(Some(window)) = device.await
                && !window.timeline.is_empty()
            {
                let _ = reply.send(Some(window));
                return;
            }
            let window = match cursor {
                Some(cursor) => server_page(&connection, &thread, &cursor, floor).await,
                None => None,
            };
            let _ = reply.send(window);
        });
        Some(rx)
    }

    /// The window [`Self::older`] asked for. Returns how many rows were added on top. A page
    /// asked for before a fresh window replaced the rows is dropped.
    pub fn finish_older(&mut self, id: &str, window: Option<Window>) -> usize {
        let asked = self.older_in_flight.remove(id);
        let Some(held) = self.held.get_mut(id) else {
            return 0;
        };
        held.state.loading_earlier = false;
        let Some(window) = window.filter(|_| asked == Some(held.generation)) else {
            return 0;
        };
        let first = match &window.page {
            Some(server) => server.floor,
            None => window.timeline.first().and_then(|row| row.ord),
        };
        if let Some(first) = first {
            held.floor = Some(held.floor.map_or(first, |floor| floor.min(first)));
        }
        held.more_local = window.more_local;
        held.older = window.older.clone();
        match history_page(id, window) {
            Ok(page) => held.state.prepend_history_page(page),
            Err(_) => {
                held.state.loading_earlier = false;
                0
            }
        }
    }

    /// The thread list saved on the device at the last launch, to draw at once (not
    /// synchronized). `None` after the first call or when none is saved.
    pub fn take_saved_shell(&mut self) -> Option<ShellState> {
        self.saved_shell.take()
    }

    /// Whether a thread list at `sequence` should be saved now: always when `now` (going to
    /// the background or quitting), else only when it changed and the last save is
    /// [`SHELL_SAVE_EVERY`] old. The list is a cache; the server's shell replaces it.
    #[must_use]
    pub fn shell_save_due(&self, sequence: Option<i64>, now: bool) -> bool {
        now || (self.shell_saved_sequence != Some(sequence)
            && self
                .shell_saved_at
                .is_none_or(|at| at.elapsed() >= SHELL_SAVE_EVERY))
    }

    /// Saves a synchronized thread list for the next launch. The database task serializes and
    /// writes it, off the caller's thread. Ask [`Self::shell_save_due`] first.
    pub fn save_shell(&mut self, shell: ShellState) {
        self.shell_saved_at = Some(std::time::Instant::now());
        self.shell_saved_sequence = Some(shell.sequence);
        let _ = self.jobs.send(Job::Shell(Box::new(shell)));
    }

    /// Resolves once everything queued before this call is written, for a quit that must not
    /// lose the last save.
    pub fn flush(&self) -> impl std::future::Future<Output = ()> + Send + 'static + use<> {
        let (reply, rx) = oneshot::channel();
        let _ = self.jobs.send(Job::Flush(reply));
        async move {
            let _ = rx.await;
        }
    }

    /// Keeps the device in step with the shell: every unsettled thread keeps its device rows,
    /// open threads stay subscribed at rank 0, and up to [`Settings::max_background_subscriptions`]
    /// non-open kept threads stay live-subscribed (attention first, then working, then most
    /// recently updated). Older idle threads beyond the cap leave their live streams while
    /// keeping their device rows so opening one catches up via `changesAfterSequence`.
    /// Call it with a synchronized shell only: a thread missing from a shell is judged by its
    /// stored record, never by its absence.
    pub fn update_kept(&mut self, shell: &ShellState) {
        self.update_kept_where(shell, |_| true);
    }

    /// [`Self::update_kept`] on the threads of `shell` that `own` accepts: a merged list judged
    /// for one environment without copying it.
    pub fn update_kept_where(&mut self, shell: &ShellState, own: impl Fn(&str) -> bool) {
        let mut want: HashMap<String, (u8, i64)> = HashMap::new();
        for thread in shell.top_level_active_threads().filter(|t| own(&t.id)) {
            if self.missing.contains(&thread.id) {
                continue;
            }
            let tier = match shell.activity(&thread.id) {
                ThreadActivity::NeedsAttention => 1,
                ThreadActivity::Working => 2,
                ThreadActivity::Idle | ThreadActivity::Failed => 3,
            };
            let updated = parse_iso8601_epoch_ms(&thread.updated_at).unwrap_or(0);
            want.insert(thread.id.clone(), (tier, updated));
        }
        for (id, ix) in &self.index {
            if self.missing.contains(id) {
                continue;
            }
            let shown = shell.find_thread(id).filter(|_| own(id));
            if shown.is_some_and(|t| t.deleted_at.is_some()) {
                continue;
            }
            let unsettled_record = shown.is_none()
                && ix
                    .record
                    .as_ref()
                    .is_some_and(|r| r["settledAt"].is_null() && r["archivedAt"].is_null());
            if unsettled_record {
                want.entry(id.clone())
                    .or_insert((3, ix.active_at.max(ix.opened_at)));
            }
        }
        let kept_disk: HashSet<String> = want.keys().cloned().collect();
        self.kept = Some(kept_disk.clone());

        let open_live: Vec<String> = self
            .open
            .iter()
            .filter(|id| !self.missing.contains(*id))
            .cloned()
            .collect();
        let open_set: HashSet<&str> = open_live.iter().map(String::as_str).collect();

        let mut background: Vec<(u8, std::cmp::Reverse<i64>, String)> = want
            .into_iter()
            .map(|(id, (tier, at))| (tier, std::cmp::Reverse(at), id))
            .collect();
        background.sort();
        if let Some(cap) = self.settings.max_background_subscriptions {
            background.truncate(cap);
        }
        let live_bg: HashSet<String> = background.iter().map(|(_, _, id)| id.clone()).collect();
        self.live_kept = Some(live_bg);

        let mut ranked: Vec<(String, u32)> = Vec::with_capacity(open_live.len() + background.len());
        for id in &open_live {
            ranked.push((id.clone(), 0));
        }
        for (idx, (_, _, id)) in background
            .into_iter()
            .filter(|(_, _, id)| !open_set.contains(id.as_str()))
            .enumerate()
        {
            // Rank 0 never waits for an opening slot: only a thread on screen gets it.
            let rank = u32::try_from(idx + 1).unwrap_or(u32::MAX);
            ranked.push((id, rank));
        }
        let live_subscribe: HashSet<String> = ranked.iter().map(|(id, _)| id.clone()).collect();
        for (id, rank) in ranked {
            match self.subscribed.get(&id) {
                Some(now) if *now == rank => {}
                // Only the order changes: a stream the server ended or refused stays down.
                Some(_) => {
                    self.connection.rank_thread(&id, rank);
                    self.subscribed.insert(id, rank);
                }
                None => {
                    let after = self.cursor(&id);
                    let generation = self.allocate_sub_generation(&id);
                    self.catching_up.insert(id.clone());
                    self.connection
                        .subscribe_thread_from(&id, after, rank, generation);
                    self.subscribed.insert(id, rank);
                }
            }
        }
        // Unsubscribe background threads that fell outside the live cap, while keeping their
        // device rows intact if they are still in `kept_disk` or held in memory.
        let unsubscribing: Vec<String> = self
            .subscribed
            .keys()
            .filter(|id| !live_subscribe.contains(*id))
            .cloned()
            .collect();
        for id in unsubscribing {
            if kept_disk.contains(&id)
                || (self.held.contains_key(&id) && !open_set.contains(id.as_str()))
            {
                self.unsubscribe_only(&id);
            } else {
                self.forget(&id, false);
            }
        }
        // Forget threads that left the kept set (and are neither open nor held in memory).
        let leaving_disk: Vec<String> = self
            .index
            .keys()
            .filter(|id| !kept_disk.contains(*id) && !open_set.contains(id.as_str()))
            .cloned()
            .collect();
        for id in leaving_disk {
            if !self.held.contains_key(&id) {
                self.forget(&id, false);
            }
        }
        // A missing thread is never open: `open_thread` clears it and `forget_missing` closes it.
        self.missing.retain(|id| shell.find_thread(id).is_some());
        if conn_client::perf::enabled() {
            self.perf.kept_ranked = true;
            self.check_kept_current();
        }
    }

    /// Drops a thread the server refused as missing/deleted: unsubscribes it in the driver so
    /// reconnects never retry it, records it as missing so `update_kept` will not re-subscribe
    /// it on subsequent shell bursts, removes its device rows, and clears in-memory state.
    /// Returns `false` when `generation` belongs to a superseded stream.
    pub fn forget_missing(&mut self, id: &str, generation: Option<u64>) -> bool {
        if !self.is_current_generation(id, generation) {
            return false;
        }
        self.missing.insert(id.to_owned());
        self.open.retain(|open| open != id);
        self.subscribed.remove(id);
        self.sub_generation.remove(id);
        self.catching_up.remove(id);
        self.resetting.remove(id);
        self.stale.remove(id);
        self.loading.remove(id);
        self.older_in_flight.remove(id);
        self.perf.current_on_load.remove(id);
        self.perf.synchronized.remove(id);
        if let Some(kept) = &mut self.kept {
            kept.remove(id);
        }
        if let Some(live_kept) = &mut self.live_kept {
            live_kept.remove(id);
        }
        self.connection.unsubscribe_thread(id);
        self.index.remove(id);
        self.committed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id);
        self.write(
            id,
            ThreadWrite {
                forget: true,
                ..ThreadWrite::default()
            },
        );
        self.held.remove(id);
        self.recent.retain(|recent| recent != id);
        true
    }

    /// Drops a thread from the device. A deleted thread also leaves memory; a settled one may
    /// stay among the recently closed until the memory limit drops it.
    fn forget(&mut self, id: &str, deleted: bool) {
        if self.subscribed.remove(id).is_some() && !self.open.iter().any(|open| open == id) {
            self.connection.unsubscribe_thread(id);
        }
        self.sub_generation.remove(id);
        self.catching_up.remove(id);
        self.resetting.remove(id);
        self.stale.remove(id);
        self.older_in_flight.remove(id);
        self.perf.current_on_load.remove(id);
        self.perf.synchronized.remove(id);
        self.index.remove(id);
        self.committed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id);
        self.write(
            id,
            ThreadWrite {
                forget: true,
                ..ThreadWrite::default()
            },
        );
        if deleted && !self.open.iter().any(|open| open == id) {
            self.held.remove(id);
            self.recent.retain(|recent| recent != id);
        }
    }
}

/// Whether a `StreamEnded` error on `orchestration.subscribeThread` means the server no longer
/// holds the thread (deleted or unknown), so the client should forget it rather than retrying
/// or surfacing an error.
#[must_use]
pub fn is_thread_not_found_error(error: &str) -> bool {
    fn value_is_not_found(value: &Value) -> bool {
        match value {
            Value::Array(items) => items.iter().any(value_is_not_found),
            Value::Object(map) => {
                if let Some(tag) = map.get("_tag").and_then(Value::as_str)
                    && matches!(
                        tag,
                        "ProjectionStoreThreadNotFoundError" | "EnvironmentResourceNotFoundError"
                    )
                {
                    return true;
                }
                if let Some(code) = map.get("code").and_then(Value::as_str)
                    && matches!(code, "not_found" | "thread_not_found")
                {
                    return true;
                }
                if let Some(reason) = map.get("reason").and_then(Value::as_str)
                    && reason == "thread_not_found"
                {
                    return true;
                }
                if let Some(message) = map.get("message").and_then(Value::as_str)
                    && text_is_not_found(message)
                {
                    return true;
                }
                map.get("error").is_some_and(value_is_not_found)
                    || map.get("cause").is_some_and(value_is_not_found)
            }
            Value::String(text) => text_is_not_found(text),
            _ => false,
        }
    }

    fn text_is_not_found(text: &str) -> bool {
        let lower = text.to_ascii_lowercase();
        lower.contains("does not exist")
            || lower.contains("not found")
            || lower.contains("thread_not_found")
    }

    serde_json::from_str::<Value>(error).map_or_else(
        |_| text_is_not_found(error),
        |value| value_is_not_found(&value),
    )
}

/// What the device can draw before its connection exists.
#[derive(Debug, Default)]
pub struct Peek {
    pub shell: Option<ShellState>,
    pub thread: Option<ThreadState>,
}

/// Reads the saved thread list and `thread`'s stored window without writing, to draw at launch
/// while the connection is still being found. Neither is synchronized. Empty when the file is
/// missing, of another schema, or busy.
pub async fn peek(path: &Path, env: &str, thread: Option<&str>) -> Peek {
    let Ok((pool, indexed)) = db::open_existing(path).await else {
        return Peek::default();
    };
    let shell = db::read_shell(&pool, env)
        .await
        .ok()
        .flatten()
        .and_then(|bytes| saved_shell(&bytes, env));
    let thread = match thread {
        Some(id) => db::read_window(&pool, env, id, None, indexed)
            .await
            .ok()
            .flatten()
            .map(|window| held_from(id, window).state),
        None => None,
    };
    pool.close().await;
    Peek { shell, thread }
}

/// A saved thread list for `env`: drawn at once, current only when the server's shell arrives.
fn saved_shell(bytes: &[u8], env: &str) -> Option<ShellState> {
    let saved = conn_state::environments::LinkedShellSnapshot::from_json(bytes)
        .filter(|saved| saved.environment_id == env)?;
    // Named as the server named it, so a task another machine delegated from a thread with the
    // same id does not flag this machine's thread before the server's shell arrives.
    let named = saved.configured_environment_id.clone();
    let mut shell = saved.into_shell();
    if let Some(id) = named {
        shell.name_environment(&id);
    }
    shell.synchronized = false;
    Some(shell)
}

/// An older page as the thread reducer takes it: a server page as sent, or the device rows
/// moved into one.
fn history_page(
    id: &str,
    window: Window,
) -> Result<OrchestrationV2ThreadHistoryPage, serde_json::Error> {
    let more = window.more_local || window.older.is_some();
    if let Some(ServerPage { mut page, .. }) = window.page {
        page.has_more_history = more;
        return Ok(page);
    }
    let mut page = Map::new();
    page.insert("snapshotSequence".into(), json!(window.cursor.unwrap_or(0)));
    page.insert("items".into(), rows::visible_rows(id, window.timeline));
    page.insert("nextCursor".into(), json!(window.older));
    page.insert("hasMoreHistory".into(), json!(more));
    let subagents = window.control.into_iter().map(|row| row.body).collect();
    page.insert("subagents".into(), Value::Array(subagents));
    from_json(Value::Object(page))
}

fn held_from(id: &str, window: Window) -> Held {
    let source = if window.timeline.is_empty() {
        "server"
    } else {
        "device"
    };
    let floor = window.timeline.first().and_then(|row| row.ord);
    let more = window.more_local || window.older.is_some();
    let projection = rows::projection(id, window.record, window.timeline, window.control);
    let mut state = ThreadState::new(id);
    let mut snapshot = Map::new();
    snapshot.insert("kind".into(), json!("snapshot"));
    snapshot.insert("snapshotSequence".into(), json!(window.cursor.unwrap_or(0)));
    snapshot.insert("projection".into(), projection);
    snapshot.insert("hasMoreHistory".into(), json!(more));
    let snapshot = Value::Object(snapshot);
    // The snapshot struct itself, not the item union, whose `Deserialize` copies the whole
    // window into a second DOM first (`conn_client`'s `decode_thread_stream_item`).
    match serde_json::from_value::<conn_contract::OrchestrationV2ThreadStreamItemSnapshot>(snapshot)
    {
        Ok(snapshot) => {
            // Ready to draw, not caught up: `synchronized` waits for the stream's own marker,
            // so the syncing bar shows until the thread is current.
            state.apply(Item::Snapshot(snapshot));
        }
        Err(e) => eprintln!("conn-cache: stored window of {id} does not decode: {e}"),
    }
    Held {
        state,
        floor,
        more_local: window.more_local,
        older: window.older,
        source,
        generation: 0,
    }
}

/// The database task: commits pending thread writes in one transaction, moves the resume
/// cursors, serves reads before multi-MB shell saves so thread opens are never head-of-line
/// blocked, runs incremental vacuum after deletions/evictions, and signals flush waiters.
async fn run(
    pool: SqlitePool,
    env: String,
    connection: Connection,
    mut jobs: mpsc::UnboundedReceiver<Job>,
    committed_at: Committed,
) {
    let mut batch: HashMap<String, ThreadWrite> = HashMap::new();
    let mut reads: Reads = vec![];
    let mut flushes: Flushes = vec![];
    // Threads whose rows a failed write lost: their cursor stays until a fresh window, so a
    // later write cannot move it past the lost change.
    let mut frozen: HashSet<String> = HashSet::new();
    let mut shell: Option<Box<ShellState>> = None;
    let mut vacuum_due = false;
    let mut read_turns = 0u32;
    let mut closed = false;
    loop {
        if batch.is_empty()
            && reads.is_empty()
            && flushes.is_empty()
            && shell.is_none()
            && !vacuum_due
        {
            if closed {
                return;
            }
            match jobs.recv().await {
                Some(job) => take(job, &mut batch, &mut reads, &mut shell, &mut flushes),
                None => return,
            }
        }
        // A read, a flush or the thread list goes at once; writes alone wait a moment for more,
        // so a streaming turn commits a few times a second rather than on every token.
        let due = tokio::time::Instant::now() + WRITE_WINDOW;
        loop {
            while let Ok(job) = jobs.try_recv() {
                take(job, &mut batch, &mut reads, &mut shell, &mut flushes);
            }
            if closed
                || !reads.is_empty()
                || !flushes.is_empty()
                || shell.is_some()
                || batch.is_empty()
            {
                break;
            }
            match tokio::time::timeout_at(due, jobs.recv()).await {
                Ok(Some(job)) => take(job, &mut batch, &mut reads, &mut shell, &mut flushes),
                Ok(None) => {
                    closed = true;
                    break;
                }
                Err(_) => break,
            }
        }
        if !batch.is_empty() {
            let mut writes = std::mem::take(&mut batch);
            let mut had_deletions = false;
            for (thread, write) in &mut writes {
                if write.reset || write.forget {
                    had_deletions = true;
                    frozen.remove(thread);
                } else if frozen.contains(thread) {
                    write.seq = None;
                }
            }
            let threads: Vec<String> = writes.keys().cloned().collect();
            let forgotten: Vec<String> = writes
                .iter()
                .filter(|(_, write)| write.forget)
                .map(|(thread, _)| thread.clone())
                .collect();
            match db::commit(&pool, &env, writes).await {
                Ok(committed) => {
                    if had_deletions {
                        vacuum_due = true;
                    }
                    let mut at = committed_at
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    for thread in &forgotten {
                        at.remove(thread);
                    }
                    for (thread, seq) in committed {
                        at.insert(thread.clone(), seq);
                        connection.set_thread_cursor(&thread, seq);
                    }
                }
                // The cursors stay; the next catch-up sends these changes again.
                Err(e) => {
                    eprintln!("conn-cache: write failed: {e}");
                    frozen.extend(threads);
                }
            }
        }
        // Serve reads before shell saves so multi-MB shell JSON never blocks thread opens, but
        // only for a few turns in a row, so reads that keep coming cannot starve the rest.
        if !reads.is_empty() {
            read_turns += 1;
        }
        for (thread, before, reply) in reads.drain(..) {
            let window = db::read_window(&pool, &env, &thread, before, true)
                .await
                .ok()
                .flatten();
            let _ = reply.send(window);
        }
        // Flushes taken from here on may follow jobs this turn has not done yet.
        let answerable = flushes.len();
        while let Ok(job) = jobs.try_recv() {
            take(job, &mut batch, &mut reads, &mut shell, &mut flushes);
        }
        if !reads.is_empty() && read_turns < MAX_READ_TURNS {
            continue;
        }
        read_turns = 0;
        if let Some(list) = shell.take() {
            let mut saved =
                conn_state::environments::LinkedShellSnapshot::capture_inventory(&env, &list);
            saved.configured_environment_id = list.server_environment_id().map(str::to_owned);
            drop(list);
            match saved.to_json() {
                Ok(bytes) => {
                    if let Err(e) = db::write_shell(&pool, &env, &bytes).await {
                        eprintln!("conn-cache: shell save failed: {e}");
                    }
                }
                Err(e) => eprintln!("conn-cache: shell save failed: {e}"),
            }
        }
        // One bounded pass per turn, so jobs that came meanwhile go before the next one.
        if vacuum_due {
            vacuum_due = db::incremental_vacuum(&pool).await.unwrap_or(false);
        }
        for reply in flushes.drain(..answerable) {
            let _ = reply.send(());
        }
    }
}

type Reads = Vec<(String, Option<f64>, oneshot::Sender<Option<Window>>)>;
type Flushes = Vec<oneshot::Sender<()>>;

fn take(
    job: Job,
    batch: &mut HashMap<String, ThreadWrite>,
    reads: &mut Reads,
    shell: &mut Option<Box<ShellState>>,
    flushes: &mut Flushes,
) {
    match job {
        Job::Write(thread, write) => match batch.get_mut(&thread) {
            Some(earlier) => earlier.merge(write),
            None => {
                batch.insert(thread, write);
            }
        },
        Job::Read {
            thread,
            before,
            reply,
        } => reads.push((thread, before, reply)),
        Job::Shell(list) => *shell = Some(list),
        Job::Flush(reply) => flushes.push(reply),
    }
}

/// One older server page as a window below `floor`, drawn as sent: its oldest row's place is
/// where [`rows::timeline_rows`] would put it.
async fn server_page(
    connection: &Connection,
    thread: &str,
    cursor: &str,
    floor: Option<f64>,
) -> Option<Window> {
    match connection.fetch_thread_history_page(thread, cursor).await {
        Ok(page) => Some(server_window(thread, page, floor)),
        Err(e) => {
            eprintln!("conn-cache: older page of {thread}: {e}");
            None
        }
    }
}

fn server_window(
    thread: &str,
    page: OrchestrationV2ThreadHistoryPage,
    floor: Option<f64>,
) -> Window {
    Window {
        older: page.next_cursor.clone(),
        page: Some(ServerPage {
            floor: rows::page_floor(thread, &page, floor.unwrap_or(0.0)),
            page,
        }),
        ..Window::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(name: &str) -> Vec<Value> {
        let path = format!(
            "{}/../conn-state/tests/fixtures/{name}",
            env!("CARGO_MANIFEST_DIR")
        );
        let text = std::fs::read_to_string(path).unwrap_or_default();
        serde_json::from_str(&text).unwrap_or_default()
    }

    fn connection(rt: &tokio::runtime::Handle) -> Connection {
        let config = conn_client::ServerConfig {
            http_base_url: url::Url::parse("http://127.0.0.1:9").unwrap_or_else(|_| unreachable!()),
            credential: conn_client::Credential::Bearer("test".into()),
        };
        Connection::start(config, rt).0
    }

    async fn engine(path: &Path, settings: Settings) -> Engine {
        let rt = tokio::runtime::Handle::current();
        Engine::open(path, "env", connection(&rt), settings)
            .await
            .unwrap_or_else(|e| panic!("open: {e}"))
    }

    /// Waits until the database task has committed everything queued so far.
    async fn settle(engine: &Engine, _thread: &str) {
        engine.flush().await;
    }

    async fn open(engine: &mut Engine, thread: &str) {
        if let Some(window) = engine.open_thread(thread) {
            let window = window.await.ok().flatten();
            engine.finish_open(thread, window);
        }
    }

    fn entries(state: &ThreadState) -> Vec<String> {
        state.entries.iter().map(|e| format!("{e:?}")).collect()
    }

    /// The device copy reads back as what the stream built in memory: a snapshot and its
    /// events, stored, then opened by a new engine on the same file.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_reopened_thread_draws_what_the_stream_built() {
        for fixture in ["thread_turn_stream.json", "thread_permission_stream.json"] {
            let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
            let path = dir.path().join("local.sqlite3");
            let items = stream(fixture);
            assert!(!items.is_empty(), "{fixture}");
            let thread = items[0]["projection"]["thread"]["id"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            let mut live = ThreadState::new(&thread);
            let mut first = engine(&path, Settings::default()).await;
            open(&mut first, &thread).await;
            for item in &items {
                let item: Item = from_json(item.clone()).unwrap_or_else(|e| panic!("{e}"));
                live.apply(item.clone());
                first.handle(&thread, item);
            }
            assert_eq!(
                entries(first.thread(&thread).unwrap_or(&live)),
                entries(&live)
            );
            settle(&first, &thread).await;
            let first_cursor = first.cursor(&thread);
            drop(first);

            // At launch, before any connection: the same rows, read without writing.
            let peeked = peek(&path, "env", Some(&thread))
                .await
                .thread
                .unwrap_or_else(|| panic!("peeked"));
            assert_eq!(entries(&peeked), entries(&live), "{fixture}");
            assert!(!peeked.synchronized, "drawn, not current");

            let mut second = engine(&path, Settings::default()).await;
            let last = items.iter().filter_map(|i| i["sequence"].as_i64()).max();
            assert_eq!(
                second.index.get(&thread).and_then(|ix| ix.cursor),
                last,
                "cursor moved with the rows"
            );
            assert_eq!(
                first_cursor, last,
                "{fixture}: the engine resumes from the commit"
            );
            open(&mut second, &thread).await;
            let reopened = second
                .thread(&thread)
                .unwrap_or_else(|| panic!("in memory"));
            assert_eq!(entries(reopened), entries(&live), "{fixture}");
            assert_eq!(reopened.working, live.working);
            assert_eq!(reopened.pending_requests.len(), live.pending_requests.len());
        }
    }

    /// A live rollback hides rows the device holds: the cursor stays until a fresh window
    /// replaces them, so a kill in between still gets the reset on the next catch-up.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_live_rollback_holds_the_cursor_until_a_fresh_window() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        let snapshot_seq = items[0]["snapshotSequence"].as_i64();
        let run = items
            .iter()
            .find(|item| item["event"]["type"] == "run.updated")
            .cloned()
            .unwrap_or_default();
        let mut rolled = run.clone();
        rolled["sequence"] = json!(9_000_000);
        rolled["event"]["payload"]["status"] = json!("rolled_back");
        engine.handle(&thread, from_json(rolled).unwrap_or_else(|e| panic!("{e}")));
        let mut later = run;
        later["sequence"] = json!(9_000_001);
        engine.handle(&thread, from_json(later).unwrap_or_else(|e| panic!("{e}")));
        settle(&engine, &thread).await;
        let cursor =
            |index: HashMap<String, ThreadIndex>| index.get(&thread).and_then(|ix| ix.cursor);
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert_eq!(cursor(index), snapshot_seq, "no move past a rollback");
        let mut fresh = items[0].clone();
        fresh["snapshotSequence"] = json!(9_000_002);
        engine.handle(&thread, from_json(fresh).unwrap_or_else(|e| panic!("{e}")));
        settle(&engine, &thread).await;
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert_eq!(cursor(index), Some(9_000_002), "the fresh window moves it");
        assert!(engine.stale.is_empty() && engine.resetting.is_empty());
    }

    /// A first window that never reached the device leaves no cursor to resume from: opening
    /// the thread asks for a snapshot, not the changes after one it does not hold.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_lost_first_window_resumes_from_nothing() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&dir.path().join("local.sqlite3"), Settings::default()).await;
        sqlx::query(
            "CREATE TRIGGER boom BEFORE INSERT ON rows BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        )
        .execute(&engine.pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;
        assert_eq!(engine.cursor(&thread), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_failed_write_holds_the_cursor_until_a_fresh_window() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;
        sqlx::query(
            "CREATE TRIGGER boom BEFORE INSERT ON rows WHEN NEW.id = 'boom'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        )
        .execute(&engine.pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
        let item = items
            .iter()
            .find(|item| item["event"]["type"] == "turn-item.updated")
            .cloned()
            .unwrap_or_default();
        let change = |id: &str, seq: i64| {
            let mut change = item.clone();
            change["sequence"] = json!(seq);
            change["event"]["payload"]["id"] = json!(id);
            from_json::<Item>(change).unwrap_or_else(|e| panic!("{e}"))
        };
        engine.handle(&thread, change("boom", 9_000_000));
        settle(&engine, &thread).await;
        engine.handle(&thread, change("fine", 9_000_001));
        settle(&engine, &thread).await;
        let cursor =
            |index: HashMap<String, ThreadIndex>| index.get(&thread).and_then(|ix| ix.cursor);
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert_eq!(
            cursor(index),
            items[0]["snapshotSequence"].as_i64(),
            "frozen"
        );
        let mut fresh = items[0].clone();
        fresh["snapshotSequence"] = json!(9_000_002);
        engine.handle(&thread, from_json(fresh).unwrap_or_else(|e| panic!("{e}")));
        settle(&engine, &thread).await;
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert_eq!(cursor(index), Some(9_000_002), "a fresh window moves it");
    }

    /// An older page asked for before a fresh window replaced the rows is not put on top of
    /// the new window.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn an_older_page_from_before_a_reset_is_dropped() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        let item = items
            .iter()
            .find(|item| item["event"]["type"] == "turn-item.updated")
            .cloned()
            .unwrap_or_default();
        for n in 0..400 {
            let mut change = item.clone();
            change["sequence"] = json!(9_000_000 + n);
            change["event"]["payload"]["id"] = json!(format!("row-{n}"));
            change["event"]["payload"]["ordinal"] = json!(2_000_000 + n);
            engine.handle(&thread, from_json(change).unwrap_or_else(|e| panic!("{e}")));
        }
        open(&mut engine, &thread).await;
        let pending = engine
            .older(&thread)
            .unwrap_or_else(|| panic!("older rows on the device"));
        let mut fresh = items[0].clone();
        fresh["snapshotSequence"] = json!(9_100_000);
        engine.handle(&thread, from_json(fresh).unwrap_or_else(|e| panic!("{e}")));
        let before = engine.thread(&thread).map_or(0, |s| s.entries.len());
        let window = pending.await.ok().flatten();
        assert!(
            window.is_some_and(|w| !w.timeline.is_empty()),
            "the page itself arrived"
        );
        let window = engine.read(&thread, Some(2_000_100.0)).await.ok().flatten();
        assert_eq!(engine.finish_older(&thread, window), 0, "dropped");
        assert_eq!(
            engine.thread(&thread).map_or(0, |s| s.entries.len()),
            before
        );
    }

    /// An update of a row below the stored window is not written: on the device it would
    /// sit directly above the window, as if the rows between were there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn an_update_below_the_window_is_not_stored() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        let mut old = items
            .iter()
            .find(|item| item["event"]["type"] == "turn-item.updated")
            .cloned()
            .unwrap_or_default();
        old["sequence"] = json!(9_000_000);
        old["event"]["payload"]["id"] = json!("old-card");
        old["event"]["payload"]["ordinal"] = json!(5);
        engine.handle(&thread, from_json(old).unwrap_or_else(|e| panic!("{e}")));
        settle(&engine, &thread).await;
        let stored: Option<String> =
            sqlx::query_scalar("SELECT id FROM rows WHERE id = 'old-card'")
                .fetch_optional(&engine.pool)
                .await
                .unwrap_or_else(|e| panic!("{e}"));
        assert!(stored.is_none(), "not on the device");
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert_eq!(
            index.get(&thread).and_then(|ix| ix.cursor),
            Some(9_000_000),
            "cursor moves"
        );
    }

    /// Environments on one device file share its connection: their batches queue instead of
    /// one failing on a locked file, and every cursor moves with its rows.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn environments_on_one_file_all_commit() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let rt = tokio::runtime::Handle::current();
        let mut engines = vec![];
        for env in ["a", "b", "c", "d"] {
            let engine = Engine::open(&path, env, connection(&rt), Settings::default())
                .await
                .unwrap_or_else(|e| panic!("open: {e}"));
            engines.push(engine);
        }
        for engine in &mut engines {
            for item in &items {
                engine.handle(
                    &thread,
                    from_json(item.clone()).unwrap_or_else(|e| panic!("{e}")),
                );
            }
        }
        for engine in &engines {
            settle(engine, &thread).await;
        }
        let last = items.iter().filter_map(|i| i["sequence"].as_i64()).max();
        for env in ["a", "b", "c", "d"] {
            let index = db::read_index(&engines[0].pool, env)
                .await
                .unwrap_or_default();
            assert_eq!(index.get(&thread).and_then(|ix| ix.cursor), last, "{env}");
        }
    }

    /// The first launch after the upgrade peeks at a version 1 file, which lacks the window
    /// indexes: the open thread still draws from it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_version_1_file_still_draws_at_launch() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;
        sqlx::raw_sql(
            "DROP INDEX rows_control_run; DROP INDEX rows_control_live; PRAGMA user_version = 1;",
        )
        .execute(&engine.pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
        let peeked = peek(&path, "env", Some(&thread)).await.thread;
        assert!(peeked.is_some_and(|t| !t.entries.is_empty()));
    }

    /// A thread the kept set does not hold leaves its stream when it closes, not only on the
    /// next shell change; a kept one stays subscribed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn closing_an_unkept_thread_unsubscribes_it() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let mut engine = engine(&dir.path().join("local.sqlite3"), Settings::default()).await;
        engine.close_thread("never-ranked");
        open(&mut engine, "settled").await;
        engine.close_thread("settled");
        assert!(
            engine.subscribed.contains_key("settled"),
            "no kept set yet: kept until judged"
        );
        open(&mut engine, "settled").await;
        engine.update_kept(&ShellState::default());
        assert!(engine.subscribed.contains_key("settled"), "open: kept");
        engine.close_thread("settled");
        assert!(!engine.subscribed.contains_key("settled"), "closed: left");
        engine.index.entry("settled".into()).or_default().cursor = Some(9);
        engine
            .committed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert("settled".into(), 9);
        open(&mut engine, "settled").await;
        assert!(
            engine.subscribed.contains_key("settled"),
            "reopened from its cursor"
        );
        engine.close_thread("settled");
        engine.update_kept(&ShellState::default());
        assert_eq!(
            engine.cursor("settled"),
            Some(9),
            "a shell change keeps its rows"
        );
        for other in ["x1", "x2", "x3"] {
            open(&mut engine, other).await;
            engine.handle(
                other,
                from_json(json!({"kind": "synchronized"})).unwrap_or_else(|e| panic!("{e}")),
            );
            engine.close_thread(other);
        }
        assert!(engine.thread("settled").is_none(), "left memory");
        assert!(!engine.index.contains_key("settled"), "and the device");
    }

    /// The thread list saved on one launch draws on the next, before the server answers.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_saved_thread_list_opens_with_the_next_launch() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let mut shell = ShellState::default();
        shell.sequence = Some(42);
        // A task another machine delegated must not flag a same-id thread of this one at launch.
        shell.name_environment("server-env");
        let missing = peek(&path, "env", None).await;
        assert!(missing.shell.is_none() && missing.thread.is_none());
        assert!(!path.exists(), "a peek creates no file");
        let mut first = engine(&path, Settings::default()).await;
        assert!(first.take_saved_shell().is_none());
        assert!(first.shell_save_due(shell.sequence, false));
        first.save_shell(shell.clone());
        assert!(!first.shell_save_due(shell.sequence, false), "unchanged");
        assert!(first.shell_save_due(shell.sequence, true), "at quit");
        settle(&first, "any").await;
        drop(first);
        let peeked = peek(&path, "env", None).await.shell;
        assert_eq!(
            peeked.as_ref().and_then(ShellState::server_environment_id),
            Some("server-env")
        );
        assert_eq!(peeked.map(|shell| shell.sequence), Some(Some(42)));
        assert!(peek(&path, "other", None).await.shell.is_none());
        let mut second = engine(&path, Settings::default()).await;
        let saved = second.take_saved_shell().unwrap_or_else(|| panic!("saved"));
        assert_eq!(saved.sequence, Some(42));
        assert_eq!(saved.server_environment_id(), Some("server-env"));
        assert!(!saved.synchronized, "drawn, not current");
        assert!(second.take_saved_shell().is_none(), "taken once");
    }

    /// A kept thread that caught up in the background opens current: its stream sends no
    /// second `synchronized`, so the syncing bar must not wait for one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_thread_caught_up_in_the_background_opens_current() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(
            &path,
            Settings {
                threads_in_memory: Some(0),
                ..Settings::default()
            },
        )
        .await;
        open(&mut engine, &thread).await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        engine.handle(
            &thread,
            from_json(json!({"kind": "synchronized"})).unwrap_or_else(|e| panic!("{e}")),
        );
        engine.close_thread(&thread);
        assert!(engine.thread(&thread).is_none(), "left memory");
        open(&mut engine, &thread).await;
        let state = engine.thread(&thread).unwrap_or_else(|| panic!("reopened"));
        assert!(state.synchronized, "already current, no marker will come");
        assert!(!state.entries.is_empty());
    }

    /// A queued run has no timeline row yet; its prompt and files are in its message, which a
    /// window read from the device must bring along.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_window_brings_the_messages_of_queued_runs() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let pool = db::open(&dir.path().join("local.sqlite3"))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let mut write = ThreadWrite {
            record: Some(json!({"id": "t", "updatedAt": "2026-11-28T00:00:00.000Z"})),
            seq: Some(1),
            ..ThreadWrite::default()
        };
        write.put(rows::row(
            OWN,
            json!({"id": "i1", "ordinal": 1, "type": "user_message", "runId": "r1"}),
        ));
        write.put(rows::row(
            "runs",
            json!({"id": "r1", "status": "completed"}),
        ));
        write.put(rows::row(
            "runs",
            json!({"id": "r2", "status": "queued", "userMessageId": "m2"}),
        ));
        write.put(rows::row(
            "messages",
            json!({"id": "m2", "runId": "r2", "text": "later, with a file"}),
        ));
        let mut batch = HashMap::new();
        batch.insert("t".to_owned(), write);
        db::commit(&pool, "env", batch)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let window = db::read_window(&pool, "env", "t", None, true)
            .await
            .unwrap_or_else(|e| panic!("{e}"))
            .unwrap_or_else(|| panic!("a window"));
        assert!(
            window
                .control
                .iter()
                .any(|row| row.kind == "messages" && row.id == "m2")
        );
    }

    /// A long thread's rows: per turn a user and an assistant message, `tools` tool items of
    /// `pad` bytes, its run, attempt, provider turn, subagent and checkpoint; the last run is
    /// live, and one more run is queued with only its message.
    fn long_thread(turns: usize, tools: usize, pad: usize) -> ThreadWrite {
        let mut write = ThreadWrite {
            record: Some(json!({"id": "t", "updatedAt": "2026-11-28T00:00:00.000Z"})),
            seq: Some(1),
            ..ThreadWrite::default()
        };
        let body = "x".repeat(pad);
        let mut ord = 0;
        for turn in 0..turns {
            let run = format!("r{turn}");
            let live = turn + 1 == turns;
            let mut item = |kind: &str, extra: Value| {
                ord += 1;
                let mut it = json!({"id": format!("i{ord}"), "ordinal": ord, "type": kind,
                    "runId": run, "status": "completed"});
                if let (Value::Object(it), Value::Object(extra)) = (&mut it, extra) {
                    it.extend(extra);
                }
                write.put(rows::row(OWN, it));
            };
            item(
                "user_message",
                json!({"messageId": format!("mu{turn}"), "text": body}),
            );
            for _ in 0..tools {
                item("command_execution", json!({"output": body}));
            }
            item(
                "assistant_message",
                json!({"messageId": format!("ma{turn}"), "text": body}),
            );
            let status = if live { "running" } else { "completed" };
            write.put(rows::row("runs", json!({"id": run, "status": status})));
            write.put(rows::row(
                "attempts",
                json!({"id": format!("a{turn}"), "runId": run, "status": status}),
            ));
            write.put(rows::row(
                "providerTurns",
                json!({"id": format!("p{turn}"), "runAttemptId": format!("a{turn}")}),
            ));
            write.put(rows::row(
                "subagents",
                json!({"id": format!("s{turn}"), "runId": run, "prompt": body}),
            ));
            write.put(rows::row(
                "checkpoints",
                json!({"id": format!("c{turn}"), "runId": run}),
            ));
            for id in [format!("mu{turn}"), format!("ma{turn}")] {
                write.put(rows::row(
                    "messages",
                    json!({"id": id, "runId": run, "text": body}),
                ));
            }
        }
        write.put(rows::row(
            "runs",
            json!({"id": "rq", "status": "queued", "userMessageId": "mq"}),
        ));
        write.put(rows::row(
            "messages",
            json!({"id": "mq", "runId": "rq", "text": "queued"}),
        ));
        write.put(rows::row(
            "messages",
            json!({"id": "loose", "text": "no run"}),
        ));
        write
    }

    /// The thread line keeps what a write leaves out: fields patch a stored record, a change
    /// never moves the cursor back, a fresh window does, and `older` changes only when given.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_thread_line_keeps_what_a_write_leaves_out() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let pool = db::open(&dir.path().join("local.sqlite3"))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let commit = |write: ThreadWrite| {
            let pool = pool.clone();
            async move {
                let mut batch = HashMap::new();
                batch.insert("t".to_owned(), write);
                db::commit(&pool, "env", batch)
                    .await
                    .unwrap_or_else(|e| panic!("{e}"));
                db::read_index(&pool, "env")
                    .await
                    .unwrap_or_default()
                    .remove("t")
                    .unwrap_or_default()
            }
        };
        let record = json!({"id": "t", "title": "a", "updatedAt": "2026-11-28T00:00:00.000Z"});
        let ix = commit(ThreadWrite {
            record: Some(record),
            seq: Some(10),
            older: Some(Some("c1".into())),
            ..ThreadWrite::default()
        })
        .await;
        assert_eq!((ix.cursor, ix.older.as_deref()), (Some(10), Some("c1")));
        assert!(ix.active_at > 0);
        let ix = commit(ThreadWrite {
            record_fields: Some(json!({"lastVisitedAt": "x"})),
            seq: Some(7),
            opened_at: Some(5),
            ..ThreadWrite::default()
        })
        .await;
        let record = ix.record.unwrap_or_default();
        assert_eq!(
            (record["title"].as_str(), record["lastVisitedAt"].as_str()),
            (Some("a"), Some("x"))
        );
        assert_eq!(
            (ix.cursor, ix.older.as_deref(), ix.opened_at),
            (Some(10), Some("c1"), 5),
            "kept"
        );
        let ix = commit(ThreadWrite {
            reset: true,
            seq: Some(4),
            older: Some(None),
            ..ThreadWrite::default()
        })
        .await;
        assert_eq!(
            (ix.cursor, ix.older, ix.opened_at),
            (Some(4), None, 5),
            "a fresh window"
        );
        assert_eq!(ix.record.unwrap_or_default()["title"], "a");
    }

    /// The control rows a window brings are exactly those of the query before the indexes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn window_control_rows_match_the_scanning_query() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let pool = db::open(&dir.path().join("local.sqlite3"))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let mut batch = HashMap::new();
        batch.insert("t".to_owned(), long_thread(60, 3, 16));
        db::commit(&pool, "env", batch)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let window = db::read_window(&pool, "env", "t", None, true)
            .await
            .unwrap_or_else(|e| panic!("{e}"))
            .unwrap_or_else(|| panic!("a window"));
        let mut runs: Vec<String> = window
            .timeline
            .iter()
            .filter_map(|r| r.run.clone())
            .collect();
        runs.sort();
        runs.dedup();
        let attempts: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM rows WHERE env = 'env' AND thread = 't' AND kind = 'attempts'
             AND run IN (SELECT value FROM json_each(?))",
        )
        .bind(serde_json::to_string(&runs).unwrap_or_default())
        .fetch_all(&pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
        let mut scope = runs.clone();
        scope.extend(attempts);
        let ids: Vec<&str> = window
            .timeline
            .iter()
            .filter_map(|r| r.body["messageId"].as_str())
            .collect();
        let before: Vec<sqlx::sqlite::SqliteRow> = sqlx::query(db::CONTROL_ROWS_SCAN)
            .bind("env")
            .bind("t")
            .bind(serde_json::to_string(&rows::ALWAYS).unwrap_or_default())
            .bind(serde_json::to_string(&scope).unwrap_or_default())
            .bind(serde_json::to_string(&ids).unwrap_or_default())
            .fetch_all(&pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let mut before: Vec<(String, String)> = before
            .iter()
            .map(|row| (sqlx::Row::get(row, 0), sqlx::Row::get(row, 1)))
            .collect();
        let mut now: Vec<(String, String)> = window
            .control
            .iter()
            .map(|r| (r.kind.clone(), r.id.clone()))
            .collect();
        before.sort();
        now.sort();
        assert!(
            now.iter().any(|(k, id)| k == "messages" && id == "mq"),
            "queued message"
        );
        assert!(
            now.iter().any(|(k, _)| k == "providerTurns"),
            "attempt rows"
        );
        assert!(!now.iter().any(|(_, id)| id == "loose"), "out of scope");
        assert_eq!(now, before);
    }

    /// When the device file cannot be opened, the engine runs on a database in memory: threads
    /// still store, open and draw.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn an_engine_in_memory_still_draws_threads() {
        let rt = tokio::runtime::Handle::current();
        let mut engine = Engine::open_in_memory(
            "env",
            connection(&rt),
            Settings {
                threads_in_memory: Some(0),
                ..Settings::default()
            },
        )
        .await
        .unwrap_or_else(|e| panic!("{e}"));
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;
        open(&mut engine, &thread).await;
        assert!(
            engine
                .thread(&thread)
                .is_some_and(|s| !s.entries.is_empty()),
            "drawn from memory"
        );
    }

    /// A stale thread keeps its cursor; a deleted thread leaves the device; closed threads
    /// leave memory past the setting.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn stale_deleted_and_evicted_threads() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let snapshot_seq = items[0]["snapshotSequence"].as_i64();
        let mut engine = engine(
            &path,
            Settings {
                threads_in_memory: Some(0),
                ..Settings::default()
            },
        )
        .await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        engine.mark_stale(&thread);
        for item in &items[1..] {
            engine.handle(
                &thread,
                from_json(item.clone()).unwrap_or_else(|e| panic!("{e}")),
            );
        }
        settle(&engine, &thread).await;
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert_eq!(
            index.get(&thread).and_then(|ix| ix.cursor),
            snapshot_seq,
            "stale: no move"
        );

        open(&mut engine, &thread).await;
        assert!(engine.thread(&thread).is_some());
        engine.close_thread(&thread);
        assert!(
            engine.thread(&thread).is_none(),
            "no closed thread kept in memory"
        );

        let fixture = format!(
            "{}/../conn-state/tests/fixtures/thread_deleted_replay.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let fixture: Value =
            serde_json::from_str(&std::fs::read_to_string(fixture).unwrap_or_default())
                .unwrap_or_default();
        let mut deleted = fixture["item"].clone();
        deleted["event"]["threadId"] = json!(thread);
        deleted["event"]["payload"]["id"] = json!(thread);
        engine.handle(
            &thread,
            from_json(deleted).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert!(!index.contains_key(&thread));
        assert!(
            db::read_window(&engine.pool, "env", &thread, None, true)
                .await
                .ok()
                .flatten()
                .is_none()
        );
    }

    /// An update to a row below the window that arrives while `open_thread` is reading from the
    /// device must be filtered against `held.floor` in `finish_open`, just as in `handle`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn finish_open_filters_buffered_updates_below_window_floor() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(
            &path,
            Settings {
                threads_in_memory: Some(0),
                ..Settings::default()
            },
        )
        .await;
        engine.handle(
            &thread,
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        let template = items
            .iter()
            .find(|item| item["event"]["type"] == "turn-item.updated")
            .cloned()
            .unwrap_or_default();
        // Add enough newer rows so the device DB holds more than one window and `held.floor`
        // is above the older rows still on disk.
        for n in 0..300 {
            let mut change = template.clone();
            change["sequence"] = json!(9_000_000 + n);
            change["event"]["payload"]["id"] = json!(format!("recent-{n}"));
            change["event"]["payload"]["ordinal"] = json!(2_000_000 + n);
            engine.handle(&thread, from_json(change).unwrap_or_else(|e| panic!("{e}")));
        }
        settle(&engine, &thread).await;

        let pending = engine
            .open_thread(&thread)
            .unwrap_or_else(|| panic!("loading from device"));
        let window = pending
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| panic!("stored window"));
        let floor = window
            .timeline
            .first()
            .and_then(|row| row.ord)
            .unwrap_or_else(|| panic!("window floor"));
        assert!(
            floor > 2_000_000.0,
            "window starts above the oldest stored rows"
        );

        // Buffer an update for a row below `held.floor` (but above `index.floor`) while open is
        // still in flight.
        let mut below = template;
        below["sequence"] = json!(9_001_000);
        below["event"]["payload"]["id"] = json!("older-buffered-row");
        below["event"]["payload"]["ordinal"] = json!(floor - 10.0);
        engine.handle(&thread, from_json(below).unwrap_or_else(|e| panic!("{e}")));

        assert!(engine.finish_open(&thread, Some(window)));
        let state = engine
            .thread(&thread)
            .unwrap_or_else(|| panic!("in memory"));
        assert!(
            !state
                .entries
                .iter()
                .any(|entry| entry.id() == "older-buffered-row"),
            "buffered update below held.floor must not be appended to the open window"
        );
    }

    /// Stale in-flight stream items from a superseded subscription generation (after `reset()`)
    /// cannot clear `resetting`, `stale`, or `catching_up` or mutate device state.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn stale_stream_items_after_reset_cannot_clear_resetting_or_catching_up() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        open(&mut engine, &thread).await;
        let gen1 = engine
            .sub_generation
            .get(&thread)
            .copied()
            .unwrap_or_else(|| panic!("subscribed generation"));

        engine.handle_for(
            &thread,
            Some(gen1),
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        engine.handle_for(
            &thread,
            Some(gen1),
            from_json(json!({"kind": "synchronized"})).unwrap_or_else(|e| panic!("{e}")),
        );
        assert!(!engine.catching_up.contains(&thread));

        // Rollback arrives on gen1 -> triggers `reset()` and allocates gen2.
        let run = items
            .iter()
            .find(|item| item["event"]["type"] == "run.updated")
            .cloned()
            .unwrap_or_default();
        let mut rolled = run;
        rolled["sequence"] = json!(9_000_000);
        rolled["event"]["payload"]["status"] = json!("rolled_back");
        engine.handle_for(
            &thread,
            Some(gen1),
            from_json(rolled).unwrap_or_else(|e| panic!("{e}")),
        );
        let gen2 = engine
            .sub_generation
            .get(&thread)
            .copied()
            .unwrap_or_else(|| panic!("reset generation"));
        assert_ne!(
            gen2, gen1,
            "reset allocates a fresh subscription generation"
        );
        assert!(engine.resetting.contains(&thread));
        assert!(engine.stale.contains(&thread));
        assert!(engine.catching_up.contains(&thread));

        // Stale Snapshot and Synchronized still in flight from gen1 must be ignored.
        let mut stale_snapshot = items[0].clone();
        stale_snapshot["snapshotSequence"] = json!(9_000_001);
        assert!(
            !engine.handle_for(
                &thread,
                Some(gen1),
                from_json(stale_snapshot).unwrap_or_else(|e| panic!("{e}")),
            ),
            "stale snapshot ignored"
        );
        assert!(
            !engine.handle_for(
                &thread,
                Some(gen1),
                from_json(json!({"kind": "synchronized"})).unwrap_or_else(|e| panic!("{e}")),
            ),
            "stale synchronized ignored"
        );
        assert!(engine.resetting.contains(&thread), "resetting stays set");
        assert!(engine.stale.contains(&thread), "stale stays set");
        assert!(
            engine.catching_up.contains(&thread),
            "catching_up stays set"
        );

        // Fresh Snapshot + Synchronized on gen2 clears all three flags.
        let mut fresh = items[0].clone();
        fresh["snapshotSequence"] = json!(9_000_002);
        engine.handle_for(
            &thread,
            Some(gen2),
            from_json(fresh).unwrap_or_else(|e| panic!("{e}")),
        );
        assert!(
            !engine.resetting.contains(&thread),
            "fresh snapshot clears resetting"
        );
        assert!(
            !engine.stale.contains(&thread),
            "fresh snapshot clears stale"
        );
        assert!(
            engine.catching_up.contains(&thread),
            "still waiting for synchronized"
        );

        engine.handle_for(
            &thread,
            Some(gen2),
            from_json(json!({"kind": "synchronized"})).unwrap_or_else(|e| panic!("{e}")),
        );
        assert!(
            !engine.catching_up.contains(&thread),
            "gen2 synchronized clears catching_up"
        );
    }

    /// A server `not found` refusal forgets the thread from memory, subscription tracking, and
    /// SQLite, while ignoring stale refusals from an older generation.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn forget_missing_drops_dead_threads_and_classifies_not_found_errors() {
        assert!(is_thread_not_found_error(
            r#"[{"_tag":"Fail","error":{"_tag":"OrchestrationV2GetThreadProjectionError","message":"Thread t1 does not exist.","threadId":"t1"}}]"#
        ));
        assert!(is_thread_not_found_error(
            r#"[{"_tag":"Fail","error":{"_tag":"OrchestrationV2GetThreadProjectionError","message":"Failed to load orchestration V2 thread t1","threadId":"t1","cause":{"_tag":"ProjectionStoreThreadNotFoundError","threadId":"t1"}}}]"#
        ));
        assert!(is_thread_not_found_error("Thread t1 was not found."));
        assert!(!is_thread_not_found_error("not allowed"));
        assert!(!is_thread_not_found_error(
            r#"[{"_tag":"Fail","error":{"_tag":"EnvironmentAuthorizationError","code":"insufficient_scope","message":"Missing scope"}}]"#
        ));

        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        open(&mut engine, &thread).await;
        let generation = engine
            .sub_generation
            .get(&thread)
            .copied()
            .unwrap_or_else(|| panic!("generation"));
        engine.handle_for(
            &thread,
            Some(generation),
            from_json(items[0].clone()).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;
        assert!(engine.stored(&thread));

        // Stale generation refusal is ignored.
        assert!(!engine.forget_missing(&thread, Some(generation + 99)));
        assert!(engine.stored(&thread));

        // Current generation refusal forgets the thread completely.
        assert!(engine.forget_missing(&thread, Some(generation)));
        assert!(!engine.stored(&thread));
        assert!(!engine.subscribed.contains_key(&thread));
        assert!(engine.thread(&thread).is_none());
        settle(&engine, &thread).await;
        let index = db::read_index(&engine.pool, "env")
            .await
            .unwrap_or_default();
        assert!(!index.contains_key(&thread), "removed from device DB");
    }

    fn shell_with_threads(threads: &[(&str, &str, &str)]) -> ShellState {
        let template = stream("shell_thread_updates.json")[0]["thread"].clone();
        let mut shell = ShellState::default();
        let rows: Vec<Value> = threads
            .iter()
            .map(|(id, status, updated_at)| {
                let mut row = template.clone();
                row["id"] = json!(id);
                row["title"] = json!(id);
                row["lineage"]["rootThreadId"] = json!(id);
                row["createdAt"] = json!(updated_at);
                row["updatedAt"] = json!(updated_at);
                row["status"] = json!(if *status == "attention" {
                    "waiting"
                } else {
                    *status
                });
                if *status == "attention" {
                    row["pendingRuntimeRequest"] = json!({
                        "id": format!("req-{id}"),
                        "kind": "permission",
                        "createdAt": updated_at,
                    });
                }
                row
            })
            .collect();
        let item = from_json(json!({
            "kind": "snapshot",
            "snapshot": {
                "schemaVersion": 2,
                "snapshotSequence": 100,
                "projects": [],
                "threads": rows,
                "archivedThreads": [],
            }
        }))
        .unwrap_or_else(|e| panic!("{e}"));
        shell.apply(item);
        shell.synchronized = true;
        shell
    }

    /// Background kept-set subscriptions are capped while open threads stay subscribed and
    /// overflow idle threads retain their device rows so opening them catches up from cursor.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn background_kept_subscriptions_are_capped_and_overflow_rows_stay_cached() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let mut engine = engine(
            &path,
            Settings {
                threads_in_memory: Some(0),
                max_background_subscriptions: Some(2),
            },
        )
        .await;
        // Seed an older idle thread on disk with a cursor so we can prove it isn't forgotten.
        engine.index.entry("idle-old".into()).or_default().cursor = Some(42);
        engine
            .committed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert("idle-old".into(), 42);

        open(&mut engine, "open-thread").await;
        let shell = shell_with_threads(&[
            ("idle-old", "idle", "2026-11-20T00:00:00.000Z"),
            ("idle-new", "idle", "2026-11-28T00:00:00.000Z"),
            ("working-1", "running", "2026-11-25T00:00:00.000Z"),
            ("attention-1", "attention", "2026-11-21T00:00:00.000Z"),
        ]);
        engine.update_kept(&shell);

        assert_eq!(
            engine.subscribed.get("open-thread"),
            Some(&0),
            "open always subscribed"
        );
        assert!(
            engine.subscribed.contains_key("attention-1"),
            "tier 1 subscribed"
        );
        assert!(
            engine.subscribed.contains_key("working-1"),
            "tier 2 subscribed"
        );
        assert!(
            !engine.subscribed.contains_key("idle-new"),
            "over background cap"
        );
        assert!(
            !engine.subscribed.contains_key("idle-old"),
            "over background cap"
        );
        assert_eq!(
            engine.subscribed.len(),
            3,
            "1 open + 2 capped background subscriptions"
        );
        // Overflow kept threads stay in `kept` and retain their stored cursor on disk.
        assert!(engine.is_kept("idle-old"));
        assert_eq!(engine.cursor("idle-old"), Some(42));

        // Opening an overflow idle thread subscribes it at rank 0; closing it unsubscribes
        // immediately without forgetting its cached rows.
        open(&mut engine, "idle-old").await;
        assert_eq!(engine.subscribed.get("idle-old"), Some(&0));
        engine.close_thread("idle-old");
        assert!(!engine.subscribed.contains_key("idle-old"));
        assert_eq!(
            engine.cursor("idle-old"),
            Some(42),
            "rows kept for next open"
        );
    }

    /// An open dead thread forgotten via `forget_missing` is skipped by subsequent `update_kept`
    /// bursts even if the shell has not yet dropped it, and does not re-subscribe.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn forget_missing_open_dead_thread_is_not_resubscribed_on_shell_bursts() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let mut engine = engine(&path, Settings::default()).await;
        open(&mut engine, "dead-open").await;
        let generation = engine
            .sub_generation
            .get("dead-open")
            .copied()
            .unwrap_or_else(|| panic!("generation"));
        assert!(engine.forget_missing("dead-open", Some(generation)));
        assert!(!engine.subscribed.contains_key("dead-open"));
        assert!(!engine.open.iter().any(|id| id == "dead-open"), "closed");

        // Even while a stale shell still lists the thread, shell bursts must not re-subscribe it.
        let stale_shell = shell_with_threads(&[
            ("dead-open", "idle", "2026-11-28T00:00:00.000Z"),
            ("alive", "idle", "2026-11-27T00:00:00.000Z"),
        ]);
        engine.update_kept(&stale_shell);
        assert!(
            !engine.subscribed.contains_key("dead-open"),
            "dead thread must not be re-subscribed on shell burst"
        );
        assert!(engine.subscribed.contains_key("alive"));

        // Once the shell drops the thread, `missing` forgets it cleanly.
        let clean_shell = shell_with_threads(&[("alive", "idle", "2026-11-27T00:00:00.000Z")]);
        engine.update_kept(&clean_shell);
        assert!(!engine.missing.contains("dead-open"));

        // Opening it again clears it from `missing` at once, so a missing thread is never open.
        assert!(engine.forget_missing("alive", None));
        open(&mut engine, "alive").await;
        assert!(!engine.missing.contains("alive"));
        assert_eq!(engine.subscribed.get("alive"), Some(&0));
    }

    /// `Job::Read` is served before a queued `Job::Shell` so multi-MB shell saves never
    /// head-of-line block thread opens. On one thread, so the task sees both jobs queued.
    #[tokio::test(flavor = "current_thread")]
    async fn reads_are_served_before_shell_saves() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let items = stream("thread_turn_stream.json");
        let thread = items[0]["projection"]["thread"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut engine = engine(&path, Settings::default()).await;
        let mut snapshot = items[0].clone();
        snapshot["projection"]["thread"]["title"] = json!("before-shell");
        engine.handle(
            &thread,
            from_json(snapshot).unwrap_or_else(|e| panic!("{e}")),
        );
        settle(&engine, &thread).await;

        // A trigger mutates the thread's title the moment `db::write_shell` runs. If `Job::Shell`
        // ran ahead of `Job::Read`, the read would observe `"after-shell"` instead of `"before-shell"`.
        sqlx::query(
            "CREATE TRIGGER mark_shell_write BEFORE INSERT ON shells
             BEGIN
               UPDATE threads SET record = json_set(record, '$.title', 'after-shell');
             END",
        )
        .execute(&engine.pool)
        .await
        .unwrap_or_else(|e| panic!("{e}"));

        let mut shell = ShellState::default();
        shell.sequence = Some(777);
        // Enqueue `Job::Shell` first, then `Job::Read`, before yielding to the worker task.
        engine.save_shell(shell);
        let read_pending = engine.read(&thread, None);
        let window = read_pending
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| panic!("read returned stored window"));
        assert_eq!(
            window.record["title"], "before-shell",
            "read must be served before the queued shell save runs"
        );
        // `flush()` still waits for the shell save to finish.
        engine.flush().await;
        let after_window = engine
            .read(&thread, None)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| panic!("window after shell save"));
        assert_eq!(
            after_window.record["title"], "after-shell",
            "shell save ran after the prioritized read"
        );
        let saved = db::read_shell(&engine.pool, "env")
            .await
            .unwrap_or_else(|e| panic!("{e}"))
            .and_then(|bytes| saved_shell(&bytes, "env"));
        assert_eq!(saved.map(|s| s.sequence), Some(Some(777)));
    }

    /// An older server page is drawn as sent, never turned into rows and back: its oldest row
    /// takes the place its rows would, and the device path reads those rows as the same page.
    #[test]
    fn a_server_page_drawn_as_sent_matches_its_rows() {
        let items = stream("thread_turn_stream.json");
        let projection = &items[0]["projection"];
        let thread = projection["thread"]["id"].as_str().unwrap_or("").to_owned();
        let own = projection["visibleTurnItems"][0].clone();
        let mut inherited = own.clone();
        inherited["visibility"] = json!("inherited");
        inherited["sourceThreadId"] = json!("parent");
        let mut later = own.clone();
        later["item"]["id"] = json!("later");
        later["sourceItemId"] = json!("later");
        later["item"]["ordinal"] = json!(own["item"]["ordinal"].as_i64().unwrap_or(0) + 1);
        for visible in [
            vec![own.clone(), later.clone()],
            vec![inherited, own, later],
        ] {
            let visible: Vec<Value> = visible
                .into_iter()
                .enumerate()
                .map(|(position, mut row)| {
                    row["position"] = json!(position);
                    row
                })
                .collect();
            let leading = visible[0]["visibility"].clone();
            let page: OrchestrationV2ThreadHistoryPage = from_json(json!({
                "snapshotSequence": 0, "items": visible, "nextCursor": "older",
                "hasMoreHistory": true, "subagents": [],
            }))
            .unwrap_or_else(|e| panic!("{e}"));
            let rows_of_page = match serde_json::to_value(&page.items) {
                Ok(Value::Array(items)) => items,
                other => panic!("{other:?}"),
            };
            let timeline = rows::timeline_rows(&thread, rows_of_page, 10.0);
            let server = server_window(&thread, page.clone(), Some(10.0));
            assert_eq!(
                server.page.as_ref().and_then(|server| server.floor),
                timeline.first().and_then(|row| row.ord),
                "{leading}: the same floor"
            );
            let device = Window {
                timeline,
                older: Some("older".into()),
                ..Window::default()
            };
            let from_rows = history_page(&thread, device).unwrap_or_else(|e| panic!("{e}"));
            let as_sent = history_page(&thread, server).unwrap_or_else(|e| panic!("{e}"));
            assert_eq!(as_sent, page, "{leading}: drawn as sent");
            assert_eq!(
                from_rows, as_sent,
                "{leading}: the rows read back as the page"
            );
        }
    }

    /// A steady stream of reads cannot hold back a queued shell save or flush: after a few read
    /// turns the task saves the list and answers the flush while reads keep coming.
    #[tokio::test(flavor = "current_thread")]
    async fn steady_reads_do_not_starve_shell_saves_or_flushes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const READS: usize = 500;
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let mut engine = engine(&dir.path().join("local.sqlite3"), Settings::default()).await;
        let served = std::sync::Arc::new(AtomicUsize::new(0));
        let (started_tx, started) = oneshot::channel();
        let mut started_tx = Some(started_tx);
        // Two readers, each asking again as soon as its read is answered, keep a read queued.
        let mut readers = vec![];
        for _ in 0..2 {
            let (jobs, served) = (engine.jobs.clone(), served.clone());
            let mut started_tx = started_tx.take();
            readers.push(tokio::spawn(async move {
                for _ in 0..READS {
                    let (reply, rx) = oneshot::channel();
                    let read = Job::Read {
                        thread: "t".into(),
                        before: None,
                        reply,
                    };
                    if jobs.send(read).is_err() || rx.await.is_err() {
                        return;
                    }
                    if served.fetch_add(1, Ordering::SeqCst) > 4
                        && let Some(tx) = started_tx.take()
                    {
                        let _ = tx.send(());
                    }
                }
            }));
        }
        let _ = started.await;
        let mut shell = ShellState::default();
        shell.sequence = Some(777);
        engine.save_shell(shell);
        let before = served.load(Ordering::SeqCst);
        engine.flush().await;
        let during = served.load(Ordering::SeqCst) - before;
        assert!(
            during < 40,
            "the flush waited for {during} reads queued after it"
        );
        let saved = db::read_shell(&engine.pool, "env")
            .await
            .unwrap_or_else(|e| panic!("{e}"))
            .and_then(|bytes| saved_shell(&bytes, "env"));
        assert_eq!(saved.map(|s| s.sequence), Some(Some(777)), "shell saved");
        for reader in readers {
            let _ = reader.await;
        }
    }

    /// Client SQLite uses `auto_vacuum = INCREMENTAL`, bounds WAL size with `journal_size_limit`,
    /// and runs `incremental_vacuum` after deletions/evictions to reclaim free pages.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn client_sqlite_configures_incremental_vacuum_and_reclaims_deleted_pages() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("local.sqlite3");
        let engine = engine(&path, Settings::default()).await;
        let auto_vacuum: i64 = sqlx::query_scalar("PRAGMA auto_vacuum")
            .fetch_one(&engine.pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(auto_vacuum, 2, "INCREMENTAL auto_vacuum");
        let journal_limit: i64 = sqlx::query_scalar("PRAGMA journal_size_limit")
            .fetch_one(&engine.pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(journal_limit, 4_194_304, "4 MiB journal_size_limit");

        // Write a sizable thread and then forget it: incremental_vacuum runs after the deletion.
        let mut batch = HashMap::new();
        batch.insert("big".to_owned(), long_thread(10, 4, 2048));
        db::commit(&engine.pool, "env", batch)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let pages_before: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&engine.pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));

        engine.write(
            "big",
            ThreadWrite {
                forget: true,
                ..ThreadWrite::default()
            },
        );
        engine.flush().await;
        let pages_after: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&engine.pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(
            pages_after < pages_before,
            "incremental_vacuum shrank page_count from {pages_before} to {pages_after}"
        );
    }
}
