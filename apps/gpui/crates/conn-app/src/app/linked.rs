//! Linked environments: the thread list of every Orbit environment, as Conn lists them.
//!
//! Conn keeps one connection per registered Orbit server (Nodes are paired automatically, an
//! Instance's server once the user connected it) and merges their shells into one sidebar.
//! `ConnApp` does the same beside its primary connection: [`plan_linked_environments`] picks the
//! servers, [`EnvironmentSet`] connects them, and every environment's shell is merged into
//! `ConnApp::shell` (`conn_state::environments`). A thread remembers its environment, so opening
//! it subscribes on that environment's connection and its chat sends there too.
//!
//! Decided by Nick on 2026-11-23 ("same state in Conn GPUI as in the current Conn"); see
//! `docs/scope.md`, section "Linked environments".

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use conn_client::environments::{EnvironmentEvent, EnvironmentSet, EnvironmentTarget};
use conn_client::{ClientEvent, Connection, ConnectionStatus, Credential, ServerConfig};
use conn_desktop::orbit::linked::{
    LinkedPlanInput, confirm_gone_environments, plan_linked_environments,
};
use conn_desktop::orbit::{LinkedEnvironmentSettings, LinkedStore};
use conn_state::ShellChange;
use conn_state::environments::{LinkedShellSnapshot, LinkedShells, Origins};
use gpui_kit::Context;

use super::ConnApp;
use crate::panels::terminal_target::{SessionKey, TerminalTarget, is_local_server_url};

/// How often a linked shell is written at most: the file is megabytes.
pub(super) const SHELL_SAVE_INTERVAL: Duration = Duration::from_secs(30);

/// Orders the writes of linked shells: a later snapshot is never overwritten by an earlier one
/// that ran slowly, and the quit's write lands last.
static SHELL_SERIAL: AtomicU64 = AtomicU64::new(0);
/// The serial of the snapshot last written for each environment. Held while a file is written, so
/// two writes of one environment never interleave.
static SHELLS_WRITTEN: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

/// A linked shell captured for a write.
pub(super) struct ShellWrite {
    serial: u64,
    snapshot: LinkedShellSnapshot,
}

/// Writes the snapshots to `store`, skipping any that an environment's newer one has passed.
/// Blocks: run it off the main thread, or at quit.
pub(super) fn write_linked_shells(store: &LinkedStore, writes: Vec<ShellWrite>) {
    let mut written = SHELLS_WRITTEN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let written = written.get_or_insert_with(HashMap::new);
    for ShellWrite { serial, snapshot } in writes {
        let environment = &snapshot.environment_id;
        if written.get(environment).is_some_and(|last| *last > serial) {
            continue;
        }
        match store.save_shell_json(environment, &snapshot) {
            Ok(()) => {
                written.insert(environment.clone(), serial);
            }
            Err(err) => eprintln!("linked environments: could not save a shell: {err}"),
        }
    }
}

/// What the app knows about the environments it lists beside its primary one.
/// How long after a change the work demand is worked out again, so a burst of updates reads the
/// stored subagents once.
const WORK_DEMAND_DELAY: Duration = Duration::from_millis(300);

/// How long a subagent click waits for its environment to connect: pairing through Orbit takes
/// seconds, waking a stopped Instance up to about a minute.
const PENDING_CHILD_TIMEOUT: Duration = Duration::from_secs(90);

/// A subagent the user opened while its environment was not connected.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PendingChild {
    /// The environment's Orbit target id.
    environment: String,
    thread_id: String,
    /// What the notice and errors call the environment.
    label: String,
    /// The thread open when the user clicked; the child opens only while it still is.
    from_thread: Option<String>,
    generation: u64,
}

#[derive(Default)]
pub(super) struct LinkedEnvironments {
    shells: LinkedShells,
    /// Where the snapshots and the user's choices live; none in tests and demo runs.
    store: Option<LinkedStore>,
    /// The user's choices: environments switched off, Instances chosen for linking.
    settings: LinkedEnvironmentSettings,
    /// Connection state of each held environment, for Settings.
    statuses: HashMap<String, ConnectionStatus>,
    /// When each known server was first missing from the Gateway's list (`GONE_CONFIRM_MS`).
    missing_since_ms: HashMap<String, i64>,
    /// Environments whose live shell changed since it was last saved.
    dirty: HashSet<String>,
    /// When each environment's shell was last captured for a write.
    saved_at: HashMap<String, Instant>,
    /// A timer waits to save the dirty shells that are not due yet.
    save_armed: bool,
    origins: Origins,
    set: Option<EnvironmentSet>,
    /// Environments a pairing is being minted for.
    pairing: HashSet<String>,
    pair_attempted_at_ms: HashMap<String, i64>,
    /// Where each linked environment answers, for the chat's per-environment draft key.
    urls: HashMap<String, String>,
    /// A child opened from its parent before the linked shell lists it.
    opened_child: Option<(String, String)>,
    /// A subagent clicked while its environment was not connected: it opens once that
    /// environment connects (`open_remote_child`).
    pending_child: Option<PendingChild>,
    /// Counts `pending_child` clicks, so a timeout acts only on the click that set it.
    pending_child_gen: u64,
    /// The Orbit targets background work needs now: a remote subagent of an unsettled thread
    /// still at work there, or an unsettled thread of the user's there. With the pending click
    /// and the thread in view it is the planner's `demand` ([`ConnApp::linked_demand`]).
    work_demand: HashSet<String>,
    /// The subagent the user last opened from its parent, and when (`CONN_GPUI_PERF_LOG`): the
    /// log times its connection, first message and live stream from that click.
    child_click: Option<(String, Instant)>,
    child_first_logged: bool,
    /// A work demand refresh is running; `demand_dirty` asks for one more after it.
    demand_refreshing: bool,
    demand_dirty: bool,
    /// A stream item changed a thread's subagents since the last refresh was asked for.
    work_changed: bool,
    /// The General scratch project a linked environment made before its shell lists it.
    opened_scratch: Option<(String, String)>,
    /// The environment the chat and right panel were last pointed at; `None` is the primary one.
    chat_env: Option<String>,
    /// What each linked environment says it is (`EnvironmentMachineKind`), from its server config.
    machines: HashMap<String, String>,
    /// Each linked environment's provider and model catalog (`subscribeServerConfig`), which the
    /// composer offers while a thread of that environment is open.
    configs: HashMap<String, std::sync::Arc<conn_state::providers::ServerConfigState>>,
    /// Each linked environment's scratch workspace root, to tell its scratch projects.
    scratch_roots: HashMap<String, String>,
    /// What the primary environment says it is, for its rows when the list spans environments.
    primary_machine: Option<String>,
    /// How often the merged shell was rebuilt, for tests and the shell bench.
    merges: MergeCounts,
}

/// How the merged shell caught up with changes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct MergeCounts {
    /// Every environment merged again.
    pub(super) full: u64,
    /// Only the changed threads updated in place.
    pub(super) in_place: u64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// `ICON_BY_KIND` of `EnvironmentMachineIcon.tsx`, as superheroicons. Linux has no glyph of its
/// own in the set, so it reads as a server.
fn machine_icon_path(kind: Option<&str>) -> &'static str {
    match kind {
        Some("cloud") => "superhero/cloud.svg",
        Some("desktop") => "superhero/desktop.svg",
        Some("laptop") => "superhero/laptop.svg",
        Some("mac-mini") => "superhero/computer-mini.svg",
        Some("mac-studio") => "superhero/computer-studio.svg",
        _ => "superhero/server.svg",
    }
}

/// `resolveEnvironmentMachineKind`: the icon the user chose, else the platform's machine.
fn machine_kind(config: &conn_contract::ServerConfig) -> Option<String> {
    let chosen = config
        .settings
        .environment_icon
        .as_ref()
        .and_then(Option::as_ref)
        .and_then(serde_json::Value::as_str);
    let platform = config
        .environment
        .platform
        .machine
        .as_ref()
        .and_then(serde_json::Value::as_str);
    chosen.or(platform).map(str::to_owned)
}

fn is_auth_failure(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    message.contains("401") || lower.contains("auth") || lower.contains("unauthorized")
}

impl LinkedEnvironments {
    /// Loads the user's choices and lists every saved environment from its last snapshot, as Conn
    /// does from its connection cache. Nothing is read in tests or demo runs.
    pub(super) fn load() -> Self {
        let mut linked = Self::default();
        if !crate::orbit_sync::orbit_sync_enabled_by_env() {
            return linked;
        }
        linked.store = LinkedStore::default_store();
        if let Some(store) = &linked.store {
            linked.settings = store.load_settings();
            for bytes in store.load_shells() {
                if let Some(snapshot) = LinkedShellSnapshot::from_json(&bytes)
                    && linked.settings.is_enabled(&snapshot.environment_id)
                {
                    linked.shells.restore_snapshot(snapshot);
                }
            }
        }
        linked
    }

    pub(super) fn shell_for_cache(&self, env: &str) -> Option<&conn_state::ShellState> {
        self.shells.shell(env)
    }

    /// Lists `environment_id` again from its saved snapshot (it was switched back on).
    fn restore_cached(&mut self, environment_id: &str) {
        let Some(store) = &self.store else {
            return;
        };
        for bytes in store.load_shells() {
            if let Some(snapshot) = LinkedShellSnapshot::from_json(&bytes)
                && snapshot.environment_id == environment_id
            {
                self.shells.restore_snapshot(snapshot);
            }
        }
    }

    fn save_settings(&self) {
        if let Some(store) = &self.store
            && let Err(err) = store.save_settings(&self.settings)
        {
            eprintln!("linked environments: could not save choices: {err}");
        }
    }

    pub(super) fn origins(&self) -> &Origins {
        &self.origins
    }

    pub(super) fn is_empty(&self) -> bool {
        self.shells.is_empty() && self.origins == Origins::default()
    }

    /// The machine icon of `environment_id` (`EnvironmentMachineIcon`): its configured icon, else
    /// the platform's machine, else a server.
    pub(super) fn machine_icon(&self, environment_id: &str) -> &'static str {
        machine_icon_path(self.machines.get(environment_id).map(String::as_str))
    }

    /// Machine icons of the linked environments, by environment id, for the sidebar rows.
    pub(super) fn machine_icons(&self) -> HashMap<String, &'static str> {
        self.shells
            .environments()
            .into_iter()
            .map(|environment| {
                let icon = self.machine_icon(&environment.id);
                (environment.id, icon)
            })
            .collect()
    }
}

impl ConnApp {
    /// The id of the environment the primary connection talks to: the Orbit server it was paired
    /// as, else the fleet entry at its address, else its address.
    pub(super) fn primary_environment_id(&self) -> String {
        self.orbit
            .active_server_id
            .clone()
            .or_else(|| {
                self.server_url
                    .as_deref()
                    .and_then(|url| self.orbit.fleet.find_by_url(url))
                    .map(|target| target.server_id.clone())
            })
            .or_else(|| self.server_url.clone())
            .unwrap_or_else(|| "primary".to_owned())
    }

    pub(super) fn primary_environment_label(&self) -> String {
        self.server_label
            .clone()
            .or_else(|| {
                self.orbit
                    .fleet
                    .find_by_server_id(&self.primary_environment_id())
                    .map(|target| target.label.clone())
            })
            .unwrap_or_else(|| self.primary_environment_id())
    }

    /// Whether the app lists linked environments at all: a live primary connection and Orbit on.
    fn linking_enabled(&self) -> bool {
        self.connection.is_some() && crate::orbit_sync::orbit_sync_enabled_by_env()
    }

    /// The id a linked environment's own server reports for itself, once its config has loaded.
    pub(super) fn linked_server_environment_id(&self, environment_id: &str) -> Option<&str> {
        self.linked
            .configs
            .get(environment_id)
            .and_then(|config| config.environment_id())
    }

    /// The linked environment whose server reported `id` as its own, in its live or saved shell.
    pub(super) fn saved_environment_by_server_id(&self, id: &str) -> Option<String> {
        self.linked
            .shells
            .environment_by_configured_id(id)
            .map(str::to_owned)
    }

    /// The Orbit target id of every linked environment the app holds anything of: a shell, a
    /// server config or a connection. Sorted, without repeats.
    pub(super) fn linked_target_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .linked
            .shells
            .environments()
            .into_iter()
            .map(|environment| environment.id)
            .chain(self.linked.configs.keys().cloned())
            .chain(
                self.linked
                    .set
                    .as_ref()
                    .map(|set| set.environment_ids())
                    .unwrap_or_default(),
            )
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    /// The environment a thread of the merged list lives on; `None` is the primary one.
    pub(crate) fn linked_environment_of_thread(&self, thread_id: &str) -> Option<&str> {
        let origins = self.linked.origins();
        if origins.is_linked_thread(thread_id) {
            return Some(origins.environment_of_thread(thread_id));
        }
        self.linked
            .opened_child
            .as_ref()
            .filter(|(child, _)| child == thread_id && self.shell.find_thread(thread_id).is_none())
            .map(|(_, environment)| environment.as_str())
            .or_else(|| {
                // The Tasks panel's agent page, on a machine other than the primary one.
                self.task_agent_environment(thread_id)
                    .filter(|environment| {
                        *environment != self.primary_environment_id()
                            && self.shell.find_thread(thread_id).is_none()
                    })
            })
    }

    pub(crate) fn open_remote_child(
        &mut self,
        environment: &str,
        child: &str,
        cx: &mut Context<'_, Self>,
    ) {
        let primary = self.primary_environment_id();
        if conn_client::perf::enabled()
            && self
                .linked
                .child_click
                .as_ref()
                .is_none_or(|(clicked, _)| clicked != child)
        {
            let connected = self.linked_connection(environment).is_some();
            let cached = self.thread(child).map(|t| t.entries.len());
            conn_client::perf_log!(
                "app.child_click thread={child} environment={environment} connected={connected} cached_entries={cached:?}"
            );
            self.linked.child_click = Some((child.to_owned(), Instant::now()));
            self.linked.child_first_logged = false;
        }
        // Name the environment by its Orbit target id, whichever id the receipt carries: the
        // Gateway's environment id, or the id the child's own server reports for itself.
        let environment = match self.link_environment(environment) {
            super::thread_links::LinkEnvironment::Target(target) => target,
            super::thread_links::LinkEnvironment::Primary => primary.clone(),
            super::thread_links::LinkEnvironment::Unknown => environment.to_owned(),
        };
        let environment = environment.as_str();
        if self.shell.find_thread(child).is_some() {
            let owner = self.linked_environment_of_thread(child).unwrap_or(&primary);
            if owner != environment {
                self.clear_pending_child(cx);
                self.chat.update(cx, |chat, cx| {
                    chat.set_error(
                        Some("This thread ID is also in another environment.".to_owned()),
                        cx,
                    )
                });
                return;
            }
            // Its saved copy opens now; its environment connects (and wakes) to bring it live,
            // unless the user switched it off.
            if environment != primary
                && self.linked_connection(environment).is_none()
                && self.linked.settings.is_enabled(environment)
            {
                self.link_child_environment(environment, cx);
            }
        } else if environment != primary && self.linked_connection(environment).is_none() {
            self.connect_for_child(environment, child, cx);
            return;
        }
        self.clear_pending_child(cx);
        self.linked.opened_child =
            (environment != primary).then(|| (child.to_owned(), environment.to_owned()));
        self.select_thread(child, cx);
    }

    /// Opens a subagent whose environment is not connected: links that environment through
    /// Orbit, as Settings › Connections does (an Instance is switched on, and woken when it
    /// sleeps; a switched-off environment is switched on again), and opens the child once it
    /// connects. No pairing card: Orbit mints the pairing.
    fn connect_for_child(&mut self, environment: &str, child: &str, cx: &mut Context<'_, Self>) {
        let Some(target) = self.orbit.fleet.find_by_server_id(environment).cloned() else {
            self.clear_pending_child(cx);
            self.show_child_error(
                format!("Orbit doesn’t list {environment}, the machine this subagent runs on."),
                cx,
            );
            return;
        };
        let label = target.display_title();
        if !self.linked.settings.is_enabled(environment) {
            self.clear_pending_child(cx);
            self.show_child_error(
                format!(
                    "{label} is switched off in Settings › Connections. Switch it on to open this subagent."
                ),
                cx,
            );
            return;
        }
        self.linked.pending_child_gen += 1;
        let generation = self.linked.pending_child_gen;
        self.linked.pending_child = Some(PendingChild {
            environment: environment.to_owned(),
            thread_id: child.to_owned(),
            label: label.clone(),
            from_thread: self.layout.selected_thread_id.clone(),
            generation,
        });
        self.chat.update(cx, |chat, cx| {
            chat.set_error(None, cx);
            chat.set_notice(Some(format!("Connecting to {label}…")), cx);
        });
        self.link_child_environment(environment, cx);
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(PENDING_CHILD_TIMEOUT).await;
            let _ = this.update(cx, |app, cx| {
                if app
                    .linked
                    .pending_child
                    .as_ref()
                    .is_some_and(|pending| pending.generation == generation)
                {
                    app.fail_pending_child(
                        format!("Couldn’t reach {label}. It may be asleep or offline."),
                        cx,
                    );
                }
            });
        })
        .detach();
        cx.notify();
    }

    /// Connects a child's environment for the user's click: the click (and then the open thread)
    /// is a reason to hold it ([`Self::linked_demand`]), so the plan pairs it through Orbit now,
    /// even when a recent attempt failed, and wakes a sleeping Instance. It never changes the
    /// user's own links in Settings › Connections.
    pub(super) fn link_child_environment(&mut self, environment: &str, cx: &mut Context<'_, Self>) {
        let Some(target) = self.orbit.fleet.find_by_server_id(environment).cloned() else {
            return;
        };
        self.linked.pair_attempted_at_ms.remove(environment);
        if let Some(instance_id) = target.instance_id()
            && !target.is_awake()
        {
            self.wake_orbit_instance(instance_id, environment.to_owned(), cx);
        }
        self.sync_linked_environments(cx);
    }

    /// Drops a waiting subagent open once the user leaves the thread it was clicked from, so
    /// its notice, or a late error, never shows in another thread.
    pub(super) fn leave_pending_child(&mut self, selected: &str, cx: &mut Context<'_, Self>) {
        if self
            .linked
            .pending_child
            .as_ref()
            .is_some_and(|pending| pending.from_thread.as_deref() != Some(selected))
        {
            self.clear_pending_child(cx);
        }
    }

    /// Opens the subagent that waited for `environment`, now that it is connected, while the
    /// thread the user clicked it from is still the open one.
    fn open_pending_child(&mut self, environment: &str, cx: &mut Context<'_, Self>) {
        let Some(pending) = self
            .linked
            .pending_child
            .clone()
            .filter(|pending| pending.environment == environment)
        else {
            return;
        };
        if self.layout.selected_thread_id != pending.from_thread {
            self.clear_pending_child(cx);
            return;
        }
        self.open_remote_child(&pending.environment, &pending.thread_id, cx);
    }

    /// Ends a waiting subagent open of `environment` with `message`, when one waits for it.
    fn fail_pending_child_of(
        &mut self,
        environment: &str,
        message: String,
        cx: &mut Context<'_, Self>,
    ) {
        if self
            .linked
            .pending_child
            .as_ref()
            .is_some_and(|pending| pending.environment == environment)
        {
            self.fail_pending_child(message, cx);
        }
    }

    /// Ends the waiting subagent open with `message`, shown only while the thread it was clicked
    /// from is still the open one (a draft opened meanwhile does not go through `select_thread`).
    fn fail_pending_child(&mut self, message: String, cx: &mut Context<'_, Self>) {
        let still_there = self
            .linked
            .pending_child
            .as_ref()
            .is_some_and(|pending| pending.from_thread == self.layout.selected_thread_id);
        self.clear_pending_child(cx);
        if still_there {
            self.show_child_error(message, cx);
        }
    }

    fn clear_pending_child(&mut self, cx: &mut Context<'_, Self>) {
        if self.linked.pending_child.take().is_some() {
            self.chat.update(cx, |chat, cx| chat.set_notice(None, cx));
        }
    }

    fn show_child_error(&mut self, message: String, cx: &mut Context<'_, Self>) {
        self.chat
            .update(cx, |chat, cx| chat.set_error(Some(message), cx));
    }

    /// Logs the first message and the live stream of the subagent the user opened from its
    /// parent, timed from the click (`CONN_GPUI_PERF_LOG`). `source` says where the rows came
    /// from: `device` (the cache) or `server`.
    pub(super) fn note_child_open(&mut self, thread_id: &str, live: bool, source: &str) {
        let Some((clicked, at)) = self.linked.child_click.as_ref() else {
            return;
        };
        if clicked != thread_id {
            return;
        }
        let entries = self.thread(thread_id).map_or(0, |t| t.entries.len());
        let ms = at.elapsed().as_secs_f64() * 1000.0;
        if live {
            conn_client::perf_log!(
                "app.child_live thread={thread_id} entries={entries} +{ms:.1}ms"
            );
            self.linked.child_click = None;
        } else if entries > 0 && !self.linked.child_first_logged {
            conn_client::perf_log!(
                "app.child_first_message thread={thread_id} source={source} entries={entries} +{ms:.1}ms"
            );
            self.linked.child_first_logged = true;
        }
    }

    /// Test helper: reports `status` for a linked environment, as its connection would.
    #[cfg(test)]
    pub(crate) fn set_linked_status_for_test(
        &mut self,
        environment_id: &str,
        status: ConnectionStatus,
        cx: &mut Context<'_, Self>,
    ) {
        self.linked_status_changed(environment_id.to_owned(), status, cx);
    }

    /// Test helper: the subagent waiting for its environment, as `(environment, thread)`.
    #[cfg(test)]
    pub(crate) fn pending_child_for_test(&self) -> Option<(String, String)> {
        self.linked
            .pending_child
            .as_ref()
            .map(|pending| (pending.environment.clone(), pending.thread_id.clone()))
    }

    /// Test helper: records the id a linked environment's server reports for itself, as its
    /// saved copy keeps it after a restart.
    #[cfg(test)]
    pub(crate) fn set_saved_server_id_for_test(&mut self, environment_id: &str, server_id: &str) {
        self.linked
            .shells
            .set_configured_environment_id(environment_id, server_id);
    }

    /// Test helper: every reason to hold an Instance connected now ([`Self::linked_demand`]).
    #[cfg(test)]
    pub(crate) fn linked_demand_for_test(&self) -> HashSet<String> {
        self.linked_demand()
    }

    /// Test helper: the machines background work needs now.
    #[cfg(test)]
    pub(crate) fn work_demand_for_test(&self) -> HashSet<String> {
        self.linked.work_demand.clone()
    }

    /// Test helper: sets the work demand from `found`, as a refresh does after reading the
    /// stored subagents.
    #[cfg(test)]
    pub(crate) fn apply_work_demand_for_test(
        &mut self,
        found: &[conn_cache::RemoteChildWork],
        cx: &mut Context<'_, Self>,
    ) {
        self.apply_work_demand(found, cx);
    }

    /// Test helper: the Instances switched on in Settings › Connections.
    #[cfg(test)]
    pub(crate) fn linked_instance_settings_for_test(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.linked.settings.instances.iter().cloned().collect();
        ids.sort();
        ids
    }

    /// The environment a project of the merged list lives on; `None` is the primary one.
    pub(crate) fn linked_environment_of_project(&self, project_id: &str) -> Option<&str> {
        let origins = self.linked.origins();
        if origins.is_linked_project(project_id) {
            return Some(origins.environment_of_project(project_id));
        }
        self.linked
            .opened_scratch
            .as_ref()
            .filter(|(project, _)| {
                project == project_id && self.shell.project(project_id).is_none()
            })
            .map(|(_, environment)| environment.as_str())
    }

    /// The linked environment new General threads start on: the fleet's primary agent Node, when
    /// it is not the primary connection and its saved session is connected here. A reconnecting
    /// agent falls back to the primary connection, since its requests would queue unanswered.
    pub(super) fn general_environment(&self) -> Option<(String, Connection)> {
        let agent = self.orbit.fleet.select_primary_agent_node(None)?;
        if agent.server_id == self.primary_environment_id()
            || !matches!(
                self.linked.statuses.get(&agent.server_id),
                Some(ConnectionStatus::Connected)
            )
        {
            return None;
        }
        let connection = self.linked_connection(&agent.server_id)?;
        Some((agent.server_id.clone(), connection))
    }

    /// Keeps a thread just launched in a linked project on that environment until its shell
    /// lists it, so a follow-up sent in between goes to the same server.
    pub(super) fn record_launched_thread(&mut self, thread_id: &str, project_id: &str) {
        if self.shell.find_thread(thread_id).is_some() {
            return;
        }
        if let Some(environment) = self.linked_environment_of_project(project_id) {
            self.linked.opened_child = Some((thread_id.to_owned(), environment.to_owned()));
        }
    }

    /// Remembers the General scratch project `environment` made, until its shell lists it.
    pub(super) fn record_linked_scratch(&mut self, project_id: String, environment: String) {
        self.linked.opened_scratch = Some((project_id, environment));
    }

    /// The label of the environment a thread lives on, for its hover card and details
    /// (`environmentLabelById.get(thread.environmentId)`): a linked environment's own label, else
    /// the primary connection's.
    pub(crate) fn hover_environment_label(&self, thread_id: Option<&str>) -> Option<String> {
        thread_id
            .and_then(|id| {
                self.linked_environment_of_thread(id)
                    .and_then(|environment| self.linked.origins().label(environment))
                    .map(str::to_owned)
            })
            .or_else(|| self.server_label.clone())
    }

    pub(super) fn thread_connected(&self, id: &str) -> bool {
        let status = match self.linked_environment_of_thread(id) {
            Some(env) => self.linked.statuses.get(env),
            None => self.status.as_ref(),
        };
        matches!(status, Some(ConnectionStatus::Connected))
    }

    /// The connection of the environment `thread_id` lives on.
    pub(crate) fn connection_for_thread(&self, thread_id: &str) -> Option<Connection> {
        match self.linked_environment_of_thread(thread_id) {
            Some(environment) => self.linked_connection(environment),
            None => self.connection.clone(),
        }
    }

    /// The connection of the environment `project_id` lives on.
    pub(crate) fn connection_for_project(&self, project_id: &str) -> Option<Connection> {
        match self.linked_environment_of_project(project_id) {
            Some(environment) => self.linked_connection(environment),
            None => self.connection.clone(),
        }
    }

    /// Every linked environment's id and connection, and whether it is connected now, by id.
    pub(super) fn linked_links(&self) -> Vec<(String, Connection, bool)> {
        let Some(set) = self.linked.set.as_ref() else {
            return Vec::new();
        };
        let mut ids = set.environment_ids();
        ids.sort();
        ids.into_iter()
            .filter_map(|id| {
                let connection = set.connection(&id).cloned()?;
                let connected = matches!(
                    self.linked.statuses.get(&id),
                    Some(ConnectionStatus::Connected)
                );
                Some((id, connection, connected))
            })
            .collect()
    }

    /// The connections of every linked environment that is connected now.
    pub(super) fn linked_connections(&self) -> Vec<Connection> {
        let Some(set) = self.linked.set.as_ref() else {
            return Vec::new();
        };
        let mut ids = set.environment_ids();
        ids.sort();
        ids.iter()
            .filter_map(|id| set.connection(id).cloned())
            .collect()
    }

    pub(super) fn linked_connection(&self, environment_id: &str) -> Option<Connection> {
        self.linked
            .set
            .as_ref()
            .and_then(|set| set.connection(environment_id))
            .cloned()
    }

    /// The connection of the environment a command is for: its thread's, else its project's,
    /// else the primary one.
    pub(crate) fn connection_for_command(
        &self,
        command: &conn_contract::OrchestrationV2Command,
    ) -> Option<Connection> {
        let value = serde_json::to_value(command).ok();
        let field = |name: &str| {
            value
                .as_ref()
                .and_then(|v| v.get(name))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        };
        if let Some(thread_id) = field("threadId") {
            return self.connection_for_thread(&thread_id);
        }
        if let Some(project_id) = field("projectId") {
            return self.connection_for_project(&project_id);
        }
        self.connection.clone()
    }

    /// The provider and model catalog of linked environment `environment` (`None`: the primary
    /// one), or `None` while a linked environment has sent no config.
    pub(crate) fn environment_catalog(
        &self,
        environment: Option<&str>,
    ) -> Option<&conn_state::providers::ModelCatalog> {
        match environment {
            Some(environment) if environment != self.primary_environment_id() => self
                .linked
                .configs
                .get(environment)
                .map(|config| config.catalog()),
            _ => Some(self.server_config.catalog()),
        }
    }

    /// The provider and model catalog of the environment the open thread (or draft) lives on.
    pub(crate) fn active_server_config(
        &self,
    ) -> std::sync::Arc<conn_state::providers::ServerConfigState> {
        match self.context_environment() {
            Some(environment) => self
                .linked
                .configs
                .get(&environment)
                .cloned()
                .unwrap_or_default(),
            None => std::sync::Arc::clone(&self.server_config),
        }
    }

    /// The scratch workspace root of the environment `project_id` lives on.
    pub(crate) fn scratch_root_for_project(&self, project_id: &str) -> Option<String> {
        match self.linked_environment_of_project(project_id) {
            Some(environment) => self.linked.scratch_roots.get(environment).cloned(),
            None => self.scratch_workspace_root.clone(),
        }
    }

    /// Records what the primary environment says it is, from its config snapshot.
    pub(super) fn record_primary_machine(
        &mut self,
        event: &conn_contract::ServerConfigStreamEvent,
    ) {
        if let conn_contract::ServerConfigStreamEvent::Snapshot(snapshot) = event {
            self.linked.primary_machine = machine_kind(&snapshot.config);
        }
    }

    /// The projects that are scratch projects on their own environment (`isScratchProject`).
    pub(crate) fn scratch_project_ids(&self) -> HashSet<String> {
        self.shell
            .projects
            .iter()
            .filter(|project| self.is_scratch_project(&project.id, Some(&project.workspace_root)))
            .map(|project| project.id.clone())
            .collect()
    }

    /// The machine icon of the primary environment's rows.
    pub(crate) fn primary_machine_icon(&self) -> &'static str {
        machine_icon_path(self.linked.primary_machine.as_deref())
    }

    /// The connection for what the user has open: the selected thread's environment, else the
    /// open draft's (or selected) project's, else the primary one.
    pub(crate) fn context_connection(&self) -> Option<Connection> {
        if let Some(thread_id) = self.layout.selected_thread_id.as_deref() {
            return self.connection_for_thread(thread_id);
        }
        let project_id = self
            .draft
            .as_ref()
            .map(|draft| draft.project_id.as_str())
            .or(self.layout.selected_project_id.as_deref());
        match project_id {
            Some(project_id) => self.connection_for_project(project_id),
            None => self.connection.clone(),
        }
    }

    /// Where the terminal of what is open runs. A thread on a linked environment (or on a primary
    /// server that is not on this Mac) gets its shell on that server, in the thread's folder
    /// there; any other thread keeps the local shell, still in the thread's folder.
    pub(crate) fn terminal_target(
        &self,
        thread_id: Option<&str>,
        cwd: Option<String>,
    ) -> TerminalTarget {
        let environment = self.context_environment();
        let remote = environment.is_some() || !is_local_server_url(self.server_url.as_deref());
        let label = match environment.as_deref() {
            Some(id) => self
                .linked
                .origins()
                .label(id)
                .map_or_else(|| id.to_owned(), str::to_owned)
                .into(),
            None => self.server_label.clone(),
        };
        TerminalTarget {
            key: SessionKey {
                environment,
                thread: thread_id.map(str::to_owned),
            },
            cwd,
            label,
            remote,
        }
    }

    /// The environment [`Self::context_connection`] belongs to; `None` is the primary one.
    pub(super) fn context_environment(&self) -> Option<String> {
        if let Some(thread_id) = self.layout.selected_thread_id.as_deref() {
            return self
                .linked_environment_of_thread(thread_id)
                .map(str::to_owned);
        }
        let project_id = self
            .draft
            .as_ref()
            .map(|draft| draft.project_id.as_str())
            .or(self.layout.selected_project_id.as_deref())?;
        self.linked_environment_of_project(project_id)
            .map(str::to_owned)
    }

    /// The base URL of the server that owns the current thread or draft.
    pub(super) fn context_server_url(&self, environment: Option<&str>) -> Option<&str> {
        match environment {
            Some(id) => self.linked.urls.get(id).map(String::as_str),
            None => self.server_url.as_deref(),
        }
    }

    /// Points the chat and the right panel at the connection of what is open, when that moved to
    /// another environment since the last call.
    pub(super) fn sync_chat_environment(&mut self, cx: &mut Context<'_, Self>) {
        let environment = self.context_environment();
        if environment == self.linked.chat_env {
            return;
        }
        let Some(connection) = self.context_connection() else {
            return;
        };
        let url = self
            .context_server_url(environment.as_deref())
            .map(str::to_owned);
        self.linked.chat_env = environment;
        self.push_server_config(cx);
        self.chat.update(cx, |chat, cx| {
            chat.set_environment_key(url);
            chat.set_connection(Some(connection.clone()), cx);
        });
        self.right_panel
            .update(cx, |panel, cx| panel.set_connection(Some(connection), cx));
    }

    /// Merges the linked environments' shells into `self.shell` again. Call after the primary
    /// shell or a linked one changed.
    pub(super) fn remerge_linked_shells(&mut self) {
        if self.linked.is_empty() {
            return;
        }
        self.record_configured_ids();
        let primary_id = self.primary_environment_id();
        let primary_label = self.primary_environment_label();
        self.linked.origins = self.linked.shells.merge_into(
            &primary_id,
            &primary_label,
            &mut self.shell,
            &self.linked.origins,
        );
        self.linked.merges.full += 1;
        self.apply_unlisted_environments();
    }

    /// Keeps the list to the user's machines: a merged Orbit Instance the user did not link in
    /// Settings › Connections (connected only for a subagent, a task's agent or a look) lists no
    /// rows. Nodes and linked Instances list theirs. Returns whether it changed.
    pub(super) fn apply_unlisted_environments(&mut self) -> bool {
        let unlisted: HashSet<String> = self
            .linked_target_ids()
            .into_iter()
            .filter(|id| {
                self.orbit
                    .fleet
                    .find_by_server_id(id)
                    .is_some_and(|target| target.is_instance())
                    && !self.linked.settings.instances.contains(id)
            })
            .collect();
        self.shell.set_unlisted_environments(unlisted)
    }

    /// Hands the merge the id each server's config reports for itself: a delegated task names
    /// its parent's environment by it, while merges name environments by Orbit target id or URL.
    /// Only held shells take one, so a switched-off environment's config claims nothing. A
    /// changed id is saved with the shell. The primary's id comes from the connected primary's
    /// config only: the saved `primary_environment` may still name the server switched away
    /// from. Returns whether any changed.
    fn record_configured_ids(&mut self) -> bool {
        let mut changed = self
            .linked
            .shells
            .set_primary_configured_id(self.server_config.environment_id());
        let reported: Vec<(String, String)> = self
            .linked
            .configs
            .iter()
            .filter_map(|(target, config)| {
                Some((target.clone(), config.environment_id()?.to_owned()))
            })
            .collect();
        for (target, configured) in reported {
            if self
                .linked
                .shells
                .set_configured_environment_id(&target, &configured)
            {
                self.linked.dirty.insert(target);
                changed = true;
            }
        }
        changed
    }

    /// Merges again when a server reported an environment id the merged shell does not know
    /// yet, so tasks delegated from its threads roll up to them.
    pub(super) fn sync_environment_aliases(&mut self) {
        if !self.linked.is_empty() && self.record_configured_ids() {
            self.remerge_linked_shells();
        }
    }

    /// Catches the merged shell up with primary shell items it already applied in place. Only a
    /// snapshot, a project change or a thread a linked environment also holds merges again.
    pub(super) fn merge_after_primary_change(&mut self, change: &ShellChange) {
        if self
            .linked
            .shells
            .primary_change_needs_merge(&self.shell, change)
        {
            self.remerge_linked_shells();
        }
    }

    /// Catches the merged shell up with the linked environments' shell changes of one batch:
    /// in place, thread by thread, unless a change needs every environment merged again.
    fn merge_linked_changes(&mut self, changes: Vec<(String, ShellChange)>) {
        if changes.iter().any(|(_, change)| change.projects_changed) {
            self.remerge_linked_shells();
            return;
        }
        let mut by_environment: Vec<(String, Vec<String>)> = Vec::new();
        for (environment, change) in changes {
            match by_environment.iter_mut().find(|(id, _)| *id == environment) {
                Some((_, ids)) => ids.extend(change.threads_changed),
                None => by_environment.push((environment, change.threads_changed)),
            }
        }
        for (environment, ids) in by_environment {
            if !self.linked.shells.update_merged(
                &environment,
                &ids,
                &mut self.shell,
                &mut self.linked.origins,
            ) {
                self.remerge_linked_shells();
                return;
            }
            self.linked.merges.in_place += 1;
        }
    }

    /// Catches up with one batch's linked shell changes: the merged shell, the kept threads and
    /// the Settled shelf, once for the whole batch.
    fn settle_linked_changes(
        &mut self,
        changes: Vec<(String, ShellChange)>,
        cx: &mut Context<'_, Self>,
    ) {
        if changes.is_empty() {
            return;
        }
        self.merge_linked_changes(changes);
        self.schedule_kept(cx);
        self.schedule_work_demand(cx);
        self.drive_older_pages(cx);
        // A thread started on a linked environment opens once it is listed.
        if let Some(pending_id) = self.pending_open_thread.clone()
            && self.shell.find_thread(&pending_id).is_some()
        {
            self.pending_open_thread = None;
            self.select_thread(pending_id, cx);
        }
    }

    /// Test helper: one batch of `environment_id`'s shell items, applied as its connection's
    /// batch loop applies them.
    #[cfg(test)]
    pub(crate) fn apply_linked_shell_batch_for_test(
        &mut self,
        environment_id: &str,
        items: Vec<conn_state::ShellStreamItem>,
        cx: &mut Context<'_, Self>,
    ) {
        let changes = items
            .into_iter()
            .filter_map(|item| {
                let change = self.linked.shells.apply(environment_id, item)?;
                (change.projects_changed || !change.threads_changed.is_empty())
                    .then(|| (environment_id.to_owned(), change))
            })
            .collect();
        self.settle_linked_changes(changes, cx);
        self.sync_chat(cx);
        cx.notify();
    }

    /// How often the merged shell was rebuilt or updated in place.
    #[cfg(test)]
    pub(super) fn merge_counts_for_test(&self) -> MergeCounts {
        self.linked.merges
    }

    /// The projects the workspace editor offers, under the machine each lives on
    /// (`availableProjects` of `workspaceStore.ts`), and the ones an edited workspace already
    /// covers by name or folder, which start checked.
    pub(super) fn workspace_editor_projects(
        &self,
        editing: Option<&conn_desktop::orbit::OrbitWorkspace>,
    ) -> (
        Vec<conn_desktop::orbit::workspace_editor::EditorProject>,
        Vec<String>,
    ) {
        use conn_desktop::orbit::workspace_editor::{EditorConnection, EditorProject};
        let primary_id = self.primary_environment_id();
        let environment_of = |project_id: &str| {
            self.linked_environment_of_project(project_id)
                .map_or_else(|| primary_id.clone(), str::to_owned)
        };
        let labels = conn_state::project_groups::project_group_labels_across_environments(
            &self.shell.projects,
            |id| environment_of(id),
        );
        let primary_label = self.primary_environment_label();
        let mut projects = Vec::new();
        let mut preselected = Vec::new();
        for project in &self.shell.projects {
            if project.archived_at.is_some()
                || self.is_scratch_project(&project.id, Some(&project.workspace_root))
            {
                continue;
            }
            let environment = environment_of(&project.id);
            let primary = environment == primary_id;
            let label = if primary {
                primary_label.clone()
            } else {
                self.linked
                    .origins()
                    .label(&environment)
                    .unwrap_or(&environment)
                    .to_owned()
            };
            let kind = if primary {
                self.linked.primary_machine.clone()
            } else {
                self.linked.machines.get(&environment).cloned()
            }
            .unwrap_or_else(|| "server".to_owned());
            let key = format!("{environment}:{}", project.id);
            if editing.is_some_and(|workspace| {
                conn_desktop::orbit::workspace_matches_project(
                    workspace,
                    &project.id,
                    &project.title,
                    &project.workspace_root,
                )
            }) {
                preselected.push(key.clone());
            }
            projects.push(EditorProject {
                key,
                display_name: labels
                    .get(&project.id)
                    .cloned()
                    .unwrap_or_else(|| project.title.clone()),
                connection: Some(EditorConnection {
                    environment_id: environment,
                    label,
                    kind,
                    primary,
                }),
                logical: false,
            });
        }
        (projects, preselected)
    }

    /// How long `environment`'s dirty shell must still wait before it may be written; zero when
    /// it may now.
    fn linked_save_wait(&self, environment: &str, now: Instant) -> Duration {
        self.linked
            .saved_at
            .get(environment)
            .map_or(Duration::ZERO, |at| {
                SHELL_SAVE_INTERVAL.saturating_sub(now.saturating_duration_since(*at))
            })
    }

    /// Captures the dirty shells that are due: every one with `flush`, else those not saved within
    /// [`SHELL_SAVE_INTERVAL`]. Only a synced shell is saved, never one that was
    /// merely restored. An unsynced one stays dirty until it syncs.
    fn take_linked_shell_writes(&mut self, flush: bool) -> Vec<ShellWrite> {
        let now = Instant::now();
        let mut ids: Vec<String> = self.linked.dirty.iter().cloned().collect();
        ids.sort();
        let mut writes = Vec::new();
        for id in ids {
            if !flush && !self.linked_save_wait(&id, now).is_zero() {
                continue;
            }
            match self.linked.shells.shell(&id) {
                None => {
                    self.linked.dirty.remove(&id);
                }
                Some(shell) if !shell.synchronized => {
                    if flush {
                        self.linked.dirty.remove(&id);
                    }
                }
                Some(_) => {
                    self.linked.dirty.remove(&id);
                    if let Some(snapshot) = self.linked.shells.snapshot(&id) {
                        self.linked.saved_at.insert(id, now);
                        writes.push(ShellWrite {
                            serial: SHELL_SERIAL.fetch_add(1, Ordering::Relaxed) + 1,
                            snapshot,
                        });
                    }
                }
            }
        }
        writes
    }

    /// Saves the shells that changed, off the main thread (Conn:
    /// `EnvironmentShellState.persistLatest`). A shell is written at most every
    /// [`SHELL_SAVE_INTERVAL`]: the file is megabytes, and a running thread changes
    /// the shell every few seconds. A change inside the interval waits for a timer, and the quit
    /// writes what is left ([`Self::linked_on_quit`]).
    fn schedule_linked_shell_save(&mut self, cx: &mut Context<'_, Self>) {
        let Some(store) = self.linked.store.clone() else {
            return;
        };
        if self.linked.dirty.is_empty() {
            return;
        }
        let writes = self.take_linked_shell_writes(false);
        if !writes.is_empty() {
            crate::live::RT.spawn_blocking(move || write_linked_shells(&store, writes));
        }
        if self.linked.save_armed {
            return;
        }
        let now = Instant::now();
        let Some(wait) = self
            .linked
            .dirty
            .iter()
            .map(|id| self.linked_save_wait(id, now))
            .filter(|wait| !wait.is_zero())
            .min()
        else {
            return;
        };
        self.linked.save_armed = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(wait).await;
            let _ = this.update(cx, |app, cx| {
                app.linked.save_armed = false;
                app.schedule_linked_shell_save(cx);
            });
        })
        .detach();
    }

    /// The writes a quit runs: the primary thread list (queued on its engine), the linked
    /// shells, then the panel layout (the write in flight finishes, and the latest layout
    /// follows if it differs).
    ///
    /// GPUI gives every quit hook 200 ms in total. The two run side by side, so a slow panel
    /// write cannot keep the shells from being written: their writes have no await point.
    pub(super) fn quit_saves(
        &mut self,
        cx: &mut Context<'_, Self>,
    ) -> impl std::future::Future<Output = ()> + use<> {
        let primary = self.save_primary_shell(true);
        let linked = self.linked_on_quit();
        let panels = self.thread_panels_on_quit(cx);
        async move {
            let primary = async move {
                if let Some(written) = primary {
                    written.await;
                }
            };
            futures::future::join3(primary, linked, panels).await;
        }
    }

    /// Writes the dirty linked shells at quit, at once and in this call. Waits for a write in
    /// flight, so this one lands last.
    pub(super) fn linked_on_quit(&mut self) -> impl std::future::Future<Output = ()> + use<> {
        let store = self.linked.store.clone();
        let writes = if store.is_some() {
            self.take_linked_shell_writes(true)
        } else {
            Vec::new()
        };
        async move {
            if let Some(store) = store
                && !writes.is_empty()
            {
                write_linked_shells(&store, writes);
            }
        }
    }

    /// The linked environments for Settings: every one this device lists, saved or switched off,
    /// with how it stands.
    pub(crate) fn linked_settings_rows(&self) -> Vec<crate::orbit_sync::LinkedEnvironmentInfo> {
        use crate::orbit_sync::{LinkedEnvironmentInfo, LinkedEnvironmentState};
        let primary = self.primary_environment_id();
        let mut ids: Vec<String> = self
            .linked
            .shells
            .environments()
            .into_iter()
            .map(|environment| environment.id)
            .collect();
        // A switched-off environment stays listed to be switched back on; so does a paired one
        // the Gateway still lists that has no threads yet.
        for id in self
            .linked
            .settings
            .disabled
            .iter()
            .chain(self.orbit.sessions.sessions.keys())
        {
            let known = self.linked.settings.disabled.contains(id)
                || self.orbit.fleet.find_by_server_id(id).is_some();
            if *id != primary && known && !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        let mut rows: Vec<LinkedEnvironmentInfo> = ids
            .into_iter()
            .map(|id| {
                let label = self
                    .linked
                    .shells
                    .label(&id)
                    .map(str::to_owned)
                    .or_else(|| {
                        self.orbit
                            .fleet
                            .find_by_server_id(&id)
                            .map(|target| target.label.clone())
                    })
                    .unwrap_or_else(|| id.clone());
                let enabled = self.linked.settings.is_enabled(&id);
                let state = if !enabled {
                    LinkedEnvironmentState::Off
                } else {
                    match self.linked.statuses.get(&id) {
                        Some(ConnectionStatus::Connected) => LinkedEnvironmentState::Connected,
                        Some(
                            ConnectionStatus::Connecting | ConnectionStatus::Reconnecting { .. },
                        ) => LinkedEnvironmentState::Connecting,
                        _ => LinkedEnvironmentState::Offline,
                    }
                };
                let thread_count = self
                    .linked
                    .shells
                    .shell(&id)
                    .map_or(0, |shell| shell.threads.len());
                LinkedEnvironmentInfo {
                    id,
                    label,
                    enabled,
                    state,
                    thread_count,
                }
            })
            .collect();
        rows.sort_by_key(|a| a.label.to_lowercase());
        rows
    }

    /// The Instance servers the user chose to link (switched on in Settings). A session this
    /// device holds is a credential, not a link: work connects such a server only while it needs
    /// it ([`Self::linked_demand`]).
    pub(crate) fn linked_instance_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.linked.settings.instances.iter().cloned().collect();
        ids.sort();
        ids
    }

    /// Every reason this app has now to hold an Instance connected beside the user's own links,
    /// by Orbit target: background work ([`LinkedEnvironments::work_demand`]), a subagent the
    /// user clicked while its machine was not connected, and the thread in view (a settled one
    /// too, while it is open). Shared machines count once; a connection goes when its last
    /// reason does.
    pub(super) fn linked_demand(&self) -> HashSet<String> {
        let mut demand = self.linked.work_demand.clone();
        if let Some(pending) = &self.linked.pending_child {
            demand.insert(pending.environment.clone());
        }
        // The Tasks panel's agent page holds its machine while it is open.
        if let Some(thread) = self.task_agent_thread()
            && let Some(environment) = self.task_agent_environment(thread)
        {
            demand.insert(environment.to_owned());
        }
        if let Some(viewed) = self
            .layout
            .selected_thread_id
            .as_deref()
            .and_then(|id| self.linked_environment_of_thread(id))
        {
            demand.insert(viewed.to_owned());
        }
        demand
    }

    /// Notes that something changed which machines work needs; the caller that holds the
    /// context then runs [`Self::refresh_work_demand_if_dirty`].
    pub(super) fn mark_work_demand_dirty(&mut self) {
        self.linked.work_changed = true;
    }

    /// Schedules a work demand refresh when [`Self::mark_work_demand_dirty`] asked for one.
    pub(super) fn refresh_work_demand_if_dirty(&mut self, cx: &mut Context<'_, Self>) {
        if std::mem::take(&mut self.linked.work_changed) {
            self.schedule_work_demand(cx);
        }
    }

    /// Works out again which machines background work needs, a moment after something that can
    /// change it: a thread's subagents, the thread list, a relaunch. One refresh runs at a time.
    pub(super) fn schedule_work_demand(&mut self, cx: &mut Context<'_, Self>) {
        if self.linked.demand_refreshing {
            self.linked.demand_dirty = true;
            return;
        }
        self.linked.demand_refreshing = true;
        self.linked.demand_dirty = false;
        let queries = self.remote_children_queries();
        let held = self.held_remote_children();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(WORK_DEMAND_DELAY).await;
            let task = crate::live::RT.spawn(async move {
                let mut found = held;
                for query in queries {
                    match query.await {
                        Ok(rows) => found.extend(rows),
                        Err(err) => eprintln!("work demand: reading stored subagents: {err}"),
                    }
                }
                found
            });
            let found = task.await.unwrap_or_default();
            let _ = this.update(cx, |app, cx| {
                app.linked.demand_refreshing = false;
                app.apply_work_demand(&found, cx);
                if app.linked.demand_dirty {
                    app.schedule_work_demand(cx);
                }
            });
        })
        .detach();
    }

    /// Sets the work demand from the remote subagents still at work (`found`) and the thread
    /// list, and re-plans when it changed.
    fn apply_work_demand(
        &mut self,
        found: &[conn_cache::RemoteChildWork],
        cx: &mut Context<'_, Self>,
    ) {
        let primary = self.primary_environment_id();
        let mut demand = HashSet::new();
        for work in found {
            // Only for a thread still open in the user's list.
            let open = self
                .shell
                .find_thread(&work.parent_thread_id)
                .is_some_and(|parent| {
                    parent.settled_at.is_none()
                        && parent.archived_at.is_none()
                        && parent.deleted_at.is_none()
                });
            if !open {
                continue;
            }
            let environment = match self.link_environment(&work.environment_id) {
                super::thread_links::LinkEnvironment::Target(target) => target,
                super::thread_links::LinkEnvironment::Primary => continue,
                super::thread_links::LinkEnvironment::Unknown => work.environment_id.clone(),
            };
            if environment != primary {
                demand.insert(environment);
            }
        }
        // A machine that holds an unsettled thread of the user's (saved or live).
        for thread in self.shell.top_level_active_threads() {
            if let Some(environment) = self.linked_environment_of_thread(&thread.id) {
                demand.insert(environment.to_owned());
            }
        }
        if demand != self.linked.work_demand {
            if conn_client::perf::enabled() {
                let mut ids: Vec<&String> = demand.iter().collect();
                ids.sort();
                conn_client::perf_log!("app.work_demand environments={ids:?}");
            }
            self.linked.work_demand = demand;
            self.sync_linked_environments(cx);
            cx.notify();
        }
    }

    /// Conn's per-environment switch (`setEnabled`): off holds the environment off and takes its
    /// threads out of the list while it stays saved; on connects it again and lists them.
    pub(crate) fn set_linked_environment_enabled(
        &mut self,
        environment_id: &str,
        enabled: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if !self.linked.settings.set_enabled(environment_id, enabled) {
            return;
        }
        self.linked.save_settings();
        if enabled {
            self.linked.restore_cached(environment_id);
        } else {
            if let Some(set) = self.linked.set.as_mut() {
                set.disconnect(environment_id);
                self.stop_engine(environment_id);
            }
            self.linked.statuses.remove(environment_id);
            self.linked.shells.remove(environment_id);
        }
        self.remerge_linked_shells();
        self.sync_linked_environments(cx);
        self.sync_chat(cx);
        self.refresh_settings_orbit_info(cx);
        cx.notify();
    }

    /// Links an Orbit Instance's server (or stops choosing it): once it runs it is paired and kept
    /// like a Node's, and its threads list from the saved copy while it sleeps.
    pub(crate) fn set_linked_instance(
        &mut self,
        server_id: &str,
        linked: bool,
        cx: &mut Context<'_, Self>,
    ) {
        let changed = if linked {
            self.linked.settings.instances.insert(server_id.to_owned())
        } else {
            self.linked.settings.instances.remove(server_id)
        };
        if !changed {
            return;
        }
        self.linked.save_settings();
        self.sync_linked_environments(cx);
        self.refresh_settings_orbit_info(cx);
        cx.notify();
    }

    /// Test helper: lists `shell` as the threads of a linked environment, as its connection would.
    #[cfg(test)]
    pub(crate) fn add_linked_shell_for_test(
        &mut self,
        environment_id: &str,
        label: &str,
        shell: conn_state::ShellState,
        cx: &mut Context<'_, Self>,
    ) {
        self.linked.shells.ensure(environment_id, label);
        self.linked.shells.restore(environment_id, shell);
        self.remerge_linked_shells();
        cx.notify();
    }

    /// Test helper: connects `config` as the linked environment `environment_id`.
    #[cfg(test)]
    pub(crate) fn connect_linked_for_test(
        &mut self,
        environment_id: &str,
        config: ServerConfig,
        cx: &mut Context<'_, Self>,
    ) {
        self.connect_linked(
            environment_id.to_owned(),
            environment_id.to_owned(),
            config,
            cx,
        );
    }

    /// Test helper: whether the primary connection reports Connected.
    #[cfg(test)]
    pub(crate) fn connected_for_test(&self) -> bool {
        matches!(self.status, Some(ConnectionStatus::Connected))
    }

    /// Test helper: whether a linked environment's connection reports Connected.
    #[cfg(test)]
    pub(crate) fn linked_connected_for_test(&self, environment_id: &str) -> bool {
        matches!(
            self.linked.statuses.get(environment_id),
            Some(ConnectionStatus::Connected)
        )
    }

    /// Test helper: the Orbit fleet the app knows.
    #[cfg(test)]
    pub(crate) fn set_fleet_for_test(&mut self, fleet: conn_desktop::orbit::OrbitFleet) {
        self.orbit.fleet = fleet;
    }

    /// Test helper: the scratch workspace root a linked environment reported.
    #[cfg(test)]
    pub(crate) fn set_linked_scratch_root_for_test(&mut self, environment_id: &str, root: &str) {
        self.linked
            .scratch_roots
            .insert(environment_id.to_owned(), root.to_owned());
    }

    /// Test helper: the id of the environment this app is connected to.
    #[cfg(test)]
    pub(crate) fn primary_environment_id_for_test(&self) -> String {
        self.primary_environment_id()
    }

    /// Test helper: a linked environment's provider catalog.
    #[cfg(test)]
    pub(crate) fn set_linked_config_for_test(
        &mut self,
        environment_id: &str,
        config: std::sync::Arc<conn_state::providers::ServerConfigState>,
    ) {
        self.linked
            .configs
            .insert(environment_id.to_owned(), config);
    }

    /// Test helper: the subagent request the merged list flags on `thread_id`.
    #[cfg(test)]
    pub(crate) fn merged_subagent_request_for_test(
        &self,
        thread_id: &str,
    ) -> Option<conn_state::PendingSubagentRequest> {
        self.shell.subagent_request(thread_id)
    }

    /// Test helper: the active threads the sidebar lists, in no particular order.
    #[cfg(test)]
    pub(crate) fn listed_thread_ids_for_test(&self) -> Vec<String> {
        self.shell
            .top_level_active_threads()
            .map(|thread| thread.id.clone())
            .collect()
    }

    /// Test helper: the ids of every thread of the merged list.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn merged_thread_ids_for_test(&self) -> Vec<String> {
        self.shell.threads.iter().map(|t| t.id.clone()).collect()
    }

    /// Test helper: older settled threads the shelf has not loaded, over every environment.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn unloaded_older_settled_for_test(&self) -> usize {
        self.shell.unloaded_older_settled(None)
    }

    /// Test helper: the catalog the composer reads now.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn active_server_config_is_primary_for_test(&self) -> bool {
        std::sync::Arc::ptr_eq(&self.active_server_config(), &self.server_config)
    }

    /// Test helper: the environment a thread of the merged list lives on.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn thread_environment_for_test(&self, thread_id: &str) -> Option<String> {
        self.linked_environment_of_thread(thread_id)
            .map(str::to_owned)
    }

    /// `retry` on a Settled page that failed on a linked environment.
    pub(super) fn retry_linked_older_pages(&mut self) {
        self.linked.shells.retry_older_pages();
        self.remerge_linked_shells();
    }

    /// The Settled shelf pages every environment on its own cut: scopes each linked environment
    /// to its projects in the shelf's scope (`useOlderSettledShelfGrowth`). Merges again only
    /// when a scope changed.
    pub(super) fn sync_linked_older_scopes(&mut self) {
        let environments: Vec<String> = self
            .linked
            .shells
            .environments()
            .into_iter()
            .map(|environment| environment.id)
            .collect();
        if environments.is_empty() {
            return;
        }
        let scope = self.older_scope();
        let mut scope_changed = false;
        for environment in &environments {
            let environment_scope: Option<Vec<String>> = scope.as_ref().map(|ids| {
                ids.iter()
                    .filter(|id| {
                        conn_state::orbit_filing_id(id).is_some()
                            || self.linked_environment_of_project(id) == Some(environment.as_str())
                    })
                    .cloned()
                    .collect()
            });
            if self
                .linked
                .shells
                .older_scope_differs(environment, &environment_scope)
            {
                self.linked
                    .shells
                    .set_older_scope(environment, environment_scope);
                scope_changed = true;
            }
        }
        if scope_changed {
            self.remerge_linked_shells();
        }
    }

    /// Whether a linked environment has an older page to read once the open shelf lists fewer
    /// rows than it shows.
    pub(super) fn linked_older_page_possible(&self) -> bool {
        self.linked
            .shells
            .environments()
            .into_iter()
            .any(|environment| {
                self.linked
                    .shells
                    .next_older_page(&environment.id, 0, usize::MAX)
                    .is_some()
            })
    }

    /// Reads the next older page of each linked environment that has one while the open shelf
    /// lists `listed` of the `visible` rows it shows, one page at a time per environment. Merges
    /// again only when a read started, so the shelf's footer shows it.
    pub(super) fn start_linked_older_pages(
        &mut self,
        listed: usize,
        visible: usize,
        cx: &mut Context<'_, Self>,
    ) {
        let environments: Vec<String> = self
            .linked
            .shells
            .environments()
            .into_iter()
            .map(|environment| environment.id)
            .collect();
        let mut started = false;
        for environment in environments {
            let Some(connection) = self.linked_connection(&environment) else {
                continue;
            };
            let Some(request) = self
                .linked
                .shells
                .next_older_page(&environment, listed, visible)
            else {
                continue;
            };
            self.linked
                .shells
                .older_page_started(&environment, &request);
            started = true;
            let payload = request.payload();
            cx.spawn(async move |this, cx| {
                let result = connection
                    .call::<_, conn_contract::OrchestrationV2OlderSettledThreadsPage>(
                        "orchestration.getOlderSettledThreads",
                        &payload,
                    )
                    .await;
                let _ = this.update(cx, |app, cx| {
                    match result {
                        Ok(page) => {
                            app.linked
                                .shells
                                .apply_older_page(&environment, &request, page)
                        }
                        Err(err) => {
                            eprintln!("older settled threads of {environment}: {err}");
                            app.linked.shells.older_page_failed(&environment, &request);
                        }
                    }
                    app.remerge_linked_shells();
                    // A page may not fill the shelf, and the next one is read in turn.
                    app.drive_older_pages(cx);
                    cx.notify();
                });
            })
            .detach();
        }
        if started {
            self.remerge_linked_shells();
        }
    }

    /// Drops every linked environment: the primary connection changed, so the old list is stale.
    pub(super) fn reset_linked_environments(&mut self) {
        self.linked.set = None;
        self.linked.shells = LinkedShells::default();
        self.linked.origins = Origins::default();
        self.linked.opened_child = None;
        self.linked.opened_scratch = None;
        self.linked.statuses.clear();
        self.linked.dirty.clear();
        self.linked.saved_at.clear();
        if let Some(store) = &self.linked.store {
            for bytes in store.load_shells() {
                if let Some(snapshot) = LinkedShellSnapshot::from_json(&bytes)
                    && self.linked.settings.is_enabled(&snapshot.environment_id)
                {
                    self.linked.shells.restore_snapshot(snapshot);
                }
            }
        }
        self.linked.pairing.clear();
        self.linked.urls.clear();
        self.linked.machines.clear();
        self.linked.configs.clear();
        self.linked.scratch_roots.clear();
        self.linked.chat_env = None;
    }

    /// Brings the linked connections in line with the Orbit fleet. Call after the fleet or the
    /// primary connection changed.
    pub(super) fn sync_linked_environments(&mut self, cx: &mut Context<'_, Self>) {
        if self.apply_unlisted_environments() {
            cx.notify();
        }
        if !self.linking_enabled() {
            return;
        }
        let primary_id = self.primary_environment_id();
        let saved: HashSet<String> = self.orbit.sessions.sessions.keys().cloned().collect();
        let held: HashSet<String> = self
            .linked
            .set
            .as_ref()
            .map(|set| set.environment_ids().into_iter().collect())
            .unwrap_or_default();
        let targets: Vec<_> = self
            .orbit
            .fleet
            .nodes
            .iter()
            .chain(self.orbit.fleet.instances.iter())
            .cloned()
            .collect();
        let mut pairing_held = held;
        pairing_held.extend(self.linked.pairing.iter().cloned());
        let now = now_ms();
        let opt_in: HashSet<String> = self.linked.settings.instances.iter().cloned().collect();
        let disabled: HashSet<String> = self.linked.settings.disabled.iter().cloned().collect();
        let demand = self.linked_demand();
        let plan = plan_linked_environments(&LinkedPlanInput {
            targets: &targets,
            primary_id: Some(primary_id.as_str()),
            saved: &saved,
            held: &pairing_held,
            pair_attempted_at_ms: &self.linked.pair_attempted_at_ms,
            instance_opt_in: &opt_in,
            disabled: &disabled,
            demand: Some(&demand),
            now_ms: now,
        });

        let mut changed = false;
        // The primary environment is listed by its own connection, so a saved copy of it goes.
        changed |= self.linked.shells.remove(&primary_id);
        for environment_id in &plan.disconnect {
            if self.linked.pairing.remove(environment_id) {
                continue;
            }
            if let Some(set) = self.linked.set.as_mut() {
                set.disconnect(environment_id);
                self.stop_engine(environment_id);
            }
            self.linked.statuses.remove(environment_id);
            // An asleep or unreachable environment keeps listing its saved threads; one the user
            // switched off does not list at all.
            if !self.linked.settings.is_enabled(environment_id) {
                changed |= self.linked.shells.remove(environment_id);
            }
        }
        // A server the Gateway no longer lists, for long enough, is gone: its pairing, saved
        // threads and choices go with it.
        let known: Vec<String> = self
            .linked
            .shells
            .environments()
            .into_iter()
            .map(|environment| environment.id)
            .chain(saved.iter().filter(|id| **id != primary_id).cloned())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let verdict =
            confirm_gone_environments(&known, &targets, &self.linked.missing_since_ms, now);
        self.linked.missing_since_ms = verdict.missing_since_ms;
        for environment_id in &verdict.gone {
            if let Some(set) = self.linked.set.as_mut() {
                set.disconnect(environment_id);
                self.stop_engine(environment_id);
            }
            changed |= self.linked.shells.remove(environment_id);
            self.linked.statuses.remove(environment_id);
            self.linked.dirty.remove(environment_id);
            self.linked.saved_at.remove(environment_id);
            self.linked.settings.disabled.remove(environment_id);
            self.linked.settings.instances.remove(environment_id);
            self.orbit.sessions.remove_bearer(environment_id);
            if let Some(store) = &self.linked.store {
                store.remove_shell(environment_id);
            }
        }
        if !verdict.gone.is_empty() {
            self.linked.save_settings();
            self.orbit.persist_sessions();
        }
        for environment_id in &plan.connect {
            let Some(target) = targets.iter().find(|t| &t.server_id == environment_id) else {
                continue;
            };
            let Some(bearer) = self
                .orbit
                .sessions
                .bearer_for(environment_id)
                .map(str::to_owned)
            else {
                continue;
            };
            let Ok(http_base_url) = url::Url::parse(&target.url) else {
                continue;
            };
            self.connect_linked(
                environment_id.clone(),
                target.label.clone(),
                ServerConfig {
                    http_base_url,
                    credential: Credential::Bearer(bearer),
                },
                cx,
            );
            changed = true;
        }
        for environment_id in &plan.pair {
            let Some(target) = targets.iter().find(|t| &t.server_id == environment_id) else {
                continue;
            };
            self.pair_linked(
                environment_id.clone(),
                target.label.clone(),
                target.url.clone(),
                cx,
            );
        }
        if changed {
            self.remerge_linked_shells();
            self.sync_chat(cx);
            cx.notify();
        }
    }

    /// Records a linked environment's connection status; a subagent waiting for it opens once
    /// it is connected.
    fn linked_status_changed(
        &mut self,
        environment_id: String,
        status: ConnectionStatus,
        cx: &mut Context<'_, Self>,
    ) {
        let connected = matches!(status, ConnectionStatus::Connected);
        self.linked.statuses.insert(environment_id.clone(), status);
        if connected
            && let (Some(pending), Some((clicked, at))) =
                (&self.linked.pending_child, &self.linked.child_click)
            && pending.environment == environment_id
            && pending.thread_id == *clicked
        {
            conn_client::perf_log!(
                "app.child_connected thread={clicked} environment={environment_id} +{:.1}ms",
                at.elapsed().as_secs_f64() * 1000.0
            );
        }
        if connected {
            self.open_pending_child(&environment_id, cx);
        }
    }

    /// Mints a pairing link for `environment_id`, then connects with it.
    fn pair_linked(
        &mut self,
        environment_id: String,
        label: String,
        fallback_url: String,
        cx: &mut Context<'_, Self>,
    ) {
        self.linked.pairing.insert(environment_id.clone());
        self.linked
            .pair_attempted_at_ms
            .insert(environment_id.clone(), now_ms());
        let generation = self.connection_gen;
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::mint_orbit_pairing(
                environment_id.clone(),
            ));
            let outcome = task.await;
            let _ = this.update(cx, |app, cx| {
                app.linked.pairing.remove(&environment_id);
                if app.connection_gen != generation {
                    return;
                }
                let ticket = match outcome {
                    Ok(Ok(ticket)) => ticket,
                    Ok(Err(err)) => {
                        eprintln!("linked environment {label}: pairing failed: {err}");
                        app.fail_pending_child_of(
                            &environment_id,
                            format!("Couldn’t connect to {label}: {err}"),
                            cx,
                        );
                        return;
                    }
                    Err(err) => {
                        eprintln!("linked environment {label}: pairing task failed: {err}");
                        app.fail_pending_child_of(
                            &environment_id,
                            format!("Couldn’t connect to {label}: {err}"),
                            cx,
                        );
                        return;
                    }
                };
                let Some(code) = ticket.pairing_code() else {
                    eprintln!("linked environment {label}: the pairing link has no code");
                    return;
                };
                let Some(http_base_url) = ticket
                    .http_base_url()
                    .or_else(|| url::Url::parse(&fallback_url).ok())
                else {
                    return;
                };
                app.connect_linked(
                    environment_id,
                    label,
                    ServerConfig {
                        http_base_url,
                        credential: Credential::PairingCode(code),
                    },
                    cx,
                );
                app.remerge_linked_shells();
                app.sync_chat(cx);
                cx.notify();
            });
        })
        .detach();
    }

    #[cfg(feature = "automation")]
    pub(crate) fn automation_connect_saved(
        &mut self,
        id: &str,
        cx: &mut Context<'_, Self>,
    ) -> Result<(), String> {
        let session = conn_desktop::orbit::OrbitSessionStore::load_default()
            .sessions
            .remove(id)
            .ok_or_else(|| format!("Missing saved environment {id}"))?;
        let config = ServerConfig {
            http_base_url: url::Url::parse(&session.url).map_err(|e| e.to_string())?,
            credential: Credential::Bearer(session.bearer),
        };
        self.connect_linked(id.to_owned(), session.label, config, cx);
        Ok(())
    }

    fn connect_linked(
        &mut self,
        environment_id: String,
        label: String,
        config: ServerConfig,
        cx: &mut Context<'_, Self>,
    ) {
        if self.linked.set.is_none() {
            let (set, events) = EnvironmentSet::new(crate::live::RT.handle());
            self.linked.set = Some(set);
            self.pump_linked_events(events, cx);
        }
        self.linked
            .urls
            .insert(environment_id.clone(), config.http_base_url.to_string());
        self.linked.shells.ensure(&environment_id, &label);
        let device_name = self.device_name();
        let Some(set) = self.linked.set.as_mut() else {
            return;
        };
        // Its threads' agents drive their panels here too (`startAgentPanelRequests`
        // follows every connected environment).
        let connection = set.connect(EnvironmentTarget {
            environment_id: environment_id.clone(),
            label,
            config,
        });
        connection.subscribe_panel_requests(Some(device_name));
        self.start_engine(&environment_id, connection, cx);
    }

    fn pump_linked_events(
        &mut self,
        mut events: tokio::sync::mpsc::Receiver<EnvironmentEvent>,
        cx: &mut Context<'_, Self>,
    ) {
        cx.spawn(async move |this, cx| {
            while let Some(first) = events.recv().await {
                let mut batch = vec![first];
                while let Ok(more) = events.try_recv() {
                    batch.push(more);
                }
                let alive = this.update(cx, |app, cx| {
                    let shows = batch.iter().any(|event| app.event_shows(&event.event));
                    let changes: Vec<(String, ShellChange)> = batch
                        .into_iter()
                        .filter_map(|event| app.apply_linked_event(event, cx))
                        .collect();
                    let shells_changed = !changes.is_empty();
                    app.settle_linked_changes(changes, cx);
                    app.schedule_linked_shell_save(cx);
                    if shows || shells_changed {
                        app.sync_chat(cx);
                        cx.notify();
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    /// Applies one event of a linked environment's connection. Returns how its shell changed, if
    /// it did, with the environment.
    fn apply_linked_event(
        &mut self,
        event: EnvironmentEvent,
        cx: &mut Context<'_, Self>,
    ) -> Option<(String, ShellChange)> {
        let EnvironmentEvent {
            environment_id,
            event,
        } = event;
        // An event of a connection that was just dropped.
        if !self
            .linked
            .set
            .as_ref()
            .is_some_and(|set| set.contains(&environment_id))
        {
            return None;
        }
        match event {
            ClientEvent::Status(status) => {
                if !matches!(status, ConnectionStatus::Connected) {
                    self.linked_shell_synced(&environment_id, false);
                }
                if let ConnectionStatus::Failed(message) = &status
                    && is_auth_failure(message)
                {
                    // The stored token no longer works: the next fleet change pairs again.
                    self.orbit.sessions.remove_bearer(&environment_id);
                    self.orbit.persist_sessions();
                    if let Some(set) = self.linked.set.as_mut() {
                        set.disconnect(&environment_id);
                        self.stop_engine(&environment_id);
                    }
                }
                self.linked_status_changed(environment_id, status, cx);
                None
            }
            ClientEvent::BearerIssued(token) => {
                let url = self
                    .linked
                    .urls
                    .get(&environment_id)
                    .cloned()
                    .unwrap_or_default();
                let label = self
                    .linked
                    .shells
                    .label(&environment_id)
                    .unwrap_or(&environment_id)
                    .to_owned();
                self.orbit
                    .sessions
                    .record_linked_bearer(environment_id, url, label, token);
                self.orbit.persist_sessions();
                None
            }
            ClientEvent::Shell(item) => {
                let synchronized = matches!(
                    item,
                    conn_contract::OrchestrationV2ShellStreamItem::Synchronized(_)
                );
                let change = self.linked.shells.apply(&environment_id, item)?;
                if synchronized {
                    self.linked_shell_synced(&environment_id, true);
                    self.schedule_kept(cx);
                }
                if change.snapshot_required
                    && let Some(connection) = self.linked_connection(&environment_id)
                {
                    connection.subscribe_shell_with_idle_subagents();
                }
                if !change.threads_changed.is_empty() {
                    self.resubscribe_ended_threads();
                }
                let changed = change.projects_changed || !change.threads_changed.is_empty();
                if !changed {
                    return None;
                }
                self.linked.dirty.insert(environment_id.clone());
                Some((environment_id, change))
            }
            ClientEvent::Thread {
                thread_id,
                item,
                generation,
            } => {
                self.apply_thread_item(Some(&environment_id), &thread_id, generation, item);
                self.refresh_work_demand_if_dirty(cx);
                if self.task_agent_thread() == Some(thread_id.as_str()) {
                    self.sync_task_agent_chat(cx);
                }
                None
            }
            ClientEvent::ThreadStale {
                thread_id,
                generation,
            } => {
                self.thread_stale(Some(&environment_id), &thread_id, generation);
                None
            }
            ClientEvent::StreamEnded {
                tag,
                key,
                error,
                generation,
            } => {
                if tag == "orchestration.subscribeThread" {
                    if !self.is_current_thread_generation(Some(&environment_id), &key, generation) {
                        return None;
                    }
                    if error
                        .as_deref()
                        .is_some_and(conn_cache::is_thread_not_found_error)
                    {
                        self.forget_missing_thread(Some(&environment_id), &key, generation);
                        return None;
                    }
                    if self.keeps_stream(&key) {
                        // A refused stream stays down until the next connection: asking again at once
                        // loops against a server that refuses it.
                        if let Some(error) = error {
                            eprintln!("thread stream {key} ended: {error}");
                        } else {
                            self.ended_threads.insert(key);
                            self.resubscribe_ended_threads();
                        }
                    }
                }
                None
            }
            ClientEvent::ServerConfig(event) => {
                if let conn_contract::ServerConfigStreamEvent::Snapshot(snapshot) = &*event {
                    match machine_kind(&snapshot.config) {
                        Some(kind) => self.linked.machines.insert(environment_id.clone(), kind),
                        None => self.linked.machines.remove(&environment_id),
                    };
                }
                let config = self
                    .linked
                    .configs
                    .entry(environment_id.clone())
                    .or_default();
                let change = std::sync::Arc::make_mut(config).apply(*event);
                if change.config_changed {
                    match config.scratch_workspace_root() {
                        Some(root) => self
                            .linked
                            .scratch_roots
                            .insert(environment_id.clone(), root.to_owned()),
                        None => self.linked.scratch_roots.remove(&environment_id),
                    };
                    self.sync_environment_aliases();
                }
                // The composer and the right panel read the catalog of the open thread's
                // environment, so a change to that one reaches them now.
                if change.any()
                    && self.context_environment().as_deref() == Some(environment_id.as_str())
                {
                    self.push_server_config(cx);
                }
                cx.notify();
                None
            }
            ClientEvent::PanelRequest(request) => {
                if let Some(origin) = self.linked_connection(&environment_id) {
                    self.dispatch_agent_panel_request(
                        request,
                        super::PanelOrigin::Linked(environment_id),
                        super::PanelReply::Server(origin),
                        cx,
                    );
                }
                None
            }
            ClientEvent::Annotations { .. } => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use conn_state::ShellState;
    use conn_state::environments::{LinkedShellSnapshot, LinkedShells};

    use super::*;

    fn shell_with_a_thread() -> ShellState {
        let project: conn_state::ProjectShell = conn_contract::from_json(serde_json::json!({
            "id": "p-orbit", "title": "Orbit", "workspaceRoot": "/Users/mini/orbit",
            "defaultModelSelection": null, "scripts": [],
            "createdAt": "2026-11-20T09:00:00.000Z", "updatedAt": "2026-11-22T15:00:00.000Z"
        }))
        .expect("project decodes");
        let thread: conn_state::ThreadShell = conn_contract::from_json(serde_json::json!({
            "createdBy": "user", "creationSource": "web", "id": "t-mini", "projectId": "p-orbit",
            "title": "Map Stalled Orbit Threads and PRs", "providerInstanceId": "claudeAgent",
            "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
            "runtimeMode": "full-access", "interactionMode": "default", "branch": null,
            "worktreePath": null,
            "lineage": { "rootThreadId": "t-mini", "parentThreadId": null, "relationshipToParent": null },
            "forkedFrom": null, "activeProviderThreadId": null, "latestRunId": null,
            "activeRunId": null, "status": "idle", "pendingRuntimeRequest": null,
            "latestVisibleMessage": null, "latestUserMessageAt": null,
            "hasActionableProposedPlan": false, "itemCount": 0, "visibleItemCount": 0,
            "createdAt": "2026-11-13T09:00:00.000Z", "updatedAt": "2026-11-13T09:00:00.000Z",
            "archivedAt": null, "settledOverride": null, "settledAt": null, "deletedAt": null
        }))
        .expect("thread decodes");
        let mut shell = ShellState::from_parts(vec![project], vec![thread], Vec::new(), Some(9));
        shell.synchronized = true;
        shell
    }

    /// What the app does between launches: a synced shell is saved, and a fresh run lists it
    /// from the file before any connection exists.
    #[test]
    fn a_synced_shell_is_saved_and_lists_again_on_the_next_launch_without_a_connection() {
        let dir =
            std::env::temp_dir().join(format!("conn-gpui-linked-test-{}", std::process::id()));
        let store = LinkedStore::at(&dir);

        let mut running = LinkedShells::default();
        running.ensure("mini", "mini");
        running.restore("mini", shell_with_a_thread());
        let snapshot = running.snapshot("mini").expect("a shell to save");
        store
            .save_shell(
                &snapshot.environment_id,
                &snapshot.to_json().expect("serializes"),
            )
            .expect("saved");

        let mut next_launch = LinkedShells::default();
        for bytes in store.load_shells() {
            let read = LinkedShellSnapshot::from_json(&bytes).expect("a snapshot");
            next_launch.restore_snapshot(read);
        }
        let merged = next_launch.merged("nick", "nick", &ShellState::default());
        assert!(merged.shell.find_thread("t-mini").is_some());
        assert_eq!(
            merged.origins.thread_environment_label("t-mini"),
            Some("mini")
        );
        assert_eq!(merged.origins.environment_of_thread("t-mini"), "mini");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A linked shell is written at most every 30 seconds, an unsynced one waits, and the quit
    /// writes whatever is still dirty.
    #[gpui_kit::test]
    fn linked_shells_are_written_at_most_every_thirty_seconds_and_at_quit(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use crate::ui_tests::mount_app;

        let dir = tempfile::tempdir().expect("config directory");
        let store = LinkedStore::at(dir.path());
        let (_, app) = mount_app(cx);
        let quit = cx.update(|cx| {
            app.update(cx, |app, _cx| {
                app.linked.store = Some(store.clone());
                app.linked.shells.ensure("mini", "mini");
                app.linked.shells.restore("mini", shell_with_a_thread());
                let writes = |app: &mut ConnApp, flush: bool| {
                    app.linked.dirty.insert("mini".to_owned());
                    app.take_linked_shell_writes(flush).len()
                };
                assert_eq!(writes(app, false), 1, "the first change is written");
                assert_eq!(writes(app, false), 0, "a change seconds later waits");
                assert!(
                    app.linked.dirty.contains("mini"),
                    "and is kept for the timer"
                );
                app.linked.saved_at.insert(
                    "mini".to_owned(),
                    Instant::now() - super::SHELL_SAVE_INTERVAL - Duration::from_secs(1),
                );
                assert_eq!(writes(app, false), 1, "written once the interval passed");

                let mut unsynced = shell_with_a_thread();
                unsynced.synchronized = false;
                app.linked.shells.restore("mini", unsynced);
                app.linked.saved_at.clear();
                assert_eq!(
                    writes(app, false),
                    0,
                    "a shell that never synced is not saved"
                );

                app.linked.shells.restore("mini", shell_with_a_thread());
                app.linked
                    .saved_at
                    .insert("mini".to_owned(), Instant::now());
                app.linked.dirty.insert("mini".to_owned());
                app.linked_on_quit()
            })
        });
        use futures::FutureExt as _;
        assert!(
            quit.now_or_never().is_some(),
            "the quit write has no await point"
        );
        let saved = store.load_shells();
        assert_eq!(
            saved.len(),
            1,
            "the quit wrote the shell inside its interval"
        );
        assert!(
            LinkedShellSnapshot::from_json(&saved[0])
                .expect("a snapshot")
                .threads
                .iter()
                .any(|t| t.id == "t-mini")
        );
    }

    /// Two writes of one environment land in order: an older one that ran late cannot replace
    /// the newer snapshot.
    #[test]
    fn an_older_linked_snapshot_never_replaces_a_newer_one() {
        let dir = tempfile::tempdir().expect("config directory");
        let store = LinkedStore::at(dir.path());
        let snapshot = |label: &str, serial| {
            let mut running = LinkedShells::default();
            running.ensure("ordered", label);
            running.restore("ordered", shell_with_a_thread());
            ShellWrite {
                serial,
                snapshot: running.snapshot("ordered").expect("a shell"),
            }
        };
        write_linked_shells(&store, vec![snapshot("newer", 1_000_002)]);
        write_linked_shells(&store, vec![snapshot("older", 1_000_001)]);
        let saved = LinkedShellSnapshot::from_json(&store.load_shells()[0]).expect("a snapshot");
        assert_eq!(saved.label, "newer");
    }
}
