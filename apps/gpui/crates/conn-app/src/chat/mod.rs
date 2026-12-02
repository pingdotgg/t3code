//! Conn chat card view: messages timeline, collapsible thinking/tool rows,
//! working indicator, empty state, and bottom composer.

mod approval_state;
mod artifact_template;
mod attachment_thumb;
mod background_command;
#[cfg(test)]
mod background_command_shots;
mod background_work;
#[cfg(all(test, target_os = "macos"))]
mod bottom_gap_tests;
mod cache;
mod card_face;
#[cfg(all(test, target_os = "macos"))]
mod card_shots;
#[cfg(all(test, target_os = "macos"))]
mod card_tests;
mod cards;
pub(crate) use cards::{SubagentChild, subagent_children, subagent_model_text, subagent_provider};
mod child_approvals;
pub(crate) use self::child_approvals::ChildApprovalCard;
mod color;
mod command_label;
mod composer;
#[cfg(all(test, target_os = "macos"))]
mod composer_shadow_shots;
mod composer_state;
pub(crate) use self::composer_state::{
    APPROVAL_FEEDBACK_PLAIN_TEXT, APPROVAL_REDIRECT_RETRY, ApprovalSendPlan, HeldDraft, RefEntry,
    ThreadWorkspace, approval_arrived, approval_redirect_notice, branch_selection_target,
    local_branch_name_from_remote_ref, plan_approval_send, previous_worktree,
};
mod draft_hero;
pub(crate) mod embedded_document;
mod embedded_mount;
mod icons;
pub(crate) mod image_store;
pub(crate) mod image_viewer;
#[cfg(test)]
mod image_viewer_shots;
mod inline_code;
#[cfg(test)]
mod left_align_shots;
mod link_glint;
mod link_menu;
pub(crate) use self::link_menu::LinkedPullRequest;
mod link_preview;
pub(crate) mod markdown;
mod mcp_sign_in;
mod navigation;
mod notice_rows;
#[cfg(test)]
mod picker_settings_shots;
mod provider_banner;
mod question_logic;
mod question_panel;
mod queue_tray;
pub(crate) use self::queue_tray::PendingSendRow;
#[cfg(all(test, target_os = "macos"))]
mod queue_tray_shots;
mod render;
mod request_stack;
pub(crate) mod selection;
#[cfg(test)]
mod selection_menu_tests;
#[cfg(all(test, target_os = "macos"))]
mod selection_shots;
mod sent_images;
mod spinner;
#[cfg(all(test, target_os = "macos"))]
mod steer_thinking_tests;
#[cfg(test)]
mod test_hooks;
pub(crate) mod thread_links;
mod thread_sync;
mod thumb_cache;
mod timeline_cards;
mod timeline_spacing;
#[cfg(test)]
mod timeline_spacing_tests;
mod toc;
mod upload_codec;
mod user_bubble;
mod work_rows;
mod worktree_setup;

/// A decoded thumbnail: the environment (server URL) the attachment lives on, its id, and the
/// size it decoded at.
type ThumbKey = (Option<String>, String, thumb_cache::TargetPx);

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::rc::Rc;

use conn_contract::ChatAttachment;
use conn_state::{EntryTiming, RunTiming, TurnCheckpointSummary};
use conn_theme::Tokens;
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, Entity, EventEmitter, FollowMode,
    InteractiveElement, IntoElement, ListAlignment, ListState, ParentElement, SharedString, Styled,
    Subscription, Window, div, px,
};

use self::cache::RowCache;
pub(crate) use self::cache::{ThreadOutline, TocEntry};
pub(crate) use self::composer::{BranchAction, BranchContext, SendDispatch};
use self::composer::{Composer, ComposerEvent};

/// Centered chat content lane width matching Conn's `--chat-content-max-width` (`46rem`).
const CHAT_CONTENT_MAX_WIDTH_PX: f32 = 736.0;
/// Horizontal lane padding matching `.chat-composer-lane` / `.messages-timeline-scroll` (`3rem`).
const CHAT_LANE_PADDING_X_PX: f32 = 48.0;
/// Left and right inset of timeline content from the divider lines. Zero: the header text,
/// divider, paragraphs, inline code and work-log row icons share one left edge and end at the
/// dividers' right end, as in the iOS timeline. A row that needs hover room extends its
/// background with a negative margin instead of indenting its content.
const TIMELINE_INSET_PX: f32 = 0.0;
/// The hover-only actions row under a turn's last paragraph, which keeps its place in the layout:
/// its top margin and its button row.
const ASSISTANT_META_GAP_PX: f32 = 4.0;
const ASSISTANT_META_HEIGHT_PX: f32 = ASSISTANT_META_GAP_PX + card_face::CARD_ACTION_BOX_PX;
/// The `pt-0.5` above the actions row under a user bubble, and that row's height.
const USER_ACTIONS_PAD_TOP_PX: f32 = 2.0;
const USER_ACTIONS_HEIGHT_PX: f32 = USER_ACTIONS_PAD_TOP_PX + card_face::CARD_ACTION_BOX_PX;
/// The composer card's top, under the timeline's bottom edge: the composer lane's own padding.
const COMPOSER_CARD_INSET_PX: f32 = 8.0;
/// The "Thinking" row's own space under its 24px line.
const THINKING_ROW_PAD_PX: f32 = 4.0;
/// Work-log row: minimum height, icon size and icon-to-label gap (`min-h-6`, `size-4`). The
/// icon box is exactly the icon wide, so the icon sits on the row's left edge.
const WORK_ROW_MIN_HEIGHT_PX: f32 = 24.0;
const WORK_ICON_PX: f32 = 16.0;
const WORK_ICON_GAP_PX: f32 = 10.0;
/// Where a work-log label starts, from the row's left edge; expanded details line up under it.
const WORK_LABEL_INDENT_PX: f32 = WORK_ICON_PX + WORK_ICON_GAP_PX;
/// User bubble radius matching Conn's `--radius-bubble: calc(var(--radius) + 6px)` (`8px + 6px`).
const BUBBLE_RADIUS_PX: f32 = 14.0;
/// Tight corner radius where consecutive user bubbles meet (`rounded-tr-md` / `rounded-br-md`).
const BUBBLE_GROUPED_RADIUS_PX: f32 = 6.0;
/// Overdraw distance past the viewport for GPUI's virtualized `ListState` (matches Threadbear).
const LIST_OVERDRAW_PX: f32 = 600.0;
/// Body text typography matching Conn's `text-sm leading-relaxed` (`14px` / `22.75px`).
const BODY_FONT_PX: f32 = 14.0;
const BODY_LINE_HEIGHT_PX: f32 = 22.75;
/// Standard panel chrome typography (`text-ui`: `13px` / `20px`).
const UI_FONT_PX: f32 = 13.0;
const UI_LINE_HEIGHT_PX: f32 = 20.0;
const MONO_FONT_FAMILY: &str = crate::theme::MONO_FONT;

/// The fixed-size icon column of a work-log row. It is exactly the icon wide, so the icon sits
/// on the row's left edge rather than centred in a wider box.
fn work_icon_box(id: SharedString, icon: impl IntoElement) -> AnyElement {
    let boxed = div()
        .id(id)
        .flex()
        .items_center()
        .w(px(WORK_ICON_PX))
        .h(px(WORK_ROW_MIN_HEIGHT_PX))
        .flex_none()
        .child(icon);
    #[cfg(test)]
    let boxed = gpui_kit::TestSupportExt::test_support(boxed);
    boxed.into_any_element()
}

/// Current wall-clock timestamp in Unix epoch milliseconds.
#[must_use]
fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// First line of `text`, cut at 120 characters, for an AX label.
fn ax_snippet(text: &str) -> String {
    const MAX_CHARS: usize = 120;
    let line = text
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    match line.char_indices().nth(MAX_CHARS) {
        Some((cut, _)) => format!("{}…", &line[..cut]),
        None => line.to_owned(),
    }
}

/// View state rendered while composing a brand-new thread before `orchestration.launchThread`.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct DraftViewInfo {
    /// The draft's id; its text and attachments are stored under it, whatever project it targets.
    pub(crate) draft_id: String,
    pub(crate) launching: bool,
}

pub(crate) const OFFLINE_PROMPT_NOTICE: &str = "Connect to load this message";

/// What an agent message card shows for its sender: the title (empty when unknown) and whether
/// `Open thread` can reach the sender's environment.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SenderView {
    pub(crate) title: String,
    pub(crate) can_open: bool,
}

/// Events emitted by [`ChatView`] to the host shell.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ChatEvent {
    Send {
        text: String,
        attachments: Vec<conn_contract::ChatAttachment>,
        /// Steer or queue while a turn runs.
        dispatch: SendDispatch,
        /// The draft an approval send left in the composer (see [`ChatView::settle_held_draft`]).
        held_draft: Option<HeldDraft>,
    },
    /// A thread link chip in a message was clicked: open the thread it names, switching
    /// environment when it lives on another one.
    OpenThreadLink(thread_links::ThreadLink),
    /// Continue an interrupted thread (`Resume thread`).
    Resume,
    /// Start a new thread that implements the proposed plan.
    ImplementPlanInNewThread {
        text: String,
    },
    Stop,
    /// Answer an approval row: `decision` is `accept` or `decline`.
    Approval {
        entry_id: String,
        decision: String,
    },
    /// Answer a child thread's approval card above the composer; the request belongs to the
    /// child thread `thread_id`.
    ChildApproval {
        thread_id: String,
        request_id: String,
        decision: String,
    },
    ModelSelected {
        instance_id: String,
        model: String,
        options: Option<serde_json::Map<String, serde_json::Value>>,
    },
    /// Open the Diff panel for one turn (`onOpenTurnDiff(runId, filePath)`), scoped to the
    /// run's checkpoint ordinal and, when given, focused on `file_path`.
    OpenTurnDiff {
        run_id: String,
        app_run_ordinal: Option<i64>,
        file_path: Option<String>,
    },
    /// `Open thread` on an agent message card: open the thread that sent it.
    OpenAgentSender(conn_state::AgentMessageSender),
    /// Open another thread (a subagent's child thread).
    OpenThread {
        thread_id: String,
        environment_id: Option<String>,
    },
    /// Open an Orbit task in the Tasks panel (an Orbit task card).
    OpenTask {
        task_id: i64,
    },
    /// Fork the thread from a completed assistant response's run (`thread.fork`).
    ForkFromRun {
        run_id: String,
    },
    /// Open a file in the right panel's File preview tab.
    OpenFile(markdown::FileLink),
    /// Open the full-image viewer on `images[index]` (a sent message's thumbnail was clicked).
    OpenImageViewer {
        images: Vec<image_viewer::ViewerItem>,
        index: usize,
    },
    /// Show a web link in the Browser panel (`Open in integrated browser`).
    OpenInBrowser(String),
    /// Switch the thread's runtime permission mode (`thread.runtime-mode.set`).
    RuntimeModeSelected(String),
    /// Switch the thread's interaction mode (`thread.interaction-mode.set`).
    InteractionModeSelected(String),
    /// Workspace or branch change from the composer context strip.
    Branch(composer::BranchAction),
    /// `Open provider setup` for an instance (the status banner, the model picker).
    OpenProviderSetup(String),
    /// Start a new thread from the empty state CTA.
    StartNewThread,
    /// Open Settings → Connections from the empty/offline state.
    OpenConnections,
    /// A built-in `/` slash command selected from the composer command menu.
    SlashCommand(String),
    /// Request the next older history page for the active bounded thread.
    LoadEarlierHistory,
    JumpToPrompt(String),
    ReturnToLatest,
    /// Promote a queued message to steer the active turn (or start it when stopped).
    PromoteQueuedMessage {
        run_id: String,
    },
    /// Remove a queued message from the queue (`queued-run.cancel`).
    CancelQueuedMessage {
        run_id: String,
    },
    /// Save an edit to a queued message (`queued-run.edit`).
    EditQueuedMessage {
        run_id: String,
        text: String,
        attachments: Option<Vec<ChatAttachment>>,
    },
    /// Move a queued message to sit before `before_run_id`, or to the end of the queue when that
    /// is `None` (`queued-run.reorder`).
    ReorderQueuedMessage {
        run_id: String,
        before_run_id: Option<String>,
    },
}

/// GPUI entity rendering the Conn chat card (timeline + composer).
pub(crate) struct ChatView {
    tokens: Tokens,
    has_thread: bool,
    has_projects: bool,
    connected: bool,
    draft: Option<DraftViewInfo>,
    error_banner: Option<String>,
    /// Shows the conversation only: no composer (a task agent's page in the Tasks panel).
    read_only: bool,
    /// A neutral progress line above the composer (`set_notice`), with the thread open when it
    /// was set: it shows only on that thread. An error banner hides it.
    notice_banner: Option<(Option<String>, String)>,
    /// The live provider catalog the status banner reads.
    server_config: std::sync::Arc<conn_state::providers::ServerConfigState>,
    /// Scopes banner dismissals to one environment.
    environment_key: Option<String>,
    /// Banner keys the user dismissed this session.
    dismissed_provider_banners: HashSet<String>,
    provider_refreshing: bool,
    thread_id: Option<String>,
    thread_title: Option<String>,
    synchronized: bool,
    working: bool,
    has_more_history: bool,
    loading_earlier: bool,
    working_started_at_ms: Option<i64>,
    _working_tick: Option<gpui_kit::Task<()>>,
    cache: RowCache,
    /// [`ThreadState::revision`] last synced into `cache`; `set_thread` skips re-syncing an
    /// unchanged timeline (the shell calls it after every event batch, for any stream).
    synced_revision: Option<u64>,
    /// Thread opened at this instant and not painted yet (`CONN_GPUI_PERF_LOG`).
    perf_open: Option<(String, std::time::Instant)>,
    /// Where the open thread's rows came from (`device` or `server`), for `sync.open_drawn`.
    perf_source: &'static str,
    entry_timings: HashMap<String, EntryTiming>,
    /// The model of each subagent card, by timeline entry id.
    subagent_models: HashMap<String, conn_state::SubagentModel>,
    /// The child thread of each subagent card, by timeline entry id, from the shell: its own model
    /// (which wins over [`Self::subagent_models`], whose record can lack the child's options) and
    /// the driver its environment lists for its instance.
    subagent_children: HashMap<String, SubagentChild>,
    run_timings: HashMap<String, RunTiming>,
    turn_checkpoints: HashMap<String, TurnCheckpointSummary>,
    expanded_ids: HashSet<String>,
    wrapped_code_keys: HashSet<String>,
    copied_code_blocks: HashMap<String, gpui_kit::Task<()>>,
    sender_views: HashMap<conn_state::AgentMessageSender, SenderView>,
    model_label: String,
    /// Project root; tool row paths under it show relative, as in Conn.
    workspace_root: Option<String>,
    list_state: ListState,
    whole_outline: Option<std::sync::Arc<ThreadOutline>>,
    anchored_prompt: Option<String>,
    pending_prompt: Option<String>,
    toc_hovered_slot: Option<usize>,
    toc_pinned_slot: Option<usize>,
    editing_queued_run_id: Option<String>,
    /// The queued-message tray above the composer: its menu, drag and scroll.
    queue: queue_tray::QueueState,
    /// Messages on their way to the server, which the tray shows below the queued ones.
    pending_sends: Vec<PendingSendRow>,
    composer: Entity<Composer>,
    _input_sub: Subscription,
    /// Live connection for card actions (answers, secrets, omitted tool output).
    connection: Option<conn_client::Connection>,
    /// The right-click menu of a web link in a message.
    link_menu: Option<link_menu::LinkMenu>,
    /// The open link menu takes the keyboard while it is open.
    link_menu_focus: gpui_kit::FocusHandle,
    link_menu_focus_pending: bool,
    /// Pull requests the open thread links, to offer `Unlink from thread` on their links.
    linked_pull_requests: Vec<link_menu::LinkedPullRequest>,
    /// The threads a thread link chip looks its title up in, and the fingerprint it was built from.
    thread_directory: Option<Rc<thread_links::ThreadDirectory>>,
    thread_directory_fingerprint: u64,
    /// The editor picked in the `Open in` card, for `Open in <editor>` on a file link.
    preferred_editor: Option<crate::header::details_card::EditorTarget>,
    link_command_seq: u64,
    /// The thread's project, which routes the reads behind a link's hover card.
    project_id: Option<String>,
    /// The hover card of a pull request or issue link in a message.
    link_preview: link_preview::LinkPreview,
    /// Height of the composer lane, measured while painting. The timeline scrolls behind the
    /// composer, so its last row keeps this much room below it.
    composer_height: Rc<std::cell::Cell<f32>>,
    /// The `composer_height` the last row was measured with.
    composer_height_applied: f32,
    /// Last measured bounds of the chat timeline container, used for drag-selection edge auto-scroll.
    timeline_bounds: Rc<std::cell::Cell<Option<gpui_kit::Bounds<gpui_kit::Pixels>>>>,
    /// True while a left-button drag started inside the chat timeline is in progress.
    selection_drag_active: bool,
    /// Current per-tick vertical scroll delta (px) while drag-selecting near a viewport edge.
    selection_autoscroll_delta: Option<f32>,
    /// Last clamped pointer position inside the visible timeline for selection extension ticks.
    selection_autoscroll_pos: Option<gpui_kit::Point<gpui_kit::Pixels>>,
    /// Active 60fps auto-scroll loop task while drag-selecting past the top/bottom viewport edge.
    selection_autoscroll_task: Option<gpui_kit::Task<()>>,
    /// Thumbnails of sent image attachments, by attachment id and decode size (filled while
    /// rendering, bounded by [`thumb_cache::THUMB_BUDGET_BYTES`]).
    attachment_thumbs:
        std::cell::RefCell<thumb_cache::ByteLru<ThumbKey, attachment_thumb::SentImage>>,
    /// Where attachment bytes are kept on disk, so a picture downloads once.
    image_store: image_store::ImageStore,
    /// Pictures this chat sent, until the server's copy of their message shows.
    sent_images: std::cell::RefCell<sent_images::SentImages>,
    /// Attachments a hover is downloading to disk now, by environment and id.
    warming: HashSet<(String, String)>,
    /// Gallery tiles that painted a picture in the last render (tests read it).
    #[cfg(test)]
    ready_tiles: std::cell::Cell<usize>,
    /// Thumbnail loads waiting or running, at most [`thumb_cache::LOAD_CONCURRENCY`] at once.
    thumb_loads: std::cell::RefCell<thumb_cache::LoadQueue<ThumbKey, attachment_thumb::ThumbJob>>,
    /// The cancel flags of started thumbnail loads, by request.
    thumb_cancels: std::cell::RefCell<HashMap<u64, std::sync::Arc<std::sync::atomic::AtomicBool>>>,
    /// Number of the next thumbnail load, so a stale load never fills a newer entry.
    next_thumb_request: std::cell::Cell<u64>,
    /// The window's scale factor while timeline rows render; thumbnails decode at it.
    thumb_scale: f32,
    /// Content width shared by the composer and timeline rows, measured outside the virtual list.
    sent_lane_px: Rc<std::cell::Cell<f32>>,
    sent_lane_applied: f32,
    /// The latest run when it was interrupted (`You stopped after ...`).
    interrupted_run_id: Option<String>,
    /// Copy button currently showing its check (`MessageCopyButton`).
    copied_message_key: Option<String>,
    _copy_reset: Option<gpui_kit::Task<()>>,
    /// Ids of pending question and secret cards that need input fields.
    pending_card_ids: Vec<String>,
    /// The thread's first pending approval; a composer send declines it.
    pending_approval: Option<composer_state::PendingApprovalPrompt>,
    /// The first pending question request, which a composer send answers.
    pending_question_id: Option<String>,
    /// Pending approvals and pending questions (entry id, request id), before the typing guard
    /// hides any of them.
    incoming_approvals: Vec<conn_state::PendingApproval>,
    incoming_questions: Vec<(String, String)>,
    /// Pending approvals of the thread itself, as cards for the request stack.
    own_approvals: Vec<ChildApprovalCard>,
    /// Pending approvals of the thread's children, shown in the request stack.
    child_approvals: Vec<ChildApprovalCard>,
    /// Every request of the thread that waits for an answer, in timeline order, with its
    /// request id when the typing guard can hold it.
    incoming_requests: Vec<(request_stack::RequestKey, Option<String>)>,
    /// Which request each stack slot shows; a new request joins at the back.
    request_order: request_stack::RequestOrder,
    /// The stack as last laid out: the current request first.
    request_stack: Vec<request_stack::RequestKey>,
    /// Approvals of the thread (entry ids) with an answer on its way, and why the last one failed.
    approval_responding: HashSet<String>,
    approval_errors: HashMap<String, String>,
    /// Counts thread switches, so an answer that comes back late is dropped.
    card_epoch: u64,
    mount_epoch: u64,
    /// Holds requests that arrive while the user types (`useComposerTypingGuard`).
    typing_guard: composer_state::TypingGuard,
    _typing_guard_idle: Option<gpui_kit::Task<()>>,
    user_input_cards: HashMap<String, cards::UserInputCardState>,
    /// The pending question's banner: lead-in, scroll, and what keeps the digit shortcuts live.
    question_panel: question_panel::QuestionPanelState,
    secret_forms: HashMap<String, cards::SecretFormState>,
    /// MCP sign-in cards the user opened, by entry id.
    mcp_sign_in_cards: HashMap<String, mcp_sign_in::McpSignInCard>,
    mcp_sign_in_attempts: u64,
    /// Sign-ins this session finished. They outlive a thread switch, so a notice stays settled.
    mcp_sign_ins: conn_state::McpSignIns,
    /// Runs whose changed-files tree has every folder expanded.
    changed_files_expanded: HashSet<String>,
    /// Per-run folder expansion overrides (`path -> expanded`).
    changed_files_dir_overrides: HashMap<String, HashMap<String, bool>>,
    /// Tool output fetched on demand for rows whose output the snapshot omitted.
    fetched_details: HashMap<String, cards::DetailFetch>,
    /// Where the open thread's worktree setup stands, and the card that shows it.
    worktree: worktree_setup::WorktreeSetupState,
}

/// Snapshot of virtualized timeline & TOC metrics (used for diagnostics and automation).
#[cfg(feature = "automation")]
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TimelineMetrics {
    pub(crate) total_entries: usize,
    pub(crate) virtual_items: usize,
    pub(crate) toc_turns: usize,
    pub(crate) anchor_prompt: Option<String>,
    pub(crate) top_prompt: Option<String>,
    pub(crate) jump_error: Option<String>,
    pub(crate) parsed_markdown_rows: usize,
    pub(crate) active_toc_turn: Option<usize>,
    pub(crate) scroll_top_item: usize,
    pub(crate) following_tail: bool,
    pub(crate) at_bottom: bool,
    pub(crate) toc_open: bool,
}

impl fmt::Debug for ChatView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChatView")
            .field("has_thread", &self.has_thread)
            .field("thread_id", &self.thread_id)
            .field("working", &self.working)
            .field("row_count", &self.cache.rows().len())
            .field("model_label", &self.model_label)
            .finish_non_exhaustive()
    }
}

impl EventEmitter<ChatEvent> for ChatView {}

impl ChatView {
    /// Creates a new [`ChatView`] styled with `tokens`.
    pub(crate) fn new(
        tokens: Tokens,
        connection: Option<conn_client::Connection>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let list_state = ListState::new(0, ListAlignment::Top, px(LIST_OVERDRAW_PX));
        list_state.set_follow_mode(FollowMode::Tail);
        let weak = cx.weak_entity();
        list_state.set_scroll_handler(move |_, _, cx| {
            let weak = weak.clone();
            // GPUI holds the list borrow while dispatching scroll callbacks; notify after.
            cx.defer(move |cx| {
                let _ = weak.update(cx, |view, cx| {
                    view.maybe_request_earlier_history(cx);
                    cx.notify();
                });
            });
        });

        let composer = cx.new(|cx| Composer::new(tokens.clone(), connection.clone(), window, cx));
        let input_sub = cx.subscribe(
            &composer,
            |this, _, event: &ComposerEvent, cx| match event {
                ComposerEvent::Send {
                    text,
                    attachments,
                    dispatch,
                    held_draft,
                    uploaded,
                } => {
                    this.stage_uploaded(uploaded);
                    this.scroll_to_latest(cx);
                    cx.emit(ChatEvent::Send {
                        text: text.clone(),
                        attachments: attachments.clone(),
                        dispatch: *dispatch,
                        held_draft: held_draft.clone(),
                    });
                    cx.notify();
                }
                ComposerEvent::AnswerQuestion { text } => {
                    this.answer_pending_question(text, cx);
                }
                ComposerEvent::TypingGuard(input) => {
                    if this.typing_guard.update(*input, std::time::Instant::now()) {
                        this.apply_typing_guard(cx);
                    }
                    this.schedule_typing_guard_idle(cx);
                }
                ComposerEvent::Resume => cx.emit(ChatEvent::Resume),
                ComposerEvent::ImplementPlanInNewThread { text } => {
                    cx.emit(ChatEvent::ImplementPlanInNewThread { text: text.clone() });
                }
                ComposerEvent::EditQueuedMessage {
                    run_id,
                    text,
                    attachments,
                } => {
                    this.editing_queued_run_id = None;
                    cx.emit(ChatEvent::EditQueuedMessage {
                        run_id: run_id.clone(),
                        text: text.clone(),
                        attachments: attachments.clone(),
                    });
                    cx.notify();
                }
                ComposerEvent::CancelEditQueuedMessage => {
                    if this.editing_queued_run_id.take().is_some() {
                        cx.notify();
                    }
                }
                ComposerEvent::Stop => cx.emit(ChatEvent::Stop),
                ComposerEvent::ModelSelected {
                    instance_id,
                    model,
                    options,
                } => {
                    cx.emit(ChatEvent::ModelSelected {
                        instance_id: instance_id.clone(),
                        model: model.clone(),
                        options: options.clone(),
                    });
                }
                ComposerEvent::RuntimeModeSelected(mode) => {
                    cx.emit(ChatEvent::RuntimeModeSelected(mode.clone()));
                }
                ComposerEvent::InteractionModeSelected(mode) => {
                    cx.emit(ChatEvent::InteractionModeSelected(mode.clone()));
                }
                ComposerEvent::Branch(action) => cx.emit(ChatEvent::Branch(action.clone())),
                ComposerEvent::SlashCommand(command) => {
                    cx.emit(ChatEvent::SlashCommand(command.clone()));
                }
                ComposerEvent::OpenProviderSetup(instance_id) => {
                    cx.emit(ChatEvent::OpenProviderSetup(instance_id.clone()));
                }
                ComposerEvent::OpenThreadLink(link) => {
                    cx.emit(ChatEvent::OpenThreadLink(link.clone()));
                }
                ComposerEvent::OpenFile(location) => {
                    cx.emit(ChatEvent::OpenFile(markdown::FileLink {
                        location: location.clone(),
                        relative: false,
                    }));
                }
            },
        );

        Self {
            tokens,
            has_thread: false,
            has_projects: false,
            connected: false,
            draft: None,
            error_banner: None,
            notice_banner: None,
            read_only: false,
            server_config: std::sync::Arc::default(),
            environment_key: None,
            dismissed_provider_banners: HashSet::new(),
            provider_refreshing: false,
            thread_id: None,
            thread_title: None,
            synchronized: true,
            working: false,
            has_more_history: false,
            loading_earlier: false,
            working_started_at_ms: None,
            _working_tick: None,
            cache: RowCache::default(),
            synced_revision: None,
            perf_open: None,
            perf_source: "server",
            entry_timings: HashMap::new(),
            subagent_models: HashMap::new(),
            subagent_children: HashMap::new(),
            run_timings: HashMap::new(),
            turn_checkpoints: HashMap::new(),
            expanded_ids: HashSet::new(),
            wrapped_code_keys: HashSet::new(),
            copied_code_blocks: HashMap::new(),
            sender_views: HashMap::new(),
            model_label: "Default model".to_owned(),
            workspace_root: None,
            list_state,
            whole_outline: None,
            anchored_prompt: None,
            pending_prompt: None,
            toc_hovered_slot: None,
            toc_pinned_slot: None,
            editing_queued_run_id: None,
            queue: queue_tray::QueueState::new(),
            pending_sends: Vec::new(),
            composer,
            _input_sub: input_sub,
            connection,
            link_menu: None,
            link_menu_focus: cx.focus_handle(),
            link_menu_focus_pending: false,
            linked_pull_requests: Vec::new(),
            thread_directory: None,
            thread_directory_fingerprint: 0,
            preferred_editor: None,
            link_command_seq: 0,
            project_id: None,
            link_preview: link_preview::LinkPreview::default(),
            composer_height: Rc::new(std::cell::Cell::new(0.0)),
            composer_height_applied: 0.0,
            timeline_bounds: Rc::new(std::cell::Cell::new(None)),
            selection_drag_active: false,
            selection_autoscroll_delta: None,
            selection_autoscroll_pos: None,
            selection_autoscroll_task: None,
            attachment_thumbs: std::cell::RefCell::new(thumb_cache::ByteLru::new(
                thumb_cache::THUMB_BUDGET_BYTES,
            )),
            image_store: image_store::ImageStore::shared(),
            sent_images: std::cell::RefCell::default(),
            warming: HashSet::new(),
            #[cfg(test)]
            ready_tiles: std::cell::Cell::new(0),
            thumb_loads: std::cell::RefCell::new(thumb_cache::LoadQueue::new(
                thumb_cache::LOAD_CONCURRENCY,
            )),
            thumb_cancels: std::cell::RefCell::new(HashMap::new()),
            next_thumb_request: std::cell::Cell::new(0),
            thumb_scale: 1.0,
            sent_lane_px: Rc::new(std::cell::Cell::new(0.0)),
            sent_lane_applied: 0.0,
            interrupted_run_id: None,
            copied_message_key: None,
            _copy_reset: None,
            pending_card_ids: Vec::new(),
            pending_approval: None,
            pending_question_id: None,
            incoming_approvals: Vec::new(),
            incoming_questions: Vec::new(),
            own_approvals: Vec::new(),
            child_approvals: Vec::new(),
            incoming_requests: Vec::new(),
            request_order: request_stack::RequestOrder::default(),
            request_stack: Vec::new(),
            approval_responding: HashSet::new(),
            approval_errors: HashMap::new(),
            card_epoch: 0,
            mount_epoch: 0,
            typing_guard: composer_state::TypingGuard::default(),
            _typing_guard_idle: None,
            user_input_cards: HashMap::new(),
            question_panel: question_panel::QuestionPanelState::new(cx),
            secret_forms: HashMap::new(),
            mcp_sign_in_cards: HashMap::new(),
            mcp_sign_in_attempts: 0,
            mcp_sign_ins: conn_state::McpSignIns::default(),
            changed_files_expanded: HashSet::new(),
            changed_files_dir_overrides: HashMap::new(),
            fetched_details: HashMap::new(),
            worktree: worktree_setup::WorktreeSetupState::default(),
        }
    }

    /// Where this chat keeps attachment bytes on disk.
    pub(crate) fn image_store(&self) -> image_store::ImageStore {
        self.image_store.clone()
    }

    /// Updates the live `conn-server` connection inside the composer (for Orbit Node/Instance switching).
    pub(crate) fn set_connection(
        &mut self,
        connection: Option<conn_client::Connection>,
        cx: &mut Context<'_, Self>,
    ) {
        if !matches!((&self.connection, &connection), (None, None))
            && !self
                .connection
                .as_ref()
                .zip(connection.as_ref())
                .is_some_and(|(a, b)| a.same_connection(b))
        {
            self.mount_epoch = self.mount_epoch.wrapping_add(1);
        }
        self.connected = connection.is_some();
        self.connection = connection.clone();
        self.cancel_thumb_loads(cx);
        // The environment key names the server, so each draft's files upload to its own one.
        let server = self.environment_key.clone();
        self.composer
            .update(cx, |c, cx| c.set_connection(connection, server, cx));
        cx.notify();
    }

    /// Stages local file paths into the composer attachment strip (files dropped on a thread row,
    /// automation and tests).
    pub(crate) fn attach_paths(
        &mut self,
        paths: Vec<std::path::PathBuf>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer
            .update(cx, |composer, cx| composer.attach_paths(paths, window, cx));
    }

    pub(crate) fn attach_source(
        &mut self,
        source: &conn_contract::source::SourceSelection,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let label = format!(
            "{}#L{}-L{}",
            source.path, source.lines.start_line, source.lines.end_line
        );
        let content = format!("{label}\n\n{}", source.text);
        let filename = format!(
            "{}-L{}-L{}.txt",
            source.path.rsplit('/').next().unwrap_or("source"),
            source.lines.start_line,
            source.lines.end_line
        );
        self.composer.update(cx, |c, cx| {
            c.stage_and_upload_bytes(
                filename,
                "text/plain".to_owned(),
                content.into_bytes(),
                window,
                cx,
            );
            c.focus_input(window, cx);
        });
    }

    /// Returns the composer's currently resolved `(instance_id, model_slug, options)` selection.
    #[must_use]
    pub(crate) fn current_model_selection(
        &self,
        cx: &gpui_kit::App,
    ) -> Option<(
        String,
        String,
        Option<serde_json::Map<String, serde_json::Value>>,
    )> {
        self.composer.read(cx).current_model_selection()
    }

    /// Moves keyboard focus into the composer input.
    #[cfg(feature = "automation")]
    pub(crate) fn spike_input_focused(&self, window: &Window, cx: &gpui_kit::App) -> bool {
        self.composer.read(cx).spike_input_focused(window, cx)
    }

    pub(crate) fn focus_composer(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.composer.update(cx, |c, cx| c.focus_input(window, cx));
    }

    /// The composer's live draft, to compare with an approval send's [`HeldDraft`].
    pub(crate) fn held_draft(&self, cx: &App) -> HeldDraft {
        self.composer.read(cx).held_draft(cx)
    }

    /// Ends an approval send; with `clear`, empties the composer if its draft is unchanged.
    pub(crate) fn settle_held_draft(
        &mut self,
        clear: Option<&HeldDraft>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        self.composer
            .update(cx, |c, cx| c.settle_held_draft(clear, window, cx))
    }

    /// Restores or sets the composer textarea text (for example if a launch fails).
    pub(crate) fn set_draft_text(
        &mut self,
        text: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer
            .update(cx, |c, cx| c.set_draft_text(text, window, cx));
    }

    /// Adds a file mention at the end of the composer's draft ("Add to chat").
    pub(crate) fn insert_mention(
        &mut self,
        mention: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer
            .update(cx, |c, cx| c.insert_mention(mention, window, cx));
    }

    /// "Use template" on an artifact template card: puts the template's prompt in the composer
    /// draft and focuses it, without sending.
    fn use_artifact_template(
        &mut self,
        template: &artifact_template::ArtifactTemplate,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer
            .update(cx, |c, cx| c.use_artifact_template(template, window, cx));
    }

    /// Toggles keeping the `BranchToolbar` context strip visible below the composer on active threads.
    pub(crate) fn set_persist_context_strip(&mut self, persist: bool, cx: &mut Context<'_, Self>) {
        self.composer
            .update(cx, |c, cx| c.set_persist_context_strip(persist, cx));
    }

    /// Updates empty-state context flags (whether projects exist and whether a live server is
    /// connected).
    pub(crate) fn set_shell_availability(
        &mut self,
        has_projects: bool,
        connected: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if self.has_projects != has_projects || self.connected != connected {
            self.has_projects = has_projects;
            self.connected = connected;
            cx.notify();
        }
    }

    /// Enters or updates draft new-thread mode (when `Some`), or leaves draft mode (`None`).
    pub(crate) fn set_draft(&mut self, draft: Option<DraftViewInfo>, cx: &mut Context<'_, Self>) {
        let is_draft = draft.is_some();
        let launching = draft.as_ref().is_some_and(|d| d.launching);
        if self.draft != draft {
            self.draft = draft;
            cx.notify();
        }
        self.composer
            .update(cx, |c, cx| c.set_draft_mode(is_draft, launching, cx));
    }

    pub(crate) fn clear_offline_prompt_notice(&mut self, cx: &mut Context<'_, Self>) {
        if self.error_banner.as_deref() == Some(OFFLINE_PROMPT_NOTICE) {
            self.set_error(None, cx);
        }
    }

    /// Shows `rows` as the messages on their way to the server.
    pub(crate) fn set_pending_sends(
        &mut self,
        rows: Vec<PendingSendRow>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.pending_sends != rows {
            self.pending_sends = rows;
            cx.notify();
        }
    }

    /// Puts a message whose send failed back in `thread_id`'s draft, with its attachments.
    pub(crate) fn return_unsent(
        &mut self,
        thread_id: &str,
        text: String,
        attachments: Vec<conn_contract::ChatAttachment>,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        let key = composer_state::thread_draft_key(thread_id);
        self.composer.update(cx, |composer, cx| {
            composer.return_unsent(&key, text, attachments, window, cx);
        });
    }

    /// Displays (or clears) a dismissible error banner directly above the composer.
    pub(crate) fn set_error(&mut self, error: Option<String>, cx: &mut Context<'_, Self>) {
        if self.error_banner != error {
            self.error_banner = error;
            cx.notify();
        }
    }

    /// Shows the conversation only, without the composer lane.
    pub(crate) fn set_read_only(&mut self, read_only: bool, cx: &mut Context<'_, Self>) {
        if self.read_only != read_only {
            self.read_only = read_only;
            cx.notify();
        }
    }

    /// Displays (or clears) a neutral progress line directly above the composer, such as
    /// "Connecting to …", on the thread open now only. An error banner takes its place while one
    /// shows.
    pub(crate) fn set_notice(&mut self, notice: Option<String>, cx: &mut Context<'_, Self>) {
        let notice = notice.map(|text| (self.thread_id.clone(), text));
        if self.notice_banner != notice {
            self.notice_banner = notice;
            cx.notify();
        }
    }

    /// The notice to show now: none on another thread or a draft than the one it was set on.
    fn visible_notice(&self) -> Option<&str> {
        self.notice_banner
            .as_ref()
            .filter(|(thread, _)| *thread == self.thread_id)
            .map(|(_, text)| text.as_str())
    }

    /// Replaces the active theme tokens and triggers a repaint.
    pub(crate) fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        if self.tokens == tokens {
            return;
        }
        self.composer
            .update(cx, |c, cx| c.set_tokens(tokens.clone(), cx));
        let appearance_changed = self.tokens.appearance != tokens.appearance;
        self.tokens = tokens;
        if appearance_changed {
            // Some blocks paint closer to their edges in one theme (see `timeline_spacing`).
            self.list_state.remeasure_items(0..self.cache.items().len());
        }
        cx.notify();
    }

    fn remeasure_for_id(&self, target_id: &str) {
        if let Some(idx) = self.cache.find_item_index_for_id(target_id) {
            self.list_state.remeasure_items(idx..idx + 1);
        }
    }

    pub(super) fn mark_code_copied(&mut self, key: String, cx: &mut Context<'_, Self>) {
        let copied_key = key.clone();
        let reset = cx.spawn(async move |view, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(1200))
                .await;
            let _ = view.update(cx, |view, cx| {
                view.copied_code_blocks.remove(&copied_key);
                cx.notify();
            });
        });
        // Replacing a GPUI task cancels its timer, including when the same block is copied twice.
        self.copied_code_blocks.insert(key, reset);
        cx.notify();
    }

    pub(super) fn toggle_code_wrap(&mut self, key: String, cx: &mut Context<'_, Self>) {
        if !self.wrapped_code_keys.remove(&key) {
            self.wrapped_code_keys.insert(key.clone());
        }
        self.remeasure_for_id(&key);
        cx.notify();
    }

    /// Expands or collapses a subagent card's summary (`chat.subagent.<id>.toggle`) and remeasures
    /// the card's row, since its height changes.
    pub(super) fn toggle_subagent_summary(&mut self, entry_id: &str, cx: &mut Context<'_, Self>) {
        let key = cards::subagent_summary_key(entry_id);
        if !self.expanded_ids.remove(&key) {
            self.expanded_ids.insert(key);
        }
        self.remeasure_for_id(entry_id);
        cx.notify();
    }

    fn toggle_expanded(&mut self, id: &str, cx: &mut Context<'_, Self>) {
        if !self.expanded_ids.remove(id) {
            self.expanded_ids.insert(id.to_owned());
        }
        self.remeasure_for_id(id);
        cx.notify();
    }

    fn begin_edit_queued(
        &mut self,
        entry_id: String,
        run_id: String,
        text: String,
        attachments: Vec<ChatAttachment>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.editing_queued_run_id = Some(run_id.clone());
        self.composer.update(cx, |c, cx| {
            c.begin_edit_queued(run_id, text, attachments, window, cx);
        });
        self.remeasure_for_id(&entry_id);
        cx.notify();
    }

    fn cancel_edit_queued(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.editing_queued_run_id = None;
        self.composer.update(cx, |c, cx| {
            c.cancel_edit_queued(window, cx);
        });
        cx.notify();
    }

    /// Drives vertical auto-scroll on the virtualized timeline `ListState` while the user drags a
    /// text selection into the top/bottom edge of the visible timeline (above the floating
    /// composer).
    pub(super) fn update_selection_autoscroll(
        &mut self,
        event: &gpui_kit::MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if !self.selection_drag_active || event.pressed_button != Some(gpui_kit::MouseButton::Left)
        {
            self.stop_selection_autoscroll();
            return;
        }
        let Some(bounds) = self.timeline_bounds.get() else {
            self.stop_selection_autoscroll();
            return;
        };
        let top = f32::from(bounds.top());
        let composer_h = if self.read_only {
            0.0
        } else {
            self.composer_height.get()
        };
        let bottom = (f32::from(bounds.bottom()) - composer_h).max(top + 2.0);
        let y = f32::from(event.position.y);
        const EDGE_PX: f32 = 40.0;
        const MIN_SPEED_PX: f32 = 4.0;
        const MAX_SPEED_PX: f32 = 24.0;

        let delta = if y < top + EDGE_PX {
            let depth = ((top + EDGE_PX - y) / EDGE_PX).clamp(0.0, 2.0);
            Some(-(MIN_SPEED_PX + (MAX_SPEED_PX - MIN_SPEED_PX) * (depth * 0.5)))
        } else if y > bottom - EDGE_PX {
            let depth = ((y - (bottom - EDGE_PX)) / EDGE_PX).clamp(0.0, 2.0);
            Some(MIN_SPEED_PX + (MAX_SPEED_PX - MIN_SPEED_PX) * (depth * 0.5))
        } else {
            None
        };

        let Some(delta) = delta else {
            self.selection_autoscroll_delta = None;
            self.selection_autoscroll_pos = None;
            self.selection_autoscroll_task = None;
            return;
        };

        let clamped_x = f32::from(event.position.x).clamp(
            f32::from(bounds.left()) + 1.0,
            f32::from(bounds.right()) - 1.0,
        );
        let clamped_y = y.clamp(top + 1.0, bottom - 1.0);
        self.selection_autoscroll_delta = Some(delta);
        self.selection_autoscroll_pos = Some(gpui_kit::point(px(clamped_x), px(clamped_y)));

        if self.selection_autoscroll_task.is_some() {
            return;
        }

        let window_handle = window.window_handle();
        let task = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(std::time::Duration::from_millis(16))
                    .await;
                let next = this.update(cx, |view, cx| {
                    if !view.selection_drag_active {
                        view.selection_autoscroll_delta = None;
                        view.selection_autoscroll_pos = None;
                        view.selection_autoscroll_task = None;
                        return None;
                    }
                    let delta = view.selection_autoscroll_delta?;
                    let pos = view.selection_autoscroll_pos?;
                    view.list_state.scroll_by(px(delta));
                    cx.notify();
                    Some(pos)
                });
                let Ok(Some(pos)) = next else {
                    break;
                };
                let _ = window_handle.update(cx, |_, window, cx| {
                    let input = gpui_kit::InputEvent::to_platform_input(gpui_kit::MouseMoveEvent {
                        position: pos,
                        pressed_button: Some(gpui_kit::MouseButton::Left),
                        modifiers: gpui_kit::Modifiers::default(),
                    });
                    let _ = window.dispatch_event(input, cx);
                });
            }
        });
        self.selection_autoscroll_task = Some(task);
    }

    pub(super) fn stop_selection_autoscroll(&mut self) {
        self.selection_drag_active = false;
        self.selection_autoscroll_delta = None;
        self.selection_autoscroll_pos = None;
        self.selection_autoscroll_task = None;
    }
}
