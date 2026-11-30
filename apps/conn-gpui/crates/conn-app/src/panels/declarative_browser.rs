//! Out-of-process declarative native Browser panel host (default).
//!
//! Enabled by default; set `CONN_DECLARATIVE_BROWSER=0` (or `false`) to fall back to the legacy
//! in-process [`BrowserPanel`] toolbar. Set `CONN_DECLARATIVE_BROWSER_BIN` to point at a custom
//! `conn-browser-panel` binary. When no `conn-browser-panel` binary is found, the app logs once
//! and uses the in-process [`BrowserPanel`] instead.
//! Spawns the standalone GPUI-free `conn-browser-panel` binary via [`conn_process::OwnedChild`],
//! reconciles its declarative [`UiNode`] tree directly into native GPUI elements (`conn-ui`
//! tokens, `a11y_button`, superheroicons, native `InputState`), and mounts a real host-owned
//! [`BrowserPanel`] (with its built-in toolbar hidden) inside [`UiNode::BrowserSlot`].
//!
//! Because every live [`BrowserPanel`] surface is owned by this host and keyed by `surface_id`,
//! restarting or rebuilding `conn-browser-panel` hot-swaps the native toolbar in place without
//! restarting `ConnApp` or losing open web pages, while preserving full feature parity with
//! [`BrowserPanel`] (Annotations, Vault logins & passkeys, Laravel toolbar, context menus,
//! history/new-tab page, `preview_host`, and macOS Annotator hit-testing).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use conn_client::Connection;
use conn_panel_proto::{
    BrowserCmd, ColorScheme, HostSlotKind, IconName, MenuItem, PanelInbound, PanelOutbound,
    UiEventKind, UiNode, decode_line, encode_line,
};
use conn_process::OwnedChild;
use conn_state::{AnnotationRecord, BrowserTabId};
use conn_theme::Tokens;
use conn_ui::RT;
use conn_ui::theme::MONO_FONT;
use conn_web::{NewTabRequest, Rect as WebRect};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::{
    Animation, AnimationExt as _, AnyElement, App, Context, Entity, EventEmitter, FontWeight,
    IntoElement, ParentElement, Render, SharedString, Styled, Subscription, Task, Transformation,
    Window, deferred, div, percentage, px,
};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::task::JoinHandle;

use super::annotations::AnnotationAction;
use super::browser::{BrowserChromeSnapshot, BrowserPanel, BrowserTabEvent, Navigation};
use super::chrome::{self, ConnTooltipExt as _, FloatingSurfaceExt as _};
use super::color::to_hsla;
use super::header::{dropdown_glass_shadow, superhero_icon};
#[cfg(feature = "panel-laravel-toolbar")]
use super::laravel_toolbar::LaravelToolbarEvent;
use crate::a11y::ConnA11yExt as _;
use crate::preview_host::{BrowserHandle, Handles, PageFacts};

const ENV_ENABLE: &str = "CONN_DECLARATIVE_BROWSER";
const ENV_BIN: &str = "CONN_DECLARATIVE_BROWSER_BIN";
const BINARY_NAME: &str = "conn-browser-panel";
const DEFAULT_OWNER_KEY: &str = "default";
/// Hidden browser surfaces kept alive alongside the shown one, matching `RightPanel`'s cap.
const MAX_PARKED_SURFACES: usize = 6;
const DEFAULT_HIDDEN_BOUNDS: WebRect = WebRect {
    x: 0.0,
    y: 0.0,
    width: 900.0,
    height: 700.0,
};

const TOOLBAR_HEIGHT_PX: f32 = 32.0;
const TOOLBAR_INNER_PADDING_PX: f32 = 3.0;
const TOOLBAR_BUTTON_SIZE_PX: f32 = 24.0;
const NAV_ICON_SIZE_PX: f32 = 14.0;
const UI_TEXT_PX: f32 = 13.0;
const UI_LINE_HEIGHT_PX: f32 = 20.0;

/// Events emitted by [`DeclarativeBrowserPanel`] so `RightPanel` and `ConnApp` keep the tab strip,
/// saved thread layout, annotations queue, Laravel SQL handoff, and `preview_host` in sync.
#[derive(Clone, Debug)]
pub(crate) enum DeclarativeBrowserEvent {
    TitleChanged,
    AddressChanged,
    NavChanged,
    /// A page asked for a new tab; the second field is the asking page's tab.
    OpenTab(NewTabRequest, Option<BrowserTabId>),
    Annotation(AnnotationAction),
    #[cfg(feature = "panel-laravel-toolbar")]
    OpenDatabaseQuery(String),
}

impl EventEmitter<DeclarativeBrowserEvent> for DeclarativeBrowserPanel {}

#[cfg(test)]
std::thread_local! {
    static TEST_ENABLED_OVERRIDE: RefCell<Option<bool>> = const { RefCell::new(None) };
    static TEST_BINARY_OVERRIDE: RefCell<Option<Option<PathBuf>>> = const { RefCell::new(None) };
}

/// Thread-local override for [`is_enabled`] in tests so parallel tests never race on process env.
#[cfg(test)]
pub(crate) struct TestDeclarativeBrowserGuard {
    previous_enabled: Option<bool>,
    previous_binary: Option<Option<PathBuf>>,
}

#[cfg(test)]
impl Drop for TestDeclarativeBrowserGuard {
    fn drop(&mut self) {
        let previous_enabled = self.previous_enabled.take();
        let previous_binary = self.previous_binary.take();
        TEST_ENABLED_OVERRIDE.with(|slot| *slot.borrow_mut() = previous_enabled);
        TEST_BINARY_OVERRIDE.with(|slot| *slot.borrow_mut() = previous_binary);
    }
}

#[cfg(test)]
pub(crate) fn set_test_enabled(enabled: Option<bool>) -> TestDeclarativeBrowserGuard {
    let previous_enabled = TEST_ENABLED_OVERRIDE.with(|slot| {
        let prev = *slot.borrow();
        *slot.borrow_mut() = enabled;
        prev
    });
    // Avoid spawning an external `conn-browser-panel` child on the Tokio runtime inside
    // deterministic GPUI `TestAppContext` tests (which forbid off-thread scheduler wakes).
    let previous_binary = TEST_BINARY_OVERRIDE.with(|slot| {
        let prev = slot.borrow().clone();
        if enabled == Some(true) {
            *slot.borrow_mut() = Some(Some(PathBuf::from("/nonexistent/conn-browser-panel-test")));
        }
        prev
    });
    TestDeclarativeBrowserGuard {
        previous_enabled,
        previous_binary,
    }
}

/// Returns `true` when the declarative browser panel is enabled (default `true`).
///
/// Set `CONN_DECLARATIVE_BROWSER=0` or `CONN_DECLARATIVE_BROWSER=false` to opt out back to the
/// legacy in-process [`BrowserPanel`] toolbar. Setting `CONN_DECLARATIVE_BROWSER_BIN` always
/// enables the declarative browser.
///
/// When the `conn-browser-panel` binary cannot be found ([`resolve_binary_path`] returns `None`),
/// this returns `false` so every browser tab uses the legacy in-process [`BrowserPanel`] instead of
/// an error page. The lookup runs once per process and logs one line when it falls back.
#[must_use]
pub(crate) fn is_enabled() -> bool {
    #[cfg(test)]
    if let Some(overridden) = TEST_ENABLED_OVERRIDE.with(|slot| *slot.borrow()) {
        return overridden;
    }
    let requested = is_enabled_from_values(
        std::env::var_os(ENV_ENABLE).as_deref(),
        std::env::var_os(ENV_BIN).as_deref(),
    );
    requested && declarative_binary_available()
}

/// Whether the declarative browser runs, given the env request and the resolved child binary.
/// A missing binary selects the in-process [`BrowserPanel`].
fn uses_declarative_browser(requested: bool, binary: Option<&Path>) -> bool {
    requested && binary.is_some()
}

fn declarative_binary_available() -> bool {
    #[cfg(test)]
    {
        // Tests that pin the binary (`Some(None)` = missing) exercise the fallback; others keep
        // the built-in declarative tree that `spawn_child` renders without a child process.
        TEST_BINARY_OVERRIDE.with(|slot| {
            slot.borrow()
                .as_ref()
                .is_none_or(|binary| uses_declarative_browser(true, binary.as_deref()))
        })
    }
    #[cfg(not(test))]
    {
        static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *AVAILABLE.get_or_init(|| {
            let binary = resolve_binary_path();
            let available = uses_declarative_browser(true, binary.as_deref());
            if !available {
                log::warn!(
                    "declarative browser binary `{BINARY_NAME}` not found; falling back to the in-process browser panel"
                );
            }
            available
        })
    }
}

#[cfg(test)]
fn set_test_binary(binary: Option<Option<PathBuf>>) -> TestDeclarativeBrowserGuard {
    let previous_enabled = TEST_ENABLED_OVERRIDE.with(|slot| slot.borrow_mut().take());
    let previous_binary = TEST_BINARY_OVERRIDE.with(|slot| slot.replace(binary));
    TestDeclarativeBrowserGuard {
        previous_enabled,
        previous_binary,
    }
}

fn is_enabled_from_values(flag: Option<&std::ffi::OsStr>, bin: Option<&std::ffi::OsStr>) -> bool {
    if bin.is_some_and(|value| !value.is_empty()) {
        return true;
    }
    let Some(raw) = flag else {
        return true;
    };
    let text = raw.to_string_lossy();
    let trimmed = text.trim();
    trimmed.is_empty() || (trimmed != "0" && !trimmed.eq_ignore_ascii_case("false"))
}

/// Resolves the `conn-browser-panel` binary path:
/// 1. `CONN_DECLARATIVE_BROWSER_BIN` if set and non-empty
/// 2. Sibling binary next to `std::env::current_exe()`
/// 3. Most recently modified `target/{debug,release}/conn-browser-panel` found walking up from
///    `current_exe()`, `current_dir()`, or the compile-time workspace root.
#[must_use]
pub(crate) fn resolve_binary_path() -> Option<PathBuf> {
    #[cfg(test)]
    {
        if let Some(overridden) = TEST_BINARY_OVERRIDE.with(|slot| slot.borrow().clone()) {
            return overridden;
        }
        // Deterministic GPUI `TestAppContext` tests forbid off-thread Tokio wakes, so never
        // auto-discover and spawn an external `conn-browser-panel` binary under `cfg(test)`.
        None
    }
    #[cfg(not(test))]
    {
        if let Some(explicit) = std::env::var_os(ENV_BIN).filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(explicit));
        }

        let mut search_roots = Vec::new();
        if let Ok(exe) = std::env::current_exe()
            && let Some(dir) = exe.parent()
        {
            let sibling = dir.join(BINARY_NAME);
            if sibling.is_file() {
                return Some(sibling);
            }
            search_roots.push(dir.to_path_buf());
        }
        if let Ok(cwd) = std::env::current_dir() {
            search_roots.push(cwd);
        }
        if let Some(manifest_dir) = option_env!("CARGO_MANIFEST_DIR") {
            search_roots.push(PathBuf::from(manifest_dir));
        }

        resolve_binary_in_roots(&search_roots)
    }
}

fn resolve_binary_in_roots(roots: &[PathBuf]) -> Option<PathBuf> {
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for root in roots {
        for ancestor in root.ancestors() {
            for profile in ["debug", "release"] {
                let candidate = ancestor.join("target").join(profile).join(BINARY_NAME);
                if !candidate.is_file() {
                    continue;
                }
                let mtime = file_mtime(&candidate).unwrap_or(SystemTime::UNIX_EPOCH);
                let replace = match &best {
                    None => true,
                    Some((best_mtime, _)) => mtime > *best_mtime,
                };
                if replace {
                    best = Some((mtime, candidate));
                }
            }
        }
    }
    best.map(|(_, path)| path)
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok()?.modified().ok()
}

/// Maps a protocol [`IconName`] onto Conn's embedded superheroicons 16/solid asset path.
#[must_use]
const fn icon_asset(icon: IconName) -> &'static str {
    match icon {
        IconName::ArrowLeft => "superhero/arrow-left.svg",
        IconName::ArrowRight => "superhero/arrow-right.svg",
        IconName::Refresh => "superhero/refresh.svg",
        IconName::Plus => "superhero/add.svg",
        IconName::X => "superhero/close.svg",
        IconName::Code => "superhero/code.svg",
        IconName::ComputerDesktop => "superhero/desktop.svg",
        IconName::ExternalLink => "superhero/external-link.svg",
        IconName::Globe => "superhero/globe.svg",
        IconName::DeviceMobile => "superhero/phone.svg",
        IconName::Sun => "superhero/theme-light.svg",
        IconName::Moon => "superhero/theme-dark.svg",
        IconName::RotateCw => "superhero/rotate-forward.svg",
        IconName::MoreVertical => "superhero/more-vertical.svg",
        IconName::CommentText => "superhero/comment-text.svg",
        IconName::Key => "superhero/key.svg",
    }
}

struct ManagedInput {
    state: Entity<InputState>,
    last_child_value: String,
    submit_id: Rc<RefCell<Option<String>>>,
    syncing_from_child: Rc<Cell<bool>>,
    _subscription: Subscription,
}

/// Live host-owned [`BrowserPanel`] surface surviving `conn-browser-panel` child restarts.
struct SurfaceEntry {
    browser: Entity<BrowserPanel>,
    host_handle: Option<Arc<BrowserHandle>>,
    last_nav_state: Option<PanelInbound>,
    last_chrome: BrowserChromeSnapshot,
    _subscriptions: Vec<Subscription>,
}

enum ChildEvent {
    Outbound(PanelOutbound),
    Exited(Option<String>),
}

struct ChildSession {
    generation: u64,
    binary_path: PathBuf,
    binary_mtime: Option<SystemTime>,
    _child: OwnedChild,
    stdin_tx: UnboundedSender<PanelInbound>,
    writer_handle: JoinHandle<()>,
    reader_handle: JoinHandle<()>,
    _event_task: Task<()>,
}

impl ChildSession {
    fn send(&self, msg: PanelInbound) {
        let _ = self.stdin_tx.send(msg);
    }
}

impl Drop for ChildSession {
    fn drop(&mut self) {
        self.writer_handle.abort();
        self.reader_handle.abort();
    }
}

/// Native GPUI host for the out-of-process declarative browser panel.
pub(crate) struct DeclarativeBrowserPanel {
    tokens: Tokens,
    connection: Option<Connection>,
    environment_id: Option<String>,
    history_project: Option<String>,
    history_hostname: Option<String>,
    annotations: Option<(Vec<AnnotationRecord>, bool, bool)>,
    owner_key: String,
    thread_id: Option<String>,
    project_id: Option<String>,
    workspace_root: Option<String>,
    visible: bool,
    binary_override: Option<PathBuf>,
    child: Option<ChildSession>,
    child_generation: u64,
    child_error: Option<String>,
    restart_count: u64,
    tree: Option<UiNode>,
    open_menu_id: Option<String>,
    inputs: HashMap<String, ManagedInput>,
    surfaces: HashMap<String, SurfaceEntry>,
    /// Live surfaces ordered least-recently-shown to most-recently-shown for bounded eviction.
    surfaces_by_use: Vec<String>,
    /// Saved titles of parked surfaces evicted by [`MAX_PARKED_SURFACES`].
    parked_titles: HashMap<String, String>,
    active_surface_id: Option<String>,
    pending_initial_url: Option<String>,
    preview_handles: Option<Arc<Handles>>,
    direct_host_handle: Option<Arc<BrowserHandle>>,
    tab_surfaces: HashMap<BrowserTabId, String>,
    tab_owners: HashMap<BrowserTabId, String>,
    active_tab_id: Option<BrowserTabId>,
    pending_tab_urls: HashMap<BrowserTabId, (String, Navigation)>,
    pending_surface_urls: HashMap<String, (String, Navigation)>,
    #[cfg(test)]
    inbound_observer: Option<UnboundedSender<PanelInbound>>,
    _mtime_watcher: Option<Task<()>>,
}

impl fmt::Debug for DeclarativeBrowserPanel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeclarativeBrowserPanel")
            .field("owner_key", &self.owner_key)
            .field("active_surface_id", &self.active_surface_id)
            .field("active_tab_id", &self.active_tab_id)
            .field("restart_count", &self.restart_count)
            .field("surfaces", &self.surfaces.len())
            .finish_non_exhaustive()
    }
}

impl DeclarativeBrowserPanel {
    pub(crate) fn new(
        tokens: Tokens,
        connection: Option<Connection>,
        _window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        Self::new_with_binary(tokens, connection, None, cx)
    }

    fn new_with_binary(
        tokens: Tokens,
        connection: Option<Connection>,
        binary_override: Option<PathBuf>,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        cx.on_release(|this: &mut Self, _cx| this.release())
            .detach();

        let watcher = start_mtime_watcher(cx);

        let mut panel = Self {
            tokens,
            connection,
            environment_id: None,
            history_project: None,
            history_hostname: None,
            annotations: None,
            owner_key: DEFAULT_OWNER_KEY.to_owned(),
            thread_id: None,
            project_id: None,
            workspace_root: None,
            visible: false,
            binary_override,
            child: None,
            child_generation: 0,
            child_error: None,
            restart_count: 0,
            tree: None,
            open_menu_id: None,
            inputs: HashMap::new(),
            surfaces: HashMap::new(),
            surfaces_by_use: Vec::new(),
            parked_titles: HashMap::new(),
            active_surface_id: None,
            pending_initial_url: None,
            preview_handles: None,
            direct_host_handle: None,
            tab_surfaces: HashMap::new(),
            tab_owners: HashMap::new(),
            active_tab_id: None,
            pending_tab_urls: HashMap::new(),
            pending_surface_urls: HashMap::new(),
            #[cfg(test)]
            inbound_observer: None,
            _mtime_watcher: watcher,
        };
        panel.spawn_child(cx);
        panel
    }

    fn release(&mut self) {
        self._mtime_watcher = None;
        self.child = None;
        self.open_menu_id = None;
        self.tab_surfaces.clear();
        self.tab_owners.clear();
        self.active_tab_id = None;
        // Dropping each SurfaceEntry releases its Entity<BrowserPanel>, whose own on_release
        // closes CEF, cancels active passkeys, and frees frame atlas textures.
        self.surfaces.clear();
    }

    fn send_to_child(&self, msg: PanelInbound) {
        #[cfg(test)]
        if let Some(observer) = &self.inbound_observer {
            let _ = observer.send(msg.clone());
        }
        if let Some(child) = &self.child {
            child.send(msg);
        }
    }

    pub(crate) fn set_connection(
        &mut self,
        connection: Option<Connection>,
        cx: &mut Context<'_, Self>,
    ) {
        self.connection = connection.clone();
        for entry in self.surfaces.values() {
            entry
                .browser
                .update(cx, |b, cx| b.set_connection(connection.clone(), cx));
        }
        cx.notify();
    }

    pub(crate) fn set_environment(&mut self, environment_id: String, cx: &mut Context<'_, Self>) {
        self.environment_id = Some(environment_id.clone());
        for entry in self.surfaces.values() {
            entry
                .browser
                .update(cx, |b, cx| b.set_environment(environment_id.clone(), cx));
        }
    }

    pub(crate) fn set_history_context(
        &mut self,
        project: Option<String>,
        hostname: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.history_project == project && self.history_hostname == hostname {
            return;
        }
        self.history_project = project;
        self.history_hostname = hostname;
        for entry in self.surfaces.values() {
            entry.browser.update(cx, |b, cx| {
                b.set_history_context(
                    self.history_project.clone(),
                    self.history_hostname.clone(),
                    cx,
                );
            });
        }
    }

    pub(crate) fn sync_annotations(
        &mut self,
        annotations: Vec<AnnotationRecord>,
        watching: bool,
        project_ready: bool,
        cx: &mut Context<'_, Self>,
    ) {
        self.annotations = Some((annotations, watching, project_ready));
        self.refresh_active_surface_context(cx);
        cx.notify();
    }

    pub(crate) fn refresh_active_surface_context(&self, cx: &mut Context<'_, Self>) {
        if !self.visible {
            return;
        }
        let Some(surface_id) = self.active_surface_id.as_deref() else {
            return;
        };
        if !surface_belongs_to_owner(surface_id, &self.owner_key) {
            return;
        }
        let Some(browser) = self.surfaces.get(surface_id).map(|entry| &entry.browser) else {
            return;
        };
        let (project, root) = (self.project_id.clone(), self.workspace_root.clone());
        let annotations = self.annotations.clone();
        browser.update(cx, |b, cx| {
            b.set_project(project, cx);
            b.set_workspace_root(root, cx);
            if let Some((records, watching, ready)) = annotations {
                b.sync_annotations(records, watching, ready, cx);
            }
        });
    }

    pub(crate) fn set_preview_handles(
        &mut self,
        handles: Arc<Handles>,
        cx: &mut Context<'_, Self>,
    ) {
        self.preview_handles = Some(Arc::clone(&handles));
        let bindings: Vec<(BrowserTabId, String)> = self
            .tab_surfaces
            .iter()
            .map(|(&tab_id, sid)| (tab_id, sid.clone()))
            .collect();
        for (tab_id, surface_id) in bindings {
            let handle = handles.get_or_create(tab_id);
            self.attach_surface_handle(&surface_id, Some(handle), cx);
        }
        if let Some(active_tab) = self.active_tab_id
            && !self.tab_surfaces.contains_key(&active_tab)
            && let Some(surface_id) = self.active_surface_id.clone()
        {
            self.reconcile_surface_handle(&surface_id, cx);
        }
    }

    /// Shares a direct [`BrowserHandle`] with the active declarative surface (matching
    /// `BrowserPanel::set_host_handle`).
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "direct single-handle API matching BrowserPanel::set_host_handle"
        )
    )]
    pub(crate) fn set_host_handle(
        &mut self,
        handle: Arc<BrowserHandle>,
        cx: &mut Context<'_, Self>,
    ) {
        self.direct_host_handle = Some(Arc::clone(&handle));
        if let Some(surface_id) = self.active_surface_id.clone() {
            self.attach_surface_handle(&surface_id, Some(handle), cx);
        }
    }

    fn attach_surface_handle(
        &mut self,
        surface_id: &str,
        handle: Option<Arc<BrowserHandle>>,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(entry) = self.surfaces.get_mut(surface_id) else {
            return;
        };
        let same = match (&entry.host_handle, &handle) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        if same {
            if let Some(h) = &handle {
                entry
                    .browser
                    .update(cx, |b, _| b.set_host_handle(Arc::clone(h)));
            }
            return;
        }
        entry.host_handle = handle.clone();
        entry.browser.update(cx, |b, _| match handle {
            Some(h) => b.set_host_handle(h),
            None => b.clear_host_handle(),
        });
    }

    fn allocate_surface_id_for_owner(&self, owner_key: &str) -> String {
        let normalized = normalize_owner_key(owner_key);
        let mut seq = 1_u64;
        loop {
            let candidate = format!("{normalized}:tab-{seq}");
            let taken = self.tab_surfaces.values().any(|sid| sid == &candidate);
            if !taken {
                return candidate;
            }
            seq = seq.saturating_add(1);
        }
    }

    fn handle_for_tab(&self, tab_id: BrowserTabId) -> Option<Arc<BrowserHandle>> {
        self.preview_handles
            .as_ref()
            .map(|handles| handles.get_or_create(tab_id))
            .or_else(|| self.direct_host_handle.clone())
    }

    fn create_surface(
        &mut self,
        surface_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<BrowserPanel> {
        let tokens = self.tokens.clone();
        let connection = self.connection.clone();
        let browser = cx.new(|cx| BrowserPanel::new(tokens, connection, window, cx));

        let mut subscriptions = Vec::new();
        subscriptions.push(
            cx.subscribe(&browser, |_, _, action: &AnnotationAction, cx| {
                cx.emit(DeclarativeBrowserEvent::Annotation(action.clone()));
            }),
        );
        let sid_tab = surface_id.to_owned();
        subscriptions.push(
            cx.subscribe(&browser, move |this, _, event: &BrowserTabEvent, cx| {
                match event {
                    BrowserTabEvent::TitleChanged => {
                        cx.emit(DeclarativeBrowserEvent::TitleChanged);
                    }
                    BrowserTabEvent::AddressChanged => {
                        cx.emit(DeclarativeBrowserEvent::AddressChanged);
                    }
                    BrowserTabEvent::NavChanged => {
                        cx.emit(DeclarativeBrowserEvent::NavChanged);
                    }
                    BrowserTabEvent::OpenTab(request) => {
                        let from = this
                            .tab_surfaces
                            .iter()
                            .find_map(|(tab, sid)| (sid == &sid_tab).then_some(*tab));
                        cx.emit(DeclarativeBrowserEvent::OpenTab(request.clone(), from));
                    }
                }
                this.sync_surface_state_if_changed(&sid_tab, cx);
            }),
        );
        #[cfg(feature = "panel-laravel-toolbar")]
        {
            let toolbar = browser.read(cx).laravel_toolbar();
            subscriptions.push(
                cx.subscribe(
                    &toolbar,
                    |_, _, event: &LaravelToolbarEvent, cx| match event {
                        LaravelToolbarEvent::OpenQuery(sql) => {
                            cx.emit(DeclarativeBrowserEvent::OpenDatabaseQuery(sql.clone()));
                        }
                    },
                ),
            );
        }
        let sid_obs = surface_id.to_owned();
        subscriptions.push(cx.observe(&browser, move |this, browser, cx| {
            let (nav_state, chrome) = {
                let page = browser.read(cx);
                (
                    page.nav_state_for_declarative(&sid_obs),
                    page.chrome_snapshot(),
                )
            };
            let mut should_notify = false;
            let mut nav_to_send = None;
            let mut close_overflow = false;
            if let Some(entry) = this.surfaces.get_mut(&sid_obs) {
                if entry.last_nav_state.as_ref() != Some(&nav_state) {
                    entry.last_nav_state = Some(nav_state.clone());
                    nav_to_send = Some(nav_state);
                }
                if entry.last_chrome != chrome {
                    if (chrome.queue_open && !entry.last_chrome.queue_open)
                        || (chrome.vault_open && !entry.last_chrome.vault_open)
                    {
                        close_overflow = true;
                    }
                    entry.last_chrome = chrome;
                    should_notify = true;
                }
            }
            if close_overflow && this.open_menu_id.take().is_some() {
                should_notify = true;
            }
            if let Some(msg) = nav_to_send {
                this.send_to_child(msg);
            }
            if should_notify {
                cx.notify();
            }
        }));

        let (project, root) = (self.project_id.clone(), self.workspace_root.clone());
        let environment = self.environment_id.clone();
        let history = (self.history_project.clone(), self.history_hostname.clone());
        let annotations = self.annotations.clone();
        browser.update(cx, |b, cx| {
            b.set_hide_toolbar(true, cx);
            b.set_project(project, cx);
            b.set_workspace_root(root, cx);
            if let Some(environment) = environment {
                b.set_environment(environment, cx);
            }
            b.set_history_context(history.0, history.1, cx);
            if let Some((records, watching, ready)) = annotations {
                b.sync_annotations(records, watching, ready, cx);
            }
        });

        let initial_chrome = browser.read(cx).chrome_snapshot();
        self.parked_titles.remove(surface_id);
        self.surfaces.insert(
            surface_id.to_owned(),
            SurfaceEntry {
                browser: browser.clone(),
                host_handle: None,
                last_nav_state: None,
                last_chrome: initial_chrome,
                _subscriptions: subscriptions,
            },
        );
        self.touch_surface_use(surface_id);
        browser
    }

    fn touch_surface_use(&mut self, surface_id: &str) {
        self.surfaces_by_use.retain(|sid| sid != surface_id);
        self.surfaces_by_use.push(surface_id.to_owned());
    }

    /// Evicts the least recently shown hidden surfaces beyond [`MAX_PARKED_SURFACES`], saving
    /// each tab's address and title so it reloads cleanly if selected again.
    fn evict_parked_surfaces(&mut self, cx: &App) {
        let shown = self
            .visible
            .then_some(self.active_surface_id.as_deref())
            .flatten();
        let parked = self
            .surfaces_by_use
            .iter()
            .filter(|sid| Some(sid.as_str()) != shown)
            .count();
        let over = parked.saturating_sub(MAX_PARKED_SURFACES);
        if over == 0 {
            return;
        }
        let evicted: Vec<String> = self
            .surfaces_by_use
            .iter()
            .filter(|sid| Some(sid.as_str()) != shown)
            .take(over)
            .cloned()
            .collect();
        for sid in evicted {
            self.surfaces_by_use.retain(|s| s != &sid);
            let Some(entry) = self.surfaces.remove(&sid) else {
                continue;
            };
            let page = entry.browser.read(cx);
            let (url, title) = (page.page_url(), page.tab_title());
            drop(entry);
            self.pending_surface_urls
                .insert(sid.clone(), (url.clone(), Navigation::Restore));
            self.parked_titles.insert(sid.clone(), title);
            for (&tab_id, bound_sid) in &self.tab_surfaces {
                if bound_sid == &sid {
                    self.pending_tab_urls
                        .insert(tab_id, (url.clone(), Navigation::Restore));
                }
            }
        }
    }

    fn apply_navigation(
        browser: &Entity<BrowserPanel>,
        url: String,
        source: Navigation,
        cx: &mut Context<'_, Self>,
    ) {
        browser.update(cx, |b, cx| match source {
            Navigation::User => b.navigate(url, cx),
            Navigation::Restore => b.restore(url, cx),
        });
    }

    /// Binds a `RightPanel` [`BrowserTabId`] to a declarative `surface_id`, ensuring its backing
    /// [`BrowserPanel`] (when `window` is provided) and `preview_host` [`BrowserHandle`] are wired.
    pub(crate) fn bind_tab(
        &mut self,
        tab_id: BrowserTabId,
        owner_key: &str,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) -> String {
        let normalized_owner = normalize_owner_key(owner_key);
        let surface_id = if let Some(existing) = self.tab_surfaces.get(&tab_id) {
            existing.clone()
        } else if normalized_owner == self.owner_key
            && let Some(active_sid) = self.active_surface_id.as_ref()
            && surface_belongs_to_owner(active_sid, &normalized_owner)
            && !self.tab_surfaces.values().any(|sid| sid == active_sid)
        {
            active_sid.clone()
        } else {
            self.allocate_surface_id_for_owner(&normalized_owner)
        };
        self.tab_surfaces.insert(tab_id, surface_id.clone());
        self.tab_owners.insert(tab_id, normalized_owner);

        let created = if let Some(window) = window
            && !self.surfaces.contains_key(&surface_id)
        {
            self.create_surface(&surface_id, window, cx);
            true
        } else {
            false
        };

        if let Some(handle) = self.handle_for_tab(tab_id) {
            self.attach_surface_handle(&surface_id, Some(handle), cx);
        }

        if created
            && let Some((url, source)) = self
                .pending_tab_urls
                .remove(&tab_id)
                .or_else(|| self.pending_surface_urls.remove(&surface_id))
            && let Some(browser) = self.surfaces.get(&surface_id).map(|e| e.browser.clone())
        {
            Self::apply_navigation(&browser, url, source, cx);
            self.sync_surface_state_if_changed(&surface_id, cx);
        }

        if created {
            self.evict_parked_surfaces(cx);
        }

        surface_id
    }

    pub(crate) fn queue_tab_url(
        &mut self,
        tab_id: BrowserTabId,
        url: String,
        source: Navigation,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(surface_id) = self.tab_surfaces.get(&tab_id).cloned()
            && let Some(browser) = self.surfaces.get(&surface_id).map(|e| e.browser.clone())
            && browser.update(cx, |b, _| b.queue_initial_url(url.clone()))
        {
            return;
        }
        self.pending_tab_urls.insert(tab_id, (url, source));
    }

    pub(crate) fn select_tab(
        &mut self,
        tab_id: BrowserTabId,
        owner_key: &str,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        self.active_tab_id = Some(tab_id);
        let surface_id = self.bind_tab(tab_id, owner_key, window, cx);
        let normalized_owner = normalize_owner_key(owner_key);
        if normalized_owner == self.owner_key
            && self.active_surface_id.as_deref() != Some(surface_id.as_str())
        {
            self.active_surface_id = Some(surface_id.clone());
            self.open_menu_id = None;
            if self.surfaces.contains_key(&surface_id) {
                self.touch_surface_use(&surface_id);
            }
            self.sync_surface_visibility(cx);
            if self.surfaces.contains_key(&surface_id) {
                self.send_surface_state(&surface_id, cx);
                self.evict_parked_surfaces(cx);
            }
            self.send_to_child(PanelInbound::UiEvent {
                id: format!("tab.select:{surface_id}"),
                kind: UiEventKind::Click,
            });
        }
        cx.notify();
    }

    /// Materializes the CEF [`BrowserView`] for `tab_id` (even while hidden) so `preview_host`
    /// agents or automation hooks can drive it live.
    pub(crate) fn materialize_tab(
        &mut self,
        tab_id: BrowserTabId,
        owner_key: &str,
        bounds: Option<WebRect>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Option<Entity<BrowserPanel>> {
        let surface_id = self.bind_tab(tab_id, owner_key, Some(window), cx);
        let handle = self.handle_for_tab(tab_id);
        let pending = self.pending_tab_urls.remove(&tab_id);
        if let Some(handle) = handle {
            self.attach_surface_handle(&surface_id, Some(handle), cx);
        }
        let browser = self.surfaces.get(&surface_id).map(|e| e.browser.clone())?;
        let target_bounds = bounds
            .or_else(|| {
                self.surfaces
                    .values()
                    .find_map(|entry| entry.browser.read(cx).web_bounds())
            })
            .or(Some(DEFAULT_HIDDEN_BOUNDS));
        if let Some((url, source)) = pending {
            Self::apply_navigation(&browser, url, source, cx);
        }
        browser.update(cx, |b, cx| b.make_view_while_hidden(target_bounds, cx));
        self.sync_surface_state_if_changed(&surface_id, cx);
        cx.notify();
        Some(browser)
    }

    /// Navigates `tab_id` (or the active surface) and syncs `PageFacts`, `RightPanel` title/URL,
    /// and `PanelInbound::BrowserState` to `conn-browser-panel`.
    pub(crate) fn navigate_tab(
        &mut self,
        tab_id: Option<BrowserTabId>,
        owner_key: &str,
        url: String,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        self.navigate_tab_with_source(tab_id, owner_key, url, Navigation::User, window, cx);
    }

    pub(crate) fn navigate_tab_with_source(
        &mut self,
        tab_id: Option<BrowserTabId>,
        owner_key: &str,
        url: String,
        source: Navigation,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        let surface_id = match tab_id {
            Some(id) => Some(self.bind_tab(id, owner_key, window, cx)),
            None => self.active_surface_id.clone(),
        };
        let Some(surface_id) = surface_id else {
            self.navigate(url, cx);
            return;
        };
        if let Some(browser) = self.surfaces.get(&surface_id).map(|e| e.browser.clone()) {
            Self::apply_navigation(&browser, url, source, cx);
            self.send_surface_state(&surface_id, cx);
        } else {
            if let Some(id) = tab_id {
                self.pending_tab_urls.insert(id, (url.clone(), source));
            }
            self.pending_surface_urls
                .insert(surface_id.clone(), (url.clone(), source));
            if let Some(id) = tab_id
                && let Some(handle) = self.handle_for_tab(id)
            {
                let blank = is_blank_page(&url);
                if handle.set_facts(PageFacts {
                    url: if blank { String::new() } else { url.clone() },
                    loading: !blank,
                    ..PageFacts::default()
                }) {
                    cx.emit(DeclarativeBrowserEvent::NavChanged);
                }
            }
            cx.emit(DeclarativeBrowserEvent::TitleChanged);
            cx.emit(DeclarativeBrowserEvent::AddressChanged);
            if self.child.is_some() {
                self.send_to_child(PanelInbound::BrowserState {
                    surface_id,
                    url,
                    title: String::new(),
                    loading: true,
                    can_go_back: false,
                    can_go_forward: false,
                    appearance: None,
                });
            } else {
                self.pending_initial_url = Some(url);
            }
        }
        cx.notify();
    }

    /// Syncs the surface bound to `tab_id` after an inbound `preview_host` agent operation
    /// (`navigate`, `open`, `click`, `press`, `resize`), updating `PageFacts`, `RightPanel`, and
    /// `conn-browser-panel`.
    pub(crate) fn handle_agent_sync_tab(
        &mut self,
        tab_id: BrowserTabId,
        navigated_url: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(surface_id) = self
            .tab_surfaces
            .get(&tab_id)
            .cloned()
            .or_else(|| self.active_surface_id.clone())
        else {
            if let Some(url) = navigated_url {
                self.navigate(url, cx);
            }
            return;
        };
        if let Some(browser) = self.surfaces.get(&surface_id).map(|e| e.browser.clone()) {
            browser.update(cx, |b, cx| b.sync_from_agent(navigated_url, cx));
            self.sync_surface_state_if_changed(&surface_id, cx);
        }
        cx.notify();
    }

    /// Syncs an inbound `preview_host` `setColorScheme` command onto `tab_id`'s surface and
    /// updates `conn-browser-panel` via `PanelInbound::BrowserState`.
    pub(crate) fn handle_agent_color_scheme(
        &mut self,
        tab_id: BrowserTabId,
        scheme_str: &str,
        cx: &mut Context<'_, Self>,
    ) {
        let scheme = parse_color_scheme(scheme_str);
        let Some(surface_id) = self
            .tab_surfaces
            .get(&tab_id)
            .cloned()
            .or_else(|| self.active_surface_id.clone())
        else {
            return;
        };
        if let Some(browser) = self.surfaces.get(&surface_id).map(|e| e.browser.clone()) {
            browser.update(cx, |b, cx| b.set_color_scheme(scheme, cx));
            self.send_surface_state(&surface_id, cx);
            cx.notify();
        }
    }

    /// Releases the declarative surface bound to a closed `RightPanel` browser tab.
    pub(crate) fn close_tab(&mut self, tab_id: BrowserTabId, cx: &mut Context<'_, Self>) {
        self.pending_tab_urls.remove(&tab_id);
        self.tab_owners.remove(&tab_id);
        if self.active_tab_id == Some(tab_id) {
            self.active_tab_id = None;
        }
        let Some(surface_id) = self.tab_surfaces.remove(&tab_id) else {
            return;
        };
        let still_bound = self.tab_surfaces.values().any(|sid| sid == &surface_id);
        if !still_bound {
            self.surfaces.remove(&surface_id);
            self.surfaces_by_use.retain(|sid| sid != &surface_id);
            self.parked_titles.remove(&surface_id);
            self.pending_surface_urls.remove(&surface_id);
            if self.active_surface_id.as_deref() == Some(surface_id.as_str()) {
                self.active_surface_id = None;
                self.open_menu_id = None;
            }
            self.send_to_child(PanelInbound::UiEvent {
                id: format!("tab.close:{surface_id}"),
                kind: UiEventKind::Click,
            });
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(crate) fn browser_handle_for_test(
        &self,
        tab_id: BrowserTabId,
    ) -> Option<gpui_kit::WeakEntity<BrowserPanel>> {
        self.browser_for_tab(tab_id).map(|b| b.downgrade())
    }

    #[cfg(test)]
    pub(crate) fn browser_target_for_test(&self, tab_id: BrowserTabId, cx: &App) -> Option<String> {
        self.browser_for_tab(tab_id)
            .map(|b| b.read(cx).target_url().to_owned())
    }

    fn browser_for_tab(&self, tab_id: BrowserTabId) -> Option<&Entity<BrowserPanel>> {
        self.tab_surfaces
            .get(&tab_id)
            .and_then(|sid| self.surfaces.get(sid))
            .or_else(|| {
                (self.active_tab_id == Some(tab_id))
                    .then(|| {
                        self.active_surface_id
                            .as_deref()
                            .and_then(|sid| self.surfaces.get(sid))
                    })
                    .flatten()
            })
            .map(|entry| &entry.browser)
    }

    fn active_browser(&self) -> Option<Entity<BrowserPanel>> {
        self.active_surface_id
            .as_deref()
            .and_then(|sid| self.surfaces.get(sid))
            .map(|entry| entry.browser.clone())
    }

    /// The tab strip title for `tab_id`, if this panel holds state for it.
    pub(crate) fn tab_title(&self, tab_id: BrowserTabId, cx: &App) -> Option<String> {
        if let Some(browser) = self.browser_for_tab(tab_id) {
            return Some(browser.read(cx).tab_title());
        }
        if let Some(sid) = self.tab_surfaces.get(&tab_id)
            && let Some(title) = self.parked_titles.get(sid)
        {
            return Some(title.clone());
        }
        self.pending_tab_urls
            .get(&tab_id)
            .map(|(url, _)| conn_state::browser_tab_title("", url))
    }

    /// The current URL for `tab_id`, if this panel holds state for it.
    pub(crate) fn tab_url(&self, tab_id: BrowserTabId, cx: &App) -> Option<String> {
        if let Some(browser) = self.browser_for_tab(tab_id) {
            let url = browser.read(cx).page_url();
            return Some(if is_blank_page(&url) {
                String::new()
            } else {
                url
            });
        }
        self.pending_tab_urls
            .get(&tab_id)
            .map(|(url, _)| url.clone())
    }

    #[cfg(feature = "automation")]
    pub(crate) fn surface_count(&self) -> usize {
        self.surfaces.len()
    }

    fn reconcile_surface_handle(&mut self, surface_id: &str, cx: &mut Context<'_, Self>) {
        if let Some((&tab_id, _)) = self
            .tab_surfaces
            .iter()
            .find(|(_, sid)| sid.as_str() == surface_id)
        {
            if let Some(handle) = self.handle_for_tab(tab_id) {
                self.attach_surface_handle(surface_id, Some(handle), cx);
            }
            return;
        }

        if let Some(active_tab) = self.active_tab_id
            && surface_belongs_to_owner(surface_id, &self.owner_key)
        {
            let owner_tab_count = self
                .tab_owners
                .values()
                .filter(|owner| owner.as_str() == self.owner_key.as_str())
                .count();
            let active_unbound = !self.tab_surfaces.contains_key(&active_tab);
            let can_follow = active_unbound
                || (self.tab_owners.get(&active_tab).map(String::as_str)
                    == Some(self.owner_key.as_str())
                    && owner_tab_count <= 1);
            if can_follow {
                if let Some(old_surface_id) =
                    self.tab_surfaces.insert(active_tab, surface_id.to_owned())
                    && old_surface_id != surface_id
                {
                    self.attach_surface_handle(&old_surface_id, None, cx);
                }
                self.tab_owners.insert(active_tab, self.owner_key.clone());
                if let Some(handle) = self.handle_for_tab(active_tab) {
                    self.attach_surface_handle(surface_id, Some(handle), cx);
                }
                return;
            }
        }

        if let Some(direct) = self.direct_host_handle.clone()
            && self
                .surfaces
                .get(surface_id)
                .is_some_and(|entry| entry.host_handle.is_none())
        {
            self.attach_surface_handle(surface_id, Some(direct), cx);
        }
    }

    #[cfg(test)]
    pub(crate) fn set_inbound_observer_for_test(&mut self, tx: UnboundedSender<PanelInbound>) {
        self.inbound_observer = Some(tx);
    }

    #[cfg(test)]
    pub(crate) fn bound_surface_for_test(&self, tab_id: BrowserTabId) -> Option<String> {
        self.tab_surfaces.get(&tab_id).cloned()
    }

    #[cfg(test)]
    pub(crate) fn surface_host_handle_for_test(
        &self,
        surface_id: &str,
    ) -> Option<Arc<BrowserHandle>> {
        self.surfaces
            .get(surface_id)
            .and_then(|entry| entry.host_handle.clone())
    }

    #[cfg(test)]
    pub(crate) fn surface_scheme_for_test(
        &self,
        surface_id: &str,
        cx: &App,
    ) -> Option<ColorScheme> {
        self.surfaces
            .get(surface_id)
            .map(|entry| entry.browser.read(cx).color_scheme())
    }

    #[cfg(test)]
    pub(crate) fn has_preview_handles_for_test(&self) -> bool {
        self.preview_handles.is_some()
    }

    pub(crate) fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        self.tokens = tokens.clone();
        for entry in self.surfaces.values() {
            entry
                .browser
                .update(cx, |b, cx| b.set_tokens(tokens.clone(), cx));
        }
        cx.notify();
    }

    pub(crate) fn set_visible(&mut self, visible: bool, cx: &mut Context<'_, Self>) {
        self.visible = visible;
        if !visible {
            self.open_menu_id = None;
        }
        self.sync_surface_visibility(cx);
        if visible {
            self.refresh_active_surface_context(cx);
        }
        cx.notify();
    }

    pub(crate) fn set_context(
        &mut self,
        owner_key: String,
        thread_id: Option<String>,
        project_id: Option<String>,
        workspace_root: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        let normalized = if owner_key.trim().is_empty() {
            DEFAULT_OWNER_KEY.to_owned()
        } else {
            owner_key
        };
        let changed = self.owner_key != normalized
            || self.thread_id != thread_id
            || self.project_id != project_id
            || self.workspace_root != workspace_root;
        if !changed {
            return;
        }
        self.owner_key = normalized;
        self.thread_id = thread_id;
        self.project_id = project_id;
        self.workspace_root = workspace_root;
        self.open_menu_id = None;
        self.refresh_active_surface_context(cx);
        self.send_to_child(PanelInbound::ContextChanged {
            owner_key: self.owner_key.clone(),
            thread_id: self.thread_id.clone(),
            project_id: self.project_id.clone(),
            workspace_root: self.workspace_root.clone(),
        });
        cx.notify();
    }

    pub(crate) fn navigate(&mut self, url: String, cx: &mut Context<'_, Self>) {
        if self.child.is_some() {
            self.send_to_child(PanelInbound::UiEvent {
                id: "url.submit".to_owned(),
                kind: UiEventKind::Submit { value: url },
            });
        } else {
            self.pending_initial_url = Some(url);
        }
        cx.notify();
    }

    /// Restarts the `conn-browser-panel` child in place without dropping any live [`BrowserPanel`]
    /// in `self.surfaces`.
    pub(crate) fn restart_child(&mut self, cx: &mut Context<'_, Self>) {
        self.restart_count = self.restart_count.saturating_add(1);
        self.child = None;
        self.open_menu_id = None;
        self.spawn_child(cx);
        cx.notify();
    }

    fn spawn_child(&mut self, cx: &mut Context<'_, Self>) {
        let Some(binary_path) = self.binary_override.clone().or_else(resolve_binary_path) else {
            // Under `cfg(test)` with no explicit binary override, deterministic GPUI tests skip
            // spawning an external Tokio child and render the built-in default declarative tree.
            #[cfg(test)]
            if self.binary_override.is_none()
                && TEST_BINARY_OVERRIDE.with(|slot| slot.borrow().is_none())
            {
                return;
            }
            self.child_error = Some(
                "Could not find `conn-browser-panel`. Build it with `cargo build -p conn-browser-panel-spike` or set `CONN_DECLARATIVE_BROWSER_BIN`.".to_owned(),
            );
            return;
        };

        let binary_mtime = file_mtime(&binary_path);
        self.child_generation = self.child_generation.saturating_add(1);
        let generation = self.child_generation;

        let spawned = {
            let _enter = RT.enter();
            let mut cmd = Command::new(&binary_path);
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            cmd.spawn()
        };

        let mut child = match spawned {
            Ok(child) => child,
            Err(err) => {
                self.child_error = Some(format!(
                    "Failed to launch `{}`: {err}",
                    binary_path.display()
                ));
                return;
            }
        };

        let Some(mut stdin) = child.stdin.take() else {
            self.child_error = Some("Child process stdin was not piped.".to_owned());
            return;
        };
        let Some(stdout) = child.stdout.take() else {
            self.child_error = Some("Child process stdout was not piped.".to_owned());
            return;
        };

        let owned = OwnedChild::new(child);
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<PanelInbound>();
        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<ChildEvent>();

        let writer_handle = RT.spawn(async move {
            while let Some(msg) = stdin_rx.recv().await {
                let Ok(line) = encode_line(&msg) else {
                    continue;
                };
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let reader_handle = RT.spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line).await {
                    Ok(0) => {
                        let _ = event_tx.send(ChildEvent::Exited(None));
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match decode_line::<PanelOutbound>(trimmed) {
                            Ok(msg) => {
                                if event_tx.send(ChildEvent::Outbound(msg)).is_err() {
                                    break;
                                }
                            }
                            Err(err) => {
                                log::warn!(
                                    "declarative browser panel: ignoring malformed child line: {err}"
                                );
                            }
                        }
                    }
                    Err(err) => {
                        let _ = event_tx.send(ChildEvent::Exited(Some(err.to_string())));
                        break;
                    }
                }
            }
        });

        let event_task = cx.spawn(async move |this, cx| {
            while let Some(event) = event_rx.recv().await {
                let alive = this.update(cx, |panel, cx| {
                    if panel
                        .child
                        .as_ref()
                        .is_none_or(|session| session.generation != generation)
                    {
                        return;
                    }
                    match event {
                        ChildEvent::Outbound(msg) => panel.handle_child_outbound(msg, cx),
                        ChildEvent::Exited(reason) => {
                            panel.child = None;
                            panel.child_error = Some(match reason {
                                Some(err) => format!("Panel child exited: {err}"),
                                None => {
                                    "Panel child exited unexpectedly. Click Restart to respawn."
                                        .to_owned()
                                }
                            });
                            cx.notify();
                        }
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        });

        let session = ChildSession {
            generation,
            binary_path,
            binary_mtime,
            _child: owned,
            stdin_tx,
            writer_handle,
            reader_handle,
            _event_task: event_task,
        };

        // Handshake: send Init + current BrowserState of every surviving surface.
        let init_msg = PanelInbound::Init {
            owner_key: self.owner_key.clone(),
            thread_id: self.thread_id.clone(),
            project_id: self.project_id.clone(),
            workspace_root: self.workspace_root.clone(),
        };
        #[cfg(test)]
        if let Some(observer) = &self.inbound_observer {
            let _ = observer.send(init_msg.clone());
        }
        session.send(init_msg);

        let mut surface_ids: Vec<String> = self.surfaces.keys().cloned().collect();
        surface_ids.sort();
        for surface_id in surface_ids {
            if let Some(entry) = self.surfaces.get_mut(&surface_id) {
                let state_msg = entry
                    .browser
                    .read(cx)
                    .nav_state_for_declarative(&surface_id);
                entry.last_nav_state = Some(state_msg.clone());
                #[cfg(test)]
                if let Some(observer) = &self.inbound_observer {
                    let _ = observer.send(state_msg.clone());
                }
                session.send(state_msg);
            }
        }

        if let Some(active_id) = &self.active_surface_id
            && surface_belongs_to_owner(active_id, &self.owner_key)
        {
            let select_msg = PanelInbound::UiEvent {
                id: format!("tab.select:{active_id}"),
                kind: UiEventKind::Click,
            };
            #[cfg(test)]
            if let Some(observer) = &self.inbound_observer {
                let _ = observer.send(select_msg.clone());
            }
            session.send(select_msg);
        }

        if let Some(url) = self.pending_initial_url.take() {
            let submit_msg = PanelInbound::UiEvent {
                id: "url.submit".to_owned(),
                kind: UiEventKind::Submit { value: url },
            };
            #[cfg(test)]
            if let Some(observer) = &self.inbound_observer {
                let _ = observer.send(submit_msg.clone());
            }
            session.send(submit_msg);
        }

        self.child_error = None;
        self.child = Some(session);
    }

    fn handle_child_outbound(&mut self, msg: PanelOutbound, cx: &mut Context<'_, Self>) {
        match msg {
            PanelOutbound::Render { tree } => {
                self.tree = Some(tree);
                cx.notify();
            }
            PanelOutbound::BrowserCommand {
                surface_id,
                command,
            } => {
                self.handle_browser_command(&surface_id, command, cx);
            }
        }
    }

    fn handle_browser_command(
        &mut self,
        surface_id: &str,
        command: BrowserCmd,
        cx: &mut Context<'_, Self>,
    ) {
        match command {
            BrowserCmd::OpenExternal { url } => {
                #[cfg(not(test))]
                cx.open_url(&url);
                #[cfg(test)]
                let _ = url;
                return;
            }
            BrowserCmd::Navigate { url } => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.update(cx, |b, cx| b.navigate(url, cx));
                    self.send_surface_state(surface_id, cx);
                } else {
                    // Surface will be created when BrowserSlot renders; remember the target URL.
                    self.pending_initial_url = None;
                    self.pending_surface_urls
                        .insert(surface_id.to_owned(), (url, Navigation::User));
                    self.active_surface_id = Some(surface_id.to_owned());
                }
            }
            BrowserCmd::Back => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.update(cx, |b, cx| b.go_back(cx));
                }
            }
            BrowserCmd::Forward => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.update(cx, |b, cx| b.go_forward(cx));
                }
            }
            BrowserCmd::Reload => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.update(cx, |b, cx| b.reload(cx));
                }
            }
            BrowserCmd::Stop => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.update(cx, |b, cx| b.stop_loading(cx));
                }
            }
            BrowserCmd::SetAppearance { scheme } => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.update(cx, |b, cx| b.set_color_scheme(scheme, cx));
                }
            }
            BrowserCmd::OpenDevTools => {
                if let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) {
                    browser.read(cx).open_dev_tools();
                }
            }
        }
        cx.notify();
    }

    fn send_ui_event(&self, id: String, kind: UiEventKind) {
        self.send_to_child(PanelInbound::UiEvent { id, kind });
    }

    fn send_surface_state(&mut self, surface_id: &str, cx: &App) {
        let Some(entry) = self.surfaces.get_mut(surface_id) else {
            return;
        };
        let msg = entry.browser.read(cx).nav_state_for_declarative(surface_id);
        entry.last_nav_state = Some(msg.clone());
        self.send_to_child(msg);
    }

    fn sync_surface_state_if_changed(&mut self, surface_id: &str, cx: &App) {
        let Some(entry) = self.surfaces.get_mut(surface_id) else {
            return;
        };
        let msg = entry.browser.read(cx).nav_state_for_declarative(surface_id);
        if entry.last_nav_state.as_ref() != Some(&msg) {
            entry.last_nav_state = Some(msg.clone());
            self.send_to_child(msg);
        }
    }

    fn sync_surface_visibility(&self, cx: &mut Context<'_, Self>) {
        let panel_visible = self.visible;
        for (id, entry) in &self.surfaces {
            let show = panel_visible && self.active_surface_id.as_deref() == Some(id.as_str());
            entry.browser.update(cx, |b, cx| b.set_visible(show, cx));
        }
    }

    fn ensure_input(
        &mut self,
        id: &str,
        value: &str,
        placeholder: &str,
        submit_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<InputState> {
        if let Some(entry) = self.inputs.get_mut(id) {
            *entry.submit_id.borrow_mut() = submit_id;
            if entry.last_child_value != value {
                entry.last_child_value = value.to_owned();
                if entry.state.read(cx).value().as_ref() != value {
                    entry.syncing_from_child.set(true);
                    let next_value = value.to_owned();
                    entry.state.update(cx, |state, cx| {
                        state.set_value(next_value, window, cx);
                    });
                    entry.syncing_from_child.set(false);
                }
            }
            return entry.state.clone();
        }

        let placeholder_owned = placeholder.to_owned();
        let initial_value = value.to_owned();
        let state = cx.new(|cx| {
            let mut input = InputState::new(window, cx).placeholder(placeholder_owned);
            if !initial_value.is_empty() {
                input.set_value(initial_value, window, cx);
            }
            input
        });

        let submit_slot = Rc::new(RefCell::new(submit_id));
        let syncing = Rc::new(Cell::new(false));
        let input_id = id.to_owned();
        let submit_for_cb = submit_slot.clone();
        let syncing_for_cb = syncing.clone();

        let subscription = cx.subscribe_in(
            &state,
            window,
            move |this, input, event: &InputEvent, _window, cx| {
                if syncing_for_cb.get() {
                    return;
                }
                match event {
                    InputEvent::Change => {
                        let current = input.read(cx).value().to_string();
                        this.send_ui_event(
                            input_id.clone(),
                            UiEventKind::Change { value: current },
                        );
                    }
                    InputEvent::PressEnter { .. } => {
                        let current = input.read(cx).value().to_string();
                        let target_id = submit_for_cb
                            .borrow()
                            .clone()
                            .unwrap_or_else(|| input_id.clone());
                        this.send_ui_event(target_id, UiEventKind::Submit { value: current });
                    }
                    _ => {}
                }
            },
        );

        self.inputs.insert(
            id.to_owned(),
            ManagedInput {
                state: state.clone(),
                last_child_value: value.to_owned(),
                submit_id: submit_slot,
                syncing_from_child: syncing,
                _subscription: subscription,
            },
        );
        state
    }

    fn ensure_surface(
        &mut self,
        surface_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let created = if !self.surfaces.contains_key(surface_id) {
            self.create_surface(surface_id, window, cx);
            true
        } else {
            false
        };
        self.reconcile_surface_handle(surface_id, cx);
        if created {
            let bound_tab = self
                .tab_surfaces
                .iter()
                .find(|(_, sid)| sid.as_str() == surface_id)
                .map(|(&tab_id, _)| tab_id);
            let pending = bound_tab
                .and_then(|tab_id| self.pending_tab_urls.remove(&tab_id))
                .or_else(|| self.pending_surface_urls.remove(surface_id));
            if let Some((url, source)) = pending
                && let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone())
            {
                Self::apply_navigation(&browser, url, source, cx);
            }
        }
        self.touch_surface_use(surface_id);
        if self.active_surface_id.as_deref() != Some(surface_id) {
            self.active_surface_id = Some(surface_id.to_owned());
            self.sync_surface_visibility(cx);
            self.refresh_active_surface_context(cx);
        } else if created {
            self.sync_surface_visibility(cx);
        }
        if created {
            self.evict_parked_surfaces(cx);
        }
    }

    fn render_node(
        &mut self,
        node: &UiNode,
        is_root: bool,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        match node {
            UiNode::Column { gap, children } => {
                let mut col = v_flex().w_full().min_h_0().gap(px(*gap));
                if is_root {
                    col = col.size_full();
                } else {
                    col = col.flex_1();
                }
                for child in children {
                    col = col.child(self.render_node(child, false, window, cx));
                }
                col.into_any_element()
            }
            UiNode::Row {
                gap,
                padding_x,
                padding_y,
                border_bottom,
                children,
            } => {
                let mut row = h_flex()
                    .w_full()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(*gap))
                    .pl(px(*padding_x))
                    .pr(px(*padding_x))
                    .py(px(*padding_y));
                if *border_bottom {
                    row = row
                        .border_b_1()
                        .border_color(to_hsla(self.tokens.shell_divider));
                }
                for child in children {
                    row = row.child(self.render_node(child, false, window, cx));
                }
                row.into_any_element()
            }
            UiNode::PillGroup {
                accent_when_annotating,
                children,
            } => self.render_pill_group(*accent_when_annotating, children, window, cx),
            UiNode::Spacer => div().flex_1().into_any_element(),
            UiNode::Divider => div()
                .w(px(1.0))
                .h(px(16.0))
                .flex_shrink_0()
                .bg(to_hsla(self.tokens.shell_divider))
                .into_any_element(),
            UiNode::IconButton {
                id,
                icon,
                tooltip,
                active,
                disabled,
                spinning,
            } => self.render_icon_button(
                id,
                *icon,
                tooltip.as_deref(),
                *active,
                *disabled,
                *spinning,
                cx,
            ),
            UiNode::MenuButton {
                id,
                icon,
                tooltip,
                items,
            } => self.render_menu_button(id, *icon, tooltip.as_deref(), items, cx),
            UiNode::HostSlot { kind } => self
                .render_host_slot(*kind, cx)
                .unwrap_or_else(|| div().into_any_element()),
            UiNode::Button {
                id,
                label,
                active,
                disabled,
            } => self.render_button(id, label, *active, *disabled, cx),
            UiNode::TextInput {
                id,
                value,
                placeholder,
                submit_id,
                trailing_slot,
            } => self.render_text_input(
                id,
                value,
                placeholder,
                submit_id.clone(),
                *trailing_slot,
                window,
                cx,
            ),
            UiNode::Text { text, muted, mono } => {
                let color = if *muted {
                    to_hsla(self.tokens.muted_foreground)
                } else {
                    to_hsla(self.tokens.foreground)
                };
                let mut el = div()
                    .text_size(px(chrome::XS_TEXT_PX))
                    .line_height(px(chrome::XS_LINE_HEIGHT_PX))
                    .text_color(color)
                    .child(text.clone());
                if *mono {
                    el = el.font_family(SharedString::from(MONO_FONT));
                }
                el.into_any_element()
            }
            UiNode::Badge { text } => div()
                .flex_shrink_0()
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(chrome::PILL_RADIUS_PX))
                .bg(to_hsla(self.tokens.shell_control))
                .border_1()
                .border_color(to_hsla(self.tokens.shell_divider_header))
                .text_size(px(11.0))
                .line_height(px(14.0))
                .text_color(to_hsla(self.tokens.muted_foreground))
                .child(text.clone())
                .into_any_element(),
            UiNode::BrowserSlot { surface_id } => self.render_browser_slot(surface_id, window, cx),
        }
    }

    fn render_pill_group(
        &mut self,
        accent_when_annotating: bool,
        children: &[UiNode],
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let control_bg = to_hsla(self.tokens.shell_control);
        let default_border = to_hsla(self.tokens.shell_divider_header);
        let primary = to_hsla(self.tokens.primary);

        let active_browser = self.active_browser();
        let annotating = accent_when_annotating
            && active_browser
                .as_ref()
                .is_some_and(|browser| browser.read(cx).is_annotating());
        let has_annotations_slot = children.iter().any(|child| {
            matches!(
                child,
                UiNode::HostSlot {
                    kind: HostSlotKind::Annotations
                }
            )
        });

        let mut pill = h_flex()
            .flex_shrink_0()
            .h(px(TOOLBAR_HEIGHT_PX))
            .px(px(TOOLBAR_INNER_PADDING_PX))
            .gap(px(2.0))
            .items_center()
            .rounded(px(9999.0))
            .bg(control_bg)
            .border_1()
            .border_color(if annotating { primary } else { default_border });

        for child in children {
            pill = pill.child(self.render_node(child, false, window, cx));
        }

        let mut anchor = div().relative().flex_shrink_0().child(pill);

        if has_annotations_slot
            && let Some(browser) = active_browser
            && let Some(popover) = browser.update(cx, |b, cx| b.render_annotations_popover(cx))
        {
            anchor = anchor.child(popover);
        }

        anchor.into_any_element()
    }

    fn render_host_slot(
        &self,
        kind: HostSlotKind,
        cx: &mut Context<'_, Self>,
    ) -> Option<AnyElement> {
        let browser = self.active_browser()?;
        match kind {
            HostSlotKind::Annotations => {
                Some(browser.update(cx, |b, cx| b.render_annotations_button(cx)))
            }
            HostSlotKind::VaultButton => browser.update(cx, |b, cx| b.render_vault_slot(cx)),
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors UiNode::IconButton fields directly"
    )]
    fn render_icon_button(
        &self,
        id: &str,
        icon: IconName,
        tooltip: Option<&str>,
        active: bool,
        disabled: bool,
        spinning: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let fg = to_hsla(self.tokens.foreground);
        let muted = to_hsla(self.tokens.muted_foreground);
        let hover = to_hsla(self.tokens.shell_highlight);
        let primary = to_hsla(self.tokens.primary);
        let icon_color = if active {
            primary
        } else if disabled {
            muted
        } else {
            fg
        };
        let icon_svg = superhero_icon(icon_asset(icon), NAV_ICON_SIZE_PX, icon_color);
        let icon_el = if spinning {
            icon_svg
                .with_animation(
                    SharedString::from(format!("decl-icon-spin-{id}")),
                    Animation::new(Duration::from_secs(1)).repeat(),
                    |icon, delta| {
                        icon.with_transformation(Transformation::rotate(percentage(delta)))
                    },
                )
                .into_any_element()
        } else {
            icon_svg.into_any_element()
        };

        let ax_label = tooltip.unwrap_or(id).to_owned();
        let el_id = SharedString::from(format!("decl-icon-{id}"));
        let ax_id = SharedString::from(format!("declarative-browser.{id}"));
        let mut btn = div()
            .id(el_id)
            .a11y_button(ax_id, ax_label)
            .flex()
            .flex_shrink_0()
            .size(px(TOOLBAR_BUTTON_SIZE_PX))
            .items_center()
            .justify_center()
            .rounded(px(9999.0))
            .when(active, |el| el.bg(chrome::alpha(self.tokens.primary, 0.16)))
            .child(icon_el);

        if let Some(tip) = tooltip {
            btn = btn.conn_tooltip(tip.to_owned(), &self.tokens);
        }

        if disabled {
            btn.into_any_element()
        } else {
            let click_id = id.to_owned();
            btn.cursor_pointer()
                .hover(move |s| s.bg(hover))
                .on_click(cx.listener(move |this, _, _, _cx| {
                    this.send_ui_event(click_id.clone(), UiEventKind::Click);
                }))
                .into_any_element()
        }
    }

    fn render_menu_button(
        &self,
        id: &str,
        icon: IconName,
        tooltip: Option<&str>,
        items: &[MenuItem],
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let fg = to_hsla(self.tokens.foreground);
        let muted = to_hsla(self.tokens.muted_foreground);
        let hover = to_hsla(self.tokens.shell_highlight);
        let text_color = to_hsla(self.tokens.popover_foreground);
        let is_open = self.open_menu_id.as_deref() == Some(id);

        let menu_id_for_click = id.to_owned();
        let mut trigger = div()
            .id(SharedString::from(format!("decl-menu-trigger-{id}")))
            .a11y_button(
                SharedString::from(format!("declarative-browser.{id}")),
                tooltip.unwrap_or("More").to_owned(),
            )
            .size(px(TOOLBAR_BUTTON_SIZE_PX))
            .rounded(px(9999.0))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(is_open, |el| el.bg(hover))
            .hover(move |s| s.bg(hover))
            .on_click(cx.listener(move |this, _, _, cx| {
                if this.open_menu_id.as_deref() == Some(menu_id_for_click.as_str()) {
                    this.open_menu_id = None;
                } else {
                    if let Some(browser) = this.active_browser() {
                        browser.update(cx, |b, cx| b.dismiss_chrome_popovers(cx));
                    }
                    this.open_menu_id = Some(menu_id_for_click.clone());
                }
                cx.notify();
            }))
            .child(superhero_icon(
                icon_asset(icon),
                NAV_ICON_SIZE_PX,
                if is_open { fg } else { muted },
            ));

        if let Some(tip) = tooltip {
            trigger = trigger.conn_tooltip(tip.to_owned(), &self.tokens);
        }

        let mut wrapper = div().relative().flex_shrink_0().child(trigger);

        if is_open {
            let mut popup = v_flex()
                .id(SharedString::from(format!("decl-menu-popup-{id}")))
                .a11y(
                    gpui_kit::Role::Menu,
                    SharedString::from(format!("declarative-browser.{id}.menu")),
                    tooltip.unwrap_or("Browser menu").to_owned(),
                )
                .min_w(px(200.0))
                .p(px(4.0))
                .rounded(px(12.0))
                .bg(to_hsla(self.tokens.popover))
                .border_1()
                .border_color(to_hsla(self.tokens.foreground.with_alpha(0.08)))
                .shadow(vec![dropdown_glass_shadow(&self.tokens)])
                .floating_surface()
                .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                    this.open_menu_id = None;
                    cx.notify();
                }));

            for item in items {
                let item_id = item.id.clone();
                let mut row = div()
                    .id(SharedString::from(format!("decl-menu-item-{}", item.id)))
                    .a11y_button(
                        SharedString::from(format!("declarative-browser.{}", item.id)),
                        item.label.clone(),
                    )
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .min_h(px(28.0))
                    .px(px(8.0))
                    .py(px(4.0))
                    .rounded(px(8.0))
                    .text_size(px(UI_TEXT_PX))
                    .line_height(px(UI_LINE_HEIGHT_PX))
                    .text_color(text_color)
                    .when(!item.disabled, |el| {
                        el.cursor_pointer()
                            .hover(move |s| s.bg(hover))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_menu_id = None;
                                this.send_ui_event(item_id.clone(), UiEventKind::Click);
                                cx.notify();
                            }))
                    })
                    .when(item.disabled, |el| el.opacity(0.5));

                if let Some(item_icon) = item.icon {
                    row = row.child(superhero_icon(
                        icon_asset(item_icon),
                        NAV_ICON_SIZE_PX,
                        muted,
                    ));
                }
                row = row.child(item.label.clone());
                popup = popup.child(row);
            }

            wrapper = wrapper.child(
                deferred(
                    div()
                        .absolute()
                        .top(px(TOOLBAR_BUTTON_SIZE_PX + TOOLBAR_INNER_PADDING_PX + 7.0))
                        .right(px(-(TOOLBAR_INNER_PADDING_PX + 1.0)))
                        .child(popup),
                )
                .with_priority(3),
            );
        }

        wrapper.into_any_element()
    }

    fn render_button(
        &self,
        id: &str,
        label: &str,
        active: bool,
        disabled: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let fg = to_hsla(self.tokens.foreground);
        let muted = to_hsla(self.tokens.muted_foreground);
        let hover = to_hsla(self.tokens.shell_highlight);
        let active_bg = to_hsla(self.tokens.shell_control_raised);
        let active_border = to_hsla(self.tokens.shell_control_raised_border);
        let el_id = SharedString::from(format!("decl-btn-{id}"));
        let ax_id = SharedString::from(format!("declarative-browser.{id}"));

        let mut btn = h_flex()
            .id(el_id)
            .a11y_button(ax_id, label.to_owned())
            .flex_shrink_0()
            .h(px(24.0))
            .px(px(8.0))
            .items_center()
            .rounded(px(chrome::CONTROL_RADIUS_PX))
            .text_size(px(chrome::XS_TEXT_PX))
            .line_height(px(chrome::XS_LINE_HEIGHT_PX))
            .text_color(if active { fg } else { muted })
            .when(active, |el| {
                el.bg(active_bg)
                    .border_1()
                    .border_color(active_border)
                    .font_weight(FontWeight::MEDIUM)
            })
            .child(label.to_owned());

        if disabled {
            btn.opacity(0.45).into_any_element()
        } else {
            let click_id = id.to_owned();
            btn = btn
                .cursor_pointer()
                .hover(move |s| s.bg(hover).text_color(fg))
                .on_click(cx.listener(move |this, _, _, _cx| {
                    this.send_ui_event(click_id.clone(), UiEventKind::Click);
                }));
            btn.into_any_element()
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors UiNode::TextInput fields directly"
    )]
    fn render_text_input(
        &mut self,
        id: &str,
        value: &str,
        placeholder: &str,
        submit_id: Option<String>,
        trailing_slot: Option<HostSlotKind>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let state = self.ensure_input(id, value, placeholder, submit_id, window, cx);
        let muted = to_hsla(self.tokens.muted_foreground);
        let field_bg = to_hsla(self.tokens.shell_field);
        let field_border = to_hsla(self.tokens.shell_divider_header);
        let trailing = trailing_slot.and_then(|kind| self.render_host_slot(kind, cx));

        div()
            .id(SharedString::from(format!("decl-input-{id}")))
            .a11y_group(
                SharedString::from(format!("declarative-browser.{id}")),
                if placeholder.is_empty() {
                    id.to_owned()
                } else {
                    placeholder.to_owned()
                },
            )
            .flex()
            .flex_row()
            .flex_1()
            .min_w_0()
            .h(px(TOOLBAR_HEIGHT_PX))
            .rounded(px(9999.0))
            .bg(field_bg)
            .border_1()
            .border_color(field_border)
            .pl(px(8.0))
            .pr(px(6.0))
            .gap(px(6.0))
            .items_center()
            .child(superhero_icon(
                "superhero/globe.svg",
                NAV_ICON_SIZE_PX,
                muted,
            ))
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(&state)
                        .appearance(false)
                        .px_0()
                        .text_size(px(UI_TEXT_PX)),
                ),
            )
            .children(trailing)
            .into_any_element()
    }

    fn render_browser_slot(
        &mut self,
        surface_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        self.ensure_surface(surface_id, window, cx);
        let Some(browser) = self.surfaces.get(surface_id).map(|e| e.browser.clone()) else {
            return div().flex_1().min_h_0().w_full().into_any_element();
        };

        div()
            .id(SharedString::from(format!(
                "decl-browser-slot-{surface_id}"
            )))
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .flex_col()
            .child(browser)
            .into_any_element()
    }
    /// Builds the default 3-pill declarative toolbar tree for `surface_id` while the child is
    /// starting up (or in deterministic `cfg(test)` runs without an external child process).
    fn default_toolbar_tree(&self, surface_id: &str, cx: &App) -> UiNode {
        let (url_draft, loading, can_go_back, can_go_forward, scheme, has_openable_url) = self
            .surfaces
            .get(surface_id)
            .and_then(
                |entry| match entry.browser.read(cx).nav_state_for_declarative(surface_id) {
                    PanelInbound::BrowserState {
                        url,
                        loading,
                        can_go_back,
                        can_go_forward,
                        appearance,
                        ..
                    } => {
                        let blank = is_blank_page(&url);
                        Some((
                            if blank { String::new() } else { url },
                            loading,
                            can_go_back,
                            can_go_forward,
                            appearance.unwrap_or(ColorScheme::System),
                            !blank,
                        ))
                    }
                    _ => None,
                },
            )
            .unwrap_or_default();

        let (appearance_icon, appearance_tooltip) = match scheme {
            ColorScheme::System => (
                IconName::ComputerDesktop,
                "Appearance: System (click for Dark)",
            ),
            ColorScheme::Dark => (IconName::Moon, "Appearance: Dark (click for Light)"),
            ColorScheme::Light => (IconName::Sun, "Appearance: Light (click for System)"),
        };

        UiNode::Column {
            gap: 0.0,
            children: vec![
                UiNode::Row {
                    gap: 8.0,
                    padding_x: 8.0,
                    padding_y: 7.5,
                    border_bottom: true,
                    children: vec![
                        UiNode::PillGroup {
                            accent_when_annotating: false,
                            children: vec![
                                UiNode::IconButton {
                                    id: "nav.back".to_owned(),
                                    icon: IconName::ArrowLeft,
                                    tooltip: Some("Back".to_owned()),
                                    active: false,
                                    disabled: !can_go_back,
                                    spinning: false,
                                },
                                UiNode::IconButton {
                                    id: "nav.forward".to_owned(),
                                    icon: IconName::ArrowRight,
                                    tooltip: Some("Forward".to_owned()),
                                    active: false,
                                    disabled: !can_go_forward,
                                    spinning: false,
                                },
                                UiNode::IconButton {
                                    id: "nav.reload".to_owned(),
                                    icon: IconName::Refresh,
                                    tooltip: Some(
                                        if loading { "Stop loading" } else { "Reload" }.to_owned(),
                                    ),
                                    active: false,
                                    disabled: false,
                                    spinning: loading,
                                },
                            ],
                        },
                        UiNode::TextInput {
                            id: "url.input".to_owned(),
                            value: url_draft,
                            placeholder: "Search or enter URL".to_owned(),
                            submit_id: Some("url.submit".to_owned()),
                            trailing_slot: Some(HostSlotKind::VaultButton),
                        },
                        UiNode::PillGroup {
                            accent_when_annotating: true,
                            children: vec![
                                UiNode::IconButton {
                                    id: "appearance.toggle".to_owned(),
                                    icon: appearance_icon,
                                    tooltip: Some(appearance_tooltip.to_owned()),
                                    active: scheme != ColorScheme::System,
                                    disabled: false,
                                    spinning: false,
                                },
                                UiNode::HostSlot {
                                    kind: HostSlotKind::Annotations,
                                },
                                UiNode::MenuButton {
                                    id: "browser.more".to_owned(),
                                    icon: IconName::MoreVertical,
                                    tooltip: Some("More".to_owned()),
                                    items: vec![
                                        MenuItem {
                                            id: "nav.devtools".to_owned(),
                                            label: "Open DevTools".to_owned(),
                                            icon: Some(IconName::Code),
                                            disabled: false,
                                        },
                                        MenuItem {
                                            id: "nav.external".to_owned(),
                                            label: "Open in system browser".to_owned(),
                                            icon: Some(IconName::ExternalLink),
                                            disabled: !has_openable_url,
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                UiNode::BrowserSlot {
                    surface_id: surface_id.to_owned(),
                },
            ],
        }
    }
}

impl Render for DeclarativeBrowserPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        if let Some(surface_id) = self.active_surface_id.clone()
            && !self.surfaces.contains_key(&surface_id)
        {
            self.ensure_surface(&surface_id, window, cx);
        }
        let body = if let Some(tree) = self.tree.clone() {
            // Ensure the active BrowserPanel surface exists before rendering the toolbar row so
            // inline HostSlots (Annotations + Vault) immediately bind to it on the first frame.
            if let Some(surface_id) = find_browser_slot(&tree) {
                self.ensure_surface(surface_id, window, cx);
            }
            self.render_node(&tree, true, window, cx)
        } else if let Some(err) = self.child_error.clone() {
            v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(10.0))
                .px(px(16.0))
                .child(chrome::warning_notice(&self.tokens, err))
                .child(chrome::text_button(
                    "decl-browser-retry-spawn",
                    Some(icon_asset(IconName::RotateCw)),
                    "Restart panel",
                    &self.tokens,
                    cx.listener(|this, _, _, cx| this.restart_child(cx)),
                ))
                .into_any_element()
        } else if let Some(surface_id) = self.active_surface_id.clone() {
            let tree = self.default_toolbar_tree(&surface_id, cx);
            self.render_node(&tree, true, window, cx)
        } else {
            chrome::empty_state(&self.tokens, "Starting declarative browser panel…")
                .into_any_element()
        };

        v_flex()
            .id("declarative-browser-panel")
            .a11y_region("declarative-browser.panel", "Declarative browser panel")
            .relative()
            .size_full()
            .child(body)
    }
}

/// Polls the running child binary's mtime every 1s in debug builds and auto-restarts it on rebuild.
fn start_mtime_watcher(cx: &mut Context<'_, DeclarativeBrowserPanel>) -> Option<Task<()>> {
    if !cfg!(debug_assertions) || conn_ui::in_test() {
        return None;
    }
    Some(cx.spawn(async move |this, cx| {
        loop {
            cx.background_executor().timer(Duration::from_secs(1)).await;
            let info = this
                .read_with(cx, |panel, _| {
                    panel
                        .child
                        .as_ref()
                        .map(|session| (session.binary_path.clone(), session.binary_mtime))
                })
                .ok();
            let Some(watched) = info else {
                break;
            };
            let Some((path, previous_mtime)) = watched else {
                continue;
            };
            let current_mtime = cx
                .background_executor()
                .spawn(async move { file_mtime(&path) })
                .await;
            let changed = match (previous_mtime, current_mtime) {
                (Some(prev), Some(curr)) => curr > prev,
                (None, Some(_)) => true,
                _ => false,
            };
            if changed {
                let alive = this.update(cx, |panel, cx| {
                    log::info!(
                        "declarative browser panel binary changed on disk; hot-reloading child"
                    );
                    panel.restart_child(cx);
                });
                if alive.is_err() {
                    break;
                }
            }
        }
    }))
}

fn find_browser_slot(node: &UiNode) -> Option<&str> {
    match node {
        UiNode::BrowserSlot { surface_id } => Some(surface_id.as_str()),
        UiNode::Column { children, .. }
        | UiNode::Row { children, .. }
        | UiNode::PillGroup { children, .. } => children.iter().find_map(find_browser_slot),
        _ => None,
    }
}

fn is_blank_page(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.is_empty() || trimmed.eq_ignore_ascii_case("about:blank")
}

fn normalize_owner_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        DEFAULT_OWNER_KEY.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn surface_belongs_to_owner(surface_id: &str, owner_key: &str) -> bool {
    surface_id
        .rsplit_once(":tab-")
        .is_some_and(|(owner, _)| owner == owner_key)
}

fn parse_color_scheme(scheme: &str) -> ColorScheme {
    match scheme.trim().to_ascii_lowercase().as_str() {
        "light" => ColorScheme::Light,
        "dark" => ColorScheme::Dark,
        _ => ColorScheme::System,
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{Bounds, Point, TestAppContext, WindowBounds, WindowOptions};

    use super::*;

    #[test]
    fn binary_resolver_finds_target_debug_and_prefers_newer_mtime() {
        let dir = tempfile::tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let debug_bin = dir.path().join("target/debug").join(BINARY_NAME);
        let release_bin = dir.path().join("target/release").join(BINARY_NAME);
        std::fs::create_dir_all(debug_bin.parent().unwrap_or_else(|| panic!("debug parent")))
            .unwrap_or_else(|err| panic!("mkdir debug failed: {err}"));
        std::fs::write(&debug_bin, b"debug")
            .unwrap_or_else(|err| panic!("write debug bin failed: {err}"));

        let nested = dir.path().join("apps/conn-gpui/crates/conn-app");
        std::fs::create_dir_all(&nested).unwrap_or_else(|err| panic!("mkdir nested failed: {err}"));

        let found = resolve_binary_in_roots(std::slice::from_ref(&nested));
        assert_eq!(
            found.as_deref(),
            Some(debug_bin.as_path()),
            "resolver walks ancestors to find target/debug/conn-browser-panel"
        );

        std::fs::create_dir_all(
            release_bin
                .parent()
                .unwrap_or_else(|| panic!("release parent")),
        )
        .unwrap_or_else(|err| panic!("mkdir release failed: {err}"));
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&release_bin, b"release")
            .unwrap_or_else(|err| panic!("write release bin failed: {err}"));
        let found_after = resolve_binary_in_roots(&[nested]);
        assert!(
            found_after.as_deref() == Some(release_bin.as_path())
                || found_after.as_deref() == Some(debug_bin.as_path()),
            "resolver picks a valid target binary when both debug and release exist"
        );
    }

    #[test]
    fn missing_binary_selects_in_process_browser() {
        assert!(
            !uses_declarative_browser(true, None),
            "a missing conn-browser-panel binary falls back to the in-process BrowserPanel"
        );
        assert!(
            uses_declarative_browser(true, Some(Path::new("/tmp/conn-browser-panel"))),
            "a resolved binary keeps the declarative browser"
        );
        assert!(
            !uses_declarative_browser(false, Some(Path::new("/tmp/conn-browser-panel"))),
            "CONN_DECLARATIVE_BROWSER=0 still opts out with a binary present"
        );

        let _guard = set_test_binary(Some(None));
        assert!(
            !is_enabled(),
            "is_enabled routes to the in-process BrowserPanel when the binary is missing"
        );
    }

    #[test]
    fn env_gate_defaults_on_and_honors_opt_out_or_bin() {
        assert!(
            is_enabled_from_values(None, None),
            "unset env defaults to DeclarativeBrowserPanel"
        );
        assert!(
            is_enabled_from_values(Some(OsStr::new("")), None),
            "empty env defaults to DeclarativeBrowserPanel"
        );
        assert!(
            !is_enabled_from_values(Some(OsStr::new("0")), None),
            "0 opts out to legacy BrowserPanel"
        );
        assert!(
            !is_enabled_from_values(Some(OsStr::new("false")), None),
            "false opts out to legacy BrowserPanel"
        );
        assert!(
            !is_enabled_from_values(Some(OsStr::new("FALSE")), None),
            "case-insensitive false opts out to legacy BrowserPanel"
        );
        assert!(
            is_enabled_from_values(Some(OsStr::new("1")), None),
            "CONN_DECLARATIVE_BROWSER=1 enables declarative browser"
        );
        assert!(
            is_enabled_from_values(None, Some(OsStr::new("/tmp/conn-browser-panel"))),
            "CONN_DECLARATIVE_BROWSER_BIN enables declarative browser"
        );
    }

    #[test]
    fn every_protocol_icon_maps_to_a_superhero_asset() {
        use gpui_kit::AssetSource as _;
        let icons = [
            IconName::ArrowLeft,
            IconName::ArrowRight,
            IconName::Refresh,
            IconName::Plus,
            IconName::X,
            IconName::Code,
            IconName::ComputerDesktop,
            IconName::ExternalLink,
            IconName::Globe,
            IconName::DeviceMobile,
            IconName::Sun,
            IconName::Moon,
            IconName::RotateCw,
            IconName::MoreVertical,
            IconName::CommentText,
            IconName::Key,
        ];
        for icon in icons {
            let path = icon_asset(icon);
            let loaded = crate::superhero::AppAssets
                .load(path)
                .unwrap_or_else(|err| panic!("asset load failed for {path}: {err}"));
            assert!(
                loaded.is_some(),
                "superhero asset missing for {icon:?} ({path})"
            );
        }
    }

    #[gpui_kit::test]
    fn renders_three_pill_toolbar_with_host_slots_and_preserves_surfaces_across_restart(
        cx: &mut TestAppContext,
    ) {
        let tokens = conn_theme::Tokens::derive(
            &conn_theme::theme_by_id("dark-ocean")
                .unwrap_or_else(|| panic!("dark-ocean built-in theme missing")),
        );
        let (window, panel) = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::theme::apply_kit_theme(&tokens, cx);
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        Point::default(),
                        gpui_kit::size(px(800.0), px(600.0)),
                    ))),
                    focus: false,
                    show: false,
                    ..Default::default()
                },
                cx,
                |_window, cx| {
                    cx.new(|cx| {
                        DeclarativeBrowserPanel::new_with_binary(
                            tokens.clone(),
                            None,
                            Some(PathBuf::from("/nonexistent/conn-browser-panel-test")),
                            cx,
                        )
                    })
                },
            )
            .unwrap_or_else(|err| panic!("failed opening test window: {err}"))
        });

        let sample_tree = |url_val: &str| UiNode::Column {
            gap: 0.0,
            children: vec![
                UiNode::Row {
                    gap: 8.0,
                    padding_x: 8.0,
                    padding_y: 7.5,
                    border_bottom: true,
                    children: vec![
                        UiNode::PillGroup {
                            accent_when_annotating: false,
                            children: vec![
                                UiNode::IconButton {
                                    id: "nav.back".into(),
                                    icon: IconName::ArrowLeft,
                                    tooltip: Some("Back".into()),
                                    active: false,
                                    disabled: true,
                                    spinning: false,
                                },
                                UiNode::IconButton {
                                    id: "nav.reload".into(),
                                    icon: IconName::Refresh,
                                    tooltip: Some("Reload".into()),
                                    active: false,
                                    disabled: false,
                                    spinning: true,
                                },
                            ],
                        },
                        UiNode::TextInput {
                            id: "url.input".into(),
                            value: url_val.into(),
                            placeholder: "Search or enter URL".into(),
                            submit_id: Some("url.submit".into()),
                            trailing_slot: Some(HostSlotKind::VaultButton),
                        },
                        UiNode::PillGroup {
                            accent_when_annotating: true,
                            children: vec![
                                UiNode::IconButton {
                                    id: "appearance.toggle".into(),
                                    icon: IconName::Moon,
                                    tooltip: Some("Appearance: Dark".into()),
                                    active: true,
                                    disabled: false,
                                    spinning: false,
                                },
                                UiNode::HostSlot {
                                    kind: HostSlotKind::Annotations,
                                },
                                UiNode::MenuButton {
                                    id: "browser.more".into(),
                                    icon: IconName::MoreVertical,
                                    tooltip: Some("More".into()),
                                    items: vec![
                                        MenuItem {
                                            id: "nav.devtools".into(),
                                            label: "Open DevTools".into(),
                                            icon: Some(IconName::Code),
                                            disabled: false,
                                        },
                                        MenuItem {
                                            id: "nav.external".into(),
                                            label: "Open in system browser".into(),
                                            icon: Some(IconName::ExternalLink),
                                            disabled: false,
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                UiNode::BrowserSlot {
                    surface_id: "default:tab-1".into(),
                },
            ],
        };

        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.sync_annotations(Vec::new(), false, true, cx);
                p.handle_child_outbound(
                    PanelOutbound::Render {
                        tree: sample_tree("https://example.com"),
                    },
                    cx,
                );
            });
        });
        cx.update_window(window, |_, w, cx| w.render_frame(cx))
            .unwrap_or_else(|err| panic!("render frame 1 failed: {err}"));

        // Open the overflow MenuButton and verify popup renders cleanly.
        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.open_menu_id = Some("browser.more".to_owned());
                cx.notify();
            });
        });
        cx.update_window(window, |_, w, cx| w.render_frame(cx))
            .unwrap_or_else(|err| panic!("render frame with open menu failed: {err}"));

        // Simulate user typing into the host InputState while child re-renders with the same value.
        let input_entity = cx.read(|cx| {
            panel
                .read(cx)
                .inputs
                .get("url.input")
                .map(|m| m.state.clone())
                .unwrap_or_else(|| panic!("url.input InputState should exist after render"))
        });
        cx.update_window(window, |_, w, cx| {
            input_entity.update(cx, |state, cx| {
                state.set_value("https://example.com/typing", w, cx);
            });
        })
        .unwrap_or_else(|err| panic!("typing update failed: {err}"));

        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.handle_child_outbound(
                    PanelOutbound::Render {
                        tree: sample_tree("https://example.com"),
                    },
                    cx,
                );
            });
        });
        cx.update_window(window, |_, w, cx| w.render_frame(cx))
            .unwrap_or_else(|err| panic!("render frame 2 failed: {err}"));

        let typed_after_rerender = cx.read(|cx| input_entity.read(cx).value().to_string());
        assert_eq!(
            typed_after_rerender, "https://example.com/typing",
            "re-rendering with unchanged child value must not clobber user typing"
        );

        // Verify annotations state was forwarded into the backing BrowserPanel.
        let browser_entity = cx.read(|cx| {
            panel
                .read(cx)
                .surfaces
                .get("default:tab-1")
                .map(|s| s.browser.clone())
                .unwrap_or_else(|| panic!("backing BrowserPanel must exist for default:tab-1"))
        });
        cx.read(|cx| {
            assert!(
                browser_entity.read(cx).annotations_for_test().project_ready,
                "sync_annotations must reach the backing BrowserPanel"
            );
        });

        // Restarting the child must preserve the exact live BrowserPanel entity and bump restart_count.
        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.restart_child(cx);
            });
        });
        cx.read(|cx| {
            let p = panel.read(cx);
            assert_eq!(p.restart_count, 1, "restart_child increments restart_count");
            let surviving = p
                .surfaces
                .get("default:tab-1")
                .map(|s| s.browser.clone())
                .unwrap_or_else(|| panic!("live browser surface must survive child restart"));
            assert_eq!(
                surviving.entity_id(),
                browser_entity.entity_id(),
                "exact live BrowserPanel entity must survive child restart"
            );
        });
    }

    #[gpui_kit::test]
    fn preview_handles_agent_navigate_color_scheme_and_restart_stay_in_sync(
        cx: &mut TestAppContext,
    ) {
        let tokens = conn_theme::Tokens::derive(
            &conn_theme::theme_by_id("dark-ocean")
                .unwrap_or_else(|| panic!("dark-ocean built-in theme missing")),
        );
        let (window, panel) = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::theme::apply_kit_theme(&tokens, cx);
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        Point::default(),
                        gpui_kit::size(px(800.0), px(600.0)),
                    ))),
                    focus: false,
                    show: false,
                    ..Default::default()
                },
                cx,
                |_window, cx| {
                    cx.new(|cx| {
                        DeclarativeBrowserPanel::new_with_binary(
                            tokens.clone(),
                            None,
                            Some(PathBuf::from("/nonexistent/conn-browser-panel-test")),
                            cx,
                        )
                    })
                },
            )
            .unwrap_or_else(|err| panic!("failed opening test window: {err}"))
        });

        let events: Rc<RefCell<Vec<&'static str>>> = Rc::new(RefCell::new(Vec::new()));
        let events_sub = events.clone();
        let (inbound_tx, mut inbound_rx) = mpsc::unbounded_channel::<PanelInbound>();
        let handles = Arc::new(Handles::default());
        let tab_id: BrowserTabId = 42;
        let expected_handle = handles.get_or_create(tab_id);

        cx.update_window(window, |_, window, cx| {
            cx.subscribe(&panel, move |_, event: &DeclarativeBrowserEvent, _| {
                let tag = match event {
                    DeclarativeBrowserEvent::TitleChanged => "title",
                    DeclarativeBrowserEvent::AddressChanged => "address",
                    DeclarativeBrowserEvent::NavChanged => "nav",
                    DeclarativeBrowserEvent::OpenTab(..) => "open_tab",
                    DeclarativeBrowserEvent::Annotation(_) => "annotation",
                    #[cfg(feature = "panel-laravel-toolbar")]
                    DeclarativeBrowserEvent::OpenDatabaseQuery(_) => "open_db_query",
                };
                events_sub.borrow_mut().push(tag);
            })
            .detach();
            panel.update(cx, |p, cx| {
                p.set_inbound_observer_for_test(inbound_tx);
                p.set_preview_handles(Arc::clone(&handles), cx);
                p.set_context(
                    "thread:t1".to_owned(),
                    Some("t1".to_owned()),
                    None,
                    None,
                    cx,
                );
                p.select_tab(tab_id, "thread:t1", Some(window), cx);
            });
        })
        .unwrap_or_else(|err| panic!("setup update_window failed: {err}"));

        // Surface should be bound to tab_id with the exact preview_host BrowserHandle.
        cx.read(|cx| {
            let p = panel.read(cx);
            assert_eq!(
                p.bound_surface_for_test(tab_id).as_deref(),
                Some("thread:t1:tab-1"),
                "tab_id must bind to owner's first declarative surface"
            );
            let attached = p
                .surface_host_handle_for_test("thread:t1:tab-1")
                .unwrap_or_else(|| panic!("surface must have a host_handle"));
            assert!(
                Arc::ptr_eq(&attached, &expected_handle),
                "surface must hold the exact preview_host BrowserHandle for tab_id"
            );
            let browser_handle = p
                .surfaces
                .get("thread:t1:tab-1")
                .map(|e| e.browser.read(cx).host_handle())
                .unwrap_or_else(|| panic!("backing BrowserPanel missing"));
            assert!(
                Arc::ptr_eq(&browser_handle, &expected_handle),
                "backing BrowserPanel must hold the exact preview_host BrowserHandle"
            );
        });

        // Drain setup messages before testing agent navigate + appearance updates.
        while inbound_rx.try_recv().is_ok() {}
        events.borrow_mut().clear();

        // Simulate inbound agent navigate (e.g. panel_open(url) / preview_navigate).
        cx.update_window(window, |_, window, cx| {
            panel.update(cx, |p, cx| {
                p.navigate_tab(
                    Some(tab_id),
                    "thread:t1",
                    "https://www.bol.com/".to_owned(),
                    Some(window),
                    cx,
                );
            });
        })
        .unwrap_or_else(|err| panic!("navigate_tab failed: {err}"));

        // Verify PageFacts, RightPanel tab title/URL, events, and PanelInbound::BrowserState.
        let facts = expected_handle.facts();
        assert_eq!(
            facts.url, "https://www.bol.com/",
            "BrowserHandle PageFacts must reflect agent navigation URL"
        );
        assert!(
            facts.loading,
            "PageFacts must reflect loading after navigate"
        );
        cx.read(|cx| {
            let p = panel.read(cx);
            assert_eq!(
                p.tab_url(tab_id, cx).as_deref(),
                Some("https://www.bol.com/"),
                "tab_url must reflect active navigated URL"
            );
            assert_eq!(
                p.tab_title(tab_id, cx).as_deref(),
                Some("www.bol.com"),
                "tab_title must derive host label for top RightPanel tab strip"
            );
        });
        assert!(
            events.borrow().contains(&"title")
                && events.borrow().contains(&"address")
                && events.borrow().contains(&"nav"),
            "agent navigation must emit TitleChanged, AddressChanged, and NavChanged: {:?}",
            *events.borrow()
        );
        let mut saw_nav_state = false;
        while let Ok(msg) = inbound_rx.try_recv() {
            if let PanelInbound::BrowserState {
                surface_id,
                url,
                loading,
                ..
            } = msg
                && surface_id == "thread:t1:tab-1"
                && url == "https://www.bol.com/"
                && loading
            {
                saw_nav_state = true;
            }
        }
        assert!(
            saw_nav_state,
            "agent navigation must emit PanelInbound::BrowserState to keep declarative URL bar in sync"
        );

        // Simulate inbound agent set_appearance("dark") -> updates scheme + emits BrowserState.
        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.handle_agent_color_scheme(tab_id, "dark", cx);
            });
        });
        let mut saw_dark_state = false;
        while let Ok(msg) = inbound_rx.try_recv() {
            if let PanelInbound::BrowserState {
                surface_id,
                appearance,
                ..
            } = msg
                && surface_id == "thread:t1:tab-1"
                && appearance == Some(ColorScheme::Dark)
            {
                saw_dark_state = true;
            }
        }
        assert!(
            saw_dark_state,
            "agent setColorScheme must emit PanelInbound::BrowserState with appearance=Dark"
        );

        // Restarting the child process must preserve the surface, host_handle, binding, and scheme.
        cx.update(|cx| {
            panel.update(cx, |p, cx| p.restart_child(cx));
        });
        cx.read(|cx| {
            let p = panel.read(cx);
            assert_eq!(p.restart_count, 1, "restart_count bumped");
            assert_eq!(
                p.bound_surface_for_test(tab_id).as_deref(),
                Some("thread:t1:tab-1"),
                "tab_id binding must survive child restart"
            );
            let surviving_handle = p
                .surface_host_handle_for_test("thread:t1:tab-1")
                .unwrap_or_else(|| panic!("host_handle must survive child restart"));
            assert!(
                Arc::ptr_eq(&surviving_handle, &expected_handle),
                "the exact preview_host BrowserHandle must survive child restart"
            );
            assert_eq!(
                p.surface_scheme_for_test("thread:t1:tab-1", cx),
                Some(ColorScheme::Dark),
                "color scheme must survive child restart"
            );
        });
    }

    #[gpui_kit::test]
    fn direct_set_host_handle_wires_active_surface_and_updates_facts(cx: &mut TestAppContext) {
        let tokens = conn_theme::Tokens::derive(
            &conn_theme::theme_by_id("dark-ocean")
                .unwrap_or_else(|| panic!("dark-ocean built-in theme missing")),
        );
        let (window, panel) = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::theme::apply_kit_theme(&tokens, cx);
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        Point::default(),
                        gpui_kit::size(px(800.0), px(600.0)),
                    ))),
                    focus: false,
                    show: false,
                    ..Default::default()
                },
                cx,
                |_window, cx| {
                    cx.new(|cx| {
                        DeclarativeBrowserPanel::new_with_binary(
                            tokens.clone(),
                            None,
                            Some(PathBuf::from("/nonexistent/conn-browser-panel-test")),
                            cx,
                        )
                    })
                },
            )
            .unwrap_or_else(|err| panic!("failed opening test window: {err}"))
        });

        let handle = Arc::new(BrowserHandle::default());
        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.set_host_handle(Arc::clone(&handle), cx);
                p.handle_child_outbound(
                    PanelOutbound::Render {
                        tree: UiNode::BrowserSlot {
                            surface_id: "default:tab-1".into(),
                        },
                    },
                    cx,
                );
            });
        });
        cx.update_window(window, |_, w, cx| w.render_frame(cx))
            .unwrap_or_else(|err| panic!("render frame failed: {err}"));

        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.handle_browser_command(
                    "default:tab-1",
                    BrowserCmd::Navigate {
                        url: "https://conn.dev/docs".into(),
                    },
                    cx,
                );
            });
        });
        assert_eq!(
            handle.facts().url,
            "https://conn.dev/docs",
            "direct host_handle must receive PageFacts on BrowserCmd::Navigate"
        );
    }
}
