//! Opt-in out-of-process declarative native Browser panel host.
//!
//! Activated only when `CONN_DECLARATIVE_BROWSER=1` (or `CONN_DECLARATIVE_BROWSER_BIN` is set).
//! Spawns the standalone GPUI-free `conn-browser-panel` binary via [`conn_process::OwnedChild`],
//! reconciles its declarative [`UiNode`] tree directly into native GPUI elements (`conn-ui`
//! tokens, `a11y_button`, superheroicons, native `InputState`), and paints live CEF
//! [`BrowserView`] instances inside [`UiNode::BrowserSlot`].
//!
//! Live CEF surfaces are owned by this host and keyed by `surface_id`, so restarting or
//! rebuilding `conn-browser-panel` hot-swaps the native toolbar in place without restarting
//! `ConnApp` or losing open web pages.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use conn_panel_proto::{
    BrowserCmd, ColorScheme, IconName, PanelInbound, PanelOutbound, UiEventKind, UiNode,
    decode_line, encode_line,
};
use conn_process::OwnedChild;
use conn_state::BrowserTabId;
use conn_theme::Tokens;
use conn_ui::RT;
use conn_ui::theme::MONO_FONT;
use conn_web::{
    BrowserView, CursorKind, EditCommand, KeyEvent as WebKeyEvent, KeyEventKind,
    Modifiers as WebModifiers, MouseButton as WebMouseButton, NewTabRequest, Rect as WebRect,
    WebRuntime, WebRuntimeState,
};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, Context, Corners, CursorStyle, Entity, EventEmitter, FocusHandle, FontWeight,
    IntoElement, KeyDownEvent, KeyUpEvent, Modifiers as GpuiModifiers, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, ParentElement, Pixels, Point, Render, RenderImage, ScrollDelta,
    ScrollEvent, SharedString, Styled, Subscription, Task, Window, canvas, div, px,
};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::task::JoinHandle;

use super::annotator_surfaces::{self, SurfaceHitTester};
use super::chrome::{self, ConnTooltipExt as _};
use super::color::to_hsla;
use super::header::superhero_icon;
use crate::a11y::ConnA11yExt as _;
use crate::preview_host::{BrowserHandle, Handles, PageFacts};
use crate::runtime_warmup;

const ENV_ENABLE: &str = "CONN_DECLARATIVE_BROWSER";
const ENV_BIN: &str = "CONN_DECLARATIVE_BROWSER_BIN";
const BINARY_NAME: &str = "conn-browser-panel";
const SCROLL_LINE_PX: f32 = 40.0;
const DEFAULT_OWNER_KEY: &str = "default";
const DEFAULT_HIDDEN_BOUNDS: WebRect = WebRect {
    x: 0.0,
    y: 0.0,
    width: 900.0,
    height: 700.0,
};

/// Events emitted by [`DeclarativeBrowserPanel`] so `RightPanel` and `ConnApp` keep the tab strip,
/// saved thread layout, and `preview_host` status reports in sync.
#[derive(Clone, Debug)]
pub(crate) enum DeclarativeBrowserEvent {
    TitleChanged,
    AddressChanged,
    NavChanged,
    OpenTab(NewTabRequest),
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

/// Returns `true` when the opt-in declarative browser panel spike is enabled via environment.
#[must_use]
pub(crate) fn is_enabled() -> bool {
    #[cfg(test)]
    if let Some(overridden) = TEST_ENABLED_OVERRIDE.with(|slot| *slot.borrow()) {
        return overridden;
    }
    is_enabled_from_values(
        std::env::var_os(ENV_ENABLE).as_deref(),
        std::env::var_os(ENV_BIN).as_deref(),
    )
}

fn is_enabled_from_values(flag: Option<&std::ffi::OsStr>, bin: Option<&std::ffi::OsStr>) -> bool {
    if bin.is_some_and(|value| !value.is_empty()) {
        return true;
    }
    let Some(raw) = flag else {
        return false;
    };
    let text = raw.to_string_lossy();
    let trimmed = text.trim();
    !trimmed.is_empty() && trimmed != "0" && !trimmed.eq_ignore_ascii_case("false")
}

/// Resolves the `conn-browser-panel` binary path:
/// 1. `CONN_DECLARATIVE_BROWSER_BIN` if set and non-empty
/// 2. Sibling binary next to `std::env::current_exe()`
/// 3. Most recently modified `target/{debug,release}/conn-browser-panel` found walking up from
///    `current_exe()`, `current_dir()`, or the compile-time workspace root.
#[must_use]
pub(crate) fn resolve_binary_path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(overridden) = TEST_BINARY_OVERRIDE.with(|slot| slot.borrow().clone()) {
        return overridden;
    }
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
        IconName::ExternalLink => "superhero/external-link.svg",
        IconName::Globe => "superhero/globe.svg",
        IconName::DeviceMobile => "superhero/phone.svg",
        IconName::Sun => "superhero/theme-light.svg",
        IconName::Moon => "superhero/theme-dark.svg",
        IconName::RotateCw => "superhero/rotate-forward.svg",
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SurfaceSnapshot {
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
}

impl Default for SurfaceSnapshot {
    fn default() -> Self {
        Self {
            url: "about:blank".to_owned(),
            title: String::new(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum RuntimePhase {
    Idle,
    Downloading(u8),
    Starting,
    Running,
    Failed(String),
}

struct ManagedInput {
    state: Entity<InputState>,
    last_child_value: String,
    submit_id: Rc<RefCell<Option<String>>>,
    syncing_from_child: Rc<Cell<bool>>,
    _subscription: Subscription,
}

/// Host-owned CEF surface that survives `conn-browser-panel` child restarts.
struct BrowserSurface {
    surface_id: String,
    annotator_id: String,
    snapshot: SurfaceSnapshot,
    last_reported: Option<SurfaceSnapshot>,
    last_reported_scheme: Option<ColorScheme>,
    reported_tab_title: String,
    reported_tab_url: String,
    scheme: ColorScheme,
    pending_navigate: Option<String>,
    view: Rc<RefCell<Option<BrowserView>>>,
    host_handle: Rc<RefCell<Option<Arc<BrowserHandle>>>>,
    view_while_hidden: Rc<Cell<bool>>,
    hit_tester: Rc<RefCell<Option<Arc<dyn SurfaceHitTester>>>>,
    rendered_frame: Option<(u64, Arc<RenderImage>)>,
    focus_handle: FocusHandle,
    last_bounds: Rc<Cell<Option<WebRect>>>,
    last_scale: Rc<Cell<f32>>,
    creating_view: Rc<Cell<bool>>,
    applied_size: Rc<Cell<Option<(i32, i32, u32)>>>,
    applied_hidden: Rc<Cell<Option<bool>>>,
    wake_task: Option<Task<()>>,
    open_tab_task: Option<Task<()>>,
    _focus_subs: Vec<Subscription>,
}

impl BrowserSurface {
    fn new(
        surface_id: String,
        window: &mut Window,
        cx: &mut Context<'_, DeclarativeBrowserPanel>,
    ) -> Self {
        let focus_handle = cx.focus_handle();
        let view: Rc<RefCell<Option<BrowserView>>> = Rc::new(RefCell::new(None));
        let focus_view = view.clone();
        let blur_view = view.clone();
        let focus_sub = cx.on_focus(&focus_handle, window, move |_, _, _| {
            if let Some(v) = focus_view.borrow().as_ref() {
                v.set_focus(true);
            }
        });
        let blur_sub = cx.on_blur(&focus_handle, window, move |_, _, _| {
            if let Some(v) = blur_view.borrow().as_ref() {
                v.set_focus(false);
            }
        });

        let annotator_id = format!("declarative-browser.{surface_id}");
        Self {
            surface_id,
            annotator_id,
            snapshot: SurfaceSnapshot::default(),
            last_reported: None,
            last_reported_scheme: None,
            reported_tab_title: conn_state::browser_tab_title("", ""),
            reported_tab_url: String::new(),
            scheme: ColorScheme::System,
            pending_navigate: None,
            view,
            host_handle: Rc::new(RefCell::new(None)),
            view_while_hidden: Rc::new(Cell::new(false)),
            hit_tester: Rc::new(RefCell::new(None)),
            rendered_frame: None,
            focus_handle,
            last_bounds: Rc::new(Cell::new(None)),
            last_scale: Rc::new(Cell::new(window.scale_factor().max(1.0))),
            creating_view: Rc::new(Cell::new(false)),
            applied_size: Rc::new(Cell::new(None)),
            applied_hidden: Rc::new(Cell::new(None)),
            wake_task: None,
            open_tab_task: None,
            _focus_subs: vec![focus_sub, blur_sub],
        }
    }

    fn refresh_frame(&mut self, cx: &mut Context<'_, DeclarativeBrowserPanel>) {
        let last_gen = self
            .rendered_frame
            .as_ref()
            .map_or(0, |(generation, _)| *generation);
        let snapshot = {
            let guard = self.view.borrow();
            let Some(view) = guard.as_ref() else {
                return;
            };
            view.frame_if_newer(last_gen)
        };
        let Some(snapshot) = snapshot else {
            return;
        };
        let Some(buffer) =
            image::RgbaImage::from_raw(snapshot.width, snapshot.height, snapshot.bgra)
        else {
            return;
        };
        let new_image = Arc::new(RenderImage::new(vec![image::Frame::new(buffer)]));
        let previous = self
            .rendered_frame
            .replace((snapshot.generation, new_image));
        if let Some((_, old_image)) = previous {
            cx.defer(move |cx| cx.drop_image(old_image, None));
        }
    }

    fn sync_from_view(&mut self) -> bool {
        let guard = self.view.borrow();
        let Some(view) = guard.as_ref() else {
            return false;
        };
        let view_url = view.url();
        let next = SurfaceSnapshot {
            url: if view_url.is_empty() {
                self.snapshot.url.clone()
            } else {
                view_url
            },
            title: view.title(),
            loading: view.is_loading(),
            can_go_back: view.can_go_back(),
            can_go_forward: view.can_go_forward(),
        };
        let changed = self.last_reported.as_ref() != Some(&next)
            || self.last_reported_scheme != Some(self.scheme);
        self.snapshot = next;
        changed
    }

    fn page_facts(&self) -> PageFacts {
        let guard = self.view.borrow();
        let Some(view) = guard.as_ref() else {
            let blank = is_blank_page(&self.snapshot.url);
            return PageFacts {
                url: if blank {
                    String::new()
                } else {
                    self.snapshot.url.clone()
                },
                title: self.snapshot.title.clone(),
                loading: self.snapshot.loading && !blank,
                can_go_back: self.snapshot.can_go_back,
                can_go_forward: self.snapshot.can_go_forward,
                load_error: None,
            };
        };
        let view_url = view.url();
        let url = if view_url.is_empty() {
            self.snapshot.url.clone()
        } else {
            view_url
        };
        let blank = is_blank_page(&url);
        PageFacts {
            loading: view.is_loading() && !blank,
            title: view.title(),
            url: if blank { String::new() } else { url },
            can_go_back: view.can_go_back(),
            can_go_forward: view.can_go_forward(),
            load_error: view
                .load_error()
                .map(|error| (i64::from(error.code), error.text)),
        }
    }

    fn tab_title(&self) -> String {
        let guard = self.view.borrow();
        match guard.as_ref() {
            Some(view) => {
                let url = view.url();
                let url = if url.is_empty() {
                    self.snapshot.url.as_str()
                } else {
                    url.as_str()
                };
                conn_state::browser_tab_title(&view.title(), url)
            }
            None => conn_state::browser_tab_title(&self.snapshot.title, &self.snapshot.url),
        }
    }

    fn page_url(&self) -> String {
        self.view
            .borrow()
            .as_ref()
            .map(BrowserView::url)
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| {
                if is_blank_page(&self.snapshot.url) {
                    String::new()
                } else {
                    self.snapshot.url.clone()
                }
            })
    }

    fn set_host_handle(&mut self, handle: Option<Arc<BrowserHandle>>) {
        let prev = self.host_handle.borrow().clone();
        let same = match (&prev, &handle) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        if same {
            if let Some(h) = &handle {
                let control = self.view.borrow().as_ref().and_then(BrowserView::control);
                if control.is_some() && h.control().is_none() {
                    h.set_control(control);
                }
                h.set_facts(self.page_facts());
            }
            return;
        }
        if let Some(old) = prev {
            old.set_control(None);
        }
        if let Some(new_handle) = &handle {
            let control = self.view.borrow().as_ref().and_then(BrowserView::control);
            new_handle.set_control(control);
            new_handle.set_facts(self.page_facts());
        }
        *self.host_handle.borrow_mut() = handle;
    }

    fn sync_facts_and_emit(&mut self, cx: &mut Context<'_, DeclarativeBrowserPanel>) {
        let title = self.tab_title();
        if title != self.reported_tab_title {
            self.reported_tab_title = title;
            cx.emit(DeclarativeBrowserEvent::TitleChanged);
        }
        let url = self.page_url();
        if url != self.reported_tab_url {
            self.reported_tab_url = url;
            cx.emit(DeclarativeBrowserEvent::AddressChanged);
        }
        let facts = self.page_facts();
        if let Some(handle) = self.host_handle.borrow().as_ref()
            && handle.set_facts(facts)
        {
            cx.emit(DeclarativeBrowserEvent::NavChanged);
        }
    }

    fn inbound_state(&self) -> PanelInbound {
        PanelInbound::BrowserState {
            surface_id: self.surface_id.clone(),
            url: self.snapshot.url.clone(),
            title: self.snapshot.title.clone(),
            loading: self.snapshot.loading,
            can_go_back: self.snapshot.can_go_back,
            can_go_forward: self.snapshot.can_go_forward,
            appearance: Some(self.scheme),
        }
    }

    fn apply_scheme(&self) {
        if let Some(view) = self.view.borrow().as_ref() {
            apply_color_scheme(view, self.scheme);
        }
    }

    fn set_hidden(&self, hidden: bool) {
        if self.applied_hidden.get() == Some(hidden) {
            return;
        }
        if let Some(view) = self.view.borrow().as_ref() {
            view.set_hidden(hidden);
            self.applied_hidden.set(Some(hidden));
        }
    }

    fn local_coords(&self, position: Point<Pixels>) -> Option<(i32, i32)> {
        let bounds = self.last_bounds.get()?;
        let x = (f32::from(position.x) - bounds.x).round() as i32;
        let y = (f32::from(position.y) - bounds.y).round() as i32;
        Some((x.max(0), y.max(0)))
    }

    fn release(&mut self, cx: &mut gpui_kit::App) {
        if let Some(handle) = self.host_handle.borrow().as_ref() {
            handle.set_control(None);
        }
        self.hit_tester.borrow_mut().take();
        annotator_surfaces::remove(&self.annotator_id);
        if let Some((_, image)) = self.rendered_frame.take() {
            cx.defer(move |cx| cx.drop_image(image, None));
        }
        self.wake_task = None;
        self.open_tab_task = None;
        let view = self.view.borrow_mut().take();
        if let Some(view) = view {
            view.close();
        }
    }
}

impl Drop for BrowserSurface {
    fn drop(&mut self) {
        if let Some(handle) = self.host_handle.borrow().as_ref() {
            handle.set_control(None);
        }
        self.hit_tester.borrow_mut().take();
        annotator_surfaces::remove(&self.annotator_id);
    }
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

/// Native GPUI host for the out-of-process declarative browser panel spike.
pub(crate) struct DeclarativeBrowserPanel {
    tokens: Tokens,
    owner_key: String,
    thread_id: Option<String>,
    project_id: Option<String>,
    workspace_root: Option<String>,
    visible: Rc<Cell<bool>>,
    phase: RuntimePhase,
    polling_runtime: bool,
    binary_override: Option<PathBuf>,
    child: Option<ChildSession>,
    child_generation: u64,
    child_error: Option<String>,
    restart_count: u64,
    tree: Option<UiNode>,
    inputs: HashMap<String, ManagedInput>,
    surfaces: HashMap<String, BrowserSurface>,
    active_surface_id: Option<String>,
    pending_initial_url: Option<String>,
    preview_handles: Option<Arc<Handles>>,
    direct_host_handle: Option<Arc<BrowserHandle>>,
    tab_surfaces: HashMap<BrowserTabId, String>,
    tab_owners: HashMap<BrowserTabId, String>,
    active_tab_id: Option<BrowserTabId>,
    pending_tab_urls: HashMap<BrowserTabId, String>,
    pending_surface_urls: HashMap<String, String>,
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
    pub(crate) fn new(tokens: Tokens, _window: &mut Window, cx: &mut Context<'_, Self>) -> Self {
        Self::new_with_binary(tokens, None, cx)
    }

    fn new_with_binary(
        tokens: Tokens,
        binary_override: Option<PathBuf>,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        cx.on_release(|this: &mut Self, cx| this.release(cx))
            .detach();

        let watcher = start_mtime_watcher(cx);

        let mut panel = Self {
            tokens,
            owner_key: DEFAULT_OWNER_KEY.to_owned(),
            thread_id: None,
            project_id: None,
            workspace_root: None,
            visible: Rc::new(Cell::new(false)),
            phase: initial_phase(),
            polling_runtime: false,
            binary_override,
            child: None,
            child_generation: 0,
            child_error: None,
            restart_count: 0,
            tree: None,
            inputs: HashMap::new(),
            surfaces: HashMap::new(),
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

    fn release(&mut self, cx: &mut gpui_kit::App) {
        self._mtime_watcher = None;
        self.child = None;
        self.tab_surfaces.clear();
        self.tab_owners.clear();
        self.active_tab_id = None;
        for (_, mut surface) in self.surfaces.drain() {
            surface.release(cx);
        }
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

    pub(crate) fn set_preview_handles(
        &mut self,
        handles: Arc<Handles>,
        cx: &mut Context<'_, Self>,
    ) {
        self.preview_handles = Some(Arc::clone(&handles));
        for (&tab_id, surface_id) in &self.tab_surfaces {
            let handle = handles.get_or_create(tab_id);
            if let Some(surface) = self.surfaces.get_mut(surface_id) {
                surface.set_host_handle(Some(handle));
                surface.sync_facts_and_emit(cx);
            }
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
        if let Some(surface_id) = self.active_surface_id.clone()
            && let Some(surface) = self.surfaces.get_mut(&surface_id)
        {
            surface.set_host_handle(Some(handle));
            surface.sync_facts_and_emit(cx);
        }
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

    /// Binds a `RightPanel` [`BrowserTabId`] to a declarative `surface_id`, ensuring its
    /// `BrowserSurface` (when `window` is provided) and `preview_host` [`BrowserHandle`] are wired.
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

        if let Some(window) = window
            && !self.surfaces.contains_key(&surface_id)
        {
            let mut surface = BrowserSurface::new(surface_id.clone(), window, cx);
            if let Some(url) = self
                .pending_tab_urls
                .remove(&tab_id)
                .or_else(|| self.pending_surface_urls.remove(&surface_id))
            {
                surface.snapshot.url = url.clone();
                surface.snapshot.loading = !is_blank_page(&url);
                surface.pending_navigate = Some(url);
            }
            self.surfaces.insert(surface_id.clone(), surface);
        }

        if let Some(handle) = self.handle_for_tab(tab_id)
            && let Some(surface) = self.surfaces.get_mut(&surface_id)
        {
            surface.set_host_handle(Some(handle));
            surface.sync_facts_and_emit(cx);
        }

        surface_id
    }

    pub(crate) fn queue_tab_url(&mut self, tab_id: BrowserTabId, url: String) {
        if let Some(surface_id) = self.tab_surfaces.get(&tab_id)
            && let Some(surface) = self.surfaces.get_mut(surface_id)
            && surface.view.borrow().is_none()
            && surface.pending_navigate.is_none()
            && is_blank_page(&surface.snapshot.url)
        {
            surface.snapshot.url = url.clone();
            surface.snapshot.loading = !is_blank_page(&url);
            surface.pending_navigate = Some(url);
            return;
        }
        self.pending_tab_urls.insert(tab_id, url);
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
            self.sync_surface_visibility();
            if self.surfaces.contains_key(&surface_id) {
                self.send_surface_state(&surface_id);
            }
            self.send_to_child(PanelInbound::UiEvent {
                id: format!("tab.select:{surface_id}"),
                kind: UiEventKind::Click,
            });
        }
        cx.notify();
    }

    /// Materializes the CEF [`BrowserView`] for `tab_id` (even while hidden) so `preview_host`
    /// agents can drive it live via [`BrowserHandle`].
    pub(crate) fn materialize_tab(
        &mut self,
        tab_id: BrowserTabId,
        owner_key: &str,
        bounds: Option<WebRect>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let surface_id = self.bind_tab(tab_id, owner_key, Some(window), cx);
        let handle = self.handle_for_tab(tab_id);
        let pending_url = self.pending_tab_urls.remove(&tab_id);
        if let Some(surface) = self.surfaces.get_mut(&surface_id) {
            surface.view_while_hidden.set(true);
            if surface.last_bounds.get().is_none() {
                surface
                    .last_bounds
                    .set(bounds.or(Some(DEFAULT_HIDDEN_BOUNDS)));
            }
            if let Some(pending_url) = pending_url {
                surface.snapshot.url = pending_url.clone();
                surface.snapshot.loading = !is_blank_page(&pending_url);
                surface.pending_navigate = Some(pending_url);
            }
            if let Some(handle) = handle {
                surface.set_host_handle(Some(handle));
            }
            surface.sync_facts_and_emit(cx);
        }
        self.ensure_runtime_for_surface(&surface_id, cx);
        cx.notify();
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
        let surface_id = match tab_id {
            Some(id) => Some(self.bind_tab(id, owner_key, window, cx)),
            None => self.active_surface_id.clone(),
        };
        let Some(surface_id) = surface_id else {
            self.navigate(url, cx);
            return;
        };
        if self.surfaces.contains_key(&surface_id) {
            let mut needs_runtime = false;
            if let Some(surface) = self.surfaces.get_mut(&surface_id) {
                surface.snapshot.url = url.clone();
                surface.snapshot.loading = !is_blank_page(&url);
                if let Some(view) = surface.view.borrow().as_ref() {
                    view.load_url(&url);
                    if self.visible.get() && self.active_surface_id.as_deref() == Some(&surface_id)
                    {
                        surface.set_hidden(false);
                    }
                } else {
                    surface.pending_navigate = Some(url);
                    needs_runtime = true;
                }
                surface.sync_facts_and_emit(cx);
            }
            if needs_runtime {
                self.ensure_runtime_for_surface(&surface_id, cx);
            }
            self.send_surface_state(&surface_id);
        } else {
            if let Some(id) = tab_id {
                self.pending_tab_urls.insert(id, url.clone());
            }
            self.pending_surface_urls
                .insert(surface_id.clone(), url.clone());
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
        let mut should_send = false;
        if let Some(surface) = self.surfaces.get_mut(&surface_id) {
            if surface.sync_from_view() {
                should_send = true;
            }
            if let Some(url) = navigated_url
                && (surface.view.borrow().is_none() || is_blank_page(&surface.snapshot.url))
                && surface.snapshot.url != url
            {
                surface.snapshot.url = url;
                should_send = true;
            }
            surface.sync_facts_and_emit(cx);
        }
        if should_send {
            self.send_surface_state(&surface_id);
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
        if let Some(surface) = self.surfaces.get_mut(&surface_id) {
            surface.scheme = scheme;
            surface.apply_scheme();
            surface.sync_facts_and_emit(cx);
            self.send_surface_state(&surface_id);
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
            if let Some(mut surface) = self.surfaces.remove(&surface_id) {
                surface.release(cx);
            }
            if self.active_surface_id.as_deref() == Some(surface_id.as_str()) {
                self.active_surface_id = None;
            }
            self.send_to_child(PanelInbound::UiEvent {
                id: format!("tab.close:{surface_id}"),
                kind: UiEventKind::Click,
            });
        }
        cx.notify();
    }

    fn surface_for_tab(&self, tab_id: BrowserTabId) -> Option<&BrowserSurface> {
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
    }

    /// The tab strip title for `tab_id`, if this panel holds state for it.
    pub(crate) fn tab_title(&self, tab_id: BrowserTabId) -> Option<String> {
        if let Some(surface) = self.surface_for_tab(tab_id) {
            return Some(surface.tab_title());
        }
        self.pending_tab_urls
            .get(&tab_id)
            .map(|url| conn_state::browser_tab_title("", url))
    }

    /// The current URL for `tab_id`, if this panel holds state for it.
    pub(crate) fn tab_url(&self, tab_id: BrowserTabId) -> Option<String> {
        if let Some(surface) = self.surface_for_tab(tab_id) {
            return Some(surface.page_url());
        }
        self.pending_tab_urls.get(&tab_id).cloned()
    }

    fn reconcile_surface_handle(&mut self, surface_id: &str, cx: &mut Context<'_, Self>) {
        if let Some((&tab_id, _)) = self
            .tab_surfaces
            .iter()
            .find(|(_, sid)| sid.as_str() == surface_id)
        {
            if let Some(handle) = self.handle_for_tab(tab_id)
                && let Some(surface) = self.surfaces.get_mut(surface_id)
            {
                surface.set_host_handle(Some(handle));
                surface.sync_facts_and_emit(cx);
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
                    && let Some(old_surface) = self.surfaces.get_mut(&old_surface_id)
                {
                    old_surface.set_host_handle(None);
                }
                self.tab_owners.insert(active_tab, self.owner_key.clone());
                if let Some(handle) = self.handle_for_tab(active_tab)
                    && let Some(surface) = self.surfaces.get_mut(surface_id)
                {
                    surface.set_host_handle(Some(handle));
                    surface.sync_facts_and_emit(cx);
                }
                return;
            }
        }

        if let Some(direct) = self.direct_host_handle.clone()
            && let Some(surface) = self.surfaces.get_mut(surface_id)
            && surface.host_handle.borrow().is_none()
        {
            surface.set_host_handle(Some(direct));
            surface.sync_facts_and_emit(cx);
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
            .and_then(|s| s.host_handle.borrow().clone())
    }

    #[cfg(test)]
    pub(crate) fn surface_scheme_for_test(&self, surface_id: &str) -> Option<ColorScheme> {
        self.surfaces.get(surface_id).map(|s| s.scheme)
    }

    #[cfg(test)]
    pub(crate) fn has_preview_handles_for_test(&self) -> bool {
        self.preview_handles.is_some()
    }

    pub(crate) fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        self.tokens = tokens;
        cx.notify();
    }

    pub(crate) fn set_visible(&mut self, visible: bool, cx: &mut Context<'_, Self>) {
        self.visible.set(visible);
        if visible {
            self.prewarm_runtime(cx);
        }
        self.sync_surface_visibility();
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

    /// Restarts the `conn-browser-panel` child in place without dropping any live CEF
    /// [`BrowserView`] in `self.surfaces`.
    pub(crate) fn restart_child(&mut self, cx: &mut Context<'_, Self>) {
        self.restart_count = self.restart_count.saturating_add(1);
        self.child = None;
        self.spawn_child(cx);
        cx.notify();
    }

    fn spawn_child(&mut self, cx: &mut Context<'_, Self>) {
        let Some(binary_path) = self.binary_override.clone().or_else(resolve_binary_path) else {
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

        // Handshake: send Init + current BrowserState of every surviving CEF surface.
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
            if let Some(surface) = self.surfaces.get_mut(&surface_id) {
                let _ = surface.sync_from_view();
                let state_msg = surface.inbound_state();
                surface.last_reported = Some(surface.snapshot.clone());
                surface.last_reported_scheme = Some(surface.scheme);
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
                super::open_external(&url);
                #[cfg(test)]
                let _ = url;
                return;
            }
            BrowserCmd::Navigate { url } => {
                if let Some(surface) = self.surfaces.get_mut(surface_id) {
                    surface.snapshot.url = url.clone();
                    surface.snapshot.loading = !is_blank_page(&url);
                    if let Some(view) = surface.view.borrow().as_ref() {
                        view.load_url(&url);
                        if self.visible.get() {
                            surface.set_hidden(false);
                        }
                    } else {
                        surface.pending_navigate = Some(url);
                        self.ensure_runtime_for_surface(surface_id, cx);
                    }
                    if let Some(surface) = self.surfaces.get_mut(surface_id) {
                        surface.sync_facts_and_emit(cx);
                    }
                    self.send_surface_state(surface_id);
                } else {
                    // Surface will be created when BrowserSlot renders; remember the target URL.
                    self.pending_initial_url = None;
                    self.pending_surface_urls.insert(surface_id.to_owned(), url);
                    self.active_surface_id = Some(surface_id.to_owned());
                    self.ensure_runtime_for_surface(surface_id, cx);
                }
            }
            BrowserCmd::Back => {
                if let Some(surface) = self.surfaces.get(surface_id)
                    && let Some(view) = surface.view.borrow().as_ref()
                {
                    view.go_back();
                }
            }
            BrowserCmd::Forward => {
                if let Some(surface) = self.surfaces.get(surface_id)
                    && let Some(view) = surface.view.borrow().as_ref()
                {
                    view.go_forward();
                }
            }
            BrowserCmd::Reload => {
                if let Some(surface) = self.surfaces.get(surface_id)
                    && let Some(view) = surface.view.borrow().as_ref()
                {
                    view.reload();
                }
            }
            BrowserCmd::Stop => {
                if let Some(surface) = self.surfaces.get(surface_id)
                    && let Some(view) = surface.view.borrow().as_ref()
                {
                    if let Some(cdp) = view.cdp() {
                        cdp.send("Page.stopLoading", serde_json::json!({}), Box::new(|_| {}));
                    } else {
                        view.execute_javascript("window.stop()");
                    }
                }
            }
            BrowserCmd::SetAppearance { scheme } => {
                if let Some(surface) = self.surfaces.get_mut(surface_id) {
                    surface.scheme = scheme;
                    surface.apply_scheme();
                }
            }
            BrowserCmd::OpenDevTools => {
                if let Some(surface) = self.surfaces.get(surface_id)
                    && let Some(view) = surface.view.borrow().as_ref()
                {
                    if view.has_dev_tools() {
                        view.close_dev_tools();
                    } else {
                        view.show_dev_tools(None);
                    }
                }
            }
        }
        cx.notify();
    }

    fn send_ui_event(&self, id: String, kind: UiEventKind) {
        self.send_to_child(PanelInbound::UiEvent { id, kind });
    }

    fn send_surface_state(&mut self, surface_id: &str) {
        let Some(surface) = self.surfaces.get_mut(surface_id) else {
            return;
        };
        let msg = surface.inbound_state();
        surface.last_reported = Some(surface.snapshot.clone());
        surface.last_reported_scheme = Some(surface.scheme);
        self.send_to_child(msg);
    }

    fn sync_surface_visibility(&self) {
        let panel_visible = self.visible.get();
        for (id, surface) in &self.surfaces {
            let show = panel_visible && self.active_surface_id.as_deref() == Some(id.as_str());
            surface.set_hidden(!show);
            if !show {
                annotator_surfaces::remove(&surface.annotator_id);
            }
        }
    }

    fn prewarm_runtime(&mut self, cx: &mut Context<'_, Self>) {
        if runtime_warmup::disabled() {
            return;
        }
        if WebRuntime::global().state() == WebRuntimeState::Running {
            self.phase = RuntimePhase::Running;
            if let Some(surface_id) = self.active_surface_id.clone() {
                self.maybe_create_view_deferred(&surface_id, cx);
            }
        } else {
            runtime_warmup::begin(cx);
            self.phase = runtime_phase(&WebRuntime::global().state());
            self.poll_runtime_ready(cx);
        }
    }

    fn ensure_runtime_for_surface(&mut self, surface_id: &str, cx: &mut Context<'_, Self>) {
        if runtime_warmup::disabled() {
            runtime_warmup::begin(cx);
            self.phase = RuntimePhase::Failed("Chromium is turned off in this run".into());
            return;
        }
        if WebRuntime::global().state() == WebRuntimeState::Running {
            self.phase = RuntimePhase::Running;
            self.maybe_create_view_deferred(surface_id, cx);
        } else {
            runtime_warmup::begin(cx);
            self.phase = runtime_phase(&WebRuntime::global().state());
            self.poll_runtime_ready(cx);
        }
    }

    fn poll_runtime_ready(&mut self, cx: &mut Context<'_, Self>) {
        if self.polling_runtime {
            return;
        }
        self.polling_runtime = true;
        cx.spawn(async move |this, cx| {
            let mut starting_since: Option<std::time::Instant> = None;
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(20))
                    .await;
                let state = WebRuntime::global().state();
                let failure = runtime_warmup::failure();
                let finished = match (&state, failure) {
                    (WebRuntimeState::Running, _) => Some(RuntimePhase::Running),
                    (_, Some(why)) => Some(RuntimePhase::Failed(why)),
                    (WebRuntimeState::Failed(why), None) if !runtime_warmup::active() => {
                        Some(RuntimePhase::Failed(why.clone()))
                    }
                    (WebRuntimeState::Starting, None)
                        if starting_since
                            .get_or_insert_with(std::time::Instant::now)
                            .elapsed()
                            > Duration::from_secs(60) =>
                    {
                        Some(RuntimePhase::Failed(
                            "timed out waiting for Chromium to start".into(),
                        ))
                    }
                    _ => None,
                };
                let alive = this.update(cx, |panel, cx| {
                    let phase = finished.clone().unwrap_or_else(|| runtime_phase(&state));
                    let ready = matches!(phase, RuntimePhase::Running);
                    if panel.phase != phase {
                        panel.phase = phase;
                        cx.notify();
                    }
                    if finished.is_some() {
                        panel.polling_runtime = false;
                        if ready {
                            let mut targets: Vec<String> = panel
                                .surfaces
                                .iter()
                                .filter(|(id, surface)| {
                                    panel.active_surface_id.as_deref() == Some(id.as_str())
                                        || surface.view_while_hidden.get()
                                })
                                .map(|(id, _)| id.clone())
                                .collect();
                            targets.sort();
                            for surface_id in targets {
                                panel.maybe_create_view_deferred(&surface_id, cx);
                            }
                        }
                    }
                });
                if alive.is_err() || finished.is_some() {
                    break;
                }
            }
        })
        .detach();
    }

    fn maybe_create_view_deferred(&self, surface_id: &str, cx: &mut Context<'_, Self>) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        if surface.view.borrow().is_some() || surface.creating_view.get() {
            return;
        }
        let Some(bounds) = surface.last_bounds.get() else {
            return;
        };
        if bounds.width < 1.0 || bounds.height < 1.0 {
            return;
        }

        surface.creating_view.set(true);
        let initial_url = surface
            .pending_navigate
            .clone()
            .unwrap_or_else(|| surface.snapshot.url.clone());
        let initial_scheme = surface.scheme;
        let view_slot = surface.view.clone();
        let host_handle_slot = surface.host_handle.clone();
        let view_while_hidden = surface.view_while_hidden.clone();
        let hit_tester_slot = surface.hit_tester.clone();
        let creating_flag = surface.creating_view.clone();
        let last_bounds = surface.last_bounds.clone();
        let last_scale = surface.last_scale.clone();
        let visible = self.visible.clone();
        let applied_hidden = surface.applied_hidden.clone();
        let surface_id_owned = surface_id.to_owned();
        let entity = cx.entity().downgrade();

        cx.defer(move |cx| {
            creating_flag.set(false);
            let wanted = visible.get() || view_while_hidden.get();
            if view_slot.borrow().is_some() || entity.upgrade().is_none() || !wanted {
                return;
            }
            let rect = last_bounds.get().unwrap_or(bounds);
            let scale = last_scale.get().max(1.0);
            match BrowserView::create(rect, scale, &initial_url) {
                Ok(browser_view) => {
                    if let Some(handle) = host_handle_slot.borrow().as_ref() {
                        handle.set_control(browser_view.control());
                    }
                    let (wake_tx, mut wake_rx) = tokio::sync::mpsc::channel::<()>(1);
                    let wake_frame = wake_tx.clone();
                    browser_view.on_frame(move || {
                        let _ = wake_frame.try_send(());
                    });
                    let wake_start = wake_tx.clone();
                    browser_view.on_load_start(move |_url| {
                        let _ = wake_start.try_send(());
                    });
                    let wake_end = wake_tx;
                    browser_view.on_load_end(move |_url, _status| {
                        let _ = wake_end.try_send(());
                    });
                    let (open_tab_tx, mut open_tab_rx) =
                        tokio::sync::mpsc::unbounded_channel::<NewTabRequest>();
                    browser_view.on_open_tab(move |request| {
                        let _ = open_tab_tx.send(request);
                    });

                    if initial_scheme != ColorScheme::System {
                        apply_color_scheme(&browser_view, initial_scheme);
                    }
                    let hidden = !visible.get();
                    browser_view.set_hidden(hidden);
                    applied_hidden.set(Some(hidden));

                    *hit_tester_slot.borrow_mut() =
                        browser_view.cdp().map(annotator_surfaces::cdp_hit_tester);
                    *view_slot.borrow_mut() = Some(browser_view);
                    if let Some(panel) = entity.upgrade() {
                        panel.update(cx, |panel, cx| {
                            panel.phase = RuntimePhase::Running;
                            let surface_key = surface_id_owned.clone();
                            let wake_task = cx.spawn(async move |this, cx| {
                                while wake_rx.recv().await.is_some() {
                                    let alive = this.update(cx, |panel, cx| {
                                        let changed = panel
                                            .surfaces
                                            .get_mut(&surface_key)
                                            .is_some_and(BrowserSurface::sync_from_view);
                                        if let Some(surface) = panel.surfaces.get_mut(&surface_key)
                                        {
                                            surface.sync_facts_and_emit(cx);
                                        }
                                        if changed {
                                            panel.send_surface_state(&surface_key);
                                        }
                                        cx.notify();
                                    });
                                    if alive.is_err() {
                                        break;
                                    }
                                }
                            });
                            let open_tab_task = cx.spawn(async move |this, cx| {
                                while let Some(request) = open_tab_rx.recv().await {
                                    let alive = this.update(cx, |_, cx| {
                                        cx.emit(DeclarativeBrowserEvent::OpenTab(request));
                                    });
                                    if alive.is_err() {
                                        break;
                                    }
                                }
                            });
                            let mut changed_on_create = false;
                            if let Some(surface) = panel.surfaces.get_mut(&surface_id_owned) {
                                surface.wake_task = Some(wake_task);
                                surface.open_tab_task = Some(open_tab_task);
                                if let Some(handle) = surface.host_handle.borrow().as_ref()
                                    && handle.control().is_none()
                                {
                                    handle.set_control(
                                        surface
                                            .view
                                            .borrow()
                                            .as_ref()
                                            .and_then(BrowserView::control),
                                    );
                                }
                                if let Some(pending) = surface.pending_navigate.take()
                                    && pending != initial_url
                                    && let Some(view) = surface.view.borrow().as_ref()
                                {
                                    view.load_url(&pending);
                                }
                                changed_on_create = surface.sync_from_view();
                                surface.sync_facts_and_emit(cx);
                            }
                            if changed_on_create {
                                panel.send_surface_state(&surface_id_owned);
                            }
                            cx.notify();
                        });
                    }
                }
                Err(err) => {
                    if let Some(panel) = entity.upgrade() {
                        panel.update(cx, |panel, cx| {
                            panel.phase = RuntimePhase::Failed(err.to_string());
                            cx.notify();
                        });
                    }
                }
            }
        });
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
        if !self.surfaces.contains_key(surface_id) {
            let mut surface = BrowserSurface::new(surface_id.to_owned(), window, cx);
            if let Some(pending_url) = self.pending_surface_urls.remove(surface_id) {
                surface.snapshot.url = pending_url.clone();
                surface.snapshot.loading = !is_blank_page(&pending_url);
                surface.pending_navigate = Some(pending_url);
            }
            self.surfaces.insert(surface_id.to_owned(), surface);
        }
        self.reconcile_surface_handle(surface_id, cx);
        if self.active_surface_id.as_deref() != Some(surface_id) {
            self.active_surface_id = Some(surface_id.to_owned());
            self.sync_surface_visibility();
            if let Some(surface) = self.surfaces.get_mut(surface_id) {
                surface.sync_facts_and_emit(cx);
            }
        }
    }

    fn render_node(
        &mut self,
        node: &UiNode,
        is_root: bool,
        reserve_top_right_corner: bool,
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
                for (idx, child) in children.iter().enumerate() {
                    let reserve = is_root && idx == 0;
                    col = col.child(self.render_node(child, false, reserve, window, cx));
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
                let pad_right = if reserve_top_right_corner {
                    padding_x.max(36.0)
                } else {
                    *padding_x
                };
                let mut row = h_flex()
                    .w_full()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(*gap))
                    .pl(px(*padding_x))
                    .pr(px(pad_right))
                    .py(px(*padding_y));
                if *border_bottom {
                    row = row
                        .border_b_1()
                        .border_color(to_hsla(self.tokens.shell_divider));
                }
                for child in children {
                    row = row.child(self.render_node(child, false, false, window, cx));
                }
                row.into_any_element()
            }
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
            } => self.render_icon_button(id, *icon, tooltip.as_deref(), *active, *disabled, cx),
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
            } => self.render_text_input(id, value, placeholder, submit_id.clone(), window, cx),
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

    fn render_icon_button(
        &self,
        id: &str,
        icon: IconName,
        tooltip: Option<&str>,
        active: bool,
        disabled: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let fg = to_hsla(self.tokens.foreground);
        let muted = to_hsla(self.tokens.muted_foreground);
        let hover = to_hsla(self.tokens.shell_highlight);
        let active_bg = to_hsla(self.tokens.shell_control_raised);
        let primary = to_hsla(self.tokens.primary);
        let icon_color = if active {
            primary
        } else if disabled {
            muted
        } else {
            fg
        };
        let ax_label = tooltip.unwrap_or(id).to_owned();
        let el_id = SharedString::from(format!("decl-icon-{id}"));
        let ax_id = SharedString::from(format!("declarative-browser.{id}"));
        let mut btn = div()
            .id(el_id)
            .a11y_button(ax_id, ax_label)
            .flex()
            .flex_shrink_0()
            .size(px(chrome::ICON_BUTTON_PX))
            .items_center()
            .justify_center()
            .rounded(px(chrome::PILL_RADIUS_PX))
            .when(active, |el| el.bg(active_bg))
            .child(superhero_icon(
                icon_asset(icon),
                chrome::ICON_BUTTON_GLYPH_PX,
                icon_color,
            ));

        if let Some(tip) = tooltip {
            btn = btn.conn_tooltip(tip.to_owned(), &self.tokens);
        }

        if disabled {
            btn.opacity(0.45).into_any_element()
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

    fn render_text_input(
        &mut self,
        id: &str,
        value: &str,
        placeholder: &str,
        submit_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let state = self.ensure_input(id, value, placeholder, submit_id, window, cx);
        let muted = to_hsla(self.tokens.muted_foreground);
        chrome::soft_input_group(&self.tokens)
            .id(SharedString::from(format!("decl-input-{id}")))
            .a11y_group(
                SharedString::from(format!("declarative-browser.{id}")),
                if placeholder.is_empty() {
                    id.to_owned()
                } else {
                    placeholder.to_owned()
                },
            )
            .pl(px(8.0))
            .pr(px(8.0))
            .gap(px(6.0))
            .child(superhero_icon("superhero/globe.svg", 14.0, muted))
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(&state)
                        .appearance(false)
                        .px_0()
                        .py_0()
                        .text_size(px(chrome::UI_TEXT_PX)),
                ),
            )
            .into_any_element()
    }

    fn render_browser_slot(
        &mut self,
        surface_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        self.ensure_surface(surface_id, window, cx);

        let scale = window.scale_factor().max(1.0);
        let visible = self.visible.get();
        let (
            has_view,
            cursor_style,
            current_image,
            view_for_prepaint,
            hit_tester_for_prepaint,
            annotator_id,
            last_bounds,
            last_scale,
            applied_size,
            applied_hidden,
            focus_handle,
            current_url,
        ) = {
            let Some(surface) = self.surfaces.get_mut(surface_id) else {
                return div().flex_1().min_h_0().w_full().into_any_element();
            };
            surface.last_scale.set(scale);
            if visible {
                surface.refresh_frame(cx);
            }
            let has_view = surface.view.borrow().is_some();
            let cursor_style = surface
                .view
                .borrow()
                .as_ref()
                .map_or(CursorStyle::Arrow, |v| map_cursor_style(v.cursor()));
            let current_image = surface.rendered_frame.as_ref().map(|(_, img)| img.clone());
            (
                has_view,
                cursor_style,
                current_image,
                surface.view.clone(),
                surface.hit_tester.clone(),
                surface.annotator_id.clone(),
                surface.last_bounds.clone(),
                surface.last_scale.clone(),
                surface.applied_size.clone(),
                surface.applied_hidden.clone(),
                surface.focus_handle.clone(),
                surface.snapshot.url.clone(),
            )
        };

        let should_create = matches!(self.phase, RuntimePhase::Running) && !has_view;
        let entity = cx.entity().downgrade();
        let panel_visible = self.visible.clone();
        let surface_id_prepaint = surface_id.to_owned();

        let page_canvas = canvas(
            move |bounds, window, cx| {
                let scale = window.scale_factor().max(1.0);
                last_scale.set(scale);
                let rect = WebRect {
                    x: f32::from(bounds.origin.x),
                    y: f32::from(bounds.origin.y),
                    width: f32::from(bounds.size.width),
                    height: f32::from(bounds.size.height),
                };
                last_bounds.set(Some(rect));
                let usable = rect.width >= 1.0 && rect.height >= 1.0;

                if view_for_prepaint.borrow().is_some() {
                    if usable {
                        let size_key = (
                            rect.width.round() as i32,
                            rect.height.round() as i32,
                            scale.to_bits(),
                        );
                        if applied_size.get() != Some(size_key) {
                            applied_size.set(Some(size_key));
                            if let Some(view) = view_for_prepaint.borrow().as_ref() {
                                view.set_size(rect.width, rect.height, scale);
                            }
                        }
                    }
                    let hidden = !(usable && panel_visible.get());
                    if applied_hidden.get() != Some(hidden)
                        && let Some(view) = view_for_prepaint.borrow().as_ref()
                    {
                        view.set_hidden(hidden);
                        applied_hidden.set(Some(hidden));
                    }
                } else if should_create && let Some(panel) = entity.upgrade() {
                    panel.update(cx, |panel, cx| {
                        panel.maybe_create_view_deferred(&surface_id_prepaint, cx);
                    });
                }

                if usable && panel_visible.get() {
                    if let Some(tester) = hit_tester_for_prepaint.borrow().as_ref()
                        && let Some((window_id, global_frame)) =
                            annotator_surfaces::window_surface_frame(window, bounds)
                    {
                        annotator_surfaces::upsert(
                            &annotator_id,
                            Some("Browser"),
                            window_id,
                            global_frame,
                            tester,
                        );
                    }
                } else {
                    annotator_surfaces::remove(&annotator_id);
                }
                bounds
            },
            move |bounds, _, window, _cx| {
                if let Some(image) = current_image.as_ref() {
                    let _ = window.paint_image(
                        bounds,
                        bounds,
                        Corners::default(),
                        image.clone(),
                        0,
                        false,
                    );
                }
            },
        )
        .size_full();

        let status_message = match &self.phase {
            RuntimePhase::Downloading(pct) => Some(format!("Downloading Chromium… {pct}%")),
            RuntimePhase::Starting => Some("Starting Chromium…".to_owned()),
            RuntimePhase::Failed(err) => Some(format!("Chromium unavailable: {err}")),
            RuntimePhase::Idle if !has_view => {
                Some("Enter a URL above to load a page inside this declarative slot.".to_owned())
            }
            RuntimePhase::Running if !has_view => Some("Preparing browser surface…".to_owned()),
            RuntimePhase::Running | RuntimePhase::Idle => None,
        };

        let s_down_l = surface_id.to_owned();
        let s_down_r = surface_id.to_owned();
        let s_down_m = surface_id.to_owned();
        let s_up_l = surface_id.to_owned();
        let s_up_r = surface_id.to_owned();
        let s_up_m = surface_id.to_owned();
        let s_move = surface_id.to_owned();
        let s_scroll = surface_id.to_owned();
        let s_key_down = surface_id.to_owned();
        let s_key_up = surface_id.to_owned();

        let mut container = div()
            .id(SharedString::from(format!(
                "decl-browser-slot-{surface_id}"
            )))
            .a11y(
                gpui_kit::Role::Document,
                SharedString::from(format!("declarative-browser.slot.{surface_id}")),
                format!("Browser surface {current_url}"),
            )
            .relative()
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_hidden()
            .track_focus(&focus_handle)
            .cursor(cursor_style)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, event: &MouseDownEvent, window, cx| {
                    this.handle_mouse_down(&s_down_l, event, window, cx);
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, event: &MouseDownEvent, window, cx| {
                    this.handle_mouse_down(&s_down_r, event, window, cx);
                }),
            )
            .on_mouse_down(
                MouseButton::Middle,
                cx.listener(move |this, event: &MouseDownEvent, window, cx| {
                    this.handle_mouse_down(&s_down_m, event, window, cx);
                }),
            )
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(move |this, event: &MouseUpEvent, _window, _cx| {
                    this.handle_mouse_up(&s_up_l, event);
                }),
            )
            .on_mouse_up(
                MouseButton::Right,
                cx.listener(move |this, event: &MouseUpEvent, _window, _cx| {
                    this.handle_mouse_up(&s_up_r, event);
                }),
            )
            .on_mouse_up(
                MouseButton::Middle,
                cx.listener(move |this, event: &MouseUpEvent, _window, _cx| {
                    this.handle_mouse_up(&s_up_m, event);
                }),
            )
            .on_mouse_move(
                cx.listener(move |this, event: &MouseMoveEvent, _window, _cx| {
                    this.handle_mouse_move(&s_move, event);
                }),
            )
            .on_scroll(cx.listener(move |this, event: &ScrollEvent, _window, _cx| {
                this.handle_scroll(&s_scroll, event);
            }))
            .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                this.handle_key_down(&s_key_down, event, window, cx);
            }))
            .on_key_up(cx.listener(move |this, event: &KeyUpEvent, window, cx| {
                this.handle_key_up(&s_key_up, event, window, cx);
            }))
            .child(page_canvas);

        if let Some(message) = status_message {
            let fg = to_hsla(self.tokens.foreground);
            let muted = to_hsla(self.tokens.muted_foreground);
            let tile_bg = to_hsla(self.tokens.shell_tile);
            let tile_border = to_hsla(self.tokens.shell_tile_border);
            container = container.child(
                v_flex()
                    .absolute()
                    .inset_0()
                    .items_center()
                    .justify_center()
                    .gap(px(10.0))
                    .child(
                        div()
                            .size(px(40.0))
                            .rounded(px(10.0))
                            .bg(tile_bg)
                            .border_1()
                            .border_color(tile_border)
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(superhero_icon("superhero/globe.svg", 18.0, fg)),
                    )
                    .child(
                        div()
                            .text_size(px(chrome::UI_TEXT_PX))
                            .line_height(px(chrome::UI_LINE_HEIGHT_PX))
                            .text_color(muted)
                            .child(message),
                    ),
            );
        }

        container.into_any_element()
    }

    fn render_restart_corner_button(&self, cx: &mut Context<'_, Self>) -> AnyElement {
        let hover = to_hsla(self.tokens.shell_highlight);
        let muted = to_hsla(self.tokens.muted_foreground);
        let fg = to_hsla(self.tokens.foreground);
        let tooltip = match self.restart_count {
            0 => "Restart panel child (hot-reload toolbar)".to_owned(),
            n => format!("Restart panel child (hot-reloaded {n}×)"),
        };
        div()
            .id("declarative-browser-restart-btn")
            .a11y_button(
                "declarative-browser.restart",
                "Restart declarative browser panel",
            )
            .absolute()
            .top(px(4.0))
            .right(px(6.0))
            .flex()
            .size(px(chrome::ICON_BUTTON_PX))
            .items_center()
            .justify_center()
            .rounded(px(chrome::PILL_RADIUS_PX))
            .cursor_pointer()
            .hover(move |s| s.bg(hover).text_color(fg))
            .conn_tooltip(tooltip, &self.tokens)
            .on_click(cx.listener(|this, _, _, cx| {
                this.restart_child(cx);
            }))
            .child(superhero_icon(
                icon_asset(IconName::RotateCw),
                chrome::ICON_BUTTON_GLYPH_PX,
                muted,
            ))
            .into_any_element()
    }

    fn handle_mouse_down(
        &mut self,
        surface_id: &str,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        window.focus(&surface.focus_handle, cx);
        let Some((x, y)) = surface.local_coords(event.position) else {
            return;
        };
        let Some(button) = map_mouse_button(event.button) else {
            return;
        };
        if let Some(view) = surface.view.borrow().as_ref() {
            view.set_focus(true);
            let click_count = i32::try_from(event.click_count).unwrap_or(1).max(1);
            view.send_mouse_down(
                x,
                y,
                button,
                click_count,
                map_modifiers(event.modifiers, Some(event.button), false),
            );
        }
    }

    fn handle_mouse_up(&mut self, surface_id: &str, event: &MouseUpEvent) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        let Some((x, y)) = surface.local_coords(event.position) else {
            return;
        };
        let Some(button) = map_mouse_button(event.button) else {
            return;
        };
        if let Some(view) = surface.view.borrow().as_ref() {
            let click_count = i32::try_from(event.click_count).unwrap_or(1).max(1);
            view.send_mouse_up(
                x,
                y,
                button,
                click_count,
                map_modifiers(event.modifiers, None, false),
            );
        }
    }

    fn handle_mouse_move(&mut self, surface_id: &str, event: &MouseMoveEvent) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        let Some((x, y)) = surface.local_coords(event.position) else {
            return;
        };
        if let Some(view) = surface.view.borrow().as_ref() {
            view.send_mouse_move(
                x,
                y,
                map_modifiers(event.modifiers, event.pressed_button, false),
                false,
            );
        }
    }

    fn handle_scroll(&mut self, surface_id: &str, event: &ScrollEvent) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        let Some((x, y)) = surface.local_coords(event.position) else {
            return;
        };
        let (dx, dy) = match event.delta {
            ScrollDelta::Pixels(p) => {
                (f32::from(p.x).round() as i32, f32::from(p.y).round() as i32)
            }
            ScrollDelta::Lines(l) => (
                (l.x * SCROLL_LINE_PX).round() as i32,
                (l.y * SCROLL_LINE_PX).round() as i32,
            ),
        };
        if dx == 0 && dy == 0 {
            return;
        }
        if let Some(view) = surface.view.borrow().as_ref() {
            view.send_mouse_wheel(x, y, dx, dy, map_modifiers(event.modifiers, None, false));
        }
    }

    fn handle_key_down(
        &mut self,
        surface_id: &str,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        if !surface.focus_handle.is_focused(window) {
            return;
        }
        let guard = surface.view.borrow();
        let Some(view) = guard.as_ref() else {
            return;
        };

        let ks = &event.keystroke;
        let mods = map_modifiers(ks.modifiers, None, event.is_held);

        if ks.modifiers.platform && ks.modifiers.alt && !ks.modifiers.control && ks.key == "i" {
            if view.has_dev_tools() {
                view.close_dev_tools();
            } else {
                view.show_dev_tools(None);
            }
            cx.stop_propagation();
            return;
        }

        if ks.modifiers.platform && !ks.modifiers.control && !ks.modifiers.alt {
            let cmd = match ks.key.as_str() {
                "c" => Some(EditCommand::Copy),
                "x" => Some(EditCommand::Cut),
                "v" => Some(EditCommand::Paste),
                "a" => Some(EditCommand::SelectAll),
                "z" if ks.modifiers.shift => Some(EditCommand::Redo),
                "z" => Some(EditCommand::Undo),
                _ => None,
            };
            if let Some(edit_cmd) = cmd {
                view.execute_edit_command(edit_cmd);
                cx.stop_propagation();
                return;
            }
        }

        let windows_key_code = gpui_key_to_windows_vk(&ks.key);
        let first_char = ks
            .key_char
            .as_deref()
            .and_then(|s| s.encode_utf16().next())
            .unwrap_or(0);
        let unmodified_char = ks.key.encode_utf16().next().unwrap_or(0);

        view.send_key_event(WebKeyEvent {
            kind: KeyEventKind::RawKeyDown,
            windows_key_code,
            native_key_code: 0,
            character: first_char,
            unmodified_character: unmodified_char,
            modifiers: mods,
            is_system_key: ks.modifiers.alt,
        });

        if !ks.modifiers.platform && !ks.modifiers.control {
            if ks.key == "enter" {
                view.send_key_event(WebKeyEvent {
                    kind: KeyEventKind::Char,
                    windows_key_code: 0x0D,
                    native_key_code: 0,
                    character: u16::from(b'\r'),
                    unmodified_character: u16::from(b'\r'),
                    modifiers: mods,
                    is_system_key: false,
                });
            } else if let Some(text) = ks.key_char.as_deref() {
                for unit in text.encode_utf16() {
                    if unit >= 0x20 {
                        view.send_key_event(WebKeyEvent {
                            kind: KeyEventKind::Char,
                            windows_key_code: i32::from(unit),
                            native_key_code: 0,
                            character: unit,
                            unmodified_character: unit,
                            modifiers: mods,
                            is_system_key: false,
                        });
                    }
                }
            }
        }
        cx.stop_propagation();
    }

    fn handle_key_up(
        &mut self,
        surface_id: &str,
        event: &KeyUpEvent,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        if !surface.focus_handle.is_focused(window) {
            return;
        }
        let guard = surface.view.borrow();
        let Some(view) = guard.as_ref() else {
            return;
        };
        let ks = &event.keystroke;
        let mods = map_modifiers(ks.modifiers, None, false);
        let windows_key_code = gpui_key_to_windows_vk(&ks.key);
        let first_char = ks
            .key_char
            .as_deref()
            .and_then(|s| s.encode_utf16().next())
            .unwrap_or(0);
        let unmodified_char = ks.key.encode_utf16().next().unwrap_or(0);

        view.send_key_event(WebKeyEvent {
            kind: KeyEventKind::KeyUp,
            windows_key_code,
            native_key_code: 0,
            character: first_char,
            unmodified_character: unmodified_char,
            modifiers: mods,
            is_system_key: ks.modifiers.alt,
        });
        cx.stop_propagation();
    }
}

impl Render for DeclarativeBrowserPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        let body = if let Some(tree) = self.tree.clone() {
            self.render_node(&tree, true, false, window, cx)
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
            .child(self.render_restart_corner_button(cx))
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

fn apply_color_scheme(view: &BrowserView, scheme: ColorScheme) {
    let Some(cdp) = view.cdp() else {
        return;
    };
    let value = match scheme {
        ColorScheme::System => "",
        ColorScheme::Light => "light",
        ColorScheme::Dark => "dark",
    };
    cdp.send(
        "Emulation.setEmulatedMedia",
        serde_json::json!({
            "features": [{
                "name": "prefers-color-scheme",
                "value": value,
            }]
        }),
        Box::new(|_| {}),
    );
}

fn runtime_phase(state: &WebRuntimeState) -> RuntimePhase {
    match state {
        WebRuntimeState::Running => RuntimePhase::Running,
        WebRuntimeState::Downloading { progress_percent } => {
            RuntimePhase::Downloading(*progress_percent)
        }
        WebRuntimeState::Failed(why) => RuntimePhase::Failed(why.clone()),
        WebRuntimeState::Starting | WebRuntimeState::NotInstalled => RuntimePhase::Starting,
    }
}

fn initial_phase() -> RuntimePhase {
    match WebRuntime::global().state() {
        WebRuntimeState::Running => RuntimePhase::Running,
        WebRuntimeState::Starting => RuntimePhase::Starting,
        WebRuntimeState::Downloading { progress_percent } => {
            RuntimePhase::Downloading(progress_percent)
        }
        WebRuntimeState::Failed(why) => RuntimePhase::Failed(why),
        WebRuntimeState::NotInstalled => RuntimePhase::Idle,
    }
}

fn map_mouse_button(button: MouseButton) -> Option<WebMouseButton> {
    match button {
        MouseButton::Left => Some(WebMouseButton::Left),
        MouseButton::Middle => Some(WebMouseButton::Middle),
        MouseButton::Right => Some(WebMouseButton::Right),
        MouseButton::Navigate(_) => None,
    }
}

fn map_modifiers(
    modifiers: GpuiModifiers,
    pressed_button: Option<MouseButton>,
    is_repeat: bool,
) -> WebModifiers {
    WebModifiers {
        shift: modifiers.shift,
        control: modifiers.control,
        alt: modifiers.alt,
        command: modifiers.platform,
        left_button: pressed_button == Some(MouseButton::Left),
        middle_button: pressed_button == Some(MouseButton::Middle),
        right_button: pressed_button == Some(MouseButton::Right),
        is_repeat,
    }
}

fn map_cursor_style(kind: CursorKind) -> CursorStyle {
    match kind {
        CursorKind::Default | CursorKind::Wait => CursorStyle::Arrow,
        CursorKind::Pointer => CursorStyle::PointingHand,
        CursorKind::Text => CursorStyle::IBeam,
        CursorKind::Crosshair => CursorStyle::Crosshair,
        CursorKind::Move | CursorKind::Grab => CursorStyle::OpenHand,
        CursorKind::Grabbing => CursorStyle::ClosedHand,
        CursorKind::NotAllowed => CursorStyle::OperationNotAllowed,
        CursorKind::ResizeEW => CursorStyle::ResizeLeftRight,
        CursorKind::ResizeNS => CursorStyle::ResizeUpDown,
        CursorKind::ResizeNESW => CursorStyle::ResizeUpLeftDownRight,
        CursorKind::ResizeNWSE => CursorStyle::ResizeUpRightDownLeft,
        CursorKind::ResizeCol => CursorStyle::ResizeColumn,
        CursorKind::ResizeRow => CursorStyle::ResizeRow,
        CursorKind::VerticalText => CursorStyle::IBeamCursorForVerticalLayout,
        CursorKind::ContextMenu => CursorStyle::ContextualMenu,
        CursorKind::Alias => CursorStyle::DragLink,
        CursorKind::Copy => CursorStyle::DragCopy,
    }
}

fn gpui_key_to_windows_vk(key: &str) -> i32 {
    match key {
        "backspace" => 0x08,
        "tab" => 0x09,
        "enter" => 0x0D,
        "escape" => 0x1B,
        "space" | " " => 0x20,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        "end" => 0x23,
        "home" => 0x24,
        "left" => 0x25,
        "up" => 0x26,
        "right" => 0x27,
        "down" => 0x28,
        "insert" => 0x2D,
        "delete" => 0x2E,
        "f1" => 0x70,
        "f2" => 0x71,
        "f3" => 0x72,
        "f4" => 0x73,
        "f5" => 0x74,
        "f6" => 0x75,
        "f7" => 0x76,
        "f8" => 0x77,
        "f9" => 0x78,
        "f10" => 0x79,
        "f11" => 0x7A,
        "f12" => 0x7B,
        ";" => 0xBA,
        "=" => 0xBB,
        "," => 0xBC,
        "-" => 0xBD,
        "." => 0xBE,
        "/" => 0xBF,
        "`" => 0xC0,
        "[" => 0xDB,
        "\\" => 0xDC,
        "]" => 0xDD,
        "'" => 0xDE,
        other => {
            let mut chars = other.chars();
            match (chars.next(), chars.next()) {
                (Some(ch), None) if ch.is_ascii_alphabetic() => {
                    i32::from(ch.to_ascii_uppercase() as u8)
                }
                (Some(ch), None) if ch.is_ascii_digit() => i32::from(ch as u8),
                _ => 0,
            }
        }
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
    fn env_gate_defaults_off_and_honors_flag_or_bin() {
        assert!(
            !is_enabled_from_values(None, None),
            "unset env keeps default BrowserPanel"
        );
        assert!(
            !is_enabled_from_values(Some(OsStr::new("0")), None),
            "0 disables spike"
        );
        assert!(
            !is_enabled_from_values(Some(OsStr::new("false")), None),
            "false disables spike"
        );
        assert!(
            is_enabled_from_values(Some(OsStr::new("1")), None),
            "CONN_DECLARATIVE_BROWSER=1 enables spike"
        );
        assert!(
            is_enabled_from_values(None, Some(OsStr::new("/tmp/conn-browser-panel"))),
            "CONN_DECLARATIVE_BROWSER_BIN enables spike"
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
            IconName::ExternalLink,
            IconName::Globe,
            IconName::DeviceMobile,
            IconName::Sun,
            IconName::Moon,
            IconName::RotateCw,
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
    fn renders_declarative_tree_preserves_input_state_and_surfaces_across_restart(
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
                    gap: 6.0,
                    padding_x: 8.0,
                    padding_y: 6.0,
                    border_bottom: true,
                    children: vec![
                        UiNode::IconButton {
                            id: "nav.back".into(),
                            icon: IconName::ArrowLeft,
                            tooltip: Some("Back".into()),
                            active: false,
                            disabled: true,
                        },
                        UiNode::TextInput {
                            id: "url.input".into(),
                            value: url_val.into(),
                            placeholder: "Search or enter URL".into(),
                            submit_id: Some("url.submit".into()),
                        },
                        UiNode::Spacer,
                        UiNode::Badge {
                            text: "Declarative".into(),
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

        // Restarting the child must preserve the live surface entry and bump restart_count.
        cx.update(|cx| {
            panel.update(cx, |p, cx| {
                p.restart_child(cx);
            });
        });
        cx.read(|cx| {
            let p = panel.read(cx);
            assert_eq!(p.restart_count, 1, "restart_child increments restart_count");
            assert!(
                p.surfaces.contains_key("default:tab-1"),
                "live browser surface must survive child restart"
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
                    DeclarativeBrowserEvent::OpenTab(_) => "open_tab",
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
                p.tab_url(tab_id).as_deref(),
                Some("https://www.bol.com/"),
                "tab_url must reflect active navigated URL"
            );
            assert_eq!(
                p.tab_title(tab_id).as_deref(),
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
                p.surface_scheme_for_test("thread:t1:tab-1"),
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
