//! Right-panel surfaces for `conn-app`: Conn tab header, Files explorer + source preview,
//! Diff viewer, local PTY Terminal, and Browser surface.

pub(crate) mod addons;
mod address;
pub(crate) mod annotations;
pub(crate) mod annotator_surfaces;
#[cfg(feature = "panel-api")]
use conn_panel_api as api;
mod browser;
mod browser_context_menu;
mod browser_inline_logins;
mod browser_passkeys;
#[cfg(feature = "panel-database")]
use conn_panel_database as database;
mod declarative_browser;
pub(crate) use self::declarative_browser::is_enabled as declarative_browser_enabled;
#[cfg(test)]
pub(crate) use self::declarative_browser::set_test_enabled as set_test_declarative_browser_enabled;
pub(crate) use conn_ui::chrome;
use conn_ui::color;
mod device;
use conn_panel_diff as diff;
use conn_state::diff_parser;
pub(crate) use conn_ui::empty_state;
#[cfg(test)]
pub(crate) mod shots {
    use std::path::Path;

    use conn_theme::Tokens;
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{
        AnyWindowHandle, AppContext as _, Bounds, Context, Entity, HeadlessAppContext, Point,
        Render, Window, WindowBounds, WindowOptions, px, size,
    };

    /// The two themes every screenshot is taken in: (theme id, file label).
    pub(crate) const THEMES: [(&str, &str); 2] =
        [("dark-ocean", "dark"), ("t3-code-light", "light")];

    pub(crate) fn tokens_for(theme: &str) -> Tokens {
        Tokens::derive(&conn_theme::theme_by_id(theme).expect("a built-in theme"))
    }

    /// A headless app that draws into a texture: no window on screen, no focus taken.
    #[cfg(target_os = "macos")]
    pub(crate) fn context() -> HeadlessAppContext {
        HeadlessAppContext::with_platform(
            // `current_platform(true)` needs the main thread, which libtest does not give a test.
            std::sync::Arc::new(gpui_apple::AppleTextSystem::new()),
            std::sync::Arc::new(crate::superhero::AppAssets),
            gpui_kit::platform::current_headless_renderer,
        )
    }

    /// Opens a hidden window `width` by `height` showing the view `build` makes.
    pub(crate) fn open<V: Render + 'static>(
        ctx: &mut HeadlessAppContext,
        tokens: &Tokens,
        (width, height): (f32, f32),
        build: impl FnOnce(&mut Window, &mut Context<'_, V>) -> V + 'static,
    ) -> (AnyWindowHandle, Entity<V>) {
        ctx.update(|cx| {
            gpui_kit::init(cx);
            crate::fonts::register(cx);
            crate::theme::apply_kit_theme(tokens, cx);
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        Point::default(),
                        size(px(width), px(height)),
                    ))),
                    focus: false,
                    show: false,
                    ..Default::default()
                },
                cx,
                |window, cx| cx.new(|cx| build(window, cx)),
            )
            .expect("a window")
        })
    }

    /// Renders the window to `<dir>/<name>-<label>.png`.
    pub(crate) fn shoot(
        ctx: &mut HeadlessAppContext,
        window: AnyWindowHandle,
        dir: &Path,
        name: &str,
        label: &str,
    ) {
        for _ in 0..3 {
            ctx.update_window(window, |_, w, c| w.render_frame(c))
                .expect("a frame");
            ctx.run_until_parked();
        }
        let image = ctx.capture_screenshot(window).expect("a screenshot");
        image
            .save(dir.join(format!("{name}-{label}.png")))
            .expect("a saved PNG");
    }
}
use conn_panel_files as files;
pub(crate) use conn_panel_files::file_path;
#[cfg(test)]
mod file_icon_shots;
pub(crate) mod header;
#[cfg(feature = "panel-laravel-toolbar")]
use conn_panel_laravel_toolbar as laravel_toolbar;
use conn_theme::highlight;
pub(crate) mod linked_items;
#[cfg(feature = "panel-mcp")]
use conn_panel_mcp as mcp;
mod pull_request;
mod tasks;
pub(crate) use conn_panel_terminal as terminal;
pub(crate) use conn_panel_terminal::demo as terminal_demo;
#[cfg(feature = "panel-api")]
mod nodes_relay;
pub(crate) mod terminal_drawer;
mod web_bridge;
pub(crate) mod web_panel;
#[cfg(feature = "zed-files")]
pub(crate) use conn_panel_files::zed_preview;
pub(crate) use conn_panel_terminal::target as terminal_target;

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::rc::Rc;
use std::sync::Arc;

use conn_client::Connection;
use conn_state::{AnnotationRecord, BrowserTabId, PanelSurface, RightPanelTab, RightPanelTabs};
use conn_theme::Tokens;
use gpui_kit::component::v_flex;
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, App, Context, Entity, IntoElement, ParentElement, Render, Styled, Window, div, px,
};

#[cfg(feature = "panel-api")]
use self::api::ApiPanel;
use self::browser::{BrowserPanel, BrowserTabEvent, Navigation};
use self::color::to_hsla;
#[cfg(feature = "panel-database")]
use self::database::DatabasePanel;
#[cfg(all(test, feature = "panel-database"))]
pub(crate) use self::database::NO_LINKED_CONNECTION;
#[cfg(all(test, feature = "panel-database"))]
pub(crate) use self::database::TOO_MANY_PENDING_QUERIES;
use self::device::DevicePanel;
use self::diff::DiffPanel;
use self::files::FilesPanel;
use self::header::{PanelHeaderCallbacks, PanelHeaderProps, render_panel_header};
#[cfg(feature = "panel-laravel-toolbar")]
use self::laravel_toolbar::LaravelToolbarEvent;
use self::linked_items::LinkedItemsPanel;
#[cfg(feature = "panel-mcp")]
use self::mcp::McpPanel;
use self::pull_request::PullRequestPanel;
use self::tasks::TasksPanel;
use self::terminal::TerminalPanel;
use crate::a11y::ConnA11yExt as _;

/// Whether a right-panel surface is compiled into this build.
#[must_use]
pub(crate) const fn is_tab_enabled(tab: &RightPanelTab) -> bool {
    #[cfg(not(feature = "panel-api"))]
    if matches!(tab, RightPanelTab::Api) {
        return false;
    }
    #[cfg(not(feature = "panel-database"))]
    if matches!(tab, RightPanelTab::Database) {
        return false;
    }
    #[cfg(not(feature = "panel-mcp"))]
    if matches!(tab, RightPanelTab::Mcp) {
        return false;
    }
    let _ = tab;
    true
}

/// The API Client add-on that stands in for the native API surface (menu row, `R` shortcut and
/// agents' `api` id). `CONN_WEB_PANEL_API_URL` points it at a dev server rather than replacing it.
#[must_use]
pub(crate) fn api_client_addon(addons: &[addons::PanelAddon]) -> Option<&addons::PanelAddon> {
    addons
        .iter()
        .find(|addon| addon.manifest.id == addons::API_CLIENT_ADDON_ID)
}

/// What the right panel asks of the shell.
#[derive(Clone, Debug)]
pub(crate) enum RightPanelEvent {
    DisplayedFileChanged,
    /// The Files tree asked to open a file as its own tab.
    OpenFile(String),
    Definition(conn_contract::source::SourceLocation),
    AttachSource(conn_contract::source::SourceSelection),
    /// A surface asked to show another surface (e.g. Linked items opening a pull request).
    OpenTab(RightPanelTab),
    /// The Files panel asked to add a file mention to the composer's draft.
    InsertMention(String),
    /// A surface asked to send an agent prompt to the active thread (e.g. PR agent actions).
    SendPrompt(String),
    /// Browser or Device panel emitted a project annotation queue action.
    Annotation(annotations::AnnotationAction),
    /// A surface or a page asked to show `url` in a new browser tab (`openUrlInPreview`).
    OpenBrowserTab {
        url: String,
        background: bool,
        /// The browser tab whose page asked, so the new tab joins that tab's thread.
        from: Option<BrowserTabId>,
    },
    /// The Tasks panel opened a task agent's conversation as its own page: the shell holds that
    /// thread open (connecting its machine when needed) and hands back the chat it draws in.
    OpenTaskAgent {
        environment_id: String,
        thread_id: String,
    },
    /// The Tasks panel's agent page closed.
    CloseTaskAgent,
    /// A browser tab's title changed, so the tab strip shows it.
    BrowserTitleChanged,
    /// A browser tab committed a new address, so its thread's saved layout follows.
    BrowserAddressChanged,
    /// What agents read of a browser tab's page changed: the preview host reports it.
    BrowserNavChanged,
}

impl gpui_kit::EventEmitter<RightPanelEvent> for RightPanel {}

/// Hidden browsers kept live, across all threads. Each keeps a Chromium renderer (often a few
/// hundred MB) and its last frame in the sprite atlas. Six covers a few threads with a tab or
/// two each, the usual working set, and caps the worst case near a couple of GB.
const MAX_PARKED_BROWSERS: usize = 6;

#[cfg(test)]
pub(crate) type BrowserPanelHandle = BrowserPanel;

#[cfg(feature = "automation")]
const NO_BROWSER_TAB: &str = "No browser tab is open.";

/// Uniform dispatch boundary for agent-initiated panel actions targeting optional
/// right-panel surfaces. Mounts the target panel on demand with `&mut Window`.
pub(crate) enum AgentPanelAction {
    DatabaseQuery {
        sql: String,
        connection: Option<String>,
    },
    DatabaseQueueSql {
        owner: conn_state::PanelOwner,
        sql: String,
    },
    McpConnect(conn_contract::AgentPanelMcpServer),
    McpCall(conn_contract::AgentPanelMcpCall),
    AddonCallTool {
        addon_id: String,
        tool: String,
        args: serde_json::Value,
    },
    /// Lazily mounts the opt-in declarative browser panel when an agent calls
    /// `panel_open(panel: "browser", ...)` while `CONN_DECLARATIVE_BROWSER` is active.
    OpenDeclarativeBrowser {
        tab_id: Option<BrowserTabId>,
    },
}

/// Outcome of [`RightPanel::dispatch_agent_action`].
pub(crate) enum AgentPanelDispatch {
    Immediate(Result<(), String>),
    Database(
        tokio::sync::oneshot::Receiver<Result<conn_contract::AgentPanelDatabaseResult, String>>,
    ),
    McpConnect(tokio::sync::oneshot::Receiver<Result<conn_contract::AgentPanelMcpResult, String>>),
    McpCall(tokio::sync::oneshot::Receiver<Result<conn_contract::AgentPanelMcpCallResult, String>>),
    AddonTool(tokio::sync::oneshot::Receiver<Result<serde_json::Value, String>>),
}

/// Right-panel GPUI entity mounted inside Conn's right-panel card.
#[expect(
    unreachable_pub,
    reason = "binary crate module; public API for orchestrator wiring"
)]
pub struct RightPanel {
    tokens: Tokens,
    tab: RightPanelTab,
    tabs: RightPanelTabs,
    /// The open file when `tab` is [`RightPanelTab::File`].
    file: Option<String>,
    add_menu_open: bool,
    maximized: bool,
    project_id: Option<String>,
    workspace_root: Option<String>,
    thread_id: Option<String>,
    files: Entity<FilesPanel>,
    diff: Option<Entity<DiffPanel>>,
    terminal: Entity<TerminalPanel>,
    /// One browser per open browser tab, each with its own Chromium view.
    browsers: Vec<(BrowserTabId, Entity<BrowserPanel>)>,
    /// Opt-in out-of-process declarative browser panel (enabled via `CONN_DECLARATIVE_BROWSER`).
    declarative_browser: Option<Entity<declarative_browser::DeclarativeBrowserPanel>>,
    /// URL queued for the declarative browser before it mounts.
    pending_declarative_url: Option<String>,
    /// The browser tab that shows while `tab` is Browser.
    active_browser: Option<BrowserTabId>,
    /// Addresses asked for before a tab's browser exists; it loads them when made, as the
    /// navigation says (a restored address is not a visit).
    pending_browser_urls: Vec<(BrowserTabId, String, Navigation)>,
    /// Live browsers by when they last showed, oldest first.
    browsers_by_use: Vec<BrowserTabId>,
    /// Titles of tabs whose browser was closed to stay under [`MAX_PARKED_BROWSERS`].
    parked_titles: Vec<(BrowserTabId, String)>,
    /// The handles the preview host reads each tab's page through.
    preview_handles: Option<Arc<crate::preview_host::Handles>>,
    /// What a new browser tab starts with.
    connection: Option<Connection>,
    environment_id: Option<String>,
    owner: Option<conn_state::PanelOwner>,
    linked_environment: Option<String>,
    /// The browser history's project key, and the host its environment runs on. Every browser tab
    /// reads and feeds the history under them.
    history_project: Option<String>,
    history_hostname: Option<String>,
    annotations: Option<(Vec<AnnotationRecord>, bool, bool)>,
    #[cfg(feature = "panel-api")]
    api: Option<Entity<ApiPanel>>,
    #[cfg(feature = "panel-api")]
    web_api: Option<Entity<web_panel::WebPanelHost>>,
    /// Discovered web-panel add-ons (`~/.conn/panels/*/conn-panel.json`).
    addons: Arc<[addons::PanelAddon]>,
    /// Lazily mounted [`WebPanelHost`] entities keyed by add-on id.
    addon_hosts: HashMap<String, Entity<web_panel::WebPanelHost>>,
    /// The desktop tabs of each add-on's panel, one per thread that holds it, by add-on id.
    addon_preview_tabs: HashMap<String, Vec<BrowserTabId>>,
    #[cfg(feature = "panel-database")]
    database: Option<Entity<DatabasePanel>>,
    #[cfg(feature = "panel-mcp")]
    mcp: Option<Entity<McpPanel>>,
    tasks: Entity<TasksPanel>,
    pull_request: Entity<PullRequestPanel>,
    pull_requests: Option<Entity<pull_request::inbox::PullRequestInbox>>,
    linked_items: Entity<LinkedItemsPanel>,
    device: Option<Entity<DevicePanel>>,
    /// The latest server config, handed to the Device panel when it mounts.
    server_config: Option<std::sync::Arc<conn_state::providers::ServerConfigState>>,
    /// True while the right panel is open and nothing covers it (see `set_surface_visible`).
    surface_visible: bool,
    /// False when the shell draws the tab strip in its 44px glass header and the card fill.
    chrome: bool,
}

impl fmt::Debug for RightPanel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RightPanel")
            .field("tab", &self.tab)
            .field("tabs", &self.tabs)
            .field("project_id", &self.project_id)
            .field("workspace_root", &self.workspace_root)
            .field("thread_id", &self.thread_id)
            .finish_non_exhaustive()
    }
}

#[expect(dead_code, reason = "wired into the shell by the orchestrator")]
#[expect(
    unreachable_pub,
    reason = "binary crate module; public API for orchestrator wiring"
)]
impl RightPanel {
    /// Hands the Tasks panel the read-only chat its agent page draws (`None` closes it).
    pub(crate) fn set_task_agent_chat(
        &mut self,
        chat: Option<Entity<crate::chat::ChatView>>,
        cx: &mut Context<'_, Self>,
    ) {
        self.tasks
            .update(cx, |tasks, cx| tasks.set_agent_chat(chat, cx));
    }

    /// Creates a new [`RightPanel`] entity with the active theme [`Tokens`] and optional
    /// [`Connection`] to `conn-server`.
    pub fn new(
        tokens: Tokens,
        connection: Option<Connection>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let files = cx.new(|cx| {
            let mut files = FilesPanel::new(tokens.clone(), connection.clone(), window, cx);
            files.set_markdown_renderer(Rc::new(|id, source, tokens| {
                crate::chat::markdown::render_markdown(
                    id,
                    source,
                    tokens,
                    &crate::chat::markdown::MarkdownOptions::files_preview(),
                )
            }));
            files
        });
        cx.subscribe(
            &files,
            |this, _, event: &files::FilesEvent, cx| match event {
                files::FilesEvent::DisplayedFileChanged => {
                    cx.emit(RightPanelEvent::DisplayedFileChanged);
                    cx.notify();
                }
                files::FilesEvent::Definition(location) => {
                    cx.emit(RightPanelEvent::Definition(location.clone()))
                }
                files::FilesEvent::Attach(s) => cx.emit(RightPanelEvent::AttachSource(s.clone())),
                files::FilesEvent::OpenFile(path) => {
                    cx.emit(RightPanelEvent::OpenFile(path.clone()))
                }
                files::FilesEvent::RevealFolder => {
                    cx.emit(RightPanelEvent::OpenTab(RightPanelTab::Files))
                }
                files::FilesEvent::AddToChat(mention) => {
                    cx.emit(RightPanelEvent::InsertMention(mention.clone()));
                }
                files::FilesEvent::OpenInBrowser(url) => {
                    let _ = this;
                    cx.emit(RightPanelEvent::OpenBrowserTab {
                        url: url.clone(),
                        background: false,
                        from: None,
                    });
                }
            },
        )
        .detach();
        let terminal = cx.new(|cx| TerminalPanel::new(tokens.clone(), cx));
        let tasks = cx.new(|cx| TasksPanel::new(tokens.clone(), window, cx));
        cx.subscribe(
            &tasks,
            |_, _, event: &tasks::TasksPanelEvent, cx| match event {
                tasks::TasksPanelEvent::OpenAgent {
                    environment_id,
                    thread_id,
                } => cx.emit(RightPanelEvent::OpenTaskAgent {
                    environment_id: environment_id.clone(),
                    thread_id: thread_id.clone(),
                }),
                tasks::TasksPanelEvent::CloseAgent => cx.emit(RightPanelEvent::CloseTaskAgent),
            },
        )
        .detach();
        let pull_request =
            cx.new(|cx| PullRequestPanel::new(tokens.clone(), connection.clone(), window, cx));
        cx.subscribe(
            &pull_request,
            |this, _, event: &pull_request::PullRequestEvent, cx| match event {
                pull_request::PullRequestEvent::OpenInbox => {
                    this.set_tab(RightPanelTab::PullRequests, cx);
                    cx.emit(RightPanelEvent::OpenTab(RightPanelTab::PullRequests));
                }
                pull_request::PullRequestEvent::SendPrompt(prompt) => {
                    cx.emit(RightPanelEvent::SendPrompt(prompt.clone()));
                }
            },
        )
        .detach();
        let linked_items =
            cx.new(|cx| LinkedItemsPanel::new(tokens.clone(), connection.clone(), window, cx));
        cx.subscribe(&linked_items, Self::on_linked_items_event)
            .detach();

        Self {
            tokens,
            tab: RightPanelTab::Files,
            tabs: {
                let mut tabs = RightPanelTabs::default();
                tabs.activate(PanelSurface::Kind(RightPanelTab::Files));
                tabs
            },
            file: None,
            add_menu_open: false,
            maximized: false,
            project_id: None,
            workspace_root: None,
            thread_id: None,
            files,
            diff: None,
            terminal,
            browsers: Vec::new(),
            declarative_browser: None,
            pending_declarative_url: None,
            active_browser: None,
            pending_browser_urls: Vec::new(),
            browsers_by_use: Vec::new(),
            parked_titles: Vec::new(),
            preview_handles: None,
            connection,
            environment_id: None,
            owner: None,
            linked_environment: None,
            history_project: None,
            history_hostname: None,
            annotations: None,
            #[cfg(feature = "panel-api")]
            api: None,
            #[cfg(feature = "panel-api")]
            web_api: None,
            addons: Arc::from(addons::load_addons()),
            addon_hosts: HashMap::new(),
            addon_preview_tabs: HashMap::new(),
            #[cfg(feature = "panel-database")]
            database: None,
            #[cfg(feature = "panel-mcp")]
            mcp: None,
            tasks,
            pull_request,
            pull_requests: None,
            linked_items,
            device: None,
            server_config: None,
            chrome: true,
            surface_visible: false,
        }
    }

    /// Renders only the active surface; the shell owns the tab strip and the card.
    pub fn set_embedded(&mut self, embedded: bool, cx: &mut Context<'_, Self>) {
        self.chrome = !embedded;
        cx.notify();
    }

    /// Loads `url` in browser tab `id` (starting the CEF runtime on first use). A tab whose
    /// browser is not made yet loads it when it is.
    pub fn navigate_browser(&mut self, id: BrowserTabId, url: String, cx: &mut Context<'_, Self>) {
        self.load_browser(id, url, Navigation::User, cx);
    }

    /// Gives new tab `id` of a thread that is not shown the address it loads once its page is
    /// made, for the agent or when the thread shows. Loading now would file it under the shown
    /// thread.
    pub fn queue_browser_url(&mut self, id: BrowserTabId, url: String) {
        self.pending_browser_urls.retain(|(tab, ..)| *tab != id);
        self.pending_browser_urls.push((id, url, Navigation::User));
    }

    /// Loads the saved address of browser tab `id` at startup. Nothing is recorded in the history:
    /// the address is where the page ended up, not something the user opened.
    pub fn restore_browser(&mut self, id: BrowserTabId, url: String, cx: &mut Context<'_, Self>) {
        self.load_browser(id, url, Navigation::Restore, cx);
    }

    fn load_browser(
        &mut self,
        id: BrowserTabId,
        url: String,
        source: Navigation,
        cx: &mut Context<'_, Self>,
    ) {
        if declarative_browser::is_enabled() {
            let owner_key = self.declarative_owner_key();
            if let Some(panel) = &self.declarative_browser {
                panel.update(cx, |p, cx| {
                    p.navigate_tab_with_source(Some(id), &owner_key, url, source, None, cx)
                });
            } else {
                self.pending_browser_urls.retain(|(tab, ..)| *tab != id);
                self.pending_browser_urls.push((id, url.clone(), source));
                self.pending_declarative_url = Some(url);
            }
            return;
        }
        match self.browser(id) {
            Some(browser) => browser.update(cx, |b, cx| match source {
                Navigation::User => b.navigate(url, cx),
                Navigation::Restore => b.restore(url, cx),
            }),
            None => {
                self.pending_browser_urls.retain(|(tab, ..)| *tab != id);
                self.pending_browser_urls.push((id, url, source));
            }
        }
    }

    fn declarative_owner_key(&self) -> String {
        if let Some(thread_id) = &self.thread_id {
            return format!("thread:{thread_id}");
        }
        if let Some(project_id) = &self.project_id {
            return format!("project:{project_id}");
        }
        "default".to_owned()
    }

    fn ensure_declarative_browser(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<declarative_browser::DeclarativeBrowserPanel> {
        if let Some(panel) = &self.declarative_browser {
            return panel.clone();
        }
        let tokens = self.tokens.clone();
        let connection = self.connection.clone();
        let panel = cx.new(|cx| {
            declarative_browser::DeclarativeBrowserPanel::new(tokens, connection, window, cx)
        });
        cx.subscribe_in(
            &panel,
            window,
            |this, _, event: &declarative_browser::DeclarativeBrowserEvent, window, cx| {
                #[cfg(not(feature = "panel-laravel-toolbar"))]
                let _ = (this, window);
                match event {
                    declarative_browser::DeclarativeBrowserEvent::TitleChanged => {
                        cx.emit(RightPanelEvent::BrowserTitleChanged);
                    }
                    declarative_browser::DeclarativeBrowserEvent::AddressChanged => {
                        cx.emit(RightPanelEvent::BrowserAddressChanged);
                    }
                    declarative_browser::DeclarativeBrowserEvent::NavChanged => {
                        cx.emit(RightPanelEvent::BrowserNavChanged);
                    }
                    declarative_browser::DeclarativeBrowserEvent::OpenTab(request, from) => {
                        cx.emit(RightPanelEvent::OpenBrowserTab {
                            url: request.url.clone(),
                            background: request.background,
                            from: *from,
                        });
                    }
                    declarative_browser::DeclarativeBrowserEvent::Annotation(action) => {
                        cx.emit(RightPanelEvent::Annotation(action.clone()));
                    }
                    #[cfg(feature = "panel-laravel-toolbar")]
                    declarative_browser::DeclarativeBrowserEvent::OpenDatabaseQuery(sql) => {
                        this.open_database_query(sql.clone(), window, cx);
                    }
                }
            },
        )
        .detach();
        let owner_key = self.declarative_owner_key();
        let thread_id = self.thread_id.clone();
        let project_id = self.project_id.clone();
        let workspace_root = self.workspace_root.clone();
        let environment = self.environment_id.clone();
        let history = (self.history_project.clone(), self.history_hostname.clone());
        let annotations = self.annotations.clone();
        let visible = self.surface_visible && self.tab == RightPanelTab::Browser;
        let preview_handles = self.preview_handles.clone();
        let active_tab = (self.tab == RightPanelTab::Browser)
            .then_some(self.active_browser)
            .flatten();
        let pending_all: Vec<_> = std::mem::take(&mut self.pending_browser_urls);
        let mut pending_for_active = None;
        let mut pending_others = Vec::new();
        for (tab, url, source) in pending_all {
            if Some(tab) == active_tab {
                pending_for_active = Some((url, source));
            } else {
                pending_others.push((tab, url, source));
            }
        }
        let pending_url = pending_for_active.or_else(|| {
            self.pending_declarative_url
                .take()
                .map(|url| (url, Navigation::User))
        });
        panel.update(cx, |p, cx| {
            if let Some(handles) = preview_handles {
                p.set_preview_handles(handles, cx);
            }
            if let Some(environment) = environment {
                p.set_environment(environment, cx);
            }
            p.set_history_context(history.0, history.1, cx);
            if let Some((records, watching, ready)) = annotations {
                p.sync_annotations(records, watching, ready, cx);
            }
            p.set_context(owner_key.clone(), thread_id, project_id, workspace_root, cx);
            for (tab, url, source) in pending_others {
                p.queue_tab_url(tab, url, source, cx);
            }
            if let Some(id) = active_tab {
                p.select_tab(id, &owner_key, Some(window), cx);
            }
            p.set_visible(visible, cx);
            if let Some((url, source)) = pending_url {
                p.navigate_tab_with_source(active_tab, &owner_key, url, source, Some(window), cx);
            }
        });
        self.declarative_browser = Some(panel.clone());
        panel
    }

    fn browser(&self, id: BrowserTabId) -> Option<Entity<BrowserPanel>> {
        self.browsers
            .iter()
            .find(|(tab, _)| *tab == id)
            .map(|(_, browser)| browser.clone())
    }

    #[cfg(test)]
    pub(crate) fn browser_handle(
        &self,
        id: BrowserTabId,
        cx: &App,
    ) -> Option<gpui_kit::WeakEntity<BrowserPanel>> {
        if declarative_browser::is_enabled() {
            return self
                .declarative_browser
                .as_ref()
                .and_then(|panel| panel.read(cx).browser_handle_for_test(id));
        }
        self.browser(id).map(|b| b.downgrade())
    }

    #[cfg(test)]
    pub(crate) fn browser_target(&self, id: BrowserTabId, cx: &App) -> Option<String> {
        if declarative_browser::is_enabled() {
            return self
                .declarative_browser
                .as_ref()
                .and_then(|panel| panel.read(cx).browser_target_for_test(id, cx));
        }
        self.browser(id).map(|b| b.read(cx).target_url().to_owned())
    }

    /// The browser tab that shows, or showed last.
    fn active_browser_entity(&self) -> Option<Entity<BrowserPanel>> {
        self.active_browser.and_then(|id| self.browser(id))
    }

    /// Browser tab `id`'s title for the tab strip (`surfaceTitle`).
    pub fn browser_tab_title(&self, id: BrowserTabId, cx: &App) -> String {
        if declarative_browser::is_enabled() {
            if let Some(panel) = &self.declarative_browser
                && let Some(title) = panel.read(cx).tab_title(id, cx)
            {
                return title;
            }
            return self
                .pending_browser_urls
                .iter()
                .find(|(tab, ..)| *tab == id)
                .map_or_else(
                    || conn_state::browser_tab_title("", ""),
                    |(_, url, _)| conn_state::browser_tab_title("", url),
                );
        }
        if let Some((_, title)) = self.parked_titles.iter().find(|(tab, _)| *tab == id) {
            return title.clone();
        }
        match self.browser(id) {
            Some(browser) => browser.read(cx).tab_title(),
            None => self
                .pending_browser_urls
                .iter()
                .find(|(tab, ..)| *tab == id)
                .map_or_else(
                    || conn_state::browser_tab_title("", ""),
                    |(_, url, _)| conn_state::browser_tab_title("", url),
                ),
        }
    }

    /// Makes browser tab `id`'s browser with what every tab shares, and loads its pending
    /// address. Needs the window, so it runs while rendering.
    fn ensure_browser(
        &mut self,
        id: BrowserTabId,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<BrowserPanel> {
        if let Some(browser) = self.browser(id) {
            return browser;
        }
        let tokens = self.tokens.clone();
        let connection = self.connection.clone();
        let browser = cx.new(|cx| BrowserPanel::new(tokens, connection, window, cx));
        cx.subscribe(
            &browser,
            |_, _, action: &annotations::AnnotationAction, cx| {
                cx.emit(RightPanelEvent::Annotation(action.clone()));
            },
        )
        .detach();
        cx.subscribe(
            &browser,
            move |_, _, event: &BrowserTabEvent, cx| match event {
                BrowserTabEvent::TitleChanged => cx.emit(RightPanelEvent::BrowserTitleChanged),
                BrowserTabEvent::AddressChanged => cx.emit(RightPanelEvent::BrowserAddressChanged),
                BrowserTabEvent::NavChanged => cx.emit(RightPanelEvent::BrowserNavChanged),
                BrowserTabEvent::OpenTab(request) => cx.emit(RightPanelEvent::OpenBrowserTab {
                    url: request.url.clone(),
                    background: request.background,
                    from: Some(id),
                }),
            },
        )
        .detach();
        // "Open in Database" on a query of the debug bar.
        #[cfg(feature = "panel-laravel-toolbar")]
        {
            let toolbar = browser.read(cx).laravel_toolbar();
            cx.subscribe_in(
                &toolbar,
                window,
                |this, _, event: &LaravelToolbarEvent, window, cx| match event {
                    LaravelToolbarEvent::OpenQuery(sql) => {
                        this.open_database_query(sql.clone(), window, cx);
                    }
                },
            )
            .detach();
        }
        let (project, root) = (self.project_id.clone(), self.workspace_root.clone());
        let environment = self.environment_id.clone();
        let history = (self.history_project.clone(), self.history_hostname.clone());
        let annotations = self.annotations.clone();
        let host_handle = self
            .preview_handles
            .as_ref()
            .map(|handles| handles.get_or_create(id));
        let pending = self
            .pending_browser_urls
            .iter()
            .position(|(tab, ..)| *tab == id)
            .map(|index| self.pending_browser_urls.remove(index));
        browser.update(cx, |b, cx| {
            if let Some(handle) = host_handle {
                b.set_host_handle(handle);
            }
            b.set_project(project, cx);
            b.set_workspace_root(root, cx);
            if let Some(environment) = environment {
                b.set_environment(environment, cx);
            }
            // Before the pending address: opening it records the visit under the project.
            b.set_history_context(history.0, history.1, cx);
            if let Some((records, watching, ready)) = annotations {
                b.sync_annotations(records, watching, ready, cx);
            }
            match pending {
                Some((_, url, Navigation::User)) => b.navigate(url, cx),
                Some((_, url, Navigation::Restore)) => b.restore(url, cx),
                None => {}
            }
        });
        self.parked_titles.retain(|(tab, _)| *tab != id);
        self.browsers.push((id, browser.clone()));
        // The newest browser is the last the cap closes.
        self.browsers_by_use.retain(|tab| *tab != id);
        self.browsers_by_use.push(id);
        self.sync_surface_visibility(cx);
        browser
    }

    /// Closes the least recently shown hidden browsers beyond [`MAX_PARKED_BROWSERS`]. Their
    /// tabs stay with address and title, and load again when shown. This bounds the Chromium
    /// views of tabs left open in threads the user moved on from, or that went away.
    fn evict_parked_browsers(&mut self, cx: &App) {
        let shown = self.shown_browser();
        let parked = self
            .browsers_by_use
            .iter()
            .filter(|id| Some(**id) != shown)
            .count();
        let over = parked.saturating_sub(MAX_PARKED_BROWSERS);
        let evicted: Vec<BrowserTabId> = self
            .browsers_by_use
            .iter()
            .copied()
            .filter(|id| Some(*id) != shown)
            .take(over)
            .collect();
        for id in evicted {
            self.browsers_by_use.retain(|tab| *tab != id);
            let Some(index) = self.browsers.iter().position(|(tab, _)| *tab == id) else {
                continue;
            };
            let (_, browser) = self.browsers.remove(index);
            let page = browser.read(cx);
            let (url, title) = (page.page_url(), page.tab_title());
            // Dropping the last handle releases its frame and closes its Chromium view.
            drop(browser);
            self.pending_browser_urls.retain(|(tab, ..)| *tab != id);
            // `url` is where the page ended up, so it comes back as a restore, never a visit.
            self.pending_browser_urls
                .push((id, url, Navigation::Restore));
            self.parked_titles.push((id, title));
        }
    }

    /// The browser tab on screen, if one is.
    fn shown_browser(&self) -> Option<BrowserTabId> {
        (self.surface_visible && self.tab == RightPanelTab::Browser)
            .then_some(self.active_browser)
            .flatten()
    }

    /// Drops a closed browser tab's browser and its pending address. Only that tab: the shell
    /// can hold tabs this panel has not shown yet (a background tab), and their addresses stay.
    /// Dropping the browser releases its last frame and closes its Chromium view.
    fn drop_browser(&mut self, surface: &PanelSurface, cx: &mut Context<'_, Self>) {
        let PanelSurface::Browser(closed) = *surface else {
            return;
        };
        if let Some(panel) = &self.declarative_browser {
            panel.update(cx, |p, cx| p.close_tab(closed, cx));
        }
        self.browsers.retain(|(id, _)| *id != closed);
        self.pending_browser_urls.retain(|(id, ..)| *id != closed);
        self.browsers_by_use.retain(|id| *id != closed);
        self.parked_titles.retain(|(id, _)| *id != closed);
        if self.active_browser == Some(closed) {
            self.active_browser = None;
        }
    }

    /// Materializes browser tab `id` for `preview_host` (routing to [`DeclarativeBrowserPanel`]
    /// when `CONN_DECLARATIVE_BROWSER` is enabled, otherwise to [`BrowserPanel`]).
    pub(crate) fn host_preview_tab(
        &mut self,
        id: BrowserTabId,
        owner_key: Option<String>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if declarative_browser::is_enabled() {
            let owner_key = owner_key.unwrap_or_else(|| self.declarative_owner_key());
            let pending = self
                .pending_browser_urls
                .iter()
                .position(|(tab, ..)| *tab == id)
                .map(|idx| {
                    let (_, url, source) = self.pending_browser_urls.remove(idx);
                    (url, source)
                });
            let panel = self.ensure_declarative_browser(window, cx);
            panel.update(cx, |p, cx| {
                if let Some((url, source)) = pending {
                    p.queue_tab_url(id, url, source, cx);
                }
                let _ = p.materialize_tab(id, &owner_key, None, window, cx);
            });
            return;
        }
        let _ = self.host_browser(id, window, cx);
    }

    /// Navigates browser tab `id` for `preview_host` (e.g. an adopted desktop tab opened by
    /// `panel_open(panel: "browser", url: ...)`).
    pub(crate) fn navigate_preview_tab(
        &mut self,
        id: BrowserTabId,
        owner_key: Option<String>,
        url: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if declarative_browser::is_enabled() {
            let owner_key = owner_key.unwrap_or_else(|| self.declarative_owner_key());
            let panel = self.ensure_declarative_browser(window, cx);
            panel.update(cx, |p, cx| {
                p.navigate_tab(Some(id), &owner_key, url, Some(window), cx);
                let _ = p.materialize_tab(id, &owner_key, None, window, cx);
            });
            return;
        }
        self.navigate_browser(id, url, cx);
    }

    /// Refreshes the active declarative browser surface after an inbound `preview_host` operation.
    pub(crate) fn sync_preview_tab(
        &mut self,
        id: BrowserTabId,
        navigated_url: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if declarative_browser::is_enabled()
            && let Some(panel) = &self.declarative_browser
        {
            panel.update(cx, |p, cx| p.handle_agent_sync_tab(id, navigated_url, cx));
        }
    }

    /// Syncs an inbound `preview_host` `setColorScheme` command onto the declarative browser tab.
    pub(crate) fn set_preview_color_scheme(
        &mut self,
        id: BrowserTabId,
        scheme: &str,
        cx: &mut Context<'_, Self>,
    ) {
        if declarative_browser::is_enabled()
            && let Some(panel) = &self.declarative_browser
        {
            panel.update(cx, |p, cx| p.handle_agent_color_scheme(id, scheme, cx));
        }
    }

    /// Browser tab `id`'s browser for an agent. A tab whose browser the cap closed gets a new one
    /// loading its saved address, as showing it does, and makes its page even while hidden so
    /// the command can reach it. The page's size is the other browsers' (they all fill the same
    /// panel area), else a default.
    pub(crate) fn host_browser(
        &mut self,
        id: BrowserTabId,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<BrowserPanel> {
        if declarative_browser::is_enabled() {
            let owner_key = self.declarative_owner_key();
            let pending = self
                .pending_browser_urls
                .iter()
                .position(|(tab, ..)| *tab == id)
                .map(|idx| {
                    let (_, url, source) = self.pending_browser_urls.remove(idx);
                    (url, source)
                });
            let panel = self.ensure_declarative_browser(window, cx);
            if let Some(browser) = panel.update(cx, |p, cx| {
                if let Some((url, source)) = pending {
                    p.queue_tab_url(id, url, source, cx);
                }
                p.materialize_tab(id, &owner_key, None, window, cx)
            }) {
                return browser;
            }
        }
        // Every browser fills the same panel area, so a live one's bounds fit the new page.
        let bounds = self
            .browsers
            .iter()
            .find_map(|(_, browser)| browser.read(cx).web_bounds())
            .or(Some(conn_web::Rect {
                x: 0.0,
                y: 0.0,
                width: 900.0,
                height: 700.0,
            }));
        let browser = self.ensure_browser(id, window, cx);
        browser.update(cx, |b, cx| b.make_view_while_hidden(bounds, cx));
        browser
    }

    /// Browser tab `id`'s browser for the automation hook. `id` is a tab of the shown thread, so
    /// another thread's page is never the one acted on; none means that thread has no browser
    /// tab.
    #[cfg(feature = "automation")]
    fn automation_browser(
        &mut self,
        id: Option<BrowserTabId>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Result<Entity<BrowserPanel>, String> {
        let id = id.ok_or_else(|| NO_BROWSER_TAB.to_owned())?;
        if declarative_browser::is_enabled() {
            let owner_key = self.declarative_owner_key();
            let panel = self.ensure_declarative_browser(window, cx);
            return panel
                .update(cx, |p, cx| {
                    p.materialize_tab(id, &owner_key, None, window, cx)
                })
                .ok_or_else(|| NO_BROWSER_TAB.to_owned());
        }
        if let Some(browser) = self.browser(id) {
            return Ok(browser);
        }
        Ok(self.host_browser(id, window, cx))
    }

    /// Shares the handles the preview host reads each tab's page through. Browsers made from now
    /// on, and the ones that exist, use them.
    pub(crate) fn set_preview_handles(
        &mut self,
        handles: Arc<crate::preview_host::Handles>,
        cx: &mut Context<'_, Self>,
    ) {
        if declarative_browser::is_enabled() {
            if let Some(panel) = &self.declarative_browser {
                let handles_for_panel = Arc::clone(&handles);
                panel.update(cx, |p, cx| p.set_preview_handles(handles_for_panel, cx));
            }
        } else {
            for (id, browser) in &self.browsers {
                let handle = handles.get_or_create(*id);
                browser.update(cx, |b, _| b.set_host_handle(handle));
            }
        }
        self.preview_handles = Some(handles);
        let mounted: Vec<String> = self.addon_hosts.keys().cloned().collect();
        for id in mounted {
            self.attach_addon_preview(&id, cx);
        }
    }

    /// The address and title browser tab `id` shows, or will show once its browser exists.
    pub(crate) fn browser_tab_facts(&self, id: BrowserTabId, cx: &App) -> (String, String) {
        if declarative_browser::is_enabled() {
            let url = self.browser_address(id, cx).unwrap_or_default();
            return (url, self.browser_tab_title(id, cx));
        }
        let url = match self.browser(id) {
            Some(browser) => browser.read(cx).page_url(),
            None => self
                .pending_browser_urls
                .iter()
                .find(|(tab, ..)| *tab == id)
                .map(|(_, url, _)| url.clone())
                .unwrap_or_default(),
        };
        (url, self.browser_tab_title(id, cx))
    }

    /// Diagnostic state of browser tab `id`.
    #[cfg(feature = "automation")]
    pub fn browser_state(
        &mut self,
        id: Option<BrowserTabId>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Result<serde_json::Value, String> {
        let mut state = self
            .automation_browser(id, window, cx)?
            .read(cx)
            .automation_state();
        if let Some(object) = state.as_object_mut() {
            let tab_count = if declarative_browser::is_enabled() {
                self.declarative_browser
                    .as_ref()
                    .map_or(0, |panel| panel.read(cx).surface_count())
            } else {
                self.browsers.len()
            };
            object.insert("tabCount".into(), tab_count.into());
        }
        Ok(state)
    }

    /// Browser tab `id`'s page title (empty before a page loads).
    #[cfg(feature = "automation")]
    pub fn browser_title(
        &mut self,
        id: Option<BrowserTabId>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Result<String, String> {
        Ok(self.automation_browser(id, window, cx)?.read(cx).title())
    }

    #[cfg(feature = "automation")]
    pub fn browser_preview_eval(
        &mut self,
        id: Option<BrowserTabId>,
        expression: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Result<tokio::sync::oneshot::Receiver<Result<serde_json::Value, String>>, String> {
        self.automation_browser(id, window, cx)?
            .update(cx, |b, _| b.start_preview_eval(expression))
    }

    #[cfg(feature = "automation")]
    pub fn browser_preview_call(
        &mut self,
        id: Option<BrowserTabId>,
        op: &str,
        params: &serde_json::Value,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Result<tokio::sync::oneshot::Receiver<Result<serde_json::Value, String>>, String> {
        self.automation_browser(id, window, cx)?
            .update(cx, |b, _| b.start_preview_call(op, params))
    }

    #[cfg(feature = "automation")]
    pub fn browser_screenshot(
        &mut self,
        id: Option<BrowserTabId>,
        path: &std::path::Path,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Result<serde_json::Value, String> {
        self.automation_browser(id, window, cx)?
            .read(cx)
            .save_browser_screenshot(path)
    }

    /// Places an agent-provided SQL query in the Database editor without executing it.
    /// Shows `surface` with the panel visible or not, in that order: the surface it leaves and
    /// the one it picks see the new visibility, so a closed panel's browser runs no script.
    pub fn show_surface(
        &mut self,
        surface: &PanelSurface,
        visible: bool,
        cx: &mut Context<'_, Self>,
    ) {
        self.surface_visible = visible;
        self.set_surface(surface, cx);
        self.sync_surface_visibility(cx);
    }

    /// Mounts the API panel on first use with the latest theme tokens and project/environment context.
    #[cfg(feature = "panel-api")]
    fn ensure_api(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> Entity<ApiPanel> {
        if let Some(api) = &self.api {
            return api.clone();
        }
        let tokens = self.tokens.clone();
        let api = cx.new(|cx| ApiPanel::new(tokens, window, cx));
        #[cfg(feature = "panel-laravel-toolbar")]
        {
            let api_toolbar = api.read(cx).laravel_toolbar();
            cx.subscribe_in(
                &api_toolbar,
                window,
                |this, _, event: &LaravelToolbarEvent, window, cx| match event {
                    LaravelToolbarEvent::OpenQuery(sql) => {
                        this.open_database_query(sql.clone(), window, cx);
                    }
                },
            )
            .detach();
        }
        let environment = self.environment_id.clone();
        let project = self.project_id.clone();
        let root = self.workspace_root.clone();
        api.update(cx, |p, cx| {
            if let Some(environment) = environment {
                p.set_environment(environment, cx);
            }
            p.set_project(project, cx);
            p.set_workspace_root(root, cx);
        });
        self.api = Some(api.clone());
        api
    }

    /// Returns the shared list of discovered web-panel add-ons.
    pub(crate) fn addons_arc(&self) -> Arc<[addons::PanelAddon]> {
        Arc::clone(&self.addons)
    }

    /// Replaces the discovered add-on list live (for example, on Orbit panel sync or
    /// `panel_list_tools` re-scan).
    pub(crate) fn set_addons(
        &mut self,
        addons: Arc<[addons::PanelAddon]>,
        cx: &mut Context<'_, Self>,
    ) {
        let previous = std::mem::replace(&mut self.addons, addons);
        self.addon_hosts.retain(|id, _| {
            let Some(next) = self.addons.iter().find(|addon| addon.manifest.id == *id) else {
                return false;
            };
            let prev = previous.iter().find(|addon| addon.manifest.id == *id);
            prev.is_some_and(|p| p.same_host(next))
        });
        cx.notify();
    }

    #[cfg(test)]
    pub(crate) fn set_addons_for_test(&mut self, addons: Arc<[addons::PanelAddon]>) {
        self.addons = addons;
    }

    /// Stands in for add-on `id`'s mounted panel moving to `url`, by a load or a `pushState`.
    #[cfg(test)]
    pub(crate) fn addon_address_changed_for_test(&self, id: &str, url: &str, cx: &mut App) {
        if let Some(host) = self.addon_hosts.get(id) {
            host.update(cx, |host, cx| host.address_changed_for_test(url, cx));
        }
    }

    #[cfg(test)]
    pub(crate) fn addon_mounted_for_test(&self, id: &str) -> bool {
        self.addon_hosts.contains_key(id)
    }

    /// Reloads a mounted web-panel add-on in place if open.
    pub(crate) fn reload_addon(&mut self, id: &str, cx: &mut Context<'_, Self>) {
        if let Some(host) = self.addon_hosts.get(id) {
            host.update(cx, |panel, cx| panel.reload(cx));
        }
    }

    #[cfg(all(test, feature = "panel-api"))]
    pub(crate) fn web_api_mounted_for_test(&self) -> bool {
        self.web_api.is_some()
    }

    fn web_panel_context(&self) -> web_panel::WebPanelContext {
        let owner_key = self
            .owner
            .as_ref()
            .map(|owner| format!("{}:{}", owner.environment, owner.thread))
            .or_else(|| self.thread_id.clone())
            .or_else(|| self.project_id.as_ref().map(|id| format!("project:{id}")))
            .unwrap_or_else(|| "standalone".to_owned());
        web_panel::WebPanelContext {
            owner_key,
            thread_id: self.thread_id.clone(),
            project_id: self.project_id.clone(),
            workspace_root: self.workspace_root.clone(),
        }
    }

    fn sync_web_panel_contexts(&self, cx: &mut Context<'_, Self>) {
        let context = self.web_panel_context();
        #[cfg(feature = "panel-api")]
        if let Some(web_api) = &self.web_api {
            let ctx_copy = context.clone();
            web_api.update(cx, |host, cx| host.set_context(ctx_copy, cx));
        }
        for (id, host) in &self.addon_hosts {
            let ctx_copy = context.clone();
            let serving = self.addon_serving_tab(id);
            host.update(cx, |host, cx| {
                host.set_context(ctx_copy, cx);
                host.set_serving_tab(serving, cx);
            });
        }
    }

    /// The desktop tab of add-on `id`'s panel in the shown thread: the one whose agent may use
    /// the shared panel page now.
    fn addon_serving_tab(&self, id: &str) -> Option<BrowserTabId> {
        self.owner
            .as_ref()
            .map(|owner| crate::preview_host::panel_tab_id(owner, id))
    }

    /// Sets the desktop tabs of each add-on's panel (one per thread that holds it) and hands
    /// their handles to the mounted panels.
    pub(crate) fn set_addon_preview_tabs(
        &mut self,
        tabs: HashMap<String, Vec<BrowserTabId>>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.addon_preview_tabs == tabs {
            return;
        }
        let ids: HashSet<String> = self
            .addon_preview_tabs
            .keys()
            .chain(tabs.keys())
            .cloned()
            .collect();
        self.addon_preview_tabs = tabs;
        for id in ids {
            self.attach_addon_preview(&id, cx);
        }
    }

    /// Gives add-on `id`'s mounted panel the handles of its desktop tabs.
    fn attach_addon_preview(&self, id: &str, cx: &mut Context<'_, Self>) {
        let (Some(host), Some(handles)) = (self.addon_hosts.get(id), &self.preview_handles) else {
            return;
        };
        let Some(addon) = self.addons.iter().find(|addon| addon.manifest.id == id) else {
            return;
        };
        let tabs: Vec<_> = self
            .addon_preview_tabs
            .get(id)
            .into_iter()
            .flatten()
            .map(|tab| (*tab, handles.get_or_create(*tab)))
            .collect();
        let policy = addon.preview_policy(None);
        host.update(cx, |host, cx| host.set_preview_handles(tabs, policy, cx));
    }

    /// Mounts add-on `id`'s panel and makes its page, even while hidden, for an agent's request.
    /// `false` when no such add-on is installed.
    pub(crate) fn host_addon_preview(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        let Some(host) = self.ensure_addon_host(id, window, cx) else {
            return false;
        };
        host.update(cx, |host, cx| host.make_page_for_agent(cx));
        true
    }

    /// The address add-on `id`'s panel rests at (without bridge credentials), the origin agents
    /// may navigate it within, and its desktop tabs' title. A panel served by the local bridge has
    /// neither address nor origin until it mounts. Not the shared page's current address: that
    /// belongs to the thread it shows.
    pub(crate) fn addon_preview_facts(
        &self,
        id: &str,
        cx: &App,
    ) -> Option<(String, Option<String>, String)> {
        if let Some(host) = self.addon_hosts.get(id) {
            let host = host.read(cx);
            return Some((
                host.resting_url(),
                host.origin(),
                host.preview_title().to_owned(),
            ));
        }
        let addon = self.addons.iter().find(|addon| addon.manifest.id == id)?;
        let url = addon.external_url().unwrap_or_default();
        let origin = addons::origin_of_url(&url);
        Some((url, origin, format!("{} (panel)", addon.manifest.name)))
    }

    /// Mounts the web-hosted API panel on first use when `CONN_WEB_PANEL_API_URL` is configured.
    #[cfg(feature = "panel-api")]
    fn ensure_web_api(
        &mut self,
        url: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<web_panel::WebPanelHost> {
        if let Some(web_api) = &self.web_api {
            return web_api.clone();
        }
        let tokens = self.tokens.clone();
        let context = self.web_panel_context();
        let config = web_panel::WebPanelConfig::for_web_api(url.to_owned());
        let host = cx.new(|cx| web_panel::WebPanelHost::new(config, tokens, context, window, cx));
        let visible = self.surface_visible && self.tab == RightPanelTab::Api;
        host.update(cx, |panel, cx| panel.set_visible(visible, cx));
        self.web_api = Some(host.clone());
        host
    }

    /// Lazily mounts a [`web_panel::WebPanelHost`] for discovered add-on `id` on first activation.
    fn ensure_addon_host(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Option<Entity<web_panel::WebPanelHost>> {
        if let Some(host) = self.addon_hosts.get(id) {
            return Some(host.clone());
        }
        let addon = self.addons.iter().find(|a| a.manifest.id == id)?.clone();
        let tokens = self.tokens.clone();
        let context = self.web_panel_context();
        let config = web_panel::WebPanelConfig::for_addon(&addon);
        let host = cx.new(|cx| web_panel::WebPanelHost::new(config, tokens, context, window, cx));
        let visible = self.surface_visible
            && matches!(&self.tab, RightPanelTab::Addon(active_id) if active_id == id);
        let serving = self.addon_serving_tab(id);
        host.update(cx, |panel, cx| {
            panel.set_visible(visible, cx);
            panel.set_serving_tab(serving, cx);
        });
        cx.subscribe(
            &host,
            |_, _, event: &web_panel::WebPanelEvent, cx| match event {
                web_panel::WebPanelEvent::PageChanged => {
                    cx.emit(RightPanelEvent::BrowserNavChanged)
                }
                // The shared page shows the shown thread, so the tab joins that thread.
                web_panel::WebPanelEvent::OpenTab { url, background } => {
                    cx.emit(RightPanelEvent::OpenBrowserTab {
                        url: url.clone(),
                        background: *background,
                        from: None,
                    });
                }
            },
        )
        .detach();
        self.addon_hosts.insert(id.to_owned(), host.clone());
        self.attach_addon_preview(id, cx);
        Some(host)
    }

    /// Invokes a live tool handler on add-on `addon_id` (or `"api"` when `CONN_WEB_PANEL_API_URL`
    /// is active), mounting its web panel host on demand.
    pub(crate) fn invoke_addon_tool(
        &mut self,
        addon_id: &str,
        tool: &str,
        args: serde_json::Value,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> tokio::sync::oneshot::Receiver<Result<serde_json::Value, String>> {
        // Same rule as validation: an `api` that resolves to an installed add-on (the bundled API
        // Client carrying the dev URL, or a user/profile override) dispatches to that add-on.
        #[cfg(feature = "panel-api")]
        if addons::routes_to_configured_web_api(addon_id, &self.addons)
            && let Some(url) = web_panel::configured_api_panel_url()
        {
            let host = self.ensure_web_api(&url, window, cx);
            return host.update(cx, |panel, cx| panel.invoke_tool(tool, args, cx));
        }
        let addon_id = addons::resolve_addon_id(addon_id, &self.addons);
        let Some(host) = self.ensure_addon_host(addon_id, window, cx) else {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let _ = tx.send(Err(format!("Add-on panel '{addon_id}' is not installed.")));
            return rx;
        };
        host.update(cx, |panel, cx| panel.invoke_tool(tool, args, cx))
    }

    /// Mounts the Database panel on first use with the latest theme tokens, owner, linked
    /// environment, and project context.
    #[cfg(feature = "panel-database")]
    fn ensure_database(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<DatabasePanel> {
        if let Some(database) = &self.database {
            return database.clone();
        }
        let tokens = self.tokens.clone();
        let database = cx.new(|cx| DatabasePanel::new(tokens, window, cx));
        let owner = self.owner.clone();
        let linked = self.linked_environment.clone();
        let project = self.project_id.clone();
        let root = self.workspace_root.clone();
        database.update(cx, |p, cx| {
            p.set_owner(owner);
            p.set_linked_environment(linked);
            p.set_project(project, root, cx);
            p.deliver_pending(cx);
        });
        self.database = Some(database.clone());
        database
    }

    /// Mounts the MCP panel on first use with the latest theme tokens and project context.
    #[cfg(feature = "panel-mcp")]
    fn ensure_mcp(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> Entity<McpPanel> {
        if let Some(mcp) = &self.mcp {
            return mcp.clone();
        }
        let tokens = self.tokens.clone();
        let mcp = cx.new(|cx| McpPanel::new(tokens, window, cx));
        let project = self.project_id.clone();
        let root = self.workspace_root.clone();
        mcp.update(cx, |p, cx| p.set_project(project, root, cx));
        self.mcp = Some(mcp.clone());
        mcp
    }

    /// Mounts the Pull Requests inbox on first use with the latest theme tokens and connection.
    fn ensure_pull_requests(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<pull_request::inbox::PullRequestInbox> {
        if let Some(pull_requests) = &self.pull_requests {
            return pull_requests.clone();
        }
        let tokens = self.tokens.clone();
        let connection = self.connection.clone();
        let pull_requests =
            cx.new(|cx| pull_request::inbox::PullRequestInbox::new(tokens, connection, window, cx));
        cx.subscribe(
            &pull_requests,
            |this, _, target: &pull_request::inbox::OpenRequest, cx| {
                let entry = &target.0;
                this.pull_request.update(cx, |panel, cx| {
                    panel.open_pull_request(
                        entry.project_id.clone(),
                        Some(entry.host.clone()),
                        entry.repository.clone(),
                        entry.number,
                        Some(entry.url.clone()),
                        cx,
                    )
                });
                this.set_tab(RightPanelTab::PullRequest, cx);
                cx.emit(RightPanelEvent::OpenTab(RightPanelTab::PullRequest));
            },
        )
        .detach();
        let active = self.surface_visible && self.tab == RightPanelTab::PullRequests;
        pull_requests.update(cx, |p, cx| p.set_active(active, cx));
        self.pull_requests = Some(pull_requests.clone());
        pull_requests
    }

    /// Mounts the Diff panel on first use with the latest theme tokens, connection, workspace
    /// root, thread and visibility. It needs no window, so a turn-diff request can mount it.
    fn ensure_diff(&mut self, cx: &mut Context<'_, Self>) -> Entity<DiffPanel> {
        if let Some(diff) = &self.diff {
            return diff.clone();
        }
        let tokens = self.tokens.clone();
        let connection = self.connection.clone();
        let diff = cx.new(|_| DiffPanel::new(tokens, connection));
        let root = self.workspace_root.clone();
        let thread = self.thread_id.clone();
        let active = self.surface_visible && self.tab == RightPanelTab::Diff;
        diff.update(cx, |p, cx| {
            // Root before thread, as `set_context` hands them over.
            p.set_workspace_root(root, cx);
            p.set_thread(thread, cx);
            p.set_active(active, cx);
        });
        self.diff = Some(diff.clone());
        diff
    }

    /// Mounts the Device panel on first use with the latest theme tokens, connection, server
    /// config, thread, annotations and visibility.
    fn ensure_device(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Entity<DevicePanel> {
        if let Some(device) = &self.device {
            return device.clone();
        }
        let tokens = self.tokens.clone();
        let connection = self.connection.clone();
        let device = cx.new(|cx| DevicePanel::new(tokens, connection, window, cx));
        cx.subscribe(
            &device,
            |_, _, action: &annotations::AnnotationAction, cx| {
                cx.emit(RightPanelEvent::Annotation(action.clone()));
            },
        )
        .detach();
        let config = self.server_config.clone();
        let (root, thread) = (self.workspace_root.clone(), self.thread_id.clone());
        let annotations = self.annotations.clone();
        let visible = self.surface_visible && self.tab == RightPanelTab::Device;
        device.update(cx, |p, cx| {
            if let Some(config) = config {
                p.set_server_config(config, cx);
            }
            p.set_thread(root, thread, cx);
            if let Some((records, watching, ready)) = annotations {
                p.sync_annotations(records, watching, ready, cx);
            }
            p.set_visible(visible, cx);
        });
        self.device = Some(device.clone());
        device
    }

    /// Opens a SQL query handed over from another surface (e.g. the Laravel toolbar) in the
    /// Database panel when that feature is enabled.
    #[cfg(feature = "panel-laravel-toolbar")]
    fn open_database_query(
        &mut self,
        sql: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        #[cfg(feature = "panel-database")]
        {
            let database = self.ensure_database(window, cx);
            database.update(cx, |panel, cx| panel.set_agent_sql(sql, cx));
            cx.emit(RightPanelEvent::OpenTab(RightPanelTab::Database));
        }
        #[cfg(not(feature = "panel-database"))]
        let _ = (sql, window, cx);
    }

    /// Dispatches an agent-initiated action targeting an optional panel, mounting that panel
    /// on demand with `window`.
    pub(crate) fn dispatch_agent_action(
        &mut self,
        action: AgentPanelAction,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> AgentPanelDispatch {
        match action {
            AgentPanelAction::DatabaseQuery { sql, connection } => {
                #[cfg(feature = "panel-database")]
                {
                    let database = self.ensure_database(window, cx);
                    AgentPanelDispatch::Database(
                        database.update(cx, |panel, cx| panel.run_agent_query(sql, connection, cx)),
                    )
                }
                #[cfg(not(feature = "panel-database"))]
                {
                    let _ = (sql, connection, window, cx);
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let _ = tx.send(Err(
                        "The Database panel is not enabled in this build.".to_owned()
                    ));
                    AgentPanelDispatch::Database(rx)
                }
            }
            AgentPanelAction::DatabaseQueueSql { owner, sql } => {
                #[cfg(feature = "panel-database")]
                {
                    let database = self.ensure_database(window, cx);
                    AgentPanelDispatch::Immediate(
                        database.update(cx, |panel, cx| panel.queue_sql(&owner, sql, cx)),
                    )
                }
                #[cfg(not(feature = "panel-database"))]
                {
                    let _ = (owner, sql, window, cx);
                    AgentPanelDispatch::Immediate(Err(
                        "The Database panel is not enabled in this build.".to_owned(),
                    ))
                }
            }
            AgentPanelAction::McpConnect(spec) => {
                #[cfg(feature = "panel-mcp")]
                {
                    let mcp = self.ensure_mcp(window, cx);
                    AgentPanelDispatch::McpConnect(
                        mcp.update(cx, |panel, cx| panel.run_agent_connect(spec, cx)),
                    )
                }
                #[cfg(not(feature = "panel-mcp"))]
                {
                    let _ = (spec, window, cx);
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let _ = tx.send(Err("The MCP panel is not enabled in this build.".to_owned()));
                    AgentPanelDispatch::McpConnect(rx)
                }
            }
            AgentPanelAction::McpCall(call) => {
                #[cfg(feature = "panel-mcp")]
                {
                    let mcp = self.ensure_mcp(window, cx);
                    AgentPanelDispatch::McpCall(
                        mcp.update(cx, |panel, cx| panel.run_agent_call(call, cx)),
                    )
                }
                #[cfg(not(feature = "panel-mcp"))]
                {
                    let _ = (call, window, cx);
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let _ = tx.send(Err("The MCP panel is not enabled in this build.".to_owned()));
                    AgentPanelDispatch::McpCall(rx)
                }
            }
            AgentPanelAction::AddonCallTool {
                addon_id,
                tool,
                args,
            } => AgentPanelDispatch::AddonTool(
                self.invoke_addon_tool(&addon_id, &tool, args, window, cx),
            ),
            AgentPanelAction::OpenDeclarativeBrowser { tab_id } => {
                if declarative_browser::is_enabled() {
                    let owner_key = self.declarative_owner_key();
                    let target_tab = tab_id.or(self.active_browser);
                    let panel = self.ensure_declarative_browser(window, cx);
                    if let Some(id) = target_tab {
                        panel.update(cx, |p, cx| p.select_tab(id, &owner_key, Some(window), cx));
                    }
                }
                AgentPanelDispatch::Immediate(Ok(()))
            }
        }
    }

    /// Points the Terminal at the shown thread: its machine, folder and the connection of its
    /// environment. The thread's own terminal session shows; other threads' sessions stay put.
    pub fn set_terminal_target(
        &mut self,
        target: terminal_target::TerminalTarget,
        connection: Option<Connection>,
        cx: &mut Context<'_, Self>,
    ) {
        self.terminal
            .update(cx, |p, cx| p.set_target(target, connection, cx));
    }

    /// The machine the shown thread's terminal runs on, for the tab title (`Terminal · agent`).
    pub fn terminal_machine(&self, cx: &App) -> Option<String> {
        self.terminal.read(cx).machine_label().map(str::to_owned)
    }

    /// The shown thread's panel owner, for what waits per thread (the Database query). Set it
    /// before [`Self::set_context`], so a waiting query never lands in another project.
    pub fn set_owner(&mut self, owner: Option<conn_state::PanelOwner>, cx: &mut Context<'_, Self>) {
        self.owner = owner;
        #[cfg(feature = "panel-database")]
        if let Some(database) = &self.database {
            database.update(cx, |p, _| p.set_owner(self.owner.clone()));
        }
        self.sync_web_panel_contexts(cx);
    }

    /// The shown thread's linked environment (`None`: the primary), before its project is set,
    /// so a linked thread never gets this Mac's `.env` database.
    pub fn set_linked_environment(
        &mut self,
        environment: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        self.linked_environment = environment.clone();
        #[cfg(feature = "panel-database")]
        if let Some(database) = &self.database {
            database.update(cx, |p, _| p.set_linked_environment(environment));
        }
        #[cfg(not(feature = "panel-database"))]
        let _ = (environment, cx);
    }

    /// A deleted thread's waiting Database query goes with it.
    pub fn forget_owner(&mut self, owner: &conn_state::PanelOwner, cx: &mut Context<'_, Self>) {
        #[cfg(feature = "panel-database")]
        if let Some(database) = &self.database {
            database.update(cx, |panel, _| panel.forget_owner(owner));
        }
        #[cfg(not(feature = "panel-database"))]
        let _ = (owner, cx);
    }

    /// The address browser tab `id` shows or will load, for saving the thread's layout.
    pub fn browser_address(&self, id: BrowserTabId, cx: &App) -> Option<String> {
        if declarative_browser::is_enabled() {
            let url = self
                .declarative_browser
                .as_ref()
                .and_then(|panel| panel.read(cx).tab_url(id, cx))
                .or_else(|| {
                    self.pending_browser_urls
                        .iter()
                        .find(|(tab, ..)| *tab == id)
                        .map(|(_, url, _)| url.clone())
                })?;
            return (!url.is_empty()).then_some(url);
        }
        let url = match self.browser(id) {
            Some(browser) => browser.read(cx).page_url(),
            None => self
                .pending_browser_urls
                .iter()
                .find(|(tab, ..)| *tab == id)
                .map(|(_, url, _)| url.clone())?,
        };
        (!url.is_empty()).then_some(url)
    }

    #[cfg(test)]
    pub(crate) fn declarative_browser_for_test(
        &self,
    ) -> Option<Entity<declarative_browser::DeclarativeBrowserPanel>> {
        self.declarative_browser.clone()
    }

    #[cfg(test)]
    pub(crate) fn browser_count_for_test(&self) -> usize {
        self.browsers.len()
    }

    #[cfg(test)]
    pub(crate) fn files_for_test(&self) -> Entity<FilesPanel> {
        self.files.clone()
    }

    #[cfg(all(test, feature = "panel-api"))]
    pub(crate) fn api_for_test(&self) -> Option<Entity<ApiPanel>> {
        self.api.clone()
    }

    #[cfg(all(test, feature = "panel-database"))]
    pub(crate) fn database_for_test(&self) -> Option<Entity<DatabasePanel>> {
        self.database.clone()
    }

    #[cfg(all(test, feature = "panel-mcp"))]
    pub(crate) fn mcp_for_test(&self) -> Option<Entity<McpPanel>> {
        self.mcp.clone()
    }

    #[cfg(test)]
    pub(crate) fn pull_requests_mounted_for_test(&self) -> bool {
        self.pull_requests.is_some()
    }

    #[cfg(test)]
    pub(crate) fn diff_mounted_for_test(&self) -> bool {
        self.diff.is_some()
    }

    #[cfg(test)]
    pub(crate) fn device_mounted_for_test(&self) -> bool {
        self.device.is_some()
    }

    /// Subscribes to app-wide Orbit Gateway Reverb events from the shared Tasks WebSocket.
    pub fn subscribe_orbit_events(
        &self,
        cx: &App,
    ) -> Option<tokio::sync::broadcast::Receiver<conn_desktop::orbit::OrbitRealtimeEvent>> {
        self.tasks.read(cx).subscribe_orbit_events()
    }

    /// Updates the private Conn profile channel (`private-conn-profile.<key>`) followed on the
    /// shared Tasks Reverb WebSocket so `conn.profile.updated` pushes arrive live.
    pub fn set_orbit_profile_channel(&self, channel: Option<String>, cx: &App) {
        self.tasks.read(cx).set_orbit_profile_channel(channel);
    }

    /// Syncs the active project's live annotations queue and Watch state into Browser and Device.
    pub fn set_annotations(
        &mut self,
        annotations: Vec<conn_state::AnnotationRecord>,
        watching: bool,
        project_ready: bool,
        cx: &mut Context<'_, Self>,
    ) {
        self.annotations = Some((annotations.clone(), watching, project_ready));
        self.refresh_shown_browser(cx);
        if let Some(device) = &self.device {
            device.update(cx, |p, cx| {
                p.sync_annotations(annotations, watching, project_ready, cx);
            });
        }
    }

    /// Updates the live `conn-server` connection across every server-backed right-panel surface.
    pub fn set_connection(&mut self, connection: Option<Connection>, cx: &mut Context<'_, Self>) {
        self.files
            .update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        if let Some(diff) = &self.diff {
            diff.update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        }
        self.pull_request
            .update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        if let Some(pull_requests) = &self.pull_requests {
            pull_requests.update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        }
        self.linked_items
            .update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        for (_, browser) in &self.browsers {
            browser.update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        }
        if let Some(panel) = &self.declarative_browser {
            panel.update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        }
        if let Some(device) = &self.device {
            device.update(cx, |p, cx| p.set_connection(connection.clone(), cx));
        }
        self.connection = connection;
        cx.notify();
    }

    /// Hands the live server config to the surfaces that read its settings.
    pub fn set_server_config(
        &mut self,
        config: std::sync::Arc<conn_state::providers::ServerConfigState>,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(device) = &self.device {
            device.update(cx, |panel, cx| {
                panel.set_server_config(std::sync::Arc::clone(&config), cx);
            });
        }
        self.server_config = Some(config);
    }

    /// The terminal view, which the shell also hosts as a bottom drawer under the chat.
    pub(crate) fn terminal_entity(&self) -> Entity<TerminalPanel> {
        self.terminal.clone()
    }

    /// Updates theme tokens across the tab strip and every right-panel surface.
    pub fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        self.tokens = tokens.clone();
        self.files
            .update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        if let Some(diff) = &self.diff {
            diff.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        self.terminal
            .update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        #[cfg(feature = "panel-api")]
        if let Some(api) = &self.api {
            api.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        #[cfg(feature = "panel-api")]
        if let Some(web_api) = &self.web_api {
            web_api.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        for host in self.addon_hosts.values() {
            host.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        #[cfg(feature = "panel-database")]
        if let Some(database) = &self.database {
            database.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        #[cfg(feature = "panel-mcp")]
        if let Some(mcp) = &self.mcp {
            mcp.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        self.tasks
            .update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        self.pull_request
            .update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        if let Some(pull_requests) = &self.pull_requests {
            pull_requests.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        self.linked_items
            .update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        if let Some(device) = &self.device {
            device.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        for (_, browser) in &self.browsers {
            browser.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        if let Some(panel) = &self.declarative_browser {
            panel.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        cx.notify();
    }

    /// The Conn server (Orbit environment) the thread runs on.
    pub fn set_environment(&mut self, environment_id: String, cx: &mut Context<'_, Self>) {
        #[cfg(feature = "panel-api")]
        if let Some(api) = &self.api {
            api.update(cx, |api, cx| {
                api.set_environment(environment_id.clone(), cx)
            });
        }
        for (_, browser) in &self.browsers {
            browser.update(cx, |b, cx| b.set_environment(environment_id.clone(), cx));
        }
        if let Some(panel) = &self.declarative_browser {
            panel.update(cx, |p, cx| p.set_environment(environment_id.clone(), cx));
        }
        self.environment_id = Some(environment_id);
    }

    /// Names the project the browser history is kept under (the sidebar's project grouping: git
    /// clones share one key) and the host the environment runs on. Every browser tab, now and
    /// later, reads and feeds the history under them.
    pub fn set_browser_history_context(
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
        for (_, browser) in &self.browsers {
            browser.update(cx, |b, cx| {
                b.set_history_context(
                    self.history_project.clone(),
                    self.history_hostname.clone(),
                    cx,
                );
            });
        }
        if let Some(panel) = &self.declarative_browser {
            panel.update(cx, |p, cx| {
                p.set_history_context(
                    self.history_project.clone(),
                    self.history_hostname.clone(),
                    cx,
                );
            });
        }
    }

    /// Updates the active project, workspace root, and thread context.
    pub fn set_context(
        &mut self,
        project_id: Option<String>,
        workspace_root: Option<String>,
        thread_id: Option<String>,
        thread_shell: Option<&conn_state::ThreadShell>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.project_id != project_id || self.workspace_root != workspace_root {
            let key = project_id.clone();
            #[cfg(feature = "panel-api")]
            if let Some(api) = &self.api {
                api.update(cx, |p, cx| p.set_project(key.clone(), cx));
            }
            for_each_project_panel(self, key, workspace_root.clone(), cx);
        }
        self.project_id = project_id;
        if self.workspace_root != workspace_root {
            self.workspace_root = workspace_root.clone();
            self.files
                .update(cx, |p, cx| p.set_workspace_root(workspace_root.clone(), cx));
            if let Some(diff) = &self.diff {
                diff.update(cx, |p, cx| p.set_workspace_root(workspace_root.clone(), cx));
            }
        }
        if self.thread_id != thread_id {
            self.files
                .update(cx, |files, cx| files.set_thread(thread_id.clone(), cx));
            self.thread_id = thread_id.clone();
            self.files
                .update(cx, |p, _| p.set_signing_thread(thread_id.clone()));
            if let Some(diff) = &self.diff {
                diff.update(cx, |p, cx| p.set_thread(thread_id.clone(), cx));
            }
        }
        let root = self.workspace_root.clone();
        for_each_thread_panel(self, root, thread_id, thread_shell, cx);
        self.sync_web_panel_contexts(cx);
        #[cfg(feature = "panel-database")]
        if let Some(database) = &self.database {
            database.update(cx, |p, cx| p.deliver_pending(cx));
        }
        if let Some(panel) = &self.declarative_browser {
            let owner_key = self.declarative_owner_key();
            let thread = self.thread_id.clone();
            let project = self.project_id.clone();
            let workspace_root = self.workspace_root.clone();
            panel.update(cx, |p, cx| {
                p.set_context(owner_key, thread, project, workspace_root, cx);
            });
        }
        cx.notify();
    }

    /// The browser that shows gets the shown thread's project and annotations. Hidden ones,
    /// which may belong to other threads, get nothing: each script call reaches a live page.
    /// A hidden page catches up from its own thread's project when it shows again.
    fn refresh_shown_browser(&self, cx: &mut Context<'_, Self>) {
        if !self.surface_visible || self.tab != RightPanelTab::Browser {
            return;
        }
        if declarative_browser::is_enabled() {
            if let Some(panel) = &self.declarative_browser {
                let annotations = self.annotations.clone();
                panel.update(cx, |p, cx| {
                    if let Some((records, watching, ready)) = annotations {
                        p.sync_annotations(records, watching, ready, cx);
                    } else {
                        p.refresh_active_surface_context(cx);
                    }
                });
            }
            return;
        }
        let Some(browser) = self.active_browser_entity() else {
            return;
        };
        let (project, root) = (self.project_id.clone(), self.workspace_root.clone());
        let annotations = self.annotations.clone();
        browser.update(cx, |p, cx| {
            p.set_project(project, cx);
            p.set_workspace_root(root, cx);
            if let Some((annotations, watching, ready)) = annotations {
                p.sync_annotations(annotations, watching, ready, cx);
            }
        });
    }

    /// Points the Diff panel at one turn's checkpoint diff (`Turn n-1 → n`), or every turn when
    /// the run has no ordinal, and reveals `file_path` once it loads. The caller selects the Diff
    /// tab.
    pub fn open_turn_diff(
        &mut self,
        turn: Option<i64>,
        file_path: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        self.ensure_diff(cx)
            .update(cx, |p, cx| p.open_turn_diff(turn, file_path, cx));
    }

    /// The Diff panel's scope label and the file still waiting to be revealed, for tests.
    #[cfg(test)]
    pub(crate) fn diff_focus_state(&self, cx: &gpui_kit::App) -> Option<(String, Option<String>)> {
        self.diff.as_ref().map(|diff| diff.read(cx).focus_state())
    }

    /// Shows one Orbit task's detail in the Tasks panel. The caller selects the Tasks tab.
    pub fn open_task(&mut self, task_id: i64, cx: &mut Context<'_, Self>) {
        self.tasks
            .update(cx, |panel, cx| panel.open_task(task_id, cx));
    }

    #[cfg(test)]
    pub(crate) fn selected_task_for_test(&self, cx: &gpui_kit::App) -> Option<i64> {
        self.tasks.read(cx).navigation().task_id
    }

    /// Whether live surfaces (native CEF browser view, device video/input streams) may run:
    /// the shell passes `true` only when the right panel is open and no GPUI overlay covers it.
    pub fn set_surface_visible(&mut self, visible: bool, cx: &mut Context<'_, Self>) {
        self.surface_visible = visible;
        self.sync_surface_visibility(cx);
    }

    #[cfg(feature = "zed-files")]
    pub(crate) fn file_modifiers_changed(
        &self,
        modifiers: gpui_kit::Modifiers,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.surface_visible && self.tab == RightPanelTab::File {
            self.files.update(cx, |panel, cx| {
                if modifiers == gpui_kit::Modifiers::command() {
                    panel.zed_definition_at(window.mouse_position(), false, window, cx);
                } else {
                    panel.cancel_hover();
                }
            });
        }
    }

    fn sync_surface_visibility(&mut self, cx: &mut Context<'_, Self>) {
        if !self.surface_visible || self.tab != RightPanelTab::File {
            self.files.update(cx, |files, _| files.cancel_reveal());
        }
        let shows = |tab: RightPanelTab| self.surface_visible && self.tab == tab;
        let (show_browser, show_device) =
            (shows(RightPanelTab::Browser), shows(RightPanelTab::Device));
        #[cfg(feature = "panel-api")]
        let show_api = shows(RightPanelTab::Api);
        let (show_diff, show_pr, show_pr_inbox, show_linked) = (
            shows(RightPanelTab::Diff),
            shows(RightPanelTab::PullRequest),
            shows(RightPanelTab::PullRequests),
            shows(RightPanelTab::LinkedItems),
        );
        for (id, browser) in &self.browsers {
            let show = show_browser && self.active_browser == Some(*id);
            browser.update(cx, |b, cx| b.set_visible(show, cx));
        }
        if let Some(panel) = &self.declarative_browser {
            panel.update(cx, |p, cx| p.set_visible(show_browser, cx));
        }
        if let Some(shown) = self.shown_browser()
            && self.browser(shown).is_some()
        {
            self.browsers_by_use.retain(|id| *id != shown);
            self.browsers_by_use.push(shown);
        }
        self.evict_parked_browsers(cx);
        self.refresh_shown_browser(cx);
        if let Some(device) = &self.device {
            device.update(cx, |d, cx| d.set_visible(show_device, cx));
        }
        #[cfg(feature = "panel-api")]
        if let Some(web_api) = &self.web_api {
            web_api.update(cx, |p, cx| p.set_visible(show_api, cx));
        }
        for (id, host) in &self.addon_hosts {
            let show = self.surface_visible
                && matches!(&self.tab, RightPanelTab::Addon(active_id) if active_id == id);
            host.update(cx, |p, cx| p.set_visible(show, cx));
        }
        // Diff, Pull request and Linked items load only while shown, as in Conn. Before, every
        // thread switch fired their git, GitHub and three full `getThreadProjection` calls
        // whether or not the right panel was open, competing with the thread snapshot.
        if let Some(diff) = &self.diff {
            diff.update(cx, |p, cx| p.set_active(show_diff, cx));
        }
        self.pull_request
            .update(cx, |p, cx| p.set_active(show_pr, cx));
        if let Some(pull_requests) = &self.pull_requests {
            pull_requests.update(cx, |p, cx| p.set_active(show_pr_inbox, cx));
        }
        self.linked_items
            .update(cx, |p, cx| p.set_active(show_linked, cx));
    }

    /// Switches the active right-panel tab (opening it if not yet open), lazily spawning the
    /// terminal PTY on first visit. Browser shows the browser tab shown last, or a new one.
    pub fn set_tab(&mut self, tab: RightPanelTab, cx: &mut Context<'_, Self>) {
        if tab == RightPanelTab::File {
            if let Some(path) = self.file.clone() {
                self.set_file(path, cx);
            }
            return;
        }
        if tab == RightPanelTab::Browser {
            let surface = self.tabs.open(RightPanelTab::Browser);
            self.set_surface(&surface, cx);
            return;
        }
        self.tabs.activate(PanelSurface::Kind(tab.clone()));
        self.add_menu_open = false;
        if self.tab == RightPanelTab::File || tab == RightPanelTab::Files {
            self.files.update(cx, |p, cx| p.show_tree(cx));
        }
        if self.tab == tab {
            cx.notify();
            return;
        }
        let is_terminal = tab == RightPanelTab::Terminal;
        self.tab = tab;
        self.sync_surface_visibility(cx);
        if is_terminal {
            self.terminal.update(cx, |p, cx| p.ensure_started(cx));
        }
        cx.notify();
    }

    /// Shows browser tab `id`, opening it if it is new.
    fn set_browser(&mut self, id: BrowserTabId, cx: &mut Context<'_, Self>) {
        self.tabs.activate(PanelSurface::Browser(id));
        self.add_menu_open = false;
        self.tab = RightPanelTab::Browser;
        self.active_browser = Some(id);
        if declarative_browser::is_enabled()
            && let Some(panel) = &self.declarative_browser
        {
            let owner_key = self.declarative_owner_key();
            let pending = self
                .pending_browser_urls
                .iter()
                .position(|(tab, ..)| *tab == id)
                .map(|idx| {
                    let (_, url, source) = self.pending_browser_urls.remove(idx);
                    (url, source)
                });
            panel.update(cx, |p, cx| {
                if let Some((url, source)) = pending {
                    p.queue_tab_url(id, url, source, cx);
                }
                p.select_tab(id, &owner_key, None, cx);
            });
        }
        self.sync_surface_visibility(cx);
        cx.notify();
    }

    /// Reveals `line` of the file tab now showing (or loading) and flashes it.
    pub fn reveal_line(&mut self, line: usize, cx: &mut Context<'_, Self>) {
        self.files.update(cx, |p, cx| p.reveal_line(line, cx));
    }

    #[cfg(feature = "automation")]
    pub(crate) fn spike_files_state(
        &self,
        window: &Window,
        cx: &gpui_kit::App,
    ) -> serde_json::Value {
        self.files.read(cx).spike_files_state(window, cx)
    }
    pub(crate) fn selected_source(
        &self,
        cx: &gpui_kit::App,
    ) -> Option<conn_contract::source::SourceSelection> {
        (self.tab == RightPanelTab::File)
            .then(|| self.files.read(cx).selected_source(cx))
            .flatten()
    }

    pub(crate) fn reveal_lines(
        &mut self,
        path: String,
        lines: conn_contract::source::SourceLines,
        excerpt: Option<String>,
        cx: &mut Context<'_, Self>,
    ) -> tokio::sync::oneshot::Receiver<Result<(), String>> {
        self.files
            .update(cx, |files, cx| files.reveal_lines(path, lines, excerpt, cx))
    }

    /// Shows the Files tree with the workspace folder `folder` expanded and selected (a link to
    /// a folder was clicked).
    pub fn reveal_folder(&mut self, folder: String, cx: &mut Context<'_, Self>) {
        self.files
            .update(cx, |files, cx| files.reveal_folder(folder, cx));
    }

    /// Gives the Files panel the connection of the environment the shown thread lives on, so a
    /// linked thread reads its files from its own machine. The same connection changes nothing.
    pub fn set_files_connection(
        &mut self,
        connection: Option<Connection>,
        cx: &mut Context<'_, Self>,
    ) {
        let same = match (self.files.read(cx).connection(), &connection) {
            (Some(current), Some(next)) => current.same_connection(next),
            (None, None) => true,
            _ => false,
        };
        if !same {
            self.files
                .update(cx, |files, cx| files.set_connection(connection, cx));
        }
    }

    /// Shows the file at `path` (project-relative) as its own surface, as Conn's `file` tab.
    pub fn set_file(&mut self, path: String, cx: &mut Context<'_, Self>) {
        self.tabs.activate(PanelSurface::File(path.clone()));
        self.add_menu_open = false;
        self.tab = RightPanelTab::File;
        self.file = Some(path.clone());
        self.files.update(cx, |p, cx| p.show_preview_at(path, cx));
        self.sync_surface_visibility(cx);
        cx.notify();
    }

    /// Shows `surface`.
    pub fn set_surface(&mut self, surface: &PanelSurface, cx: &mut Context<'_, Self>) {
        match surface {
            PanelSurface::Kind(tab) => self.set_tab(tab.clone(), cx),
            PanelSurface::File(path) => self.set_file(path.clone(), cx),
            PanelSurface::Browser(id) => self.set_browser(*id, cx),
        }
    }

    pub(crate) fn displayed_surface(
        &self,
        requested: PanelSurface,
        tabs: &[PanelSurface],
        cx: &gpui_kit::App,
    ) -> PanelSurface {
        if matches!(requested, PanelSurface::File(_))
            && let Some(held) = self.files.read(cx).held_file()
            && let Some(tab) = tabs.iter().find(|tab| matches!(tab, PanelSurface::File(path) if file_path::split_line_suffix(path).0 == held))
        {
            return tab.clone();
        }
        requested
    }

    /// The active surface.
    #[must_use]
    pub fn surface(&self) -> PanelSurface {
        match (&self.tab, &self.file, self.active_browser) {
            (RightPanelTab::File, Some(path), _) => PanelSurface::File(path.clone()),
            (RightPanelTab::Browser, _, Some(id)) => PanelSurface::Browser(id),
            (tab, _, _) => PanelSurface::Kind(tab.clone()),
        }
    }

    /// Forgets a tab the shell closed; a browser tab's Chromium view closes with it.
    pub fn close_surface(&mut self, surface: &PanelSurface, cx: &mut Context<'_, Self>) {
        self.tabs.close(surface);
        self.revoke_closed_addon(surface, cx);
        self.drop_browser(surface, cx);
        self.release_closed_file(surface, cx);
        cx.notify();
    }

    fn revoke_closed_addon(&self, surface: &PanelSurface, cx: &App) {
        if let PanelSurface::Kind(RightPanelTab::Addon(id)) = surface
            && let Some(host) = self.addon_hosts.get(id)
        {
            host.read(cx).tab_closed();
        }
    }

    pub(crate) fn release_closed_file(&mut self, tab: &PanelSurface, cx: &mut Context<'_, Self>) {
        if let PanelSurface::File(path) = tab {
            self.files.update(cx, |files, cx| {
                files.release_closed_file(file_path::split_line_suffix(path).0, cx)
            });
        }
    }

    /// Closes an open tab if more than one tab is open, activating an adjacent tab if needed.
    pub fn close_tab(&mut self, surface: &PanelSurface, cx: &mut Context<'_, Self>) {
        if self.tabs.tabs().len() <= 1 {
            return;
        }
        if let Some(closed) = self.tabs.close(surface) {
            self.revoke_closed_addon(surface, cx);
            self.drop_browser(surface, cx);
            self.release_closed_file(surface, cx);
            if let Some(next) = closed.activated {
                self.set_surface(&next, cx);
            }
            cx.notify();
        }
    }

    /// The add menu's choice: Browser adds a new tab, other kinds show their one tab.
    fn add_tab(&mut self, tab: RightPanelTab, cx: &mut Context<'_, Self>) {
        let surface = self.tabs.add(tab);
        self.set_surface(&surface, cx);
    }

    /// Returns the currently active right-panel tab.
    #[must_use]
    pub fn tab(&self) -> RightPanelTab {
        self.tab.clone()
    }

    /// Returns the list of currently open right-panel tabs.
    #[must_use]
    pub fn open_tabs(&self) -> &[PanelSurface] {
        self.tabs.tabs()
    }

    /// The titles of browser tabs `ids`, for the tab strip.
    #[must_use]
    pub fn browser_titles(
        &self,
        ids: impl IntoIterator<Item = BrowserTabId>,
        cx: &App,
    ) -> Vec<(BrowserTabId, String)> {
        ids.into_iter()
            .map(|id| (id, self.browser_tab_title(id, cx)))
            .collect()
    }

    /// Renders the 44px header tab strip (`RightPanelTabs`), suitable for mounting either
    /// inside [`RightPanel::render`] or directly in the shell's glass header row.
    pub fn render_tabs(&self, cx: &mut Context<'_, Self>) -> AnyElement {
        let entity = cx.entity();
        let callbacks = PanelHeaderCallbacks {
            on_select_tab: {
                let entity = entity.clone();
                Rc::new(move |surface: PanelSurface, _, cx| {
                    entity.update(cx, |this, cx| this.set_surface(&surface, cx));
                })
            },
            on_close_tab: Some({
                let entity = entity.clone();
                Rc::new(move |surface: PanelSurface, _, cx| {
                    entity.update(cx, |this, cx| this.close_tab(&surface, cx));
                })
            }),
            on_toggle_add_menu: {
                let entity = entity.clone();
                Rc::new(move |_, cx| {
                    entity.update(cx, |this, cx| {
                        this.add_menu_open = !this.add_menu_open;
                        cx.notify();
                    });
                })
            },
            on_add_tab: {
                let entity = entity.clone();
                Rc::new(move |tab, _, cx| {
                    entity.update(cx, |this, cx| this.add_tab(tab, cx));
                })
            },
            on_toggle_maximize: {
                let entity = entity.clone();
                Rc::new(move |_, cx| {
                    entity.update(cx, |this, cx| {
                        this.maximized = !this.maximized;
                        cx.notify();
                    });
                })
            },
            on_toggle_panel: Rc::new(move |_, cx| {
                entity.update(cx, |this, cx| {
                    this.add_menu_open = false;
                    cx.notify();
                });
            }),
            on_open_sidebar: Rc::new(|_, _| {}),
        };

        let active = self.displayed_surface(self.surface(), self.tabs.tabs(), cx);
        let browser_titles = self.browser_titles(self.tabs.browser_ids(), cx);
        let terminal_machine = self.terminal_machine(cx);
        let mut available_tabs: Vec<RightPanelTab> =
            RightPanelTab::MENU_ORDER.into_iter().collect();
        for addon in self.addons.iter() {
            available_tabs.push(RightPanelTab::Addon(addon.manifest.id.clone()));
        }
        render_panel_header(
            PanelHeaderProps {
                open_tabs: self.tabs.tabs(),
                browser_titles: &browser_titles,
                active_tab: &active,
                maximized: self.maximized,
                owns_window_leading_edge: false,
                panel_open: true,
                add_menu_open: self.add_menu_open,
                available_tabs: &available_tabs,
                addons: &self.addons,
                has_project: true,
                terminal_machine: terminal_machine.as_deref(),
                route_switcher: None,
                tokens: &self.tokens,
            },
            callbacks,
        )
        .into_any_element()
    }
}

impl Render for RightPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        #[cfg(test)]
        crate::render_stats::rendered(|c| &mut c.right_panel);
        if self.tab == RightPanelTab::Terminal {
            self.terminal.update(cx, |p, cx| p.ensure_started(cx));
        }

        let card_bg = to_hsla(self.tokens.shell_card);
        let divider = to_hsla(self.tokens.shell_divider);
        let body: AnyElement = match &self.tab {
            RightPanelTab::Files | RightPanelTab::File => self.files.clone().into_any_element(),
            RightPanelTab::Diff => self.ensure_diff(cx).into_any_element(),
            RightPanelTab::Terminal => self.terminal.clone().into_any_element(),
            RightPanelTab::Browser => {
                if declarative_browser::is_enabled() {
                    self.ensure_declarative_browser(window, cx)
                        .into_any_element()
                } else {
                    match self.active_browser {
                        Some(id) => self.ensure_browser(id, window, cx).into_any_element(),
                        None => div().into_any_element(),
                    }
                }
            }
            #[cfg(feature = "panel-api")]
            RightPanelTab::Api => {
                if let Some(url) = web_panel::configured_api_panel_url() {
                    self.ensure_web_api(&url, window, cx).into_any_element()
                } else {
                    self.ensure_api(window, cx).into_any_element()
                }
            }
            #[cfg(not(feature = "panel-api"))]
            RightPanelTab::Api => {
                chrome::empty_state(&self.tokens, "The API panel is not enabled in this build.")
                    .into_any_element()
            }
            #[cfg(feature = "panel-database")]
            RightPanelTab::Database => self.ensure_database(window, cx).into_any_element(),
            #[cfg(not(feature = "panel-database"))]
            RightPanelTab::Database => chrome::empty_state(
                &self.tokens,
                "The Database panel is not enabled in this build.",
            )
            .into_any_element(),
            #[cfg(feature = "panel-mcp")]
            RightPanelTab::Mcp => self.ensure_mcp(window, cx).into_any_element(),
            #[cfg(not(feature = "panel-mcp"))]
            RightPanelTab::Mcp => {
                chrome::empty_state(&self.tokens, "The MCP panel is not enabled in this build.")
                    .into_any_element()
            }
            RightPanelTab::Tasks => self.tasks.clone().into_any_element(),
            RightPanelTab::PullRequests => self.ensure_pull_requests(window, cx).into_any_element(),
            RightPanelTab::PullRequest => self.pull_request.clone().into_any_element(),
            RightPanelTab::LinkedItems => self.linked_items.clone().into_any_element(),
            RightPanelTab::Device => self.ensure_device(window, cx).into_any_element(),
            RightPanelTab::Addon(id) => {
                let id = id.clone();
                match self.ensure_addon_host(&id, window, cx) {
                    Some(host) => host.into_any_element(),
                    None => chrome::empty_state(
                        &self.tokens,
                        format!("Add-on panel \"{id}\" is not installed."),
                    )
                    .into_any_element(),
                }
            }
        };

        let surface_label = header::panel_tab_label(&self.tab, &self.addons).to_owned();
        let surface_ax_id = gpui_kit::SharedString::from(format!(
            "panel.surface.{}",
            match &self.tab {
                RightPanelTab::Addon(id) => format!("addon.{id}"),
                _ => surface_label.to_ascii_lowercase().replace(' ', "-"),
            }
        ));
        let wrapped_body = div()
            .id(gpui_kit::SharedString::from(format!(
                "right-panel-surface-{surface_label}"
            )))
            .a11y(gpui_kit::Role::TabPanel, surface_ax_id, surface_label)
            .flex_1()
            .min_h_0()
            .w_full()
            .child(body);

        if !self.chrome {
            return v_flex().size_full().child(wrapped_body);
        }
        v_flex()
            .size_full()
            .bg(card_bg)
            .child(self.render_tabs(cx))
            .child(div().w_full().h(px(1.0)).bg(divider))
            .child(wrapped_body)
    }
}

/// Hands the selected thread's project and folder to the project-scoped surfaces.
impl RightPanel {
    fn on_linked_items_event(
        &mut self,
        _: Entity<LinkedItemsPanel>,
        event: &linked_items::LinkedItemsEvent,
        cx: &mut Context<'_, Self>,
    ) {
        match event {
            linked_items::LinkedItemsEvent::OpenPullRequest {
                project_id,
                host,
                repository,
                number,
                url,
            } => {
                let Some(project_id) = project_id.clone().or_else(|| self.project_id.clone())
                else {
                    open_external(url);
                    return;
                };
                let (host, repository, number, url) =
                    (host.clone(), repository.clone(), *number, url.clone());
                self.pull_request.update(cx, |p, cx| {
                    p.open_pull_request(project_id, Some(host), repository, number, Some(url), cx);
                });
                self.set_tab(RightPanelTab::PullRequest, cx);
                cx.emit(RightPanelEvent::OpenTab(RightPanelTab::PullRequest));
            }
            // Conn opens an Issue surface; until conn-gpui has one, the tracker's page.
            linked_items::LinkedItemsEvent::OpenIssue { url, .. } => open_external(url),
        }
    }
}

/// Opens `url` in the default browser.
fn open_external(url: &str) {
    if let Err(err) = std::process::Command::new("open").arg(url).spawn() {
        log::warn!("could not open {url}: {err}");
    }
}

/// Hands the selected thread and its folder to the thread-scoped surfaces.
fn for_each_thread_panel(
    panel: &RightPanel,
    workspace_root: Option<String>,
    thread_id: Option<String>,
    thread_shell: Option<&conn_state::ThreadShell>,
    cx: &mut Context<'_, RightPanel>,
) {
    let pr_fields = thread_shell.map(pull_request::PrThreadFields::from);
    panel.pull_request.update(cx, |p, cx| {
        p.set_thread(workspace_root.clone(), thread_id.clone(), pr_fields, cx);
    });
    let linked_shell = thread_shell.map(conn_contract::to_json);
    panel.linked_items.update(cx, |p, cx| {
        p.set_thread(workspace_root.clone(), thread_id.clone(), linked_shell, cx);
    });
    if let Some(device) = &panel.device {
        device.update(cx, |p, cx| {
            p.set_thread(workspace_root, thread_id, cx);
        });
    }
}

fn for_each_project_panel(
    panel: &RightPanel,
    project_key: Option<String>,
    workspace_root: Option<String>,
    cx: &mut Context<'_, RightPanel>,
) {
    #[cfg(feature = "panel-database")]
    if let Some(database) = &panel.database {
        database.update(cx, |p, cx| {
            p.set_project(project_key.clone(), workspace_root.clone(), cx);
        });
    }
    #[cfg(feature = "panel-mcp")]
    if let Some(mcp) = &panel.mcp {
        mcp.update(cx, |p, cx| {
            p.set_project(project_key.clone(), workspace_root.clone(), cx);
        });
    }
    #[cfg(feature = "panel-api")]
    if let Some(api) = &panel.api {
        api.update(cx, |p, cx| p.set_workspace_root(workspace_root.clone(), cx));
    }
    panel.tasks.update(cx, |p, cx| {
        p.set_project(project_key, workspace_root, cx);
    });
}
