//! Root [`ConnApp`] GPUI view holding shell state, layout state, and theme tokens.

use std::collections::{HashMap, HashSet};

use conn_client::{Connection, ConnectionStatus};
use conn_state::{
    LayoutState, PanelSurface, RightPanelTab, RightPanelTabs, ShellState, ThreadPanels, ThreadState,
};
use conn_theme::{ShellGeometry, Tokens};
use gpui_kit::{
    App, AppContext as _, Context, Entity, FocusHandle, Focusable, KeyBinding, Window, actions,
};

use crate::drafts::{DraftBook, DraftContent, DraftThreadState};
use crate::fixture::demo_shell_state;
use crate::header::details_card::{ThreadDetailsState, ThreadRecord};
use crate::sidebar::hover_card_state::ThreadHoverState;
use crate::sidebar::thread_menu::ThreadMenuAnchor;
use crate::sidebar::tree::SidebarTree;

mod agent_panels;
mod agent_sender;
mod annotations;
mod appearance;
#[cfg(feature = "automation")]
mod automation_hooks;
mod branches;
mod chat_file_links;
mod child_approvals;
mod connection;
mod details;
pub(crate) mod details_schedules;
pub(crate) mod details_tasks;
mod draft_actions;
mod events;
mod hover_prefetch;
mod linked;
mod messages;
mod navigation;
mod orbit;
mod popovers;
mod preview;
mod rail_workspaces;
#[cfg(test)]
mod reconnect_tests;
mod regions;
mod render;
mod right_panel;
mod send_pending;
#[cfg(test)]
mod send_pending_tests;
#[cfg(test)]
mod shell_event_tests;
mod sidebar_keys;
mod sidebar_more;
mod task_agent;
#[cfg(test)]
mod test_hooks;
mod thread_actions;
mod thread_links;
#[cfg(test)]
mod thread_links_tests;
mod thread_panels;
mod threads;

pub(crate) use self::sidebar_more::PressMode;

actions!(
    conn_app,
    [
        ToggleSidebar,
        ToggleRightPanel,
        NewThread,
        ToggleTerminal,
        NewRightPanelSurface,
        PickerNextField,
        PickerPreviousField
    ]
);

/// Registers global shell keyboard shortcuts (`Cmd+B`, `Cmd+Alt+B` and `Cmd+J`).
pub(crate) fn register_keybindings(cx: &mut App) {
    crate::palette::register_keybindings(cx);
    crate::settings::register_keybindings(cx);
    cx.bind_keys([
        KeyBinding::new("tab", PickerNextField, Some("ComposerModelPicker")),
        KeyBinding::new(
            "shift-tab",
            PickerPreviousField,
            Some("ComposerModelPicker"),
        ),
        KeyBinding::new("cmd-b", ToggleSidebar, None),
        KeyBinding::new("cmd-alt-b", ToggleRightPanel, None),
        KeyBinding::new("cmd-n", NewThread, None),
        // `terminal.toggle` is `mod+j` in Conn's default keybindings.
        KeyBinding::new("cmd-j", ToggleTerminal, None),
        // `rightPanel.new` (`mod+t`, `rightPanelOpen && !terminalFocus`) opens the `+` menu.
        KeyBinding::new("cmd-t", NewRightPanelSurface, None),
    ]);
}

/// The terminal drawer's default height (`DEFAULT_THREAD_TERMINAL_HEIGHT`).
const TERMINAL_DRAWER_DEFAULT_PX: f32 = 280.0;
/// `MIN_DRAWER_HEIGHT` in `ThreadTerminalDrawer.tsx`.
const TERMINAL_DRAWER_MIN_PX: f32 = 180.0;
/// `MAX_DRAWER_HEIGHT_RATIO` in `ThreadTerminalDrawer.tsx`.
const TERMINAL_DRAWER_MAX_RATIO: f32 = 0.75;

/// The terminal drawer's height kept within Conn's bounds for a window `viewport_h` tall.
fn clamp_terminal_drawer_height(height: f32, viewport_h: f32) -> f32 {
    let max = (viewport_h * TERMINAL_DRAWER_MAX_RATIO).max(TERMINAL_DRAWER_MIN_PX);
    height.clamp(TERMINAL_DRAWER_MIN_PX, max)
}

/// A panel seam being dragged: which side, where the drag started, and the width then.
#[derive(Clone, Copy, Debug, PartialEq)]
enum SeamDrag {
    Sidebar {
        from_x: f32,
        start: f32,
    },
    RightPanel {
        from_x: f32,
        start: f32,
    },
    /// The terminal drawer's top edge: where the drag started, and the height then.
    TerminalDrawer {
        from_y: f32,
        start: f32,
    },
}

/// A discarded draft, kept for `Undo`.
enum DiscardedDraft {
    /// A new-thread draft.
    New {
        session: DraftThreadState,
        content: Option<DraftContent>,
        /// The project key that opened it, to take its slot back when that is still free.
        project_key: Option<String>,
    },
    /// A started thread's unsent input.
    Thread {
        thread_id: String,
        content: DraftContent,
    },
}

/// What a thread was before a settle, for the undo.
fn settle_facts(thread: &conn_state::ThreadShell) -> conn_state::SettledThreadFacts<'_> {
    fn text(value: &Option<Option<String>>) -> Option<&str> {
        value.as_ref().and_then(Option::as_deref)
    }
    conn_state::SettledThreadFacts {
        pinned: text(&thread.pinned_at).is_some(),
        pin_order_key: text(&thread.pin_order_key),
        active_order_key: text(&thread.active_order_key),
        unsettled_at: text(&thread.unsettled_at),
        snoozed_until: text(&thread.snoozed_until),
    }
}

/// What a thread's undo puts back, and what else ends it (`ThreadUndo` claim kinds): a newer
/// action of the same kind on the thread replaces its entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ThreadUndoKind {
    Settle,
    /// An unpin.
    Pin,
}

impl ThreadUndoKind {
    /// What the notice says of it.
    fn action(self) -> conn_state::UndoAction {
        match self {
            Self::Settle => conn_state::UndoAction::Settled,
            Self::Pin => conn_state::UndoAction::Unpinned,
        }
    }
}

/// Where the open thread goes when it leaves the active list (`planForwardNavigation`).
enum ForwardNavigation {
    /// The next thread.
    Thread(String),
    /// A new thread in this project, when no thread is left.
    NewThread(Option<String>),
}

/// What `Undo` and `⌘Z` bring back.
enum UndoEntry {
    /// A discarded draft or thread input.
    Draft(DiscardedDraft),
    /// A settled or unpinned thread, and the commands that put it back as it was.
    Thread {
        thread_id: String,
        kind: ThreadUndoKind,
        plan: Vec<conn_state::SettleUndoStep>,
    },
}

/// `orchestration.launchThread` `workspaceStrategy` for a draft.
fn draft_workspace_strategy(draft: &DraftThreadState) -> serde_json::Value {
    if let Some(path) = &draft.worktree_path {
        serde_json::json!({ "type": "existing_worktree", "worktreePath": path, "branch": draft.branch })
    } else if draft.use_worktree {
        serde_json::json!({
            "type": "worktree",
            "baseRef": draft.branch.as_deref().unwrap_or("HEAD"),
            "startFromOrigin": draft.start_from_origin,
        })
    } else {
        match &draft.branch {
            Some(branch) => serde_json::json!({ "type": "root", "branch": branch }),
            None => serde_json::json!({ "type": "root" }),
        }
    }
}

/// Why an agent's panel request reached Conn before the primary server said who it is.
pub(crate) const PRIMARY_NOT_READY: &str =
    "Conn is still connecting to this server, so it did not open the panel. Try again in a moment.";

/// Why an agent's MCP request did not run on a thread without a project: that thread has no MCP
/// panel, so Tasks opened instead.
const NO_PROJECT_MCP: &str =
    "This thread has no project, so it has no MCP panel. The Tasks panel opened instead.";

/// Why an agent's Files request (`files_reveal`, `files_selection`) did not run on a thread
/// without a project: that thread has no Files panel to reveal in or read a selection from.
const NO_PROJECT_FILES: &str = "Files isn't available on threads without a project.";

/// The connection an agent's panel request came from.
pub(super) enum PanelOrigin {
    Primary,
    Linked(String),
}

/// Where an agent's panel request is answered.
pub(super) enum PanelReply {
    /// `panels.respond` on the connection it came from.
    Server(Connection),
    #[cfg(test)]
    Test(tokio::sync::oneshot::Sender<conn_contract::source::DesktopPanelResponse>),
}

impl PanelReply {
    async fn send(self, response: conn_contract::source::DesktopPanelResponse) {
        match self {
            Self::Server(connection) => {
                let _ = crate::live::RT
                    .spawn(async move {
                        let _ = connection
                            .call::<conn_contract::source::DesktopPanelResponse, ()>(
                                "panels.respond",
                                &response,
                            )
                            .await;
                    })
                    .await;
            }
            #[cfg(test)]
            Self::Test(tx) => {
                let _ = tx.send(response);
            }
        }
    }
}

struct FilesSubscription {
    thread: String,
    connection: Connection,
}

/// Root view of the Conn native desktop shell.
pub(crate) struct ConnApp {
    tokens: Tokens,
    geometry: ShellGeometry,
    shell: ShellState,
    /// What the primary shell items applied since the app last caught up with them changed
    /// ([`ConnApp::settle_shell`]): a burst of items is settled once.
    pending_shell: Option<conn_state::ShellChange>,
    layout: LayoutState,
    active_workspace: Option<String>,
    /// What the thread sidebar remembers and does besides its lists: the Settled shelf, the message
    /// search, dragging rows and sweeping runs of them.
    sidebar: sidebar_more::SidebarState,
    focus_handle: FocusHandle,
    theme_id: String,
    connection: Option<Connection>,
    status: Option<ConnectionStatus>,
    /// Messages sent but not yet taken by the server, and the ids of messages that came back
    /// to the composer, for a resend that must not post them twice.
    sends: send_pending::PendingSends,
    /// True when the active connection came from `CONN_GPUI_*` env vars (skip overwriting
    /// persisted user `server.json`).
    env_pinned_server: bool,
    /// Thread state: each environment's engine, and what is open in it (`app/threads.rs`).
    threads: threads::Threads,
    chat: Entity<crate::chat::ChatView>,
    right_panel: Entity<crate::panels::RightPanel>,
    /// Thread streams the server ended (for example a thread launched a moment before the
    /// server knew it). Resubscribed once the shell lists the thread.
    ended_threads: HashSet<String>,
    /// Active new-thread draft; sent with `orchestration.launchThread` on first message.
    draft: Option<DraftThreadState>,
    /// Scratch workspace reported by the primary server.
    scratch_workspace_root: Option<String>,
    /// Project id returned by `projects.ensureScratch`, before the shell lists it.
    scratch_project_id: Option<String>,
    /// The new-thread drafts behind the open one, and which draft each project opens. Their text
    /// and attachments wait in the composer's draft store, under the draft's id.
    drafts: DraftBook,
    /// The discards and settles `Undo` and `⌘Z` bring back, until their notice expires.
    discards: conn_state::DiscardUndo<UndoEntry>,
    /// The search result the arrow keys highlighted, by thread id (`searchHighlightKey`); the
    /// first result while none, or when its thread left the results.
    sidebar_search_highlight: Option<String>,
    /// `⌘` has been held long enough for the rows to show their jump numbers
    /// (`useThreadJumpHintsVisible`).
    jump_hints: bool,
    /// Counts the `⌘` presses, so a timer that outlived its press does nothing.
    jump_hint_generation: u64,
    /// The threads picked with `⌘`-click and `Shift`-click for a bulk action.
    thread_selection: conn_state::ThreadSelection,
    /// A thread opened, so its row scrolls into view once the list has drawn it.
    reveal_open_row: bool,
    /// Why the last undo could not put the input back, until its notice expires.
    discard_failure: Option<&'static str>,
    discard_failure_generation: u64,
    /// The notice's `Undo` button.
    undo_focus: FocusHandle,
    /// The thread sidebar's rows the keyboard can reach.
    sidebar_tree: SidebarTree,
    /// The open thread or draft menu takes the keyboard while it is open.
    thread_menu_focus: FocusHandle,
    thread_menu_focus_pending: bool,
    /// What had the keyboard when the menu opened; it gets it back when the menu closes.
    thread_menu_return_focus: Option<FocusHandle>,
    /// The closed menu has handed the keyboard back, and it has not landed yet.
    thread_menu_returning: bool,
    /// Sees keystrokes before key bindings do (`intercept_keystroke`).
    _keystroke_interceptor: gpui_kit::Subscription,
    /// The interceptor used the keystroke being dispatched; the root's key handler skips it.
    keystroke_consumed: bool,
    /// Where drafts are kept across restarts; `None` keeps them in memory only.
    drafts_path: Option<std::path::PathBuf>,
    /// The drafts file as last written, so an unchanged state is not written again.
    saved_drafts_json: Option<String>,
    /// Approval requests with a `runtime-request.respond` in flight (`respondingRequestIds`).
    responding_approvals: HashSet<String>,
    /// Right panel tabs the user has open, in order, and the active one (Conn's
    /// `rightPanelStore`). Any number of browser tabs; one of every other kind.
    right_panel_tabs: RightPanelTabs,
    /// Discovered web-panel add-ons shared with `right_panel`.
    panel_addons: std::sync::Arc<[crate::panels::addons::PanelAddon]>,
    /// Runtime per-panel route overrides (`Some(url)` for a preview/feature-instance route,
    /// `None` to reset a profile panel back to its canonical default `url` immediately).
    panel_route_overrides: HashMap<String, Option<String>>,
    /// Cached active routed Orbit Instances keyed by Orbit Project slug (for the panel route switcher).
    orbit_project_instances: HashMap<String, Vec<conn_desktop::orbit::OrbitInstanceRoute>>,
    panel_route_menu_open: bool,
    /// The other threads' right panels; `right_panel_tabs` and `layout.right_panel_open` hold
    /// the shown thread's (`rightPanelStore.byThreadKey`).
    thread_panels: ThreadPanels,
    /// Where every thread's panel is saved, and its pending and last writes.
    panel_saves: thread_panels::PanelSaves,
    /// Hosts the browser tabs for agents, as T3's desktop does (`hostDesktopTab`).
    preview_host: crate::preview_host::PreviewHost,
    /// The window that makes the pages agents ask for.
    preview_window: Option<gpui_kit::AnyWindowHandle>,
    /// Environment links tests give the preview host instead of the app's own connections.
    #[cfg(test)]
    preview_test_envs: Option<Vec<crate::preview_host::EnvConnection>>,
    /// The primary server's environment id: the one saved with the layout at launch, then the
    /// one its config snapshot names. Panel owners on the primary use it.
    primary_environment: Option<String>,
    /// The connected primary confirmed `primary_environment` since it (re)connected. Until
    /// then an agent's panel request is refused: its thread could be another server's.
    primary_confirmed: bool,
    right_panel_add_menu_open: bool,
    right_panel_maximized: bool,
    /// The terminal drawer under the chat is open, and its height.
    terminal_drawer_open: bool,
    terminal_drawer_height: f32,
    seam_drag: Option<SeamDrag>,
    command_palette: Option<Entity<crate::palette::CommandPalette>>,
    settings_modal: Option<Entity<crate::settings::SettingsModal>>,
    /// The live `subscribeServerConfig` projection: the provider catalog the composer, the model
    /// picker, the status banner and the Providers settings page read.
    server_config: std::sync::Arc<conn_state::providers::ServerConfigState>,
    overlay_subscriptions: Vec<gpui_kit::Subscription>,
    /// What had the keyboard before the palette or Settings opened; it gets it back on close.
    focus_before_overlay: Option<FocusHandle>,
    /// Live search box at the top of the thread sidebar.
    sidebar_search_input: Entity<gpui_kit::component::input::InputState>,
    _sidebar_search_sub: gpui_kit::Subscription,
    /// Inline thread-title rename state (`thread_id` being edited + focused input).
    renaming_thread_id: Option<String>,
    rename_input: Entity<gpui_kit::component::input::InputState>,
    _rename_sub: gpui_kit::Subscription,
    /// The inline rename edits the chat header title (else the sidebar row).
    rename_in_header: bool,
    /// Open Thread Actions menu (sidebar right-click or header title).
    thread_menu: Option<ThreadMenuAnchor>,
    /// Open workspace menu (right-click on a rail tile).
    rail_menu: Option<crate::sidebar::rail::RailMenuAnchor>,
    /// The workspace editor (`WorkspaceDialog`), open from the rail's `+` or a tile's `Edit…`.
    workspace_editor: Option<Entity<crate::workspace_editor::WorkspaceEditor>>,
    /// The full-image viewer, open from a sent message's thumbnail.
    image_viewer: Option<Entity<crate::chat::image_viewer::ImageViewer>>,
    image_viewer_subscription: Option<gpui_kit::Subscription>,
    /// The workspace the editor edits; none while it creates one.
    workspace_editor_target: Option<String>,
    /// Each workspace's badge image, decoded once from its data URL.
    workspace_images: HashMap<String, (String, Option<std::sync::Arc<gpui_kit::Image>>)>,
    /// A workspace tile held in the rail, and where the tiles were painted.
    rail_gesture: crate::sidebar::rail::RailGesture,
    /// Bumped to cancel a pending `Copy` submenu hover-intent close.
    thread_menu_copy_close_gen: u64,
    /// Bumped to cancel a pending header-title menu open (double-click renames instead).
    header_menu_generation: u64,
    /// Top-right Thread Details card.
    thread_details: ThreadDetailsState,
    /// Sidebar thread hover flyout (`ThreadHoverCard`).
    pub(crate) thread_hover: ThreadHoverState,
    /// Ticks relative times and live elapsed labels (`useNowSecond` / `useNowMinute`).
    _sidebar_clock: Option<gpui_kit::Task<()>>,
    /// The sidebar and the header as cached views (`app/regions.rs`).
    regions: regions::ShellRegions,
    /// Whether the jump numbers showed when the sidebar last drew.
    sidebar_jump_hints_shown: bool,
    /// Whether the sidebar project-scope filter popover is open.
    sidebar_filter_menu_open: bool,
    /// When true, replaces translucent shell fills with opaque `sidebar`/`shell_card`.
    reduce_transparency: bool,
    /// The theme choice saved for the next launch's first frame (`theme_boot.rs`).
    boot_theme: crate::theme_boot::BootTheme,
    /// Theme changes applied since launch (tests check that an identical sync changes nothing).
    theme_changes: u64,
    persist_composer_context_strip: bool,
    server_url: Option<String>,
    server_label: Option<String>,
    /// Monotonic counter incremented on every live server switch so stale event pumps stop cleanly.
    connection_gen: u64,
    /// Orbit Gateway Nodes/Instances, profile, workspace, theme, and desktop settings sync state.
    orbit: crate::orbit_sync::OrbitSyncState,
    /// Thread id requested via `conn://thread/...` or control socket while switching servers.
    pending_open_thread: Option<String>,
    /// The task agent conversation the Tasks panel shows as a page.
    task_agent: Option<task_agent::TaskAgentView>,
    /// Bumped by each `Open thread` click on an agent card; only the latest click's server check
    /// may open a thread (`app/agent_sender.rs`).
    sender_open_generation: u64,
    /// Orbit environments listed beside the primary one (`app/linked.rs`).
    linked: linked::LinkedEnvironments,
    /// Child threads subscribed for their approvals (`app/child_approvals.rs`).
    child_approvals: child_approvals::ChildApprovals,
    /// Thread stream started by sidebar hover (`app/hover_prefetch.rs`).
    speculative: hover_prefetch::SpeculativeThreads,
    /// Live control socket server handle (dropped on app exit).
    _control_server: Option<conn_desktop::control::ControlServerHandle>,
    /// Background task draining `conn://` URLs and Unix control socket requests.
    _activation_task: Option<gpui_kit::Task<()>>,
    /// Thread opened at this instant, for `CONN_GPUI_PERF_LOG` stage timings.
    perf_open: Option<(String, std::time::Instant)>,
    /// `perf_open` not yet handed to the chat view (which logs the first paint).
    perf_open_pending_chat: bool,
    /// `sync.shell_current` not yet logged for this connection.
    perf_shell_pending: bool,
    /// Project id currently subscribed to `annotations.subscribe` on `self.connection`.
    subscribed_annotation_project: Option<String>,
    files_subscription: Option<FilesSubscription>,
    /// Live annotations queue for `subscribed_annotation_project`.
    annotations: Vec<conn_state::AnnotationRecord>,
    /// Threads with automatic annotation Watch enabled.
    annotation_watching_threads: HashSet<String>,
    /// Waiting annotation ids already sent to each thread (prevents Watch re-send loops).
    annotation_last_sent: HashMap<String, Vec<String>>,
}

impl std::fmt::Debug for ConnApp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnApp")
            .field("layout", &self.layout)
            .field("active_workspace", &self.active_workspace)
            .field("projects", &self.shell.projects.len())
            .field("threads", &self.shell.threads.len())
            .finish()
    }
}

impl ConnApp {
    /// [`Self::new_with_boot_theme`] with the saved theme record (none under `cfg(test)`).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn new(
        theme_id: String,
        tokens: Tokens,
        server: Option<crate::live::StartupServer>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let boot_theme = crate::theme_boot::BootTheme::load();
        Self::new_with_boot_theme(theme_id, tokens, boot_theme, server, window, cx)
    }

    /// Creates the root shell. With a server config it connects and streams the live shell;
    /// without one it shows the built-in demo fixture (or awaits Orbit auto-connect).
    ///
    /// `boot_theme` is the saved theme record `main` read before it opened the window; `tokens`
    /// already carry its reduce-transparency choice.
    #[must_use]
    pub(crate) fn new_with_boot_theme(
        theme_id: String,
        tokens: Tokens,
        boot_theme: crate::theme_boot::BootTheme,
        server: Option<crate::live::StartupServer>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let mut layout = LayoutState::default();
        // The widths the user dragged the panels to last time (`useResizableWidth`).
        let sidebar_state = sidebar_more::SidebarState::load();
        let (saved_sidebar_width, saved_panel_width) = sidebar_state.saved_widths();
        if let Some(width) = saved_sidebar_width {
            layout.set_sidebar_width(width);
        }
        if let Some(width) = saved_panel_width {
            layout.set_right_panel_width(width);
        }
        let env_pinned_server = crate::live::server_config_from_env().is_some();
        let server_url = server.as_ref().map(|s| s.config.http_base_url.to_string());
        let server_label = server.as_ref().and_then(|s| s.label.clone());
        let initial_orbit_server_id = server.as_ref().and_then(|s| s.orbit_server_id.clone());

        let (shell, connection) = match server {
            Some(startup) => {
                let (connection, events) =
                    Self::start_connection(startup.config, default_device_name());
                Self::pump_events(1, startup.orbit_server_id, events, cx);
                (ShellState::default(), Some(connection))
            }
            None => {
                let shell = demo_shell_state();
                if let Some(first_thread) = shell.threads.first() {
                    layout.selected_project_id = Some(first_thread.project_id.clone());
                    layout.selected_thread_id = Some(first_thread.id.clone());
                }
                (shell, None)
            }
        };

        let chat = cx.new(|cx| {
            let mut chat =
                crate::chat::ChatView::new(tokens.clone(), connection.clone(), window, cx);
            // The startup server is the primary environment: its key scopes banner dismissals,
            // drafts' uploads and kept attachment bytes, as a later connect sets it.
            chat.set_environment_key(server_url.clone());
            chat
        });
        cx.subscribe_in(
            &chat,
            window,
            |app, _chat, event: &crate::chat::ChatEvent, window, cx| match event {
                crate::chat::ChatEvent::Send {
                    text,
                    attachments,
                    dispatch,
                    held_draft: None,
                } => {
                    app.send_prompt_with_attachments(
                        text.clone(),
                        attachments.clone(),
                        *dispatch,
                        Some(window),
                        cx,
                    );
                }
                crate::chat::ChatEvent::Send {
                    text,
                    attachments,
                    dispatch,
                    held_draft: Some(held),
                } => {
                    app.send_over_approvals(
                        text.clone(),
                        attachments.clone(),
                        *dispatch,
                        held.clone(),
                        window,
                        cx,
                    );
                }
                crate::chat::ChatEvent::Resume => {
                    // `useComposerResume`: continue the interrupted run.
                    app.send_prompt("Continue where you left off.".to_owned(), cx);
                }
                crate::chat::ChatEvent::ImplementPlanInNewThread { text } => {
                    let Some(project) = app
                        .layout
                        .selected_thread_id
                        .as_deref()
                        .and_then(|id| app.shell.find_thread(id))
                        .map(|t| t.project_id.clone())
                    else {
                        return;
                    };
                    app.open_project_draft(project, Some(window), cx);
                    if let Some(draft) = app.draft.as_mut() {
                        draft.interaction_mode = "default".to_owned();
                    }
                    app.send_prompt_with_attachments(
                        text.clone(),
                        Vec::new(),
                        crate::chat::SendDispatch::Auto,
                        Some(window),
                        cx,
                    );
                }
                crate::chat::ChatEvent::Stop => app.stop_selected(cx),
                crate::chat::ChatEvent::Approval { entry_id, decision } => {
                    app.respond_approval(entry_id, decision, cx);
                }
                crate::chat::ChatEvent::ChildApproval {
                    thread_id,
                    request_id,
                    decision,
                } => {
                    app.respond_child_approval(thread_id, request_id, decision, cx);
                }
                crate::chat::ChatEvent::ModelSelected {
                    instance_id,
                    model,
                    options,
                } => {
                    app.select_model(instance_id, model, options.as_ref(), cx);
                }
                crate::chat::ChatEvent::OpenTurnDiff {
                    app_run_ordinal,
                    file_path,
                    ..
                } => {
                    let (turn, file) = (*app_run_ordinal, file_path.clone());
                    app.right_panel
                        .update(cx, |panel, cx| panel.open_turn_diff(turn, file, cx));
                    app.select_right_panel_tab(RightPanelTab::Diff, cx);
                }
                crate::chat::ChatEvent::OpenTask { task_id } => {
                    app.open_task_in_panel(*task_id, cx);
                }
                crate::chat::ChatEvent::OpenThread {
                    thread_id,
                    environment_id,
                } => {
                    if let Some(environment) = environment_id {
                        app.open_remote_child(environment, thread_id, cx);
                    } else {
                        app.select_thread(thread_id.clone(), cx);
                    }
                }
                crate::chat::ChatEvent::ForkFromRun { run_id } => {
                    app.fork_selected_from_run(run_id, cx);
                }
                crate::chat::ChatEvent::OpenAgentSender(sender) => {
                    app.open_agent_sender(sender, cx);
                }
                crate::chat::ChatEvent::OpenThreadLink(link) => {
                    app.open_thread_link(link, cx);
                }
                crate::chat::ChatEvent::OpenImageViewer { images, index } => {
                    app.open_image_viewer(images.clone(), *index, window, cx);
                }
                crate::chat::ChatEvent::OpenFile(link) => app.open_chat_file(link.clone(), cx),
                crate::chat::ChatEvent::OpenInBrowser(url) => {
                    app.open_browser_tab(url.clone(), false, cx);
                }
                crate::chat::ChatEvent::RuntimeModeSelected(mode) => {
                    app.set_runtime_mode(mode, cx);
                }
                crate::chat::ChatEvent::InteractionModeSelected(mode) => {
                    app.set_interaction_mode(mode, cx);
                }
                crate::chat::ChatEvent::Branch(action) => {
                    app.handle_branch_action(action.clone(), cx)
                }
                crate::chat::ChatEvent::OpenProviderSetup(instance_id) => {
                    app.open_provider_setup(instance_id, window, cx);
                }
                crate::chat::ChatEvent::StartNewThread => {
                    app.start_general_draft(Some(window), cx).detach();
                }
                crate::chat::ChatEvent::OpenConnections => {
                    app.open_settings_page(
                        Some(crate::settings::SettingsPage::Connections),
                        window,
                        cx,
                    );
                }
                crate::chat::ChatEvent::SlashCommand(command) => {
                    app.handle_slash_command(command, cx);
                }
                crate::chat::ChatEvent::JumpToPrompt(id) => app.resolve_prompt(id, cx),
                crate::chat::ChatEvent::ReturnToLatest => {
                    app.sync_chat(cx);
                    app.chat.update(cx, |chat, cx| chat.scroll_to_latest(cx));
                }
                crate::chat::ChatEvent::LoadEarlierHistory => {
                    app.load_earlier_history(cx);
                }
                crate::chat::ChatEvent::PromoteQueuedMessage { run_id } => {
                    app.promote_queued_message(run_id, cx);
                }
                crate::chat::ChatEvent::CancelQueuedMessage { run_id } => {
                    app.cancel_queued_message(run_id, cx);
                }
                crate::chat::ChatEvent::EditQueuedMessage {
                    run_id,
                    text,
                    attachments,
                } => {
                    app.edit_queued_message(run_id, text, attachments.as_deref(), cx);
                }
                crate::chat::ChatEvent::ReorderQueuedMessage {
                    run_id,
                    before_run_id,
                } => {
                    app.reorder_queued_message(run_id, before_run_id.as_deref(), cx);
                }
            },
        )
        .detach();
        if let Some(path) = crate::live::theme_file_from_env() {
            Self::watch_theme_file(path, cx);
        }
        let right_panel = cx.new(|cx| {
            let mut panel =
                crate::panels::RightPanel::new(tokens.clone(), connection.clone(), window, cx);
            panel.set_embedded(true, cx);
            panel
        });
        let panel_addons = right_panel.read(cx).addons_arc();
        cx.subscribe_in(
            &right_panel,
            window,
            |app, _, event: &crate::panels::RightPanelEvent, window, cx| match event {
                crate::panels::RightPanelEvent::DisplayedFileChanged => cx.notify(),
                crate::panels::RightPanelEvent::Definition(location) => {
                    app.show_source_location(location, cx)
                }
                crate::panels::RightPanelEvent::AttachSource(source) => {
                    app.chat
                        .update(cx, |chat, cx| chat.attach_source(source, window, cx));
                }
                crate::panels::RightPanelEvent::OpenFile(path) => {
                    app.select_right_panel_surface(PanelSurface::File(path.clone()), cx);
                }
                crate::panels::RightPanelEvent::OpenTab(tab) => {
                    app.select_right_panel_tab(tab.clone(), cx);
                }
                crate::panels::RightPanelEvent::InsertMention(mention) => {
                    app.chat
                        .update(cx, |chat, cx| chat.insert_mention(mention, window, cx));
                }
                crate::panels::RightPanelEvent::SendPrompt(prompt) => {
                    app.send_prompt(prompt.clone(), cx);
                }
                crate::panels::RightPanelEvent::Annotation(action) => {
                    app.handle_annotation_action(action.clone(), cx);
                }
                crate::panels::RightPanelEvent::OpenBrowserTab {
                    url,
                    background,
                    from,
                } => {
                    app.open_browser_tab_from(url.clone(), *background, *from, cx);
                }
                crate::panels::RightPanelEvent::OpenTaskAgent {
                    environment_id,
                    thread_id,
                } => {
                    let (environment, thread) = (environment_id.clone(), thread_id.clone());
                    app.open_task_agent(&environment, &thread, window, cx);
                }
                crate::panels::RightPanelEvent::CloseTaskAgent => app.close_task_agent(cx),
                crate::panels::RightPanelEvent::BrowserTitleChanged => cx.notify(),
                // A page navigates rarely; the save writes only when the layout changed.
                crate::panels::RightPanelEvent::BrowserAddressChanged => {
                    app.save_thread_panels(cx);
                }
                crate::panels::RightPanelEvent::BrowserNavChanged => {
                    app.preview_host.report_status();
                }
            },
        )
        .detach();

        let sidebar_search_input = cx.new(|cx| {
            gpui_kit::component::input::InputState::new(window, cx).placeholder("Search")
        });
        let sidebar_search_sub = cx.subscribe(
            &sidebar_search_input,
            |app, _, event: &gpui_kit::component::input::InputEvent, cx| {
                if matches!(event, gpui_kit::component::input::InputEvent::Change) {
                    // A new query starts at the top (`onSearchQueryChange`).
                    app.sidebar_search_highlight = None;
                    app.sidebar_search_changed(cx);
                    cx.notify();
                }
            },
        );
        let rename_input = cx.new(|cx| {
            gpui_kit::component::input::InputState::new(window, cx).placeholder("Thread title")
        });
        let rename_sub = cx.subscribe(
            &rename_input,
            |app, _, event: &gpui_kit::component::input::InputEvent, cx| match event {
                gpui_kit::component::input::InputEvent::PressEnter { .. } => {
                    app.commit_thread_rename(cx);
                }
                gpui_kit::component::input::InputEvent::Blur => {
                    app.commit_thread_rename(cx);
                }
                _ => {}
            },
        );

        let orbit = crate::orbit_sync::OrbitSyncState {
            active_server_id: initial_orbit_server_id,
            ..Default::default()
        };
        let this = cx.entity().downgrade();
        let keystroke_interceptor = cx.intercept_keystrokes(move |event, window, cx| {
            let _ = this.update(cx, |app, cx| app.intercept_keystroke(event, window, cx));
        });
        let threads = threads::Threads::new(connection.is_some());
        let (preview_ui_tx, preview_ui_rx) = tokio::sync::mpsc::unbounded_channel();
        let regions = regions::ShellRegions::new(cx);
        let mut app = Self {
            tokens,
            geometry: ShellGeometry::default(),
            shell,
            pending_shell: None,
            layout,
            active_workspace: rail_workspaces::saved_active_workspace(&orbit.workspaces),
            sidebar: sidebar_state,
            focus_handle: cx.focus_handle(),
            theme_id,
            connection,
            status: None,
            sends: send_pending::PendingSends::default(),
            env_pinned_server,
            threads,
            chat,
            right_panel,
            ended_threads: HashSet::new(),
            draft: None,
            scratch_workspace_root: None,
            scratch_project_id: None,
            drafts: DraftBook::default(),
            discards: conn_state::DiscardUndo::default(),
            sidebar_search_highlight: None,
            jump_hints: false,
            jump_hint_generation: 0,
            thread_selection: conn_state::ThreadSelection::default(),
            reveal_open_row: false,
            discard_failure: None,
            discard_failure_generation: 0,
            undo_focus: cx.focus_handle().tab_index(0).tab_stop(true),
            sidebar_tree: SidebarTree::new(),
            thread_menu_focus: cx.focus_handle(),
            thread_menu_focus_pending: false,
            thread_menu_return_focus: None,
            thread_menu_returning: false,
            _keystroke_interceptor: keystroke_interceptor,
            keystroke_consumed: false,
            drafts_path: crate::drafts::drafts_file_path(),
            saved_drafts_json: None,
            responding_approvals: HashSet::new(),
            // No tab until one is picked: opening the panel shows the surface launcher.
            right_panel_tabs: RightPanelTabs::default(),
            panel_addons,
            panel_route_overrides: HashMap::new(),
            orbit_project_instances: HashMap::new(),
            panel_route_menu_open: false,
            thread_panels: ThreadPanels::default(),
            panel_saves: thread_panels::PanelSaves::new(thread_panels::thread_panels_file_path()),
            preview_host: crate::preview_host::PreviewHost::new(
                crate::live::RT.handle().clone(),
                default_device_name(),
                preview_ui_tx,
            ),
            preview_window: Some(window.window_handle()),
            #[cfg(test)]
            preview_test_envs: None,
            primary_environment: None,
            primary_confirmed: false,
            right_panel_add_menu_open: false,
            right_panel_maximized: false,
            terminal_drawer_open: false,
            terminal_drawer_height: TERMINAL_DRAWER_DEFAULT_PX,
            seam_drag: None,
            command_palette: None,
            settings_modal: None,
            server_config: std::sync::Arc::default(),
            overlay_subscriptions: Vec::new(),
            focus_before_overlay: None,
            sidebar_search_input,
            _sidebar_search_sub: sidebar_search_sub,
            renaming_thread_id: None,
            rename_input,
            _rename_sub: rename_sub,
            rename_in_header: false,
            thread_menu: None,
            rail_menu: None,
            workspace_editor: None,
            image_viewer: None,
            image_viewer_subscription: None,
            workspace_editor_target: None,
            workspace_images: HashMap::new(),
            rail_gesture: crate::sidebar::rail::RailGesture::default(),
            thread_menu_copy_close_gen: 0,
            header_menu_generation: 0,
            thread_details: ThreadDetailsState::default(),
            _sidebar_clock: None,
            regions,
            sidebar_jump_hints_shown: false,
            sidebar_filter_menu_open: false,
            reduce_transparency: boot_theme.reduce_transparency,
            boot_theme,
            theme_changes: 0,
            persist_composer_context_strip: false,
            server_url,
            server_label,
            connection_gen: 1,
            orbit,
            pending_open_thread: None,
            task_agent: None,
            sender_open_generation: 0,
            linked: linked::LinkedEnvironments::load(),
            child_approvals: child_approvals::ChildApprovals::default(),
            speculative: hover_prefetch::SpeculativeThreads::default(),
            _control_server: None,
            _activation_task: None,
            thread_hover: ThreadHoverState::default(),
            perf_open: None,
            perf_open_pending_chat: false,
            perf_shell_pending: true,
            subscribed_annotation_project: None,
            files_subscription: None,
            annotations: Vec::new(),
            annotation_watching_threads: HashSet::new(),
            annotation_last_sent: HashMap::new(),
        };
        if let (Some(env), Some(connection)) = (app.server_url.clone(), app.connection.clone()) {
            app.start_engine(&env, connection, cx);
        }
        app.restore_saved_drafts(cx);
        app.restore_thread_panels(cx);
        let preview_handles = app.preview_host.handles();
        app.right_panel.update(cx, |panel, cx| {
            panel.set_preview_handles(preview_handles, cx)
        });
        Self::pump_preview_requests(preview_ui_rx, cx);
        cx.on_app_quit(|app, cx| {
            app.preview_host.close_all();
            crate::panels::annotator_surfaces::shutdown();
            app.quit_saves(cx)
        })
        .detach();
        app.sync_chat(cx);
        app.start_sidebar_clock(cx);
        if !app.orbit.profile_panels.is_empty() {
            app.reload_panel_addons(cx);
        }
        if crate::orbit_sync::orbit_sync_enabled_by_env() {
            app.sync_orbit_profile(crate::orbit_sync::allow_startup_theme_adopt(), cx);
            if let Some(rx) = app.right_panel.read(cx).subscribe_orbit_events(cx) {
                Self::pump_orbit_realtime(rx, cx);
            }
            Self::start_orbit_profile_channel_renewal(cx);
        }
        app
    }

    /// Replaces the shell snapshot (projects and threads).
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "programmatic state hook for conn-client snapshots and future automation"
        )
    )]
    pub(crate) fn set_shell(&mut self, shell: ShellState, cx: &mut Context<'_, Self>) {
        self.shell = shell;
        cx.notify();
    }

    /// Stages local file paths into the active thread composer (used by automation and tests).
    #[cfg(any(test, feature = "automation"))]
    pub(crate) fn attach_paths_to_composer(
        &mut self,
        paths: Vec<std::path::PathBuf>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.chat
            .update(cx, |chat, cx| chat.attach_paths(paths, window, cx));
    }

    /// Ticks the sidebar each second while a visible row shows a live elapsed label, else each
    /// minute for relative ages (`useNowSecond` / `useNowMinute`).
    fn start_sidebar_clock(&mut self, cx: &mut Context<'_, Self>) {
        let task = cx.spawn(async move |this, cx| {
            let mut last_minute = 0_i64;
            loop {
                cx.background_executor()
                    .timer(std::time::Duration::from_secs(1))
                    .await;
                let alive = this.update(cx, |app, cx| {
                    let now = crate::sidebar::thread_list::current_unix_secs();
                    let live = app.layout.sidebar_open
                        && app.shell.top_level_active_threads().any(|t| {
                            crate::sidebar::thread_list::resolve_row_status(t).is_some_and(|s| {
                                matches!(
                                    s,
                                    crate::sidebar::thread_list::RowStatus::Working
                                        | crate::sidebar::thread_list::RowStatus::Goal
                                        | crate::sidebar::thread_list::RowStatus::Waiting
                                )
                            })
                        });
                    if app.drafts_path.is_some() {
                        // The open draft's text changes without telling the app.
                        app.settle_drafts(cx);
                    }
                    let minute = now / 60;
                    let new_minute = minute != last_minute;
                    if app.thread_details.open || new_minute {
                        last_minute = minute;
                        cx.notify();
                    } else if live {
                        // Only the sidebar's elapsed labels moved: the header, the chat and the
                        // panels keep their frame.
                        app.regions.sidebar.update(cx, |_, cx| cx.notify());
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        });
        self._sidebar_clock = Some(task);
    }

    /// Current layout state.
    #[cfg_attr(
        all(not(feature = "automation"), not(test)),
        expect(dead_code, reason = "read by the automation hook and UI tests")
    )]
    #[must_use]
    pub(crate) fn layout(&self) -> &LayoutState {
        &self.layout
    }

    /// Current shell state.
    #[cfg_attr(
        not(any(feature = "automation", test)),
        expect(dead_code, reason = "read by the automation hook")
    )]
    #[must_use]
    pub(crate) fn shell(&self) -> &ShellState {
        &self.shell
    }

    /// Active theme tokens.
    #[cfg_attr(
        not(feature = "automation"),
        expect(dead_code, reason = "read by the automation hook")
    )]
    #[must_use]
    pub(crate) fn tokens(&self) -> &Tokens {
        &self.tokens
    }
}

/// Hooks the chat view, Settings, and the command palette call (wired in the next phases).
#[cfg_attr(
    not(feature = "automation"),
    expect(dead_code, reason = "called by views wired in later phases")
)]
impl ConnApp {
    /// The selected thread for its details: the shell row, else the open thread's record.
    pub(crate) fn selected_thread_record(&self) -> Option<ThreadRecord<'_>> {
        let id = self.layout.selected_thread_id.as_deref()?;
        ThreadRecord::resolve(&self.shell, self.thread(id), id)
    }

    /// The selected thread's timeline, when subscribed.
    pub(crate) fn selected_timeline(&self) -> Option<&ThreadState> {
        self.layout
            .selected_thread_id
            .as_deref()
            .and_then(|id| self.thread(id))
    }

    pub(crate) fn connection(&self) -> Option<&Connection> {
        self.connection.as_ref()
    }

    pub(crate) fn theme_id(&self) -> &str {
        &self.theme_id
    }

    pub(crate) fn connection_status(&self) -> Option<&ConnectionStatus> {
        self.status.as_ref()
    }
}

/// Where a theme switch came from: it decides whether it is saved and pushed to Orbit.
#[derive(Clone, Copy, Debug)]
enum ThemeSource {
    /// Picked in Settings or the command palette: saved locally and pushed to Orbit.
    User,
    /// Adopted from the Orbit profile: saved locally, not pushed back.
    Synced { follow_system: bool },
    /// An automation capture: neither saved nor pushed.
    #[cfg_attr(
        not(feature = "automation"),
        expect(dead_code, reason = "only automation captures switch themes this way")
    )]
    Automation,
}

impl Focusable for ConnApp {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

/// Renders of the root view, for `CONN_GPUI_FRAME_LOG=1` (frames actually drawn).
static RENDERS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Logs root renders per second to stderr when `CONN_GPUI_FRAME_LOG` is set.
pub(crate) fn start_frame_log(cx: &mut App) {
    if std::env::var_os("CONN_GPUI_FRAME_LOG").is_none() {
        return;
    }
    cx.spawn(async move |cx| {
        let mut last = 0;
        loop {
            cx.background_executor()
                .timer(std::time::Duration::from_secs(1))
                .await;
            let now = RENDERS.load(std::sync::atomic::Ordering::Relaxed);
            if now != last {
                eprintln!("frames: {} renders in the last second", now - last);
                last = now;
            }
        }
    })
    .detach();
}

/// The right-panel tab an agent's `panel_open` request shows.
fn agent_panel_tab(panel: conn_contract::AgentPanelKind, addon_id: Option<&str>) -> RightPanelTab {
    use conn_contract::AgentPanelKind;
    match panel {
        AgentPanelKind::Browser => RightPanelTab::Browser,
        AgentPanelKind::Database => RightPanelTab::Database,
        AgentPanelKind::Mcp => RightPanelTab::Mcp,
        AgentPanelKind::Diff => RightPanelTab::Diff,
        AgentPanelKind::Files => RightPanelTab::Files,
        AgentPanelKind::Terminal => RightPanelTab::Terminal,
        AgentPanelKind::Addon => match addon_id {
            #[cfg(feature = "panel-api")]
            Some("api") if crate::panels::web_panel::configured_api_panel_url().is_some() => {
                RightPanelTab::Api
            }
            Some(id) if !id.is_empty() => RightPanelTab::Addon(id.to_owned()),
            _ => RightPanelTab::Files,
        },
    }
}

fn default_device_name() -> String {
    std::env::var("USER").unwrap_or_else(|_| "Mac".to_owned())
}

/// Short label of a thread stream item for `CONN_GPUI_PERF_LOG` lines.
fn thread_stream_item_kind(item: &conn_state::ThreadStreamItem) -> &'static str {
    match item {
        conn_state::ThreadStreamItem::Snapshot(_) => "snapshot",
        conn_state::ThreadStreamItem::Synchronized(_) => "synchronized",
        conn_state::ThreadStreamItem::Event(_) | conn_state::ThreadStreamItem::Event2(_) => "event",
    }
}
