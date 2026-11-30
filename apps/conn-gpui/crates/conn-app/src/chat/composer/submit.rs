//! Prompt submission, queued-message editing, prompt history navigation, pending request
//! answers, mode/permission controls, and prompt stash actions on [`Composer`].

use std::sync::Arc;

use conn_contract::ChatAttachment;
use gpui_kit::{App, Context, Window};

use super::super::composer_state::{
    ComposerSendAction, HeldDraft, TypingGuardInput, composer_send_action, prompt_length_message,
    step_prompt_history,
};
use super::actions::resolve_dispatch_mode;
use super::{
    AttachmentUploadStatus, Composer, ComposerEvent, DictationState, EditingQueuedRun,
    PLAN_IMPLEMENTATION_PROMPT_PREFIX, PendingAttachment, QuestionComposerStatus,
    chat_attachment_id, chat_attachment_name, chat_attachment_size, stash,
};

impl Composer {
    /// ↑/↓ through sent prompts when the prompt is empty or recalled and the caret sits on the
    /// first (↑) or last (↓) line (`navigatePromptHistory`). Returns `true` when it handled the key.
    pub(super) fn step_history(
        &mut self,
        backward: bool,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        if !self.attachments.is_empty() || self.editing_queued.is_some() {
            return false;
        }
        let (text, cursor) = {
            let input = self.textarea.read(cx);
            (input.value().to_string(), input.cursor())
        };
        let on_edge = if backward {
            !text[..cursor.min(text.len())].contains('\n')
        } else {
            !text[cursor.min(text.len())..].contains('\n')
        };
        if !on_edge {
            return false;
        }
        let key = self.drafts.active_key().unwrap_or_default().to_owned();
        let position = self
            .history_position
            .as_ref()
            .filter(|(k, _)| *k == key)
            .map(|(_, p)| p);
        let Some(step) = step_prompt_history(backward, &self.prompt_history, position, &text)
        else {
            return false;
        };
        self.history_position = step.position.map(|p| (key, p));
        // Multi-line `set_value` puts the caret at 0; recall leaves it at the end, as in Conn.
        let last_line = step.prompt.rsplit('\n').next().unwrap_or_default();
        let end = gpui_kit::base::input::Position::new(
            u32::try_from(step.prompt.matches('\n').count()).unwrap_or(u32::MAX),
            u32::try_from(last_line.encode_utf16().count()).unwrap_or(u32::MAX),
        );
        self.textarea.update(cx, |input, cx| {
            input.set_value(step.prompt, window, cx);
            input.set_cursor_position(end, window, cx);
        });
        self.on_draft_changed(cx);
        self.sync_inline_tokens(window, cx);
        true
    }

    /// Loads a server-backed queued message into the composer for editing.
    ///
    /// Preserves any existing unsent thread draft so cancelling restores it.
    pub(crate) fn begin_edit_queued(
        &mut self,
        run_id: String,
        text: String,
        attachments: Vec<ChatAttachment>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let saved_draft = match self.editing_queued.take() {
            Some(prev) => prev.saved_draft,
            None => self.textarea.read(cx).value().to_string(),
        };
        self.editing_queued = Some(EditingQueuedRun {
            run_id,
            saved_draft,
            existing_attachments: attachments,
        });
        self.attachments.clear();
        self.close_overlays(cx);
        self.textarea.update(cx, |input, cx| {
            input.set_value(text, window, cx);
            input.focus(window, cx);
        });
        self.on_draft_changed(cx);
        self.sync_inline_tokens(window, cx);
    }

    /// Exits queued-message edit mode, restoring the saved thread draft.
    pub(crate) fn cancel_edit_queued(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        let Some(editing) = self.editing_queued.take() else {
            return;
        };
        self.attachments.clear();
        self.textarea.update(cx, |input, cx| {
            input.set_value(editing.saved_draft, window, cx);
            input.focus(window, cx);
        });
        self.on_draft_changed(cx);
        self.sync_inline_tokens(window, cx);
        cx.emit(ComposerEvent::CancelEditQueuedMessage);
        cx.notify();
    }

    /// Clears queued edit mode without window focus (e.g. when the queued run left the queue or
    /// the user switched threads). Returns `true` when edit mode was active and cleared.
    pub(crate) fn clear_edit_queued_if_missing(
        &mut self,
        active_queued_run_ids: &[&str],
        cx: &mut Context<'_, Self>,
    ) -> bool {
        let should_clear = self
            .editing_queued
            .as_ref()
            .is_some_and(|e| !active_queued_run_ids.contains(&e.run_id.as_str()));
        if should_clear {
            self.editing_queued = None;
            cx.notify();
        }
        should_clear
    }

    pub(super) fn remove_editing_queued_attachment(
        &mut self,
        attachment_id: &str,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(editing) = &mut self.editing_queued {
            let before = editing.existing_attachments.len();
            editing
                .existing_attachments
                .retain(|att| chat_attachment_id(att) != attachment_id);
            if editing.existing_attachments.len() != before {
                cx.notify();
            }
        }
    }

    /// Submits the current draft with the default dispatch (Enter or the send button).
    pub(crate) fn submit(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.submit_with_dispatch(None, window, cx);
    }

    /// Submits the current non-empty draft (and any uploaded attachments) via [`ComposerEvent::Send`],
    /// or saves an edited queued message via [`ComposerEvent::EditQueuedMessage`].
    ///
    /// `alternate` is the `⌘`/`Ctrl` state of the click or `⌘Enter`; `None` uses the held modifier.
    /// With the plan follow-up prompt showing, an empty draft implements the plan (switching back
    /// to build mode) and text refines it (`resolvePlanFollowUpSubmission`).
    pub(crate) fn submit_with_dispatch(
        &mut self,
        alternate: Option<bool>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.submitting || self.answering_approval {
            return;
        }
        let raw = self.textarea.read(cx).value().to_string();
        if prompt_length_message(&raw).is_some() {
            return;
        }
        let trimmed = raw.trim().to_owned();
        let action = if self.editing_queued.is_some() {
            ComposerSendAction::Message
        } else {
            composer_send_action(&self.pending_request, trimmed.is_empty())
        };
        match action {
            ComposerSendAction::Blocked => return,
            ComposerSendAction::AnswerQuestion => {
                self.textarea
                    .update(cx, |input, cx| input.set_value("", window, cx));
                self.active_trigger = None;
                self.dismissed_trigger_text = None;
                cx.emit(ComposerEvent::AnswerQuestion { text: raw });
                cx.emit(ComposerEvent::TypingGuard(TypingGuardInput::Send));
                cx.notify();
                return;
            }
            ComposerSendAction::Message
            | ComposerSendAction::RedirectApprovals
            | ComposerSendAction::DeclineWithFeedback => {}
        }
        let holds_draft = matches!(
            action,
            ComposerSendAction::RedirectApprovals | ComposerSendAction::DeclineWithFeedback
        );
        let still_uploading = self
            .attachments
            .iter()
            .any(|a| matches!(a.status, AttachmentUploadStatus::Uploading(_)));
        if still_uploading {
            return;
        }
        let ready_attachments: Vec<ChatAttachment> = self
            .attachments
            .iter()
            .filter_map(|a| match &a.status {
                AttachmentUploadStatus::Ready(att) => Some(att.clone()),
                _ => None,
            })
            .collect();
        // A held draft may come back, so the bytes stay until no draft holds them.
        let uploaded: Vec<(String, Arc<[u8]>)> = ready_attachments
            .iter()
            .filter_map(|att| match att {
                ChatAttachment::Image(image) => self
                    .uploaded_images
                    .get(&image.id)
                    .map(|bytes| (image.id.clone(), bytes.clone())),
                _ => None,
            })
            .collect();

        if self.editing_queued.is_some() {
            // `conn-server`'s `queued-run.edit` requires non-empty text.
            if trimmed.is_empty() {
                return;
            }
            let Some(mut editing) = self.editing_queued.take() else {
                return;
            };
            editing.existing_attachments.extend(ready_attachments);
            let combined = editing.existing_attachments;
            let attachments = Some(combined);
            self.textarea.update(cx, |input, cx| {
                input.set_value(editing.saved_draft, window, cx);
                input.focus(window, cx);
            });
            self.forget_uploads();
            self.attachments.clear();
            self.active_trigger = None;
            self.dismissed_trigger_text = None;
            self.model_picker_open = false;
            cx.emit(ComposerEvent::EditQueuedMessage {
                run_id: editing.run_id,
                text: trimmed,
                attachments,
            });
            cx.notify();
            return;
        }

        let text = match self.plan_follow_up.as_deref() {
            Some(plan) if trimmed.is_empty() && ready_attachments.is_empty() => {
                if self.interaction_mode != "default" {
                    self.interaction_mode = "default".to_owned();
                    cx.emit(ComposerEvent::InteractionModeSelected("default".to_owned()));
                }
                format!("{PLAN_IMPLEMENTATION_PROMPT_PREFIX}{}", plan.trim())
            }
            _ => trimmed,
        };
        if text.is_empty() && ready_attachments.is_empty() {
            return;
        }
        let dispatch = resolve_dispatch_mode(
            self.working,
            self.effective_follow_up(),
            true,
            alternate.unwrap_or(self.alternate_modifier),
        );
        self.active_trigger = None;
        self.dismissed_trigger_text = None;
        self.model_picker_open = false;
        self.implement_menu_open = false;
        // Approvals are declined before the message goes, so the draft stays until then: an
        // edit meanwhile, or a refused decline, keeps it (`useComposerSend`).
        let held_draft = if holds_draft {
            self.answering_approval = true;
            Some(self.held_draft(cx))
        } else {
            self.textarea.update(cx, |input, cx| {
                input.set_value("", window, cx);
            });
            self.forget_uploads();
            self.attachments.clear();
            None
        };
        cx.emit(ComposerEvent::Send {
            text,
            attachments: ready_attachments,
            dispatch,
            held_draft,
            uploaded,
        });
        cx.emit(ComposerEvent::TypingGuard(TypingGuardInput::Send));
        cx.notify();
    }

    /// What the pending question's panel needs from the composer (`pendingPanelActions`).
    pub(crate) fn question_panel_status(&self, cx: &App) -> QuestionComposerStatus {
        let uploading = self
            .attachments
            .iter()
            .any(|a| matches!(a.status, AttachmentUploadStatus::Uploading(_)));
        QuestionComposerStatus {
            typed: self.textarea.read(cx).value().to_string(),
            voice_active: matches!(self.dictation, DictationState::Recording { .. }),
            uploading,
            blocked: self.environment_unavailable
                || self.connection.is_none()
                || self.send_disabled_reason.is_some()
                || uploading
                || matches!(self.dictation, DictationState::Transcribing { .. }),
        }
    }

    /// Takes the text typed for the question's answer and empties the editor, as Conn does when
    /// an option replaces the typed answer (`promptRef.current = ""`).
    pub(crate) fn take_answer_text(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> String {
        let text = self.textarea.read(cx).value().to_string();
        if !text.is_empty() {
            self.textarea
                .update(cx, |input, cx| input.set_value("", window, cx));
            self.on_draft_changed(cx);
        }
        text
    }

    /// Edits the unsent text of another draft, such as the thread's while a question's answer
    /// is shown (see [`ComposerDraftStore::edit_parked_text`]).
    pub(crate) fn edit_parked_text(
        &mut self,
        key: &str,
        edit: impl FnOnce(&str) -> Option<String>,
    ) -> bool {
        self.drafts.edit_parked_text(key, edit)
    }

    /// The live draft, to compare with the one an approval send held.
    pub(crate) fn held_draft(&self, cx: &App) -> HeldDraft {
        HeldDraft {
            text: self.textarea.read(cx).value().to_string(),
            attachment_ids: self.attachments.iter().map(|a| a.local_id).collect(),
        }
    }

    /// Ends an approval send. With `clear`, empties the composer when its draft still equals
    /// `clear` and returns whether it did.
    pub(crate) fn settle_held_draft(
        &mut self,
        clear: Option<&HeldDraft>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        self.answering_approval = false;
        let cleared = clear.is_some_and(|held| *held == self.held_draft(cx));
        if cleared {
            self.textarea
                .update(cx, |input, cx| input.set_value("", window, cx));
            self.attachments.clear();
        }
        cx.notify();
        cleared
    }

    /// `Resume thread`: asks the host to continue the interrupted thread.
    pub(super) fn resume_thread(&mut self, cx: &mut Context<'_, Self>) {
        cx.emit(ComposerEvent::Resume);
    }

    /// `Implement in a new thread` (plan follow-up split menu).
    pub(super) fn implement_in_new_thread(&mut self, cx: &mut Context<'_, Self>) {
        self.implement_menu_open = false;
        let Some(plan) = self.plan_follow_up.as_deref() else {
            cx.notify();
            return;
        };
        cx.emit(ComposerEvent::ImplementPlanInNewThread {
            text: format!("{PLAN_IMPLEMENTATION_PROMPT_PREFIX}{}", plan.trim()),
        });
        cx.notify();
    }

    /// Plan / Build toggle (and `Shift+Tab`).
    pub(crate) fn toggle_interaction_mode(&mut self, cx: &mut Context<'_, Self>) {
        let next = if self.interaction_mode == "plan" {
            "default"
        } else {
            "plan"
        };
        self.interaction_mode = next.to_owned();
        cx.emit(ComposerEvent::InteractionModeSelected(next.to_owned()));
        cx.notify();
    }

    pub(super) fn toggle_footer_permissions_menu(&mut self, cx: &mut Context<'_, Self>) {
        self.footer_permissions_open = !self.footer_permissions_open;
        self.permission_preview = None;
        if self.footer_permissions_open {
            self.model_picker_open = false;
        }
        cx.notify();
    }

    /// Hover preview inside `ComposerPermissionsSection`.
    pub(super) fn preview_permission(
        &mut self,
        mode: &'static str,
        hovered: bool,
        cx: &mut Context<'_, Self>,
    ) {
        let next = if hovered {
            Some(mode)
        } else if self.permission_preview == Some(mode) {
            None
        } else {
            self.permission_preview
        };
        if next != self.permission_preview {
            self.permission_preview = next;
            cx.notify();
        }
    }

    /// Picks a permission mode; the radio item closes its menu (`closeOnClick`).
    pub(super) fn pick_runtime_mode(&mut self, mode: &'static str, cx: &mut Context<'_, Self>) {
        self.footer_permissions_open = false;
        self.strip_permissions_open = false;
        self.permission_preview = None;
        if self.runtime_mode != mode {
            self.runtime_mode = mode.to_owned();
            cx.emit(ComposerEvent::RuntimeModeSelected(mode.to_owned()));
        }
        cx.notify();
    }

    pub(super) fn set_context_meter_open(&mut self, open: bool, cx: &mut Context<'_, Self>) {
        if self.context_meter_open != open {
            self.context_meter_open = open;
            cx.notify();
        }
    }

    /// `⌘S`: stashes a non-empty draft, or toggles the stash drawer when the draft is empty.
    pub(super) fn stash_or_toggle(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        if self.editing_queued.is_some() {
            return;
        }
        let text = self.textarea.read(cx).value().to_string();
        let ready: Vec<ChatAttachment> = self
            .attachments
            .iter()
            .filter_map(|a| match &a.status {
                AttachmentUploadStatus::Ready(att) => Some(att.clone()),
                _ => None,
            })
            .collect();
        if text.trim().is_empty() && ready.is_empty() {
            self.toggle_stash_menu(cx);
            return;
        }
        self.stash.push(text, ready, stash::now_ms());
        self.attachments.clear();
        self.active_trigger = None;
        self.dismissed_trigger_text = None;
        self.textarea.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.focus(window, cx);
        });
        cx.notify();
    }

    pub(super) fn toggle_stash_menu(&mut self, cx: &mut Context<'_, Self>) {
        self.stash.menu_open = !self.stash.menu_open;
        if self.stash.menu_open {
            self.stash.highlighted = 0;
            self.model_picker_open = false;
            self.active_trigger = None;
        }
        cx.notify();
    }

    pub(super) fn close_stash_menu(&mut self, cx: &mut Context<'_, Self>) {
        if self.stash.menu_open {
            self.stash.menu_open = false;
            cx.notify();
        }
    }

    pub(super) fn delete_stash_entry(&mut self, id: u64, cx: &mut Context<'_, Self>) {
        self.stash.delete(id);
        if self.stash.entries().is_empty() {
            self.stash.menu_open = false;
        }
        cx.notify();
    }

    pub(super) fn highlight_stash_entry(&mut self, index: usize, cx: &mut Context<'_, Self>) {
        if self.stash.highlighted != index {
            self.stash.highlighted = index;
            cx.notify();
        }
    }

    /// Restores a stashed draft; a non-empty current draft swaps into the stash.
    pub(super) fn restore_stash_entry(
        &mut self,
        id: u64,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(entry) = self.stash.take(id) else {
            return;
        };
        let current = self.textarea.read(cx).value().to_string();
        let current_ready: Vec<ChatAttachment> = self
            .attachments
            .iter()
            .filter_map(|a| match &a.status {
                AttachmentUploadStatus::Ready(att) => Some(att.clone()),
                _ => None,
            })
            .collect();
        if !current.trim().is_empty() || !current_ready.is_empty() {
            self.stash.push(current, current_ready, stash::now_ms());
        }
        self.attachments = entry
            .attachments
            .into_iter()
            .map(|att| {
                let local_id = self.next_attachment_id;
                self.next_attachment_id = self.next_attachment_id.wrapping_add(1);
                PendingAttachment {
                    local_id,
                    name: chat_attachment_name(&att).to_owned(),
                    size_bytes: chat_attachment_size(&att),
                    status: AttachmentUploadStatus::Ready(att),
                    source: None,
                    server: self.server.clone(),
                }
            })
            .collect();
        self.stash.menu_open = false;
        self.textarea.update(cx, |input, cx| {
            input.set_value(entry.prompt, window, cx);
            input.focus(window, cx);
        });
        self.on_draft_changed(cx);
    }

    pub(super) fn restore_highlighted_stash_entry(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(id) = self.stash.highlighted_id() {
            self.restore_stash_entry(id, window, cx);
        }
    }
}
