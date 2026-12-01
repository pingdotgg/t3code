//! Hosts the Browser panel's tabs for agents, as T3 Conn's desktop does (`hostDesktopTab`).
//!
//! Every browser tab of every thread this app holds is a desktop tab on its thread's server:
//! the host opens its record (`preview.open`), registers it (`preview.desktopRegister`), runs the
//! agent requests the server relays (`preview.desktopRequests`) on the tab's Chromium page, and
//! reports navigation (`preview.reportStatus`). A tab that closes releases its registration and
//! record. The relay logic lives in [`conn_client::preview`]; the page work in
//! [`conn_preview_driver`]; this file ties both to the app's tabs.
//!
//! A thread's open web-panel add-on (Orbit, Radar, ...) is a desktop tab too, under an id from
//! [`panel_tab_id`]. Its handle carries a [`PagePolicy`]: navigation stays on the panel's origin,
//! a panel whose bridge grants any capability runs no agent scripts, and no answer carries the
//! bridge credentials of the panel's address. One page serves every thread holding the panel,
//! so only the agent of the thread it shows may use it (see [`while_serving`]).
//!
//! A panel remounts when its bridge grant changes, so a request is checked against the policy
//! of the page it runs on once that page is ready, and reaches the page only while that policy
//! holds: each change to what a policy allows starts a generation, and a run sees only a page
//! that came under its own (see [`BrowserHandle::set_policy`]).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use conn_client::Connection;
use conn_client::preview::{
    DesktopTabExecutor, DesktopTabHost, HostOptions, HostedTabState, PreviewApi,
};
use conn_contract::{
    DesktopTabBinding, PreviewAutomationOperation, PreviewAutomationRequest,
    PreviewAutomationResponse, PreviewCloseInput, PreviewNavStatus, PreviewNavStatusLoadFailed,
    PreviewNavStatusLoading, PreviewNavStatusSuccess, PreviewOpenInput, PreviewOpenInputRuntime,
    PreviewReportStatusInput, PreviewSessionSnapshot, PreviewViewportSetting,
    PreviewViewportSettingFill, lit,
};
use conn_preview_driver::{
    Cdp, CdpFuture, DesktopTabRunner, DialogInfo, EventListener, FileChooserInfo, OperationError,
    PagePolicy, PageTarget, Subscription,
};
use conn_state::{BrowserTabId, PanelOwner};
use conn_web::{CdpHandle, PageControl};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;

/// How long a request waits for a tab's page to exist before it answers as unavailable.
const PAGE_WAIT: Duration = Duration::from_secs(15);
/// Time a request keeps back from its page wait, so the desktop answers before the server's
/// relay gives up on it (the server waits the request's `timeoutMs`, plus a second for an
/// agent's call). A short request keeps back a quarter of its time instead.
const PAGE_WAIT_RESERVE: Duration = Duration::from_secs(1);
/// How long closing a registration waits for the page to drop focus emulation.
const DISCONNECT_CDP_WAIT: Duration = Duration::from_secs(1);
/// The server's default request timeout when a request carries none.
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 15_000;
const PAGE_POLL: Duration = Duration::from_millis(50);
/// The answer to an agent whose thread the shared panel page is not showing.
const PANEL_ON_ANOTHER_THREAD: &str = "This panel is showing another thread right now. Ask the user to open your thread, then try again.";
/// The answer to a request whose page changed what agents may do on it while the request ran.
const PAGE_POLICY_CHANGED: &str = "This panel reloaded with a different bridge grant while the request ran, so the request stopped. Check the page with preview_status before you try again.";
/// How long the host waits before it retries opening a tab's record.
const OPEN_RETRY: Duration = Duration::from_secs(1);

/// Marks the ids of web-panel tabs. Browser tab ids count up from zero, so they never reach it.
const PANEL_TAB_BIT: BrowserTabId = 1 << 63;

/// The stable desktop-tab id of add-on `addon`'s panel in `owner`'s thread.
pub(crate) fn panel_tab_id(owner: &PanelOwner, addon: &str) -> BrowserTabId {
    // FNV-1a: stable across runs and builds, unlike `DefaultHasher`.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in [&owner.environment, &owner.thread, addon] {
        for byte in part.as_bytes().iter().chain([&0_u8]) {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    }
    hash | PANEL_TAB_BIT
}

/// Whether `id` names a web-panel tab rather than a Browser tab.
pub(crate) fn is_panel_tab(id: BrowserTabId) -> bool {
    id & PANEL_TAB_BIT != 0
}

/// What the host asks the UI thread to do: the page lives in a GPUI entity.
#[derive(Debug)]
pub(crate) enum UiRequest {
    /// Make tab `0`'s browser and its Chromium page, even while hidden.
    Materialize(BrowserTabId),
    /// Navigate tab `tab` to `url` (e.g. an adopted desktop tab opened by `panel_open(url)`).
    Navigate { tab: BrowserTabId, url: String },
    /// An agent operation acted on `tab`; refresh UI state (e.g. declarative URL bar/tab strip)
    /// and `PageFacts` from the live view.
    SyncTab {
        tab: BrowserTabId,
        navigated_url: Option<String>,
    },
    /// An agent changed `tab`'s `prefers-color-scheme` emulation.
    SetColorScheme { tab: BrowserTabId, scheme: String },
    /// An agent's `open` with `reuseExistingTab: false` on Browser tab `from`: a new Browser
    /// tab joins `from`'s thread, behind the active one. `reply` gets its id, `None` when
    /// `from` is gone.
    NewBrowserTab {
        from: BrowserTabId,
        reply: oneshot::Sender<Option<BrowserTabId>>,
    },
}

/// What the host reads from a tab's page.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PageFacts {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    /// `(code, description)` of the last main-frame load that failed.
    pub load_error: Option<(i64, String)>,
}

/// A tab's page as the host sees it: thread-safe facts and, while Chromium has a view for the
/// tab, the channel to drive it. The same handle serves the tab across browsers the panel closes
/// and makes again.
/// The page a tab's handle drives: its Chromium view's, or a scripted one in tests.
#[derive(Clone)]
enum Page {
    Cef(PageControl),
    #[cfg(test)]
    Scripted(Arc<dyn Cdp>),
}

impl Page {
    fn cdp(&self) -> Arc<dyn Cdp> {
        match self {
            Self::Cef(control) => Arc::new(CefCdp(control.cdp())),
            #[cfg(test)]
            Self::Scripted(cdp) => cdp.clone(),
        }
    }

    /// The Chromium view's controls: its dialogs and file pickers. A scripted page has none.
    fn control(&self) -> Option<&PageControl> {
        match self {
            Self::Cef(control) => Some(control),
            #[cfg(test)]
            Self::Scripted(_) => None,
        }
    }
}

/// A tab's page and what agents may do on it, under one lock so that a check sees both at once.
#[derive(Default)]
struct Mount {
    policy: PagePolicy,
    /// Counts the changes to what `policy` allows. A request is cleared under one generation and
    /// reaches the page only while it holds (see [`BrowserHandle::driven_page`]).
    generation: u64,
    page: Option<Page>,
    /// The generation `page` came under. A page from an earlier one, such as a panel host that
    /// still holds its page after its bridge grant changed, is not driven until it is replaced.
    page_generation: u64,
}

/// A tab's page with the policy it came under, as a request sees it when it runs.
struct Mounted {
    page: Page,
    policy: PagePolicy,
    generation: u64,
}

tokio::task_local! {
    /// The policy generation of the agent request that runs now.
    static RUN_GENERATION: u64;
}

/// Whether `a` and `b` allow agents the same things. The name only words the refusals.
fn same_limits(a: &PagePolicy, b: &PagePolicy) -> bool {
    a.scripts == b.scripts && a.origin == b.origin && a.private_params == b.private_params
}

#[derive(Default)]
pub(crate) struct BrowserHandle {
    facts: Mutex<PageFacts>,
    mount: Mutex<Mount>,
    dialog_listener: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    intercepting: AtomicBool,
    focus_emulated: AtomicBool,
    /// For a web-panel tab: which panel tab the shared page shows now. One page serves every
    /// thread holding the panel, so only that tab's agent may use it.
    panel_gate: Mutex<Option<PanelGate>>,
    /// The tab's record on its server once it has one: the id agents name it by.
    record: Mutex<Option<String>>,
}

/// Which web-panel tab the shared panel page shows now; see [`BrowserHandle::set_panel_gate`].
pub(crate) type PanelGate = watch::Receiver<Option<BrowserTabId>>;

impl std::fmt::Debug for BrowserHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BrowserHandle").finish_non_exhaustive()
    }
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl BrowserHandle {
    /// Records the page's facts. Returns `true` if they changed.
    pub(crate) fn set_facts(&self, facts: PageFacts) -> bool {
        let mut held = locked(&self.facts);
        if *held == facts {
            return false;
        }
        *held = facts;
        true
    }

    pub(crate) fn facts(&self) -> PageFacts {
        locked(&self.facts).clone()
    }

    /// The tab's address and title while it has no page, so a status read can answer.
    pub(crate) fn set_resting_facts(&self, url: &str, title: &str) {
        if self.page().is_none() {
            let mut facts = locked(&self.facts);
            if facts.url != url || facts.title != title {
                facts.url = url.to_owned();
                facts.title = title.to_owned();
            }
        }
    }

    /// The Chromium page came or went.
    pub(crate) fn set_control(&self, control: Option<PageControl>) {
        self.set_page(control.map(Page::Cef));
    }

    /// A scripted page came or went, as a Chromium page does in the app.
    #[cfg(test)]
    pub(crate) fn set_scripted_page(&self, cdp: Option<Arc<dyn Cdp>>) {
        self.set_page(cdp.map(Page::Scripted));
    }

    fn set_page(&self, page: Option<Page>) {
        self.focus_emulated.store(false, Ordering::Release);
        if let Some(control) = page.as_ref().and_then(Page::control) {
            let listener = self.dialog_listener.clone();
            control.on_dialog_change(move || {
                let callback = locked(&listener).clone();
                if let Some(callback) = callback {
                    callback();
                }
            });
            let intercept = self.intercepting.load(Ordering::Acquire);
            control.set_intercept_dialogs(intercept);
            control.set_intercept_file_dialogs(intercept);
        }
        let mut mount = locked(&self.mount);
        mount.page_generation = mount.generation;
        mount.page = page;
    }

    /// The tab's page, whatever policy it came under: for the host's own work on it.
    fn page(&self) -> Option<Page> {
        locked(&self.mount).page.clone()
    }

    /// The tab's page, when it came under the policy the tab has now.
    fn mounted(&self) -> Option<Mounted> {
        let mount = locked(&self.mount);
        let page = mount.page.clone()?;
        (mount.page_generation == mount.generation).then(|| Mounted {
            page,
            policy: mount.policy.clone(),
            generation: mount.generation,
        })
    }

    /// The page an agent request's steps reach. Inside a run, only a page that came under the
    /// generation the request was cleared under: after a change, the run finds no page.
    fn driven_page(&self) -> Option<Page> {
        match RUN_GENERATION.try_with(|generation| *generation) {
            Ok(generation) => self
                .mounted()
                .filter(|mounted| mounted.generation == generation)
                .map(|mounted| mounted.page),
            Err(_) => self.page(),
        }
    }

    /// The Chromium view's controls, while the tab has one.
    fn control(&self) -> Option<PageControl> {
        self.page()?.control().cloned()
    }

    /// What agents may do on the page. A change to what it allows starts a new generation:
    /// requests cleared before it no longer reach the page, and the page held now is not driven
    /// until a page comes under the new policy.
    pub(crate) fn set_policy(&self, policy: PagePolicy) {
        let mut mount = locked(&self.mount);
        if !same_limits(&mount.policy, &policy) {
            mount.generation += 1;
        }
        mount.policy = policy;
    }

    /// The policy and its generation.
    fn policy(&self) -> (PagePolicy, u64) {
        let mount = locked(&self.mount);
        (mount.policy.clone(), mount.generation)
    }

    /// For a web-panel tab, the page's record of whose thread it shows. `None` until the panel
    /// mounts.
    pub(crate) fn set_panel_gate(&self, gate: Option<PanelGate>) {
        *locked(&self.panel_gate) = gate;
    }

    fn panel_gate(&self) -> Option<PanelGate> {
        locked(&self.panel_gate).clone()
    }

    fn set_record(&self, record: &str) {
        *locked(&self.record) = Some(record.to_owned());
    }

    fn record(&self) -> Option<String> {
        locked(&self.record).clone()
    }
}

/// Whether `gate` says the shared panel page shows `tab`'s thread.
fn serves(gate: &PanelGate, tab: BrowserTabId) -> bool {
    *gate.borrow() == Some(tab)
}

/// Runs `operation` only while the shared panel page shows `tab`'s thread. `None` when it shows
/// another thread before the run, or comes to during it: the run is dropped, and nothing it
/// read is answered.
async fn while_serving<T>(
    gate: Option<PanelGate>,
    tab: BrowserTabId,
    operation: impl Future<Output = T>,
) -> Option<T> {
    let gate = gate?;
    if !serves(&gate, tab) {
        return None;
    }
    let mut watching = gate.clone();
    tokio::select! {
        biased;
        // A closed gate (the panel went away) ends the wait as a change does.
        _ = watching.wait_for(|serving| *serving != Some(tab)) => None,
        value = operation => serves(&gate, tab).then_some(value),
    }
}

/// Adapts the page's CEF CDP handle to the driver's [`Cdp`].
struct CefCdp(CdpHandle);

impl Cdp for CefCdp {
    fn send(&self, method: &str, params: Value) -> CdpFuture {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.0.send(
            method,
            params,
            Box::new(move |result| {
                let _ = tx.send(result);
            }),
        );
        Box::pin(async move {
            rx.await
                .unwrap_or_else(|_| Err("The browser page closed.".to_owned()))
        })
    }

    fn on_event(&self, listener: EventListener) -> Subscription {
        let handle = self.0.clone();
        let id =
            handle.add_event_listener(Arc::new(move |method, params| listener(method, params)));
        Subscription::new(move || handle.remove_event_listener(id))
    }
}

impl PageTarget for BrowserHandle {
    fn cdp(&self) -> Option<Arc<dyn Cdp>> {
        self.driven_page().map(|page| page.cdp())
    }

    fn url(&self) -> String {
        locked(&self.facts).url.clone()
    }

    fn title(&self) -> String {
        locked(&self.facts).title.clone()
    }

    fn pending_dialog(&self) -> Option<DialogInfo> {
        self.driven_page()?
            .control()?
            .pending_js_dialog()
            .map(|d| DialogInfo {
                dialog_type: d.dialog_type,
                message: d.message,
                default_value: d.default_value,
            })
    }

    fn handle_dialog(&self, accept: bool, prompt_text: Option<&str>) -> bool {
        self.driven_page()
            .as_ref()
            .and_then(Page::control)
            .is_some_and(|control| control.handle_js_dialog(accept, prompt_text))
    }

    fn pending_file_chooser(&self) -> Option<FileChooserInfo> {
        self.driven_page()?
            .control()?
            .pending_file_chooser()
            .map(|c| FileChooserInfo {
                multiple: c.multiple,
                accept: c.accept,
            })
    }

    fn resolve_file_chooser(&self, paths: &[String]) -> bool {
        self.driven_page()
            .as_ref()
            .and_then(Page::control)
            .is_some_and(|control| control.resolve_file_chooser(paths))
    }

    fn set_intercepting(&self, intercept: bool) {
        self.intercepting.store(intercept, Ordering::Release);
        if let Some(control) = self.control() {
            control.set_intercept_dialogs(intercept);
            control.set_intercept_file_dialogs(intercept);
        }
    }

    fn on_dialog_change(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        // The page's own callback forwards to this slot, whether the page exists yet or not.
        *locked(&self.dialog_listener) = Some(callback);
    }
}

/// The handles of every tab the app knows, shared by the host and the Browser panel.
#[derive(Debug, Default)]
pub(crate) struct Handles(Mutex<HashMap<BrowserTabId, Arc<BrowserHandle>>>);

impl Handles {
    pub(crate) fn get_or_create(&self, id: BrowserTabId) -> Arc<BrowserHandle> {
        locked(&self.0).entry(id).or_default().clone()
    }

    fn get(&self, id: BrowserTabId) -> Option<Arc<BrowserHandle>> {
        locked(&self.0).get(&id).cloned()
    }

    fn remove(&self, id: BrowserTabId) {
        locked(&self.0).remove(&id);
    }
}

/// A browser tab, or web panel, the app holds.
#[derive(Clone, Debug)]
pub(crate) struct DesiredTab {
    pub owner: PanelOwner,
    pub id: BrowserTabId,
    /// The address the tab shows or will load, and its title, while it has no page.
    pub url: String,
    pub title: String,
    /// What agents may do on the page; a Browser tab's is the default.
    pub policy: PagePolicy,
}

/// An environment's connection, as the host needs it.
#[derive(Clone)]
pub(crate) struct EnvConnection {
    pub environment: String,
    pub api: Arc<dyn PreviewApi>,
    /// The connection behind `api`, to tell a new connection from the same one. `None` in tests,
    /// which keep one `api` per link.
    pub connection: Option<Connection>,
    pub connected: bool,
}

impl EnvConnection {
    /// An environment reached through `connection`.
    pub(crate) fn of(environment: String, connection: &Connection, connected: bool) -> Self {
        Self {
            environment,
            api: Arc::new(connection.clone()),
            connection: Some(connection.clone()),
            connected,
        }
    }
}

struct EnvLink {
    api: Arc<dyn PreviewApi>,
    connection: Option<Connection>,
    connected: watch::Sender<bool>,
}

impl EnvLink {
    fn same(&self, other: &EnvConnection) -> bool {
        match (&self.connection, &other.connection) {
            (Some(a), Some(b)) => a.same_connection(b),
            // Tests keep one `api` per link. Compare the data pointers: two `Arc<dyn>` of one value
            // can carry different vtable pointers.
            (None, None) => std::ptr::addr_eq(Arc::as_ptr(&self.api), Arc::as_ptr(&other.api)),
            _ => false,
        }
    }
}

/// The tab's snapshot as this app holds it (T3's `readThreadPreviewState(...).sessions[tabId]`).
struct TabState {
    snapshot: Mutex<Option<PreviewSessionSnapshot>>,
    device: String,
    panel: bool,
}

impl HostedTabState for TabState {
    fn snapshot(&self) -> Option<PreviewSessionSnapshot> {
        locked(&self.snapshot).clone()
    }
    fn apply_snapshot(&self, snapshot: PreviewSessionSnapshot) {
        *locked(&self.snapshot) = Some(snapshot);
    }
    fn device_name(&self) -> String {
        self.device.clone()
    }
    fn is_panel(&self) -> bool {
        self.panel
    }
}

struct HostedTab {
    owner: PanelOwner,
    environment: String,
    state: Arc<TabState>,
    api: Arc<dyn PreviewApi>,
    task: JoinHandle<()>,
    /// Reports go out one at a time, in order: the server keeps the last it hears.
    reports: mpsc::UnboundedSender<PreviewReportStatusInput>,
    report_task: JoinHandle<()>,
    last_reported: Option<(&'static str, String, String)>,
}

/// Hosts the app's browser tabs for agents.
pub(crate) struct PreviewHost {
    runtime: tokio::runtime::Handle,
    device: String,
    handles: Arc<Handles>,
    ui: mpsc::UnboundedSender<UiRequest>,
    envs: HashMap<String, EnvLink>,
    tabs: HashMap<BrowserTabId, HostedTab>,
    /// States of tabs restarting on a new connection: their records stay open.
    kept: HashMap<BrowserTabId, Arc<TabState>>,
    /// Server tabs this app hosts, so no two tabs adopt the same orphaned record.
    claimed: Arc<Mutex<HashSet<String>>>,
}

impl std::fmt::Debug for PreviewHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreviewHost")
            .field("tabs", &self.tabs.len())
            .finish_non_exhaustive()
    }
}

impl PreviewHost {
    /// A host that runs on `runtime`; `ui` carries what only the UI thread can do.
    pub(crate) fn new(
        runtime: tokio::runtime::Handle,
        device: String,
        ui: mpsc::UnboundedSender<UiRequest>,
    ) -> Self {
        Self {
            runtime,
            device,
            handles: Arc::new(Handles::default()),
            ui,
            envs: HashMap::new(),
            tabs: HashMap::new(),
            kept: HashMap::new(),
            claimed: Arc::default(),
        }
    }

    pub(crate) fn handles(&self) -> Arc<Handles> {
        self.handles.clone()
    }

    pub(crate) fn set_device_name(&mut self, device: String) {
        self.device = device;
    }

    /// Brings the hosted tabs and environment links in line with what the app holds.
    pub(crate) fn sync(&mut self, envs: Vec<EnvConnection>, tabs: Vec<DesiredTab>) {
        let mut renewed = HashSet::new();
        for env in &envs {
            match self.envs.get(&env.environment) {
                Some(link) if link.same(env) => {
                    // Only a change wakes the tabs: `send_replace` would make each of them
                    // register again on every sync.
                    link.connected.send_if_modified(|connected| {
                        let changed = *connected != env.connected;
                        *connected = env.connected;
                        changed
                    });
                }
                _ => {
                    let (connected, _) = watch::channel(env.connected);
                    self.envs.insert(
                        env.environment.clone(),
                        EnvLink {
                            api: env.api.clone(),
                            connection: env.connection.clone(),
                            connected,
                        },
                    );
                    renewed.insert(env.environment.clone());
                }
            }
        }
        self.envs
            .retain(|name, _| envs.iter().any(|env| &env.environment == name));

        let wanted: HashMap<BrowserTabId, &DesiredTab> = tabs
            .iter()
            .filter(|tab| self.envs.contains_key(&tab.owner.environment))
            .map(|tab| (tab.id, tab))
            .collect();
        let stale: Vec<(BrowserTabId, bool)> = self
            .tabs
            .iter()
            .filter_map(|(id, hosted)| {
                let tab = wanted.get(id);
                let gone = tab.is_none_or(|tab| tab.owner != hosted.owner);
                // A renewed connection keeps the tab's record: the tab restarts on the new link.
                let renew = renewed.contains(&hosted.environment);
                // A tab whose environment left the list is dropped without a word: nothing says
                // its server would hear it.
                let closes = gone && self.envs.contains_key(&hosted.environment);
                (gone || renew).then_some((*id, closes))
            })
            .collect();
        for (id, close_record) in stale {
            self.stop(id, close_record);
        }
        for (id, tab) in &wanted {
            let handle = self.handles.get_or_create(*id);
            handle.set_resting_facts(&tab.url, &tab.title);
            handle.set_policy(tab.policy.clone());
            if !self.tabs.contains_key(id) {
                self.start(tab);
            }
        }
        // Handles of tabs that are gone no longer matter.
        let live: HashSet<BrowserTabId> = tabs.iter().map(|tab| tab.id).collect();
        locked(&self.handles.0).retain(|id, _| live.contains(id));
    }

    fn start(&mut self, tab: &DesiredTab) {
        let Some(link) = self.envs.get(&tab.owner.environment) else {
            return;
        };
        let api = link.api.clone();
        let connected = link.connected.subscribe();
        let state = self.kept.remove(&tab.id).unwrap_or_else(|| {
            Arc::new(TabState {
                snapshot: Mutex::new(None),
                device: self.device.clone(),
                panel: is_panel_tab(tab.id),
            })
        });
        let executor = Arc::new(HostExecutor {
            tab: tab.id,
            handles: self.handles.clone(),
            ui: self.ui.clone(),
            runner: Mutex::new(None),
            state: state.clone(),
            device: self.device.clone(),
        });
        let target = conn_client::preview::HostedTarget {
            environment_id: tab.owner.environment.clone(),
            thread_id: tab.owner.thread.clone(),
            tab_id: String::new(),
        };
        let task = self.runtime.spawn(drive_tab(
            api.clone(),
            executor,
            state.clone(),
            target,
            connected,
            self.claimed.clone(),
        ));
        let (reports, mut queued) = mpsc::unbounded_channel::<PreviewReportStatusInput>();
        let report_api = api.clone();
        let report_task = self.runtime.spawn(async move {
            while let Some(input) = queued.recv().await {
                let _ = report_api.report_status(input).await;
            }
        });
        self.tabs.insert(
            tab.id,
            HostedTab {
                owner: tab.owner.clone(),
                environment: tab.owner.environment.clone(),
                state,
                api,
                task,
                reports,
                report_task,
                last_reported: None,
            },
        );
    }

    /// Stops hosting tab `id`: its registration ends, and its record closes when the tab itself
    /// is gone.
    fn stop(&mut self, id: BrowserTabId, close_record: bool) {
        let Some(hosted) = self.tabs.remove(&id) else {
            return;
        };
        hosted.task.abort();
        hosted.report_task.abort();
        if !close_record {
            self.kept.insert(id, hosted.state.clone());
        }
        if close_record {
            self.handles.remove(id);
            let snapshot = locked(&hosted.state.snapshot).clone();
            if let Some(snapshot) = snapshot {
                locked(&self.claimed).remove(&snapshot.tab_id);
                let api = hosted.api.clone();
                self.runtime.spawn(async move {
                    let _ = api
                        .close(PreviewCloseInput {
                            thread_id: snapshot.thread_id,
                            tab_id: Some(snapshot.tab_id),
                        })
                        .await;
                });
            }
        }
    }

    /// Reports each tab's navigation to its server (`preview.reportStatus`) when it changed.
    pub(crate) fn report_status(&mut self) {
        for (id, hosted) in &mut self.tabs {
            let Some(snapshot) = locked(&hosted.state.snapshot).clone() else {
                continue;
            };
            let Some(handle) = self.handles.get(*id) else {
                continue;
            };
            let facts = handle.facts();
            let Some((kind, status)) = nav_status(&facts) else {
                continue;
            };
            let key = (kind, facts.url.clone(), facts.title.clone());
            if kind != "LoadFailed" && hosted.last_reported.as_ref() == Some(&key) {
                continue;
            }
            hosted.last_reported = Some(key);
            if let Some(mirror) = locked(&hosted.state.snapshot).as_mut() {
                mirror.nav_status = status.clone();
                mirror.can_go_back = facts.can_go_back;
                mirror.can_go_forward = facts.can_go_forward;
            }
            let input = PreviewReportStatusInput {
                thread_id: snapshot.thread_id,
                tab_id: snapshot.tab_id,
                nav_status: status,
                can_go_back: facts.can_go_back,
                can_go_forward: facts.can_go_forward,
            };
            let _ = hosted.reports.send(input);
        }
    }

    /// Closes every hosted tab's record, for the app's quit. Waits a moment for the server.
    pub(crate) fn close_all(&mut self) {
        let mut closes = Vec::new();
        for (_, hosted) in self.tabs.drain() {
            hosted.task.abort();
            hosted.report_task.abort();
            if let Some(snapshot) = locked(&hosted.state.snapshot).clone() {
                let api = hosted.api.clone();
                closes.push(async move {
                    let _ = api
                        .close(PreviewCloseInput {
                            thread_id: snapshot.thread_id,
                            tab_id: Some(snapshot.tab_id),
                        })
                        .await;
                });
            }
        }
        if closes.is_empty() {
            return;
        }
        let wait = futures::future::join_all(closes);
        let runtime = self.runtime.clone();
        let _ = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    runtime.block_on(async {
                        tokio::time::timeout(Duration::from_millis(750), wait).await
                    })
                })
                .join()
        });
    }

    /// The browser tab whose record on `environment`'s server is `record`, for an agent's
    /// `panel_open` that names a desktop tab.
    pub(crate) fn browser_tab_of(&self, environment: &str, record: &str) -> Option<BrowserTabId> {
        self.tabs.iter().find_map(|(id, hosted)| {
            (!is_panel_tab(*id)
                && hosted.environment == environment
                && locked(&hosted.state.snapshot)
                    .as_ref()
                    .is_some_and(|s| s.tab_id == record))
            .then_some(*id)
        })
    }

    /// The hosted tabs, each with its server tab id once it has a record.
    #[cfg(test)]
    pub(crate) fn hosted_for_test(&self) -> Vec<(BrowserTabId, Option<String>)> {
        let mut out: Vec<_> = self
            .tabs
            .iter()
            .map(|(id, hosted)| {
                let record = locked(&hosted.state.snapshot)
                    .as_ref()
                    .map(|s| s.tab_id.clone());
                (*id, record)
            })
            .collect();
        out.sort_by_key(|(id, _)| *id);
        out
    }
}

impl Drop for PreviewHost {
    fn drop(&mut self) {
        for hosted in self.tabs.values() {
            hosted.task.abort();
            hosted.report_task.abort();
        }
    }
}

/// T3's `buildReportInput` navigation status; `None` for a blank tab, which is not reported.
fn nav_status(facts: &PageFacts) -> Option<(&'static str, PreviewNavStatus)> {
    let blank = facts.url.is_empty() || facts.url == "about:blank";
    if let Some((code, description)) = &facts.load_error
        && !blank
    {
        return Some((
            "LoadFailed",
            PreviewNavStatus::LoadFailed(PreviewNavStatusLoadFailed {
                tag: lit::LoadFailed,
                url: facts.url.clone(),
                title: facts.title.clone(),
                code: *code,
                description: description.clone(),
                download: None,
            }),
        ));
    }
    if blank {
        return None;
    }
    Some(if facts.loading {
        (
            "Loading",
            PreviewNavStatus::Loading(PreviewNavStatusLoading {
                tag: lit::Loading,
                url: facts.url.clone(),
                title: facts.title.clone(),
            }),
        )
    } else {
        (
            "Success",
            PreviewNavStatus::Success(PreviewNavStatusSuccess {
                tag: lit::Success,
                url: facts.url.clone(),
                title: facts.title.clone(),
            }),
        )
    })
}

/// Opens the tab's record once (`preview.open`), then hosts the tab until the task is aborted.
async fn drive_tab(
    api: Arc<dyn PreviewApi>,
    executor: Arc<HostExecutor>,
    state: Arc<TabState>,
    mut target: conn_client::preview::HostedTarget,
    mut connected: watch::Receiver<bool>,
    claimed: Arc<Mutex<HashSet<String>>>,
) {
    loop {
        if let Some(snapshot) = locked(&state.snapshot).clone() {
            target.tab_id = snapshot.tab_id;
            break;
        }
        if !*connected.borrow() {
            if connected.changed().await.is_err() {
                return;
            }
            continue;
        }
        // A record a previous run of this app left, with no host, becomes this tab's: it is
        // how T3 adopts orphaned tabs, and it keeps the server from filling with dead records.
        if let Ok(listed) = api.list(target.thread_id.clone()).await {
            let orphan = {
                let mut held = locked(&claimed);
                listed
                    .sessions
                    .into_iter()
                    .find(|s| {
                        s.runtime != Some(PreviewOpenInputRuntime::Server)
                            && s.host.is_none()
                            && !held.contains(&s.tab_id)
                    })
                    .inspect(|s| {
                        held.insert(s.tab_id.clone());
                    })
            };
            if let Some(orphan) = orphan {
                if let PreviewNavStatus::Loading(ref loading) = orphan.nav_status
                    && !loading.url.is_empty()
                    && loading.url != "about:blank"
                {
                    let handle = executor.handles.get_or_create(executor.tab);
                    let current = handle.facts().url;
                    if current.is_empty() || current == "about:blank" {
                        let _ = executor.ui.send(UiRequest::Navigate {
                            tab: executor.tab,
                            url: loading.url.clone(),
                        });
                    }
                }
                *locked(&state.snapshot) = Some(orphan);
                continue;
            }
        }
        let opened = api
            .open(PreviewOpenInput {
                thread_id: target.thread_id.clone(),
                url: None,
                viewport: Some(PreviewViewportSetting::Fill(PreviewViewportSettingFill {
                    tag: lit::Fill,
                })),
                profile_id: None,
                runtime: None,
                color_scheme: None,
                zoom_factor: None,
                reveal: None,
            })
            .await;
        match opened {
            // A blank tab starts Idle, as T3's empty tab does.
            Ok(snapshot) => {
                locked(&claimed).insert(snapshot.tab_id.clone());
                *locked(&state.snapshot) = Some(snapshot);
            }
            Err(_) => tokio::time::sleep(OPEN_RETRY).await,
        }
    }
    if let Some(handle) = executor.handles.get(executor.tab) {
        handle.set_record(&target.tab_id);
    }
    let host = DesktopTabHost::start(
        &tokio::runtime::Handle::current(),
        api,
        executor,
        state,
        target,
        connected,
        HostOptions::default(),
    );
    // The host runs until this task is dropped.
    let _host = host;
    std::future::pending::<()>().await;
}

/// Runs agent requests for one tab on its page.
struct HostExecutor {
    tab: BrowserTabId,
    handles: Arc<Handles>,
    ui: mpsc::UnboundedSender<UiRequest>,
    runner: Mutex<Option<Arc<DesktopTabRunner>>>,
    state: Arc<TabState>,
    device: String,
}

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

impl HostExecutor {
    /// The tab's page with the policy it came under, made if the panel has none yet. A page
    /// that came under an earlier policy does not count: the wait goes on for its replacement.
    /// `wait` bounds how long it waits for a page the panel has to make.
    async fn page(
        handles: Arc<Handles>,
        ui: mpsc::UnboundedSender<UiRequest>,
        tab: BrowserTabId,
        wait: Duration,
    ) -> Result<(Arc<BrowserHandle>, Mounted), String> {
        let handle = handles.get_or_create(tab);
        if let Some(mounted) = handle.mounted() {
            return Ok((handle, mounted));
        }
        let _ = ui.send(UiRequest::Materialize(tab));
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            if let Some(mounted) = handle.mounted() {
                return Ok((handle, mounted));
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("The tab has no page.".to_owned());
            }
            tokio::time::sleep(PAGE_POLL).await;
        }
    }

    /// `status` for a tab that has no page: T3's shape, from what the tab holds.
    fn resting_status(&self, handle: &BrowserHandle) -> Value {
        let facts = handle.facts();
        let tab_id = locked(&self.state.snapshot)
            .as_ref()
            .map(|s| s.tab_id.clone())
            .unwrap_or_default();
        let setting = locked(&self.state.snapshot)
            .as_ref()
            .and_then(|s| s.viewport.as_ref())
            .and_then(|v| serde_json::to_value(v).ok())
            .unwrap_or_else(|| json!({"_tag": "fill"}));
        json!({
            "available": true,
            "visible": false,
            "tabId": tab_id,
            "url": facts.url,
            "title": facts.title,
            "loading": false,
            "viewportSetting": setting,
            "viewport": Value::Null,
            "dialog": Value::Null,
            "fileChooser": Value::Null,
            "control": {"owner": "unclaimed", "ownedByCaller": true, "generation": 0},
            "tabs": [{
                "tabId": tab_id,
                "url": facts.url,
                "host": self.device,
                "runtime": "desktop",
                "owner": "unclaimed",
            }],
        })
    }
}

impl DesktopTabExecutor for HostExecutor {
    fn disconnect(&self) -> BoxFuture<()> {
        let runner = locked(&self.runner).take();
        let handle = self.handles.get(self.tab);
        Box::pin(async move {
            if let Some(runner) = runner {
                runner.close();
            }
            if let Some(handle) = handle
                && let Some(page) = handle.page()
                && handle.focus_emulated.swap(false, Ordering::AcqRel)
            {
                // A hung page must not hold up the registration's release.
                let _ = tokio::time::timeout(
                    DISCONNECT_CDP_WAIT,
                    page.cdp().send(
                        "Emulation.setFocusEmulationEnabled",
                        json!({"enabled": false}),
                    ),
                )
                .await;
            }
        })
    }

    fn connect(
        &self,
        binding: DesktopTabBinding,
        connection_id: String,
    ) -> BoxFuture<Result<(), String>> {
        let handle = self.handles.get_or_create(self.tab);
        let runner = DesktopTabRunner::new(handle, binding, connection_id);
        *locked(&self.runner) = Some(runner);
        Box::pin(std::future::ready(Ok(())))
    }

    fn execute(
        &self,
        connection_id: String,
        request: PreviewAutomationRequest,
    ) -> BoxFuture<Result<PreviewAutomationResponse, String>> {
        let runner = locked(&self.runner)
            .clone()
            .filter(|runner| runner.connection_id() == connection_id);
        let handles = self.handles.clone();
        let ui = self.ui.clone();
        let tab = self.tab;
        let handle = self.handles.get_or_create(tab);
        let resting = (request.operation == PreviewAutomationOperation::Status
            && handle.mounted().is_none())
        .then(|| self.resting_status(&handle));
        // A first check, before a page is made for the request. The page may come under another
        // policy; `answer` checks again against the one it runs on.
        let (policy, _) = handle.policy();
        let refusal = policy.refusal(&request).or_else(|| {
            // A panel showing another thread refuses at once, before anything else is read.
            let gate = handle.panel_gate();
            (is_panel_tab(tab) && gate.is_some_and(|gate| !serves(&gate, tab)))
                .then(|| OperationError::execution(PANEL_ON_ANOTHER_THREAD))
        });
        Box::pin(async move {
            let runner = runner.ok_or_else(|| "The tab is not registered.".to_owned())?;
            let mut response = Self::answer(
                runner,
                request,
                refusal,
                resting,
                connection_id,
                handles,
                ui,
                tab,
            )
            .await?;
            // Every answer leaves through here, so a panel's bridge credentials never do: those
            // of the policy the request came in under, and of the one the page has now.
            policy.scrub(&mut response);
            handle.policy().0.scrub(&mut response);
            Ok(response)
        })
    }
}

impl HostExecutor {
    /// Answers one agent request on the tab's page; see [`DesktopTabExecutor::execute`].
    #[expect(
        clippy::too_many_arguments,
        reason = "the request's parts, moved off the executor"
    )]
    async fn answer(
        runner: Arc<DesktopTabRunner>,
        mut request: PreviewAutomationRequest,
        refusal: Option<OperationError>,
        resting: Option<Value>,
        connection_id: String,
        handles: Arc<Handles>,
        ui: mpsc::UnboundedSender<UiRequest>,
        tab: BrowserTabId,
    ) -> Result<PreviewAutomationResponse, String> {
        // Every agent request passes here first, before the page is made for it.
        if let Some(error) = refusal {
            return Ok(runner.refuse(&request, error));
        }
        if let Some(status) = resting {
            return Ok(PreviewAutomationResponse {
                client_id: "desktop".to_owned(),
                connection_id,
                request_id: request.request_id,
                ok: true,
                result: Some(Some(status)),
                error: None,
            });
        }
        // The page wait and the run share the request's time: the server stops waiting
        // after `timeoutMs` (plus its grace), so a slow page must not push the answer past it.
        let timeout = Duration::from_millis(
            u64::try_from(request.timeout_ms)
                .ok()
                .filter(|ms| *ms > 0)
                .unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS),
        );
        let started = tokio::time::Instant::now();
        if request.operation == PreviewAutomationOperation::Open
            && request
                .input
                .get("reuseExistingTab")
                .and_then(Value::as_bool)
                == Some(false)
            && !is_panel_tab(tab)
        {
            return Ok(Self::open_new_tab(
                &runner,
                &request,
                connection_id,
                &handles,
                &ui,
                tab,
                timeout,
            )
            .await);
        }
        let reserve = PAGE_WAIT_RESERVE.min(timeout / 4);
        let wait = PAGE_WAIT.min(timeout.saturating_sub(reserve));
        let (handle, mounted) = Self::page(handles, ui.clone(), tab, wait).await?;
        // The panel may have remounted with another bridge grant during the wait. The request
        // is checked again against the policy of the page it runs on, and runs only while that
        // policy holds (`RUN_GENERATION`).
        if let Some(error) = mounted.policy.refusal(&request) {
            let mut refused = runner.refuse(&request, error);
            mounted.policy.scrub(&mut refused);
            return Ok(refused);
        }
        let Mounted {
            page,
            policy,
            generation,
        } = mounted;
        // Keeps the page focused for the agent while the app's window is not. A busy page
        // gets only what is left of the request's time for it.
        if !handle.focus_emulated.swap(true, Ordering::AcqRel) {
            let left = timeout
                .saturating_sub(started.elapsed())
                .saturating_sub(reserve);
            let _ = tokio::time::timeout(
                left,
                page.cdp().send(
                    "Emulation.setFocusEmulationEnabled",
                    json!({"enabled": true}),
                ),
            )
            .await;
        }
        let left = timeout.saturating_sub(started.elapsed());
        // At least 1 ms: the runner reads 0 as "use the default".
        request.timeout_ms = i64::try_from(left.as_millis()).unwrap_or(i64::MAX).max(1);
        let op = request.operation;
        let requested_url = match op {
            PreviewAutomationOperation::Navigate | PreviewAutomationOperation::Open => {
                request_navigation_url(&request.input)
            }
            _ => None,
        };
        let requested_scheme = (op == PreviewAutomationOperation::SetColorScheme)
            .then(|| {
                request
                    .input
                    .get("colorScheme")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .flatten();
        let type_submitted = op == PreviewAutomationOperation::Type
            && request.input.get("submit").and_then(Value::as_bool) == Some(true);
        let changed = runner.refuse(&request, OperationError::execution(PAGE_POLICY_CHANGED));
        let elsewhere = runner.refuse(&request, OperationError::execution(PANEL_ON_ANOTHER_THREAD));
        let run = RUN_GENERATION.scope(generation, runner.respond(request));
        let response = if is_panel_tab(tab) {
            // The shared panel page must show this tab's thread for the whole run.
            while_serving(handle.panel_gate(), tab, run)
                .await
                .unwrap_or(elsewhere)
        } else {
            run.await
        };
        // A run that outlived its policy found no page after the change: say why.
        let mut response = if handle.policy().1 == generation {
            response
        } else {
            changed
        };
        policy.scrub(&mut response);
        if response.ok {
            if op == PreviewAutomationOperation::SetColorScheme {
                if let Some(scheme) = requested_scheme {
                    let _ = ui.send(UiRequest::SetColorScheme { tab, scheme });
                }
            } else if type_submitted
                || matches!(
                    op,
                    PreviewAutomationOperation::Navigate
                        | PreviewAutomationOperation::Open
                        | PreviewAutomationOperation::Click
                        | PreviewAutomationOperation::Press
                        | PreviewAutomationOperation::Resize
                )
            {
                let navigated_url = response
                    .result
                    .as_ref()
                    .and_then(|opt| opt.as_ref())
                    .and_then(|val| val.get("url").and_then(Value::as_str))
                    .filter(|u| !u.is_empty() && *u != "about:blank")
                    .map(str::to_owned)
                    .or(requested_url);
                let _ = ui.send(UiRequest::SyncTab { tab, navigated_url });
            }
        }
        Ok(response)
    }
}

impl HostExecutor {
    /// T3's `open` with `reuseExistingTab: false`: a new Browser tab in this tab's thread. It
    /// answers with the new tab's record once it has one; the server waits for it to register,
    /// then loads the agent's address there.
    async fn open_new_tab(
        runner: &DesktopTabRunner,
        request: &PreviewAutomationRequest,
        connection_id: String,
        handles: &Handles,
        ui: &mpsc::UnboundedSender<UiRequest>,
        from: BrowserTabId,
        timeout: Duration,
    ) -> PreviewAutomationResponse {
        let deadline = tokio::time::Instant::now() + timeout;
        let (reply, made) = oneshot::channel();
        let _ = ui.send(UiRequest::NewBrowserTab { from, reply });
        let made = tokio::time::timeout_at(deadline, made).await;
        let Ok(Ok(Some(id))) = made else {
            return runner.refuse(
                request,
                OperationError::execution("Conn could not open a new Browser tab for this thread."),
            );
        };
        loop {
            if let Some(record) = handles.get(id).and_then(|handle| handle.record()) {
                return PreviewAutomationResponse {
                    client_id: "desktop".to_owned(),
                    connection_id,
                    request_id: request.request_id.clone(),
                    ok: true,
                    result: Some(Some(json!({ "tabId": record }))),
                    error: None,
                };
            }
            if tokio::time::Instant::now() >= deadline {
                return runner.refuse(
                    request,
                    OperationError::execution("The new Browser tab did not open in time."),
                );
            }
            tokio::time::sleep(PAGE_POLL).await;
        }
    }
}

/// The address an agent `navigate` or `open` request targeted.
fn request_navigation_url(input: &Value) -> Option<String> {
    input
        .get("url")
        .and_then(Value::as_str)
        .or_else(|| {
            let target = input.get("target")?;
            (target.get("kind").and_then(Value::as_str) == Some("url"))
                .then(|| target.get("url").and_then(Value::as_str))
                .flatten()
        })
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
pub(crate) mod tests;
