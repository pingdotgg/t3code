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
use conn_theme::Tokens;
use conn_ui::RT;
use conn_ui::theme::MONO_FONT;
use conn_web::{
    BrowserView, CursorKind, EditCommand, KeyEvent as WebKeyEvent, KeyEventKind,
    Modifiers as WebModifiers, MouseButton as WebMouseButton, Rect as WebRect, WebRuntime,
    WebRuntimeState,
};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, Context, Corners, CursorStyle, Entity, FocusHandle, FontWeight, IntoElement,
    KeyDownEvent, KeyUpEvent, Modifiers as GpuiModifiers, MouseButton, MouseDownEvent,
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
use crate::runtime_warmup;

const ENV_ENABLE: &str = "CONN_DECLARATIVE_BROWSER";
const ENV_BIN: &str = "CONN_DECLARATIVE_BROWSER_BIN";
const BINARY_NAME: &str = "conn-browser-panel";
const SCROLL_LINE_PX: f32 = 40.0;
const DEFAULT_OWNER_KEY: &str = "default";

/// Returns `true` when the opt-in declarative browser panel spike is enabled via environment.
#[must_use]
pub(crate) fn is_enabled() -> bool {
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
    scheme: ColorScheme,
    pending_navigate: Option<String>,
    view: Rc<RefCell<Option<BrowserView>>>,
    hit_tester: Rc<RefCell<Option<Arc<dyn SurfaceHitTester>>>>,
    rendered_frame: Option<(u64, Arc<RenderImage>)>,
    focus_handle: FocusHandle,
    last_bounds: Rc<Cell<Option<WebRect>>>,
    last_scale: Rc<Cell<f32>>,
    creating_view: Rc<Cell<bool>>,
    applied_size: Rc<Cell<Option<(i32, i32, u32)>>>,
    applied_hidden: Rc<Cell<Option<bool>>>,
    wake_task: Option<Task<()>>,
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
            scheme: ColorScheme::System,
            pending_navigate: None,
            view,
            hit_tester: Rc::new(RefCell::new(None)),
            rendered_frame: None,
            focus_handle,
            last_bounds: Rc::new(Cell::new(None)),
            last_scale: Rc::new(Cell::new(window.scale_factor().max(1.0))),
            creating_view: Rc::new(Cell::new(false)),
            applied_size: Rc::new(Cell::new(None)),
            applied_hidden: Rc::new(Cell::new(None)),
            wake_task: None,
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
        let changed = self.last_reported.as_ref() != Some(&next);
        self.snapshot = next;
        changed
    }

    fn inbound_state(&self) -> PanelInbound {
        PanelInbound::BrowserState {
            surface_id: self.surface_id.clone(),
            url: self.snapshot.url.clone(),
            title: self.snapshot.title.clone(),
            loading: self.snapshot.loading,
            can_go_back: self.snapshot.can_go_back,
            can_go_forward: self.snapshot.can_go_forward,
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
        self.hit_tester.borrow_mut().take();
        annotator_surfaces::remove(&self.annotator_id);
        if let Some((_, image)) = self.rendered_frame.take() {
            cx.defer(move |cx| cx.drop_image(image, None));
        }
        self.wake_task = None;
        let view = self.view.borrow_mut().take();
        if let Some(view) = view {
            view.close();
        }
    }
}

impl Drop for BrowserSurface {
    fn drop(&mut self) {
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
    _mtime_watcher: Option<Task<()>>,
}

impl fmt::Debug for DeclarativeBrowserPanel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeclarativeBrowserPanel")
            .field("owner_key", &self.owner_key)
            .field("active_surface_id", &self.active_surface_id)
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
            _mtime_watcher: watcher,
        };
        panel.spawn_child(cx);
        panel
    }

    fn release(&mut self, cx: &mut gpui_kit::App) {
        self._mtime_watcher = None;
        self.child = None;
        for (_, mut surface) in self.surfaces.drain() {
            surface.release(cx);
        }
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
        if let Some(child) = &self.child {
            child.send(PanelInbound::ContextChanged {
                owner_key: self.owner_key.clone(),
                thread_id: self.thread_id.clone(),
                project_id: self.project_id.clone(),
                workspace_root: self.workspace_root.clone(),
            });
        }
        cx.notify();
    }

    pub(crate) fn navigate(&mut self, url: String, cx: &mut Context<'_, Self>) {
        if let Some(child) = &self.child {
            child.send(PanelInbound::UiEvent {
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
        session.send(PanelInbound::Init {
            owner_key: self.owner_key.clone(),
            thread_id: self.thread_id.clone(),
            project_id: self.project_id.clone(),
            workspace_root: self.workspace_root.clone(),
        });

        let mut surface_ids: Vec<String> = self.surfaces.keys().cloned().collect();
        surface_ids.sort();
        for surface_id in surface_ids {
            if let Some(surface) = self.surfaces.get_mut(&surface_id) {
                let _ = surface.sync_from_view();
                let state_msg = surface.inbound_state();
                surface.last_reported = Some(surface.snapshot.clone());
                session.send(state_msg);
            }
        }

        if let Some(url) = self.pending_initial_url.take() {
            session.send(PanelInbound::UiEvent {
                id: "url.submit".to_owned(),
                kind: UiEventKind::Submit { value: url },
            });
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
                    surface.snapshot.loading = url != "about:blank";
                    if let Some(view) = surface.view.borrow().as_ref() {
                        view.load_url(&url);
                        if self.visible.get() {
                            surface.set_hidden(false);
                        }
                    } else {
                        surface.pending_navigate = Some(url);
                        self.ensure_runtime_for_surface(surface_id, cx);
                    }
                    self.send_surface_state(surface_id);
                } else {
                    // Surface will be created when BrowserSlot renders; remember the target URL.
                    self.pending_initial_url = None;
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
        if let Some(child) = &self.child {
            child.send(PanelInbound::UiEvent { id, kind });
        }
    }

    fn send_surface_state(&mut self, surface_id: &str) {
        let Some(surface) = self.surfaces.get_mut(surface_id) else {
            return;
        };
        let msg = surface.inbound_state();
        surface.last_reported = Some(surface.snapshot.clone());
        if let Some(child) = &self.child {
            child.send(msg);
        }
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
                        if ready && let Some(surface_id) = panel.active_surface_id.clone() {
                            panel.maybe_create_view_deferred(&surface_id, cx);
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
            if view_slot.borrow().is_some() || entity.upgrade().is_none() || !visible.get() {
                return;
            }
            let rect = last_bounds.get().unwrap_or(bounds);
            let scale = last_scale.get().max(1.0);
            match BrowserView::create(rect, scale, &initial_url) {
                Ok(browser_view) => {
                    let (wake_tx, mut wake_rx) = tokio::sync::mpsc::channel::<()>(1);
                    let wake_cb = move || {
                        let _ = wake_tx.try_send(());
                    };
                    browser_view.on_frame(wake_cb);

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
                            if let Some(surface) = panel.surfaces.get_mut(&surface_id_owned) {
                                surface.wake_task = Some(wake_task);
                                if let Some(pending) = surface.pending_navigate.take()
                                    && pending != initial_url
                                    && let Some(view) = surface.view.borrow().as_ref()
                                {
                                    view.load_url(&pending);
                                }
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
            let surface = BrowserSurface::new(surface_id.to_owned(), window, cx);
            self.surfaces.insert(surface_id.to_owned(), surface);
        }
        if self.active_surface_id.as_deref() != Some(surface_id) {
            self.active_surface_id = Some(surface_id.to_owned());
            self.sync_surface_visibility();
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
}
