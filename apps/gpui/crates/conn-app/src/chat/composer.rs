//! Conn-styled bottom composer card, floating model picker, and `/` + `@` completion menus.
//!
//! Visual parity with real Conn (`ChatComposer.tsx`, `ComposerSurface.tsx`,
//! `ComposerControlsBar.tsx`, `ComposerPrimaryActions.tsx`, `ComposerSpeechButton.tsx`,
//! `ProviderModelPicker.tsx`, `ComposerCommandMenu.tsx`):
//! - Card: `16px` radius (`rounded-2xl`), `tokens.card` (light) / `tokens.shell_field` (dark)
//!   fill, `1px` `tokens.shell_inner_border` hairline border.
//! - Body: `px-4 pt-4 pb-2` (`16px` / `16px` / `8px`), `14px` text, `2` min lines, `8` max lines.
//! - Footer: `px-2 pb-2` (`8px` / `8px`), right-aligned controls (`gap-2` = `8px`):
//!   provider icon + model name (`28px` height), microphone button (`28px`, button only),
//!   and `32px` round send button (or destructive stop button while working).

mod actions;
mod branch_picker;
mod catalog;
mod context_meter;
mod dictation;
mod drafts;
mod footer;
mod menus;
mod model_picker;
#[cfg(test)]
mod model_picker_layout_tests;
mod picker_settings;
mod popovers;
mod render;
mod stash;
mod submit;
#[cfg(test)]
mod test_hooks;
mod tokens;
mod uploads;

pub(crate) use self::actions::{FollowUpBehavior, SendDispatch};
pub(crate) use self::branch_picker::{BranchAction, BranchContext};
pub(crate) use self::context_meter::ContextWindowSnapshot;

use std::collections::HashMap;
use std::fmt;
use std::rc::Rc;
use std::sync::Arc;

use conn_client::Connection;
use conn_client::uploads::{LocalFile, Uploads};
use conn_contract::ChatAttachment;
use conn_state::providers::ServerConfigState;
use conn_theme::{Appearance, Tokens};
use gpui_kit::component::input::{
    InputContent, InputEditsEvent, InputEvent, InputState, TextareaState,
};
use gpui_kit::{AppContext as _, Context, Entity, EventEmitter, Subscription, Window, px};

use self::menus::{ComposerTrigger, FileMentionEntry};
use self::stash::PromptStash;
use super::color::hsla;
use super::composer_state::{
    ComposerDraft, ComposerDraftStore, ComposerPendingRequest, HeldDraft, PromptHistoryEntry,
    PromptHistoryPosition, TypingGuardInput,
};

pub(super) const COMPOSER_PLACEHOLDER: &str = super::composer_state::DEFAULT_COMPOSER_PLACEHOLDER;
pub(super) const COMPOSER_MIN_LINES: usize = 2;
pub(super) const COMPOSER_MAX_LINES: usize = 8;

/// Composer card corner radius matching Conn's `rounded-2xl` (`16px`).
const COMPOSER_RADIUS_PX: f32 = 16.0;
/// Side of a staged image's chip in the attachment strip, in logical px.
const STAGED_CHIP_PX: f32 = 64.0;
/// Composer card shadow: a large blur, a low alpha and a small upward offset. GPUI's blur radius
/// is the gaussian's sigma, so it matches CSS `box-shadow: 0 -4px 64px` (CSS blur is 2 sigma).
/// The vendored shadow shader dithers its output, so the falloff has no 8-bit bands.
const COMPOSER_SHADOW_BLUR_PX: f32 = 32.0;
const COMPOSER_SHADOW_OFFSET_Y_PX: f32 = -4.0;
const COMPOSER_SHADOW_ALPHA_DARK: f32 = 0.22;
const COMPOSER_SHADOW_ALPHA_LIGHT: f32 = 0.08;
/// Bottom gap below the composer card when the context strip is hidden: the card's bottom
/// lines up with the bottom of the sidebar's last line (Conn's `sm:h-[1.25rem]` was 4px lower).
const COMPOSER_BOTTOM_SPACER_PX: f32 =
    crate::sidebar::thread_list::SIDEBAR_LAST_LINE_BOTTOM_INSET_PX;
/// Symmetric vertical margin around the `22px` bottom context strip (`9px` top + `9px` bottom)
/// so the strip sits visually balanced between the composer card and the bottom of the chat card.
const CONTEXT_STRIP_VERTICAL_MARGIN_PX: f32 = 9.0;
/// Maximum width of the model name label in the trigger (`max-w-56` = `224px`).
const MODEL_LABEL_MAX_WIDTH_PX: f32 = 224.0;
/// Maximum file mention results requested from `projects.searchEntries`.
const FILE_SEARCH_LIMIT: i64 = 25;

/// Superheroicons 16/solid path for the microphone button (`Mic` -> `microphone`).
const ICON_MICROPHONE: &str = "superhero/microphone.svg";
/// Superheroicons 16/solid path for the attach-files button (`Paperclip` -> `attach`).
const ICON_ATTACH: &str = "superhero/attach.svg";
/// `PLAN_IMPLEMENTATION_PROMPT_PREFIX` in `proposedPlan.ts`.
const PLAN_IMPLEMENTATION_PROMPT_PREFIX: &str = "PLEASE IMPLEMENT THIS PLAN:\n";
/// `modelPicker.toggle` shortcut label.
const MODEL_PICKER_SHORTCUT_LABEL: &str = "⌘⇧M";

/// State of one staged file/image attachment in the composer strip.
#[derive(Clone, Debug)]
struct PendingAttachment {
    local_id: u64,
    name: String,
    size_bytes: usize,
    status: AttachmentUploadStatus,
    /// What to upload again on retry or after a reconnect; restored drafts have none.
    source: Option<LocalFile>,
    /// The server (environment key) this file uploads to: the one its draft's thread lives
    /// on. Its upload id is valid only there, so it never uploads anywhere else.
    server: Option<String>,
}

/// One server's upload queue and the task that applies its progress to the composer.
struct UploadQueue {
    server: Option<String>,
    connection: Connection,
    uploads: Uploads,
    _events: gpui_kit::Task<()>,
}

#[derive(Clone, Debug)]
enum AttachmentUploadStatus {
    /// The share sent, 0 to 1 (`UploadStatus::Uploading`).
    Uploading(f32),
    Ready(ChatAttachment),
    Error(String),
}

/// Active Operator voice dictation session state in the composer.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum DictationState {
    #[default]
    Idle,
    Starting {
        session_id: String,
    },
    Recording {
        session_id: String,
    },
    Transcribing {
        session_id: String,
    },
}

impl DictationState {
    fn session_id(&self) -> Option<&str> {
        match self {
            Self::Idle => None,
            Self::Starting { session_id }
            | Self::Recording { session_id }
            | Self::Transcribing { session_id } => Some(session_id.as_str()),
        }
    }
}

/// Active queued-message edit session in the composer (`useQueuedRunEdit.ts`).
#[derive(Clone, Debug, PartialEq)]
struct EditingQueuedRun {
    run_id: String,
    /// Draft text captured before entering edit mode, restored on cancel or save.
    saved_draft: String,
    /// Attachments already uploaded on the queued message (removable locally until saved).
    existing_attachments: Vec<ChatAttachment>,
}

/// Events emitted by [`Composer`] to its host view (`ChatView` -> `ConnApp`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ComposerEvent {
    Send {
        text: String,
        attachments: Vec<ChatAttachment>,
        /// Steer or queue while a turn runs (`resolveComposerDispatchMode`).
        dispatch: SendDispatch,
        /// Set when the send answers pending approvals: the draft stays in the composer until
        /// the host settles it with [`Composer::settle_held_draft`].
        held_draft: Option<HeldDraft>,
        /// The bytes that went up for each image attachment, by attachment id.
        uploaded: Vec<(String, Arc<[u8]>)>,
    },
    /// Answer the active pending question with `text`; blank uses its selected option.
    AnswerQuestion {
        text: String,
    },
    /// An editor event for the typing guard (`useComposerTypingGuard`).
    TypingGuard(TypingGuardInput),
    /// `Resume thread`: continue an interrupted thread (`useComposerResume`).
    Resume,
    /// `Implement in a new thread` from the plan follow-up split button.
    ImplementPlanInNewThread {
        text: String,
    },
    /// Save an edit to an existing server-backed queued message (`queued-run.edit`).
    EditQueuedMessage {
        run_id: String,
        text: String,
        attachments: Option<Vec<ChatAttachment>>,
    },
    /// Cancelled editing a queued message (Escape or Cancel button).
    CancelEditQueuedMessage,
    Stop,
    ModelSelected {
        instance_id: String,
        model: String,
        options: Option<serde_json::Map<String, serde_json::Value>>,
    },
    RuntimeModeSelected(String),
    InteractionModeSelected(String),
    /// Workspace or branch change from the context strip.
    Branch(BranchAction),
    SlashCommand(String),
    /// `Open provider setup` for an instance (the picker's notice, Conn's `onOpenProviderSetup`).
    OpenProviderSetup(String),
    /// User clicked an inline thread-link chip inside the composer.
    OpenThreadLink(super::thread_links::ThreadLink),
    /// User clicked an inline file-link chip inside the composer.
    OpenFile(conn_contract::source::SourceLocation),
}

/// What the pending question's panel reads from the composer.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct QuestionComposerStatus {
    /// The draft text, which becomes the answer on send.
    pub(crate) typed: String,
    /// Dictation is recording, so Send finishes it.
    pub(crate) voice_active: bool,
    /// A file is still uploading.
    pub(crate) uploading: bool,
    /// Sending is blocked outside the answer: offline, uploading or transcribing.
    pub(crate) blocked: bool,
}

/// Stateful GPUI entity for the Conn composer, model picker, `/` command menu, and `@` mentions.
pub(crate) struct Composer {
    tokens: Tokens,
    connection: Option<Connection>,
    workspace_root: Option<String>,
    thread_branch: Option<String>,
    worktree_active: bool,
    is_draft: bool,
    /// Mirrors Conn's `settings.persistComposerContextStrip` (`BranchToolbar.logic.ts:72`).
    persist_context_strip: bool,
    submitting: bool,
    runtime_mode: String,
    /// The user's default permission mode; the footer chip hides while the thread matches it.
    default_runtime_mode: String,
    interaction_mode: String,
    working: bool,
    follow_up: FollowUpBehavior,
    /// True while `⌘`/`Ctrl` is held (morphs the send button between steer and queue).
    alternate_modifier: bool,
    /// Latest proposed plan markdown while the plan follow-up prompt shows.
    plan_follow_up: Option<String>,
    can_resume: bool,
    /// The pending approval or question a send answers instead of starting a turn.
    pending_request: ComposerPendingRequest,
    /// An approval send is declining; the draft stays put and another send waits
    /// (`sendInFlightRef`).
    answering_approval: bool,
    send_disabled_reason: Option<String>,
    environment_unavailable: bool,
    preparing_worktree: bool,
    context_window: Option<ContextWindowSnapshot>,
    context_meter_open: bool,
    /// Hover and pin state of the meter popover, and its pending open or close timer.
    meter: context_meter::MeterHover,
    meter_timer: Option<gpui_kit::Task<()>>,
    footer_permissions_open: bool,
    strip_permissions_open: bool,
    permission_preview: Option<&'static str>,
    implement_menu_open: bool,
    /// Popovers open at the last render, to tell which opened since (`popovers.rs`).
    seen_popovers: Vec<popovers::Popover>,
    stash: PromptStash,
    branch: branch_picker::BranchUi,
    textarea: Entity<TextareaState>,
    model_search_input: Entity<InputState>,
    /// The live `subscribeServerConfig` projection, shared with the app.
    config: Arc<ServerConfigState>,
    /// The catalog as the thread's project sees it: that project's instance overrides applied.
    catalog: conn_state::providers::ModelCatalog,
    /// The project whose provider overrides apply (`providerInstanceEntriesFor(projectId)`).
    project_id: Option<String>,
    /// A `modelCatalogOnly` refresh is in flight (Conn single-flights it).
    catalog_refresh_in_flight: bool,
    selected_instance_id: Option<String>,
    selected_driver: Option<String>,
    selected_model: String,
    selected_options: Option<serde_json::Map<String, serde_json::Value>>,
    model_picker_open: bool,
    /// Menu, cursor and focus of the picker's settings column.
    picker_settings: picker_settings::SettingsState,
    /// The pointer is on the trigger, so an outside press must not close the picker first.
    model_trigger_hovered: bool,
    picker_provider_filter: Option<String>,
    picker_highlighted_index: usize,
    /// Composer width and distance from the top of the window to its picker anchor.
    picker_room_px: std::rc::Rc<std::cell::Cell<Option<(f32, f32)>>>,
    active_trigger: Option<ComposerTrigger>,
    dismissed_trigger_text: Option<String>,
    menu_highlighted_index: usize,
    file_mentions: Vec<FileMentionEntry>,
    file_mentions_loading: bool,
    file_search_generation: u64,
    attachments: Vec<PendingAttachment>,
    /// Unsent prompt + attachments parked per thread / draft (`composerDraftStore`).
    drafts: ComposerDraftStore<PendingAttachment>,
    /// The thread's recallable sent prompts, oldest first (↑/↓ history).
    prompt_history: Vec<PromptHistoryEntry>,
    /// Browsing position, tied to the draft key it was recalled in.
    history_position: Option<(String, PromptHistoryPosition)>,
    /// Placeholder last pushed into the textarea.
    applied_placeholder: &'static str,
    next_attachment_id: u64,
    /// Thumbnails of staged images, by `PendingAttachment::local_id`, decoded at chip size off
    /// the UI thread. Each is freed (pixels and window texture) once no draft holds its chip.
    attachment_previews: HashMap<u64, super::attachment_thumb::SentImage>,
    /// The bytes each finished image upload sent, by the attachment id the server gave it. A
    /// send hands them to the chat, so the sent picture never downloads again. They go once no
    /// draft holds the attachment.
    uploaded_images: HashMap<String, Arc<[u8]>>,
    /// Uploads start on attach (`attachmentUploads.ts`); one queue per server. A queue stays
    /// while the chat shows another server, so a parked draft's uploads finish on their own.
    upload_queues: Vec<UploadQueue>,
    /// The server `connection` belongs to (its environment key); new attachments upload there.
    server: Option<String>,
    editing_queued: Option<EditingQueuedRun>,
    dictation: DictationState,
    dictation_error: Option<String>,
    next_dictation_seq: u64,
    /// Send was pressed while dictating: submit once the transcript lands.
    submit_after_dictation: bool,
    /// Shared thread directory so inline thread-link tokens inside the composer resolve titles.
    thread_directory: Option<Rc<super::thread_links::ThreadDirectory>>,
    /// Re-entrancy guard while converting raw pasted/restored links into atomic inline tokens.
    syncing_tokens: bool,
    /// The byte range the textarea's latest edit touched, from its `InputEditsEvent`. The
    /// `Change` that follows converts only links that touch it.
    token_edit: Option<std::ops::Range<usize>>,
    /// The text when links were last turned into chips. A conversion keeps the text, so a
    /// `Change` with this exact text is the conversion (or its undo), not typing.
    token_change_text: Option<String>,
    /// Set from an Undo/Redo until its `Change` was handled: replayed history never re-chips.
    replaying_history: bool,
    /// The user edited since the last `set_value`, so the textarea may hold undo history that a
    /// history-free (`set_value`) chip conversion would clear.
    edited_since_reset: bool,
    /// The thread directory or workspace root changed: the next render may chip links once.
    token_context_dirty: bool,
    _subscriptions: Vec<Subscription>,
}

impl fmt::Debug for Composer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Composer")
            .field("working", &self.working)
            .field("selected_instance_id", &self.selected_instance_id)
            .field("selected_model", &self.selected_model)
            .field("model_picker_open", &self.model_picker_open)
            .field("active_trigger", &self.active_trigger)
            .field("providers", &self.catalog.providers.len())
            .finish_non_exhaustive()
    }
}

impl EventEmitter<ComposerEvent> for Composer {}

impl Composer {
    /// Creates a new [`Composer`] entity styled with `tokens`.
    ///
    /// The provider/model catalog arrives from the app's `subscribeServerConfig` stream.
    pub(crate) fn new(
        tokens: Tokens,
        connection: Option<Connection>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let textarea = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder(COMPOSER_PLACEHOLDER)
                .auto_grow(COMPOSER_MIN_LINES, COMPOSER_MAX_LINES)
                .submit_on_enter(true)
        });
        let model_search_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Search models..."));

        let textarea_sub = cx.subscribe_in(
            &textarea,
            window,
            |this, _, event: &InputEvent, window, cx| match event {
                InputEvent::PressEnter {
                    shift: false,
                    secondary,
                } => {
                    if this.stash.menu_open {
                        this.restore_highlighted_stash_entry(window, cx);
                    } else if this.active_trigger.is_some() {
                        this.confirm_active_menu(window, cx);
                    } else {
                        // `⌘Enter` (`composer.sendAlternate`) flips steer and queue.
                        this.submit_with_dispatch(Some(*secondary), window, cx);
                    }
                }
                InputEvent::Change => this.on_textarea_changed(window, cx),
                InputEvent::Focus => cx.emit(ComposerEvent::TypingGuard(TypingGuardInput::Focus)),
                InputEvent::Blur => cx.emit(ComposerEvent::TypingGuard(TypingGuardInput::Blur)),
                InputEvent::PressEnter { .. } => {}
            },
        );

        let edits_sub = cx.subscribe(&textarea, |this, _, event: &InputEditsEvent, _| {
            this.token_edit = tokens::edited_range(
                event
                    .edits()
                    .iter()
                    .map(|(edit, _)| (edit.start_byte, edit.old_end_byte, edit.new_end_byte)),
            );
        });

        let search_sub =
            cx.subscribe(
                &model_search_input,
                |this, _, event: &InputEvent, cx| match event {
                    InputEvent::Change => {
                        this.picker_highlighted_index = 0;
                        cx.notify();
                    }
                    InputEvent::PressEnter { .. } => {
                        this.confirm_highlighted_model(cx);
                    }
                    _ => {}
                },
            );

        let branch = branch_picker::BranchUi::new(window, cx);
        Self {
            tokens,
            connection,
            workspace_root: None,
            thread_branch: None,
            worktree_active: false,
            is_draft: false,
            persist_context_strip: false,
            submitting: false,
            runtime_mode: "full-access".to_owned(),
            default_runtime_mode: "full-access".to_owned(),
            interaction_mode: "default".to_owned(),
            working: false,
            follow_up: FollowUpBehavior::default(),
            alternate_modifier: false,
            plan_follow_up: None,
            can_resume: false,
            pending_request: ComposerPendingRequest::default(),
            answering_approval: false,
            send_disabled_reason: None,
            environment_unavailable: false,
            preparing_worktree: false,
            context_window: None,
            context_meter_open: false,
            meter: context_meter::MeterHover::default(),
            meter_timer: None,
            footer_permissions_open: false,
            strip_permissions_open: false,
            permission_preview: None,
            implement_menu_open: false,
            seen_popovers: Vec::new(),
            stash: PromptStash::default(),
            branch,
            textarea,
            model_search_input,
            config: Arc::new(ServerConfigState::new()),
            catalog: conn_state::providers::ModelCatalog::default(),
            project_id: None,
            catalog_refresh_in_flight: false,
            selected_instance_id: None,
            selected_driver: None,
            selected_model: "Default model".to_owned(),
            selected_options: None,
            model_picker_open: false,
            picker_settings: picker_settings::SettingsState::new(cx),
            model_trigger_hovered: false,
            picker_provider_filter: None,
            picker_highlighted_index: 0,
            picker_room_px: std::rc::Rc::default(),
            active_trigger: None,
            dismissed_trigger_text: None,
            menu_highlighted_index: 0,
            file_mentions: Vec::new(),
            file_mentions_loading: false,
            file_search_generation: 0,
            attachments: Vec::new(),
            drafts: ComposerDraftStore::default(),
            prompt_history: Vec::new(),
            history_position: None,
            applied_placeholder: COMPOSER_PLACEHOLDER,
            next_attachment_id: 1,
            attachment_previews: HashMap::new(),
            uploaded_images: HashMap::new(),
            upload_queues: Vec::new(),
            server: None,
            editing_queued: None,
            dictation: DictationState::Idle,
            dictation_error: None,
            next_dictation_seq: 1,
            submit_after_dictation: false,
            thread_directory: None,
            syncing_tokens: false,
            token_edit: None,
            token_change_text: None,
            replaying_history: false,
            edited_since_reset: false,
            token_context_dirty: false,
            _subscriptions: vec![textarea_sub, edits_sub, search_sub],
        }
    }

    /// Updates the thread directory used to resolve titles for inline `conn://thread/...` tokens.
    pub(crate) fn set_thread_directory(
        &mut self,
        directory: Option<Rc<super::thread_links::ThreadDirectory>>,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_directory = directory;
        self.token_context_dirty = true;
        cx.notify();
    }

    /// Handles a textarea `Change`: typing, paste, IME commit, Undo/Redo, or a chip conversion.
    fn on_textarea_changed(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        let edit = self.token_edit.take();
        let text = self.textarea.read(cx).value().to_string();
        if self.token_change_text.as_deref() == Some(text.as_str()) {
            // Only tokens changed (a chip conversion or its undo). That is not typing, and the
            // draft text is the same.
            return;
        }
        self.token_change_text = None;
        self.edited_since_reset = true;
        // Typing a question's answer is not prompt typing (`onPromptChange`).
        if self.pending_request.question.is_none() {
            cx.emit(ComposerEvent::TypingGuard(TypingGuardInput::Typed));
        }
        self.on_draft_changed(cx);
        // Undo/Redo replays history as it was recorded. Re-chipping here would push a new undo
        // step and trap the user at the link.
        if !self.replaying_history
            && let Some(edit) = edit
        {
            self.chip_links_near(edit, window, cx);
        }
    }

    /// Called from the capture phase of Undo/Redo, before the textarea replays its history.
    pub(super) fn begin_history_replay(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.replaying_history = true;
        // The replay's `Change` is queued behind this first deferral, so the second one clears
        // the flag only after that `Change` was handled (also when there was nothing to undo).
        cx.defer_in(window, |_, window, cx| {
            cx.defer_in(window, |composer, _, _| composer.replaying_history = false);
        });
    }

    /// Links in the textarea that are not yet inline tokens.
    fn untokenized_links(&self, cx: &gpui_kit::App) -> Vec<tokens::DetectedToken> {
        let input = self.textarea.read(cx);
        let active_trigger = self
            .active_trigger
            .as_ref()
            .map(|t| t.start_byte..t.end_byte);
        let detected = tokens::detect_inline_tokens(
            input.value().as_ref(),
            self.workspace_root.as_deref(),
            self.thread_directory.as_deref(),
            active_trigger,
        );
        let existing = input.tokens();
        detected
            .into_iter()
            .filter(|cand| {
                !existing
                    .iter()
                    .any(|span| span.range() == cand.range && span.token().id() == cand.token.id())
            })
            .collect()
    }

    /// Whether the textarea currently holds any thread or file link that has not yet been
    /// converted into an atomic inline token.
    pub(super) fn has_untokenized_links(&self, cx: &gpui_kit::App) -> bool {
        !self.untokenized_links(cx).is_empty()
    }

    /// Render-time catch-up after the thread directory or workspace root changed. It runs once
    /// per change, and only while the textarea has no undo history to lose.
    pub(super) fn take_token_context_change(&mut self, cx: &gpui_kit::App) -> bool {
        std::mem::take(&mut self.token_context_dirty)
            && !self.edited_since_reset
            && !self.syncing_tokens
            && self.has_untokenized_links(cx)
    }

    /// Converts the links a user edit touched into chips. This is its own undo step: undoing it
    /// leaves the plain link, which stays plain until the user edits next to it again.
    fn chip_links_near(
        &mut self,
        edit: std::ops::Range<usize>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.syncing_tokens {
            return;
        }
        let pending: Vec<_> = self
            .untokenized_links(cx)
            .into_iter()
            .filter(|cand| cand.range.start <= edit.end && edit.start <= cand.range.end)
            .collect();
        if pending.is_empty() {
            return;
        }
        self.syncing_tokens = true;
        self.token_change_text = Some(self.textarea.read(cx).value().to_string());
        self.textarea.update(cx, |input, cx| {
            // A conversion never changes the text, so the selection stays valid as it is.
            let selection = input.selected_range();
            for cand in pending {
                let _ = input.replace_range_with_token(cand.range, cand.token, window, cx);
            }
            input.set_selected_range(selection, cx);
        });
        self.syncing_tokens = false;
    }

    /// Converts every raw thread link, `file://` URL, Markdown file/thread link, and completed
    /// `@path` mention into an atomic inline token. Call it right after a programmatic
    /// `set_value` (draft restore, thread switch, dictation, recall): that cleared the undo
    /// history, and this conversion adds no undo step and no `Change` either.
    pub(super) fn sync_inline_tokens(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.edited_since_reset = false;
        self.token_edit = None;
        self.token_change_text = None;
        self.chip_links_without_history(window, cx);
    }

    /// Installs chips for every untokenized link through `set_value`, which records no undo
    /// step. Only valid while the textarea has no undo history (`!edited_since_reset`).
    pub(super) fn chip_links_without_history(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.syncing_tokens || self.edited_since_reset {
            return;
        }
        let pending = self.untokenized_links(cx);
        if pending.is_empty() {
            return;
        }
        self.syncing_tokens = true;
        self.textarea.update(cx, |input, cx| {
            let mut content = InputContent::new(input.value());
            let mut spans: Vec<_> = input
                .tokens()
                .iter()
                .map(|span| (span.range(), span.token().clone()))
                .collect();
            for cand in pending {
                // `replace_range_with_token` widens a candidate over the tokens it overlaps; here
                // the newer reading of the text wins the same way.
                spans.retain(|(range, _)| {
                    !(range.start < cand.range.end && cand.range.start < range.end)
                });
                spans.push((cand.range, cand.token));
            }
            spans.sort_by_key(|(range, _)| range.start);
            for (range, token) in spans {
                // A span the text cannot hold stays plain text; nothing retries it.
                if let Ok(next) = content.clone().with_token(range, token) {
                    content = next;
                }
            }
            let selection = input.selected_range();
            input.set_value(content, window, cx);
            input.set_selected_range(selection, cx);
        });
        self.syncing_tokens = false;
    }

    /// Replaces active theme tokens.
    pub(crate) fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        if self.tokens == tokens {
            return;
        }
        self.tokens = tokens;
        cx.notify();
    }

    /// Updates the server connection and the server (environment key) it belongs to. The
    /// catalog follows the app's config stream.
    pub(crate) fn set_connection(
        &mut self,
        connection: Option<Connection>,
        server: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        let same = self
            .connection
            .as_ref()
            .zip(connection.as_ref())
            .is_some_and(|(a, b)| a.same_connection(b));
        self.connection = connection;
        self.catalog_refresh_in_flight = false;
        let old_server = std::mem::replace(&mut self.server, server);
        if same {
            // The same connection under a new name: what it staged keeps uploading there.
            if old_server != self.server {
                let server = self.server.clone();
                for attachment in self
                    .attachments
                    .iter_mut()
                    .chain(self.drafts.parked_attachments_mut())
                    .filter(|a| a.server == old_server)
                {
                    attachment.server.clone_from(&server);
                }
                for queue in self
                    .upload_queues
                    .iter_mut()
                    .filter(|q| q.server == old_server)
                {
                    queue.server.clone_from(&server);
                }
            }
        } else {
            self.restart_uploads(cx);
        }
        cx.notify();
    }

    /// Sets the workspace root used for `@` file mention searches (`projects.searchEntries`).
    pub(crate) fn set_workspace_root(&mut self, root: Option<String>, cx: &mut Context<'_, Self>) {
        if self.workspace_root == root {
            return;
        }
        self.workspace_root = root;
        self.token_context_dirty = true;
        self.file_mentions.clear();
        cx.notify();
    }

    /// Updates the branch, worktree flag, runtime mode, and interaction mode displayed in the
    /// bottom `BranchToolbar` context strip.
    pub(crate) fn set_thread_context(
        &mut self,
        branch: Option<String>,
        worktree_active: bool,
        runtime_mode: String,
        interaction_mode: String,
        cx: &mut Context<'_, Self>,
    ) {
        if self.thread_branch == branch
            && self.worktree_active == worktree_active
            && self.runtime_mode == runtime_mode
            && self.interaction_mode == interaction_mode
        {
            return;
        }
        self.thread_branch = branch;
        self.worktree_active = worktree_active;
        self.runtime_mode = runtime_mode;
        self.interaction_mode = interaction_mode;
        cx.notify();
    }

    /// Updates whether the active thread is running (switches send button to stop).
    pub(crate) fn set_working(&mut self, working: bool, cx: &mut Context<'_, Self>) {
        if self.working == working {
            return;
        }
        self.working = working;
        cx.notify();
    }

    /// Sets the user's default permission mode (`settings.defaultRuntimeMode`).
    #[expect(
        dead_code,
        reason = "public composer API wired into ChatView in chat/mod.rs by orchestrator"
    )]
    pub(crate) fn set_default_runtime_mode(&mut self, mode: String, cx: &mut Context<'_, Self>) {
        if self.default_runtime_mode != mode {
            self.default_runtime_mode = mode;
            cx.notify();
        }
    }

    /// Sets the follow-up behavior used while a turn runs (`settings.followUpBehavior`).
    pub(crate) fn set_follow_up_behavior(
        &mut self,
        behavior: FollowUpBehavior,
        cx: &mut Context<'_, Self>,
    ) {
        if self.follow_up != behavior {
            self.follow_up = behavior;
            cx.notify();
        }
    }

    /// Shows the plan follow-up actions (`Refine` / `Implement`) for `plan_markdown`.
    pub(crate) fn set_plan_follow_up(
        &mut self,
        plan_markdown: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.plan_follow_up != plan_markdown {
            self.plan_follow_up = plan_markdown;
            self.implement_menu_open = false;
            cx.notify();
        }
    }

    /// Sets whether an empty draft shows `Resume thread`.
    pub(crate) fn set_can_resume(&mut self, can_resume: bool, cx: &mut Context<'_, Self>) {
        if self.can_resume != can_resume {
            self.can_resume = can_resume;
            cx.notify();
        }
    }

    /// Sets the pending approval or question a send answers.
    pub(crate) fn set_pending_request(
        &mut self,
        pending: ComposerPendingRequest,
        cx: &mut Context<'_, Self>,
    ) {
        if self.pending_request != pending {
            self.pending_request = pending;
            cx.notify();
        }
    }

    /// Conn steers over pending approvals, since a send declines them to redirect the agent.
    fn effective_follow_up(&self) -> FollowUpBehavior {
        if self.pending_request.approval.is_some() {
            FollowUpBehavior::Steer
        } else {
            self.follow_up
        }
    }

    /// Sets the send-blocking status shown on the disabled send button.
    #[expect(
        dead_code,
        reason = "public composer API wired into ChatView in chat/mod.rs by orchestrator"
    )]
    pub(crate) fn set_send_status(
        &mut self,
        environment_unavailable: bool,
        preparing_worktree: bool,
        send_disabled_reason: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.environment_unavailable == environment_unavailable
            && self.preparing_worktree == preparing_worktree
            && self.send_disabled_reason == send_disabled_reason
        {
            return;
        }
        self.environment_unavailable = environment_unavailable;
        self.preparing_worktree = preparing_worktree;
        self.send_disabled_reason = send_disabled_reason;
        cx.notify();
    }

    /// Sets the active thread's context window usage (shows the footer meter when present).
    pub(crate) fn set_context_window(
        &mut self,
        usage: Option<ContextWindowSnapshot>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.context_window != usage {
            if usage.is_none() {
                self.context_meter_open = false;
            }
            self.context_window = usage;
            cx.notify();
        }
    }

    /// Sets whether the branch/worktree context strip stays visible on active (non-draft) threads.
    pub(crate) fn set_persist_context_strip(&mut self, persist: bool, cx: &mut Context<'_, Self>) {
        if self.persist_context_strip != persist {
            self.persist_context_strip = persist;
            cx.notify();
        }
    }

    /// Marks whether the composer is currently composing a new-thread draft and whether launch is
    /// in flight.
    pub(crate) fn set_draft_mode(
        &mut self,
        is_draft: bool,
        submitting: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if self.is_draft == is_draft && self.submitting == submitting {
            return;
        }
        if self.is_draft != is_draft {
            self.close_overlays(cx);
        }
        self.is_draft = is_draft;
        self.submitting = submitting;
        cx.notify();
    }

    #[cfg(feature = "automation")]
    pub(super) fn spike_input_focused(&self, window: &Window, cx: &gpui_kit::App) -> bool {
        use gpui_kit::Focusable as _;
        self.textarea.read(cx).focus_handle(cx).is_focused(window)
    }

    /// Moves keyboard focus into the composer textarea.
    pub(crate) fn focus_input(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.textarea.update(cx, |input, cx| {
            input.focus(window, cx);
        });
    }

    /// Restores or replaces the composer textarea text (e.g. if a thread launch fails).
    pub(crate) fn set_draft_text(
        &mut self,
        text: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.textarea.update(cx, |input, cx| {
            input.set_value(text, window, cx);
            input.focus(window, cx);
        });
        self.on_draft_changed(cx);
        self.sync_inline_tokens(window, cx);
    }

    /// Adds a file mention (`[name](path)`) at the end of the draft, with a space around it, and
    /// focuses the composer (`insertTextAtEnd` in web Conn's "Add to chat").
    pub(crate) fn insert_mention(
        &mut self,
        mention: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let current = self.textarea.read(cx).value().to_string();
        let next = crate::panels::file_path::append_mention(&current, mention);
        self.set_draft_text(next, window, cx);
    }

    /// Adds an artifact template's prompt at the end of the draft ("Use template") and focuses
    /// the composer. It never sends. A draft that already ends with the prompt only gains focus.
    pub(crate) fn use_artifact_template(
        &mut self,
        template: &super::artifact_template::ArtifactTemplate,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let current = self.textarea.read(cx).value().to_string();
        let next = super::artifact_template::append_use_prompt(&current, template);
        if next == current {
            self.focus_input(window, cx);
        } else {
            self.set_draft_text(next, window, cx);
        }
    }

    /// Shows the draft for `key` (a thread or the new-thread draft), parking the current one.
    pub(crate) fn sync_draft_key(
        &mut self,
        key: Option<&str>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.drafts.take_discarded() {
            self.attachments.clear();
            self.textarea
                .update(cx, |input, cx| input.set_value("", window, cx));
            self.on_draft_changed(cx);
        }
        if self.drafts.active_key() == key {
            return;
        }
        let mut text = self.textarea.read(cx).value().to_string();
        let mut attachments = std::mem::take(&mut self.attachments);
        if let Some(editing) = self.editing_queued.take() {
            text = editing.saved_draft;
            attachments.clear();
            cx.emit(ComposerEvent::CancelEditQueuedMessage);
        }
        let Some(next) = self.drafts.switch(key, ComposerDraft { text, attachments }) else {
            return;
        };
        self.close_overlays(cx);
        self.attachments = next.attachments;
        self.textarea.update(cx, |input, cx| {
            input.set_value(next.text, window, cx);
        });
        self.on_draft_changed(cx);
        self.sync_inline_tokens(window, cx);
    }

    /// Replaces the thread's recallable sent prompts.
    pub(crate) fn set_prompt_history(&mut self, entries: Vec<PromptHistoryEntry>) {
        self.prompt_history = entries;
    }
}

/// Composer card surface fill and border from `conn_theme::Tokens`.
///
/// Mirrors Conn's `--shell-composer` (`var(--card)` in light, lifted surface in dark)
/// and `--chat-composer-outline` (`8%` black/white hairline via `shell_inner_border`).
pub(crate) fn composer_surface_colors(tokens: &Tokens) -> (gpui_kit::Hsla, gpui_kit::Hsla) {
    let bg = hsla(composer_fill(tokens));
    // Web Conn's glass is 80% over a 12px backdrop blur. GPUI has no per-element backdrop blur
    // (gpui-kit#3598), so the card stays opaque until it lands (Nick, 2026-11-23).
    (bg, hsla(tokens.shell_inner_border))
}

/// The composer card's fill token: `card` in light, `shell_field` in dark. The queue tray
/// derives its own fill from this, so the two stay related when the theme changes.
#[must_use]
pub(crate) fn composer_fill(tokens: &Tokens) -> conn_theme::Rgba {
    match tokens.appearance {
        Appearance::Light => tokens.card,
        Appearance::Dark => tokens.shell_field,
    }
}

/// The composer card's soft ambient shadow.
///
/// It lifts the card off the queue tray that tucks behind it, and off the timeline. The offset
/// is a little upward so the shadow also falls onto the tray. gpui-kit and the theme have no
/// shadow token (`apply_kit_theme` turns the kit's shadows off), so this builds a `BoxShadow`
/// the way the popovers' `dropdown_glass_shadow` does. Dark needs a higher alpha to show.
#[must_use]
pub(crate) fn composer_card_shadow(tokens: &Tokens) -> gpui_kit::BoxShadow {
    let alpha = match tokens.appearance {
        Appearance::Dark => COMPOSER_SHADOW_ALPHA_DARK,
        Appearance::Light => COMPOSER_SHADOW_ALPHA_LIGHT,
    };
    gpui_kit::BoxShadow {
        color: gpui_kit::hsla(0.0, 0.0, 0.0, alpha),
        offset: gpui_kit::point(px(0.0), px(COMPOSER_SHADOW_OFFSET_Y_PX)),
        blur_radius: px(COMPOSER_SHADOW_BLUR_PX),
        spread_radius: px(0.0),
        inset: false,
    }
}

fn chat_attachment_id(att: &ChatAttachment) -> &str {
    match att {
        ChatAttachment::Image(a) => &a.id,
        ChatAttachment::File(a) => &a.id,
        ChatAttachment::Unknown(a) => &a.id,
    }
}

fn chat_attachment_size(att: &ChatAttachment) -> usize {
    let bytes = match att {
        ChatAttachment::Image(a) => a.size_bytes,
        ChatAttachment::File(a) => a.size_bytes,
        ChatAttachment::Unknown(a) => a.size_bytes,
    };
    usize::try_from(bytes).unwrap_or(0)
}

fn chat_attachment_name(att: &ChatAttachment) -> &str {
    match att {
        ChatAttachment::Image(a) => &a.name,
        ChatAttachment::File(a) => &a.name,
        ChatAttachment::Unknown(a) => &a.name,
    }
}

fn step_index(current: usize, delta: isize, len: usize) -> usize {
    if len == 0 {
        return 0;
    }
    let len_isize = isize::try_from(len).unwrap_or(isize::MAX);
    let current_isize = isize::try_from(current).unwrap_or(0);
    let next = (current_isize + delta).rem_euclid(len_isize);
    usize::try_from(next).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_composer_card_has_a_soft_outer_shadow_in_dark_and_light() {
        for id in ["dark-ocean", "t3-code-light"] {
            let theme = conn_theme::theme_by_id(id).expect("a built-in theme");
            let shadow = composer_card_shadow(&Tokens::derive(&theme));
            assert!(!shadow.inset, "{id}: an outer shadow");
            assert!(f32::from(shadow.blur_radius) >= 24.0, "{id}: a large blur");
            assert!(
                shadow.color.a > 0.05 && shadow.color.a <= 0.35,
                "{id}: low but visible alpha, got {}",
                shadow.color.a
            );
            assert!(
                f32::from(shadow.offset.y) <= 0.0 && f32::from(shadow.offset.y) >= -12.0,
                "{id}: a small upward offset, so it falls onto the tray"
            );
        }
        let alpha = |id: &str| {
            let theme = conn_theme::theme_by_id(id).expect("a built-in theme");
            composer_card_shadow(&Tokens::derive(&theme)).color.a
        };
        assert!(alpha("dark-ocean") > alpha("t3-code-light"));
    }

    #[test]
    fn the_composer_shadow_is_subtle_and_matches_the_lab() {
        // Locked to lab-gpui's `.composer` box-shadow: `0 -4px 64px` at 0.22 dark, 0.08 light.
        let shadow = |id: &str| {
            let theme = conn_theme::theme_by_id(id).expect("a built-in theme");
            composer_card_shadow(&Tokens::derive(&theme))
        };
        for (id, alpha) in [("dark-ocean", 0.22), ("t3-code-light", 0.08)] {
            let s = shadow(id);
            assert!(
                (s.color.a - alpha).abs() < 1e-6,
                "{id}: alpha {}",
                s.color.a
            );
            assert!(
                (f32::from(s.blur_radius) - 32.0).abs() < f32::EPSILON,
                "{id}: blur"
            );
            assert!(
                (f32::from(s.offset.y) + 4.0).abs() < f32::EPSILON,
                "{id}: offset"
            );
            assert!(
                f32::from(s.offset.x).abs() < f32::EPSILON,
                "{id}: no x offset"
            );
            assert!(
                f32::from(s.spread_radius).abs() < f32::EPSILON,
                "{id}: no spread"
            );
        }
    }

    #[test]
    fn step_index_wraps_in_both_directions() {
        assert_eq!(step_index(0, 1, 3), 1, "steps forward");
        assert_eq!(step_index(2, 1, 3), 0, "wraps past end");
        assert_eq!(step_index(0, -1, 3), 2, "wraps before start");
        assert_eq!(step_index(0, 1, 0), 0, "empty list stays at 0");
    }
}
