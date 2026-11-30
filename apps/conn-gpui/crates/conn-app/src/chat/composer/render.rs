//! The `Render` impl for [`Composer`] and its context strip / unavailable-provider footer control.

use conn_contract::ChatAttachment;
use conn_theme::Tokens;
use gpui_kit::TestSupportExt as _;
use gpui_kit::component::input::{
    Enter, Escape, InputToken, MoveDown, MoveUp, Paste, Redo, Textarea, Undo,
};
use gpui_kit::component::{Sizable as _, Size};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, ExternalPaths, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, SharedString, StatefulInteractiveElement as _, Styled as _, Window,
    deferred, div, px,
};

use super::super::attachment_thumb;
use super::super::color::{hsla, hsla_alpha};
use super::super::composer_state::{
    ComposerSendAction, composer_placeholder, composer_send_action, prompt_length_message,
};
use super::super::icons;
use super::actions::{self, PrimaryActionInput, resolve_primary_action};
use super::context_meter;
use super::dictation::render_microphone_button;
use super::footer::{
    FOOTER_CONTROL_HEIGHT_PX, footer_permissions_visible, render_interaction_mode_toggle,
    render_permissions_chip,
};
use super::menus::render_command_menu;
use super::model_picker::{self, ModelOption, ModelPickerView, render_model_picker};
use super::stash::{render_stash_badge, render_stash_menu};
use super::tokens;
use super::uploads::{chip_upload, format_byte_size};
use super::{
    AttachmentUploadStatus, COMPOSER_BOTTOM_SPACER_PX, COMPOSER_RADIUS_PX,
    CONTEXT_STRIP_VERTICAL_MARGIN_PX, Composer, ComposerEvent, DictationState, ICON_ATTACH,
    MODEL_LABEL_MAX_WIDTH_PX, MODEL_PICKER_SHORTCUT_LABEL, chat_attachment_id,
    chat_attachment_name, composer_card_shadow, composer_surface_colors,
};
use crate::a11y::ConnA11yExt as _;
use crate::panels::chrome::ConnTooltipExt as _;

impl Composer {
    fn render_context_strip(&self, tokens: &Tokens, cx: &mut Context<'_, Self>) -> AnyElement {
        let muted = hsla(tokens.muted_foreground);
        let mut left = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .min_w_0()
            .flex_1()
            .overflow_hidden();

        left = left.child(self.render_workspace_control(tokens, cx));
        let branch_control = self.render_branch_control(tokens, cx);

        div()
            .id("composer-context-strip")
            .test_support()
            .a11y(
                gpui_kit::Role::Toolbar,
                "composer.context-strip",
                "Thread context",
            )
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .w_full()
            .h(px(22.0))
            .my(px(CONTEXT_STRIP_VERTICAL_MARGIN_PX))
            .px(px(8.0))
            .text_size(px(12.0))
            .line_height(px(16.0))
            .text_color(muted)
            .child(left)
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(4.0))
                    .min_w_0()
                    .child(branch_control),
            )
            .into_any_element()
    }

    /// `Open provider settings`: the footer's stand-in for the model controls while no provider
    /// is usable (`ComposerControlsBar.tsx:254-269`). Without an instance to set up it only says
    /// `No provider available`.
    fn render_provider_unavailable(
        &self,
        setup_instance: Option<String>,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let tokens = self.tokens.clone();
        let fg = hsla(tokens.foreground);
        let muted = hsla(tokens.muted_foreground);
        let hover = hsla(tokens.shell_highlight);
        let label = if setup_instance.is_some() {
            "Open provider settings"
        } else {
            "No provider available"
        };
        let base = div()
            .id("composer-provider-unavailable")
            .a11y_button("composer.provider-unavailable", label)
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .h(px(FOOTER_CONTROL_HEIGHT_PX))
            .px(px(8.0))
            .rounded_full()
            .text_size(px(13.0))
            .line_height(px(20.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(muted)
            .child(icons::icon(icons::ERROR_CIRCLE, 16.0, muted))
            .child(label);
        match setup_instance {
            Some(instance_id) => base
                .cursor_pointer()
                .hover(move |s| s.bg(hover).text_color(fg))
                .on_click(cx.listener(move |composer, _, _, cx| {
                    composer.open_provider_setup(instance_id.clone(), cx);
                }))
                .into_any_element(),
            None => base.opacity(0.5).into_any_element(),
        }
    }
}

impl Render for Composer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        // One popover at a time: opening one closes the others (Nick, #323).
        self.keep_one_popover(cx);
        // Thumbnails of chips no draft shows any more are freed.
        self.prune_attachment_previews(cx);
        // `noProviderAvailable` (`ChatComposer.tsx:934-945`): no instance is usable for this
        // composer. Until the first config arrives the catalog is merely unknown.
        let provider_selection = self
            .catalog
            .resolve_selection(&[self.selected_instance_id.as_deref()]);
        let provider_unavailable = self.connection.is_some()
            && self.config.is_loaded()
            && provider_selection.none_available;
        let placeholder = composer_placeholder(&self.pending_request, provider_unavailable);
        if self.applied_placeholder != placeholder {
            self.applied_placeholder = placeholder;
            self.textarea.update(cx, |input, cx| {
                input.set_placeholder(placeholder, window, cx)
            });
        }
        let length_alert = prompt_length_message(&self.textarea.read(cx).value());
        let is_editing_queued = self.editing_queued.is_some();
        let has_ready_attachments = self
            .attachments
            .iter()
            .any(|a| matches!(a.status, AttachmentUploadStatus::Ready(_)));
        let is_uploading = self
            .attachments
            .iter()
            .any(|a| matches!(a.status, AttachmentUploadStatus::Uploading(_)));
        let has_non_empty_text = !self.textarea.read(cx).value().trim().is_empty();
        let send_action = composer_send_action(&self.pending_request, !has_non_empty_text);
        let choice_only = self
            .pending_request
            .question
            .is_some_and(|q| !q.allow_custom_answer);
        let has_sendable = if is_editing_queued {
            has_non_empty_text && !is_uploading
        } else if self.pending_request.question.is_some() {
            send_action == ComposerSendAction::AnswerQuestion
        } else {
            (has_non_empty_text || has_ready_attachments) && !is_uploading
        };
        let uploading_count = self
            .attachments
            .iter()
            .filter(|a| matches!(a.status, AttachmentUploadStatus::Uploading(_)))
            .count();
        let attachment_block_reason = match uploading_count {
            0 => None,
            1 => Some("Attachment still uploading".to_owned()),
            _ => Some("Attachments still uploading".to_owned()),
        };
        let (model_label, driver) = self.display_model_and_driver();
        let tokens = self.tokens.clone();

        let (card_bg, card_border) = composer_surface_colors(&tokens);
        let highlight_bg = hsla(tokens.shell_highlight);
        let fg = hsla(tokens.foreground);
        let muted = hsla(tokens.muted_foreground);

        // Unified Model + Effort trigger (`ProviderModelPicker` trigger + `describeComposerEffort`).
        let selected_model = self.selected_model_option().cloned();
        let effort = selected_model
            .as_ref()
            .map(|m| m.effort_summary(self.selected_options.as_ref()))
            .unwrap_or_default();
        let full_label = selected_model
            .as_ref()
            .map_or_else(|| model_label.clone(), ModelOption::display_label);
        let trigger_aria = [Some(full_label.clone()), effort.detail.clone()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(", ");
        let trigger_tooltip = [Some(full_label), effort.detail.clone()]
            .into_iter()
            .flatten()
            .chain(std::iter::once(MODEL_PICKER_SHORTCUT_LABEL.to_owned()))
            .collect::<Vec<_>>()
            .join(" · ");
        let picker_open = self.model_picker_open;
        let suffix_color = if picker_open { fg } else { muted };
        let mut suffix = div()
            .flex()
            .flex_none()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .ml(px(-2.0))
            .text_color(suffix_color);
        let has_suffix =
            effort.word.is_some() || effort.speed.is_some() || effort.context_window.is_some();
        if let Some(word) = effort.word.clone() {
            suffix = suffix.child(div().max_w(px(96.0)).truncate().child(word));
        }
        if effort.speed.is_some() {
            suffix = suffix.child(icons::icon("superhero/fast.svg", 12.0, suffix_color));
        }
        if let Some(window_label) = effort.context_window {
            suffix = suffix.child(
                div()
                    .max_w(px(96.0))
                    .truncate()
                    .text_size(px(12.0))
                    .child(window_label),
            );
        }
        let model_trigger = div()
            .id("chat-composer-model-picker")
            .test_support()
            .a11y_button("composer.model-picker", trigger_aria)
            .aria_expanded(picker_open)
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .min_w_0()
            .h(px(FOOTER_CONTROL_HEIGHT_PX))
            .pl(px(8.0))
            .pr(px(6.0))
            .rounded_full()
            .cursor_pointer()
            .text_size(px(13.0))
            .line_height(px(20.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if picker_open {
                fg
            } else {
                hsla_alpha(tokens.foreground, 0.80)
            })
            .when(picker_open, |s| s.bg(highlight_bg))
            .hover(move |s| s.bg(highlight_bg).text_color(fg))
            .on_hover(cx.listener(|composer, hovered: &bool, _, _| {
                composer.model_trigger_hovered = *hovered;
            }))
            .on_click(cx.listener(|composer, _, window, cx| {
                composer.toggle_model_picker(window, cx);
            }))
            .conn_tooltip(trigger_tooltip, &tokens)
            .child(crate::icons::provider_mark(
                driver
                    .filter(|d| !d.is_empty())
                    .unwrap_or(model_label.as_str()),
                16.0,
                if picker_open { fg } else { muted },
            ))
            .child(
                div()
                    .min_w_0()
                    .max_w(px(MODEL_LABEL_MAX_WIDTH_PX))
                    .truncate()
                    .child(model_label),
            )
            .when(has_suffix, |el| el.child(suffix));

        // Footer mode block: conditional permissions chip + Plan / Build toggle.
        let runtime_options = self.runtime_mode_options();
        let show_footer_permissions = footer_permissions_visible(
            &self.runtime_mode,
            &self.default_runtime_mode,
            self.is_draft,
        );
        let permissions_chip = show_footer_permissions.then(|| {
            render_permissions_chip(
                &self.runtime_mode,
                self.footer_permissions_open,
                &runtime_options,
                self.permission_preview,
                &tokens,
                cx,
            )
        });
        let mode_toggle = (self.interaction_mode == "plan")
            .then(|| render_interaction_mode_toggle(true, &tokens, cx));

        // Context window meter (only when the thread reports usage).
        let supports_compact = self
            .selected_provider_group()
            .is_some_and(|group| group.supports_compact);
        let meter_model_name = selected_model.as_ref().map(ModelOption::display_label);
        let context_meter = self.context_window.clone().map(|usage| {
            context_meter::render_context_meter(
                &usage,
                meter_model_name.as_deref(),
                supports_compact && !self.is_draft,
                self.context_meter_open,
                &tokens,
                cx,
            )
        });

        // Primary action state machine (`ComposerPrimaryActions`).
        let primary = resolve_primary_action(&PrimaryActionInput {
            can_operate_thread: true,
            is_running: self.working && !self.is_draft,
            can_interrupt: self.working && !self.is_draft,
            follow_up: self.effective_follow_up(),
            can_steer: true,
            alternate_modifier: self.alternate_modifier,
            show_plan_follow_up: self.plan_follow_up.is_some() && !is_editing_queued,
            prompt_has_text: has_non_empty_text,
            is_send_busy: self.submitting || self.answering_approval,
            send_disabled_reason: self
                .send_disabled_reason
                .clone()
                .or(attachment_block_reason),
            environment_unavailable: self.environment_unavailable || self.connection.is_none(),
            preparing_worktree: self.preparing_worktree,
            has_sendable_content: has_sendable,
            can_resume: self.can_resume && !self.working,
            editing_queued: is_editing_queued,
        });
        let action_btn =
            actions::render_primary_action(&primary, self.implement_menu_open, &tokens, cx);

        let attach_btn = div()
            .id("chat-composer-attach")
            .test_support()
            .a11y_button("composer.attach", "Attach files")
            .flex()
            .items_center()
            .justify_center()
            .size(px(FOOTER_CONTROL_HEIGHT_PX))
            .rounded_full()
            .cursor_pointer()
            .hover(move |s| s.bg(highlight_bg).text_color(fg))
            .on_click(cx.listener(|composer, _, window, cx| {
                composer.pick_attachments(window, cx);
            }))
            .conn_tooltip("Attach files", &tokens)
            .child(icons::icon(ICON_ATTACH, 16.0, muted));

        let mic_btn = render_microphone_button(
            &self.dictation,
            &tokens,
            cx.listener(|composer, _, window, cx| {
                composer.toggle_dictation(window, cx);
            }),
        );

        let dictation_badge: Option<AnyElement> = match &self.dictation {
            DictationState::Starting { .. } => Some(
                div()
                    .text_size(px(11.0))
                    .text_color(muted)
                    .child("Starting…")
                    .into_any_element(),
            ),
            DictationState::Recording { .. } => Some(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(5.0))
                    .text_size(px(11.0))
                    .text_color(hsla(tokens.destructive))
                    .child(
                        div()
                            .size(px(6.0))
                            .rounded_full()
                            .bg(hsla(tokens.destructive)),
                    )
                    .child("Listening…")
                    .into_any_element(),
            ),
            DictationState::Transcribing { .. } => Some(
                div()
                    .text_size(px(11.0))
                    .text_color(muted)
                    .child("Transcribing…")
                    .into_any_element(),
            ),
            DictationState::Idle => self.dictation_error.as_ref().map(|err| {
                div()
                    .id("chat-composer-dictation-err")
                    .a11y_group("composer.dictation-error", "Dictation error")
                    .max_w(px(180.0))
                    .truncate()
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .text_color(hsla(tokens.destructive))
                    .on_click(cx.listener(|composer, _, _, cx| {
                        composer.dictation_error = None;
                        cx.notify();
                    }))
                    .conn_tooltip(err.clone(), &tokens)
                    .child(err.clone())
                    .into_any_element()
            }),
        };

        let mut card = div()
            .id("chat-composer-card")
            .test_support()
            .a11y_group("composer.card", "Message input card")
            .w_full()
            .rounded(px(COMPOSER_RADIUS_PX))
            .bg(card_bg)
            .border_1()
            .border_color(if is_editing_queued {
                hsla_alpha(tokens.primary, 0.45)
            } else {
                card_border
            })
            .shadow(vec![composer_card_shadow(&tokens)])
            .overflow_hidden();

        if is_editing_queued {
            card = card.child(
                div()
                    .id("chat-composer-editing-queued-bar")
                    .a11y_group("composer.editing-queued", "Editing queued message")
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .px(px(14.0))
                    .py(px(6.0))
                    .border_b_1()
                    .border_color(hsla(tokens.shell_divider))
                    .text_size(px(12.0))
                    .line_height(px(16.0))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(6.0))
                            .text_color(muted)
                            .child(icons::icon(icons::EDIT, 12.0, muted))
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(fg)
                                    .child("Editing queued message"),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(6.0))
                            .child(div().text_color(muted).child("Esc to cancel"))
                            .child(
                                div()
                                    .id("chat-composer-cancel-edit-queued")
                                    .a11y_button(
                                        "composer.cancel-edit-queued",
                                        "Cancel editing queued message",
                                    )
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(18.0))
                                    .rounded(px(4.0))
                                    .cursor_pointer()
                                    .hover(move |s| s.bg(highlight_bg))
                                    .on_click(cx.listener(|composer, _, window, cx| {
                                        composer.cancel_edit_queued(window, cx);
                                    }))
                                    .conn_tooltip("Cancel editing (Esc)", &tokens)
                                    .child(icons::icon(icons::CLOSE, 11.0, muted)),
                            ),
                    ),
            );
        }

        let existing_queued_attachments: &[ChatAttachment] = self
            .editing_queued
            .as_ref()
            .map_or(&[], |e| e.existing_attachments.as_slice());

        if !existing_queued_attachments.is_empty() || !self.attachments.is_empty() {
            let mut strip = div()
                .flex()
                .flex_row()
                .flex_wrap()
                .items_center()
                .gap(px(6.0))
                .px(px(14.0))
                .pt(px(12.0));
            for (idx, att) in existing_queued_attachments.iter().enumerate() {
                let att_id = chat_attachment_id(att).to_owned();
                let att_name = chat_attachment_name(att);
                let is_image = matches!(att, ChatAttachment::Image(_));
                let leading_icon = if is_image {
                    icons::icon(icons::IMAGE, 14.0, muted).into_any_element()
                } else {
                    let file_icon = crate::file_icons::file_icon(att_name, tokens.appearance);
                    crate::file_icons::icon_img(file_icon.asset, 14.0).into_any_element()
                };
                strip = strip.child(
                    div()
                        .id(("composer-queued-att", idx))
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .h(px(28.0))
                        .max_w(px(220.0))
                        .px(px(8.0))
                        .rounded(px(8.0))
                        .bg(hsla(tokens.shell_control))
                        .border_1()
                        .border_color(hsla(tokens.shell_inner_border))
                        .child(leading_icon)
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.0))
                                .line_height(px(16.0))
                                .text_color(fg)
                                .child(att_name.to_owned()),
                        )
                        .child(
                            div()
                                .id(("composer-queued-att-rm", idx))
                                .flex()
                                .items_center()
                                .justify_center()
                                .size(px(16.0))
                                .flex_shrink_0()
                                .rounded(px(4.0))
                                .cursor_pointer()
                                .hover(move |s| s.bg(highlight_bg))
                                .on_click(cx.listener(move |composer, _, _, cx| {
                                    composer.remove_editing_queued_attachment(&att_id, cx);
                                }))
                                .child(icons::icon(icons::CLOSE, 11.0, muted)),
                        ),
                );
            }
            for att in &self.attachments {
                let local_id = att.local_id;
                if let Some(preview) = self.attachment_previews.get(&local_id) {
                    strip = strip.child(attachment_thumb::staged_image_chip(
                        local_id,
                        &att.name,
                        preview.source(),
                        chip_upload(&att.status),
                        &tokens,
                        cx.listener(move |composer, _, _, cx| {
                            composer.remove_attachment(local_id, cx);
                        }),
                        cx.listener(move |composer, _, _, cx| {
                            composer.retry_attachment(local_id, cx);
                        }),
                    ));
                    continue;
                }
                let file_icon = crate::file_icons::file_icon(&att.name, tokens.appearance);
                let status_label = match &att.status {
                    AttachmentUploadStatus::Uploading(p) => format!("{}%", (p * 100.0).round()),
                    AttachmentUploadStatus::Ready(_) => format_byte_size(att.size_bytes),
                    AttachmentUploadStatus::Error(_) => "Failed · Retry".to_owned(),
                };
                let is_err = matches!(att.status, AttachmentUploadStatus::Error(_));
                let leading = match &att.status {
                    AttachmentUploadStatus::Uploading(p) => {
                        attachment_thumb::progress_ring(14.0, *p, fg)
                    }
                    AttachmentUploadStatus::Error(_) => {
                        icons::icon(icons::REFRESH, 14.0, hsla(tokens.destructive))
                            .into_any_element()
                    }
                    AttachmentUploadStatus::Ready(_) => {
                        crate::file_icons::icon_img(file_icon.asset, 14.0).into_any_element()
                    }
                };
                let tooltip = match &att.status {
                    AttachmentUploadStatus::Error(err) => {
                        format!("{}: {err}. Click to retry.", att.name)
                    }
                    _ => att.name.clone(),
                };
                strip = strip.child(
                    div()
                        .id(SharedString::from(format!("composer-att-{local_id}")))
                        .a11y_group(format!("composer.attachment.{local_id}"), "Attachment")
                        .conn_tooltip(tooltip, &tokens)
                        .when(is_err, |chip| {
                            chip.cursor_pointer().on_click(cx.listener(
                                move |composer, _, _, cx| {
                                    composer.retry_attachment(local_id, cx);
                                },
                            ))
                        })
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .h(px(28.0))
                        .max_w(px(220.0))
                        .px(px(8.0))
                        .rounded(px(8.0))
                        .bg(hsla(tokens.shell_control))
                        .border_1()
                        .border_color(if is_err {
                            hsla(tokens.destructive)
                        } else {
                            hsla(tokens.shell_inner_border)
                        })
                        .child(leading)
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.0))
                                .line_height(px(16.0))
                                .text_color(fg)
                                .child(att.name.clone()),
                        )
                        .child(
                            div()
                                .flex_shrink_0()
                                .text_size(px(11.0))
                                .line_height(px(16.0))
                                .text_color(if is_err {
                                    hsla(tokens.destructive)
                                } else {
                                    muted
                                })
                                .child(status_label),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("composer-att-rm-{local_id}")))
                                .a11y_button(
                                    SharedString::from(format!("composer.att.rm.{local_id}")),
                                    "Remove attachment",
                                )
                                .flex()
                                .items_center()
                                .justify_center()
                                .size(px(16.0))
                                .flex_shrink_0()
                                .rounded(px(4.0))
                                .cursor_pointer()
                                .hover(move |s| s.bg(highlight_bg))
                                .on_click(cx.listener(move |composer, _, _, cx| {
                                    composer.remove_attachment(local_id, cx);
                                }))
                                .child(icons::icon("superhero/close.svg", 11.0, muted)),
                        ),
                );
            }
            card = card.child(strip);
        }

        // The thread directory or workspace root changed after a draft was restored: chip the
        // links it now resolves, once, on the next tick. A draft the user already edited keeps
        // its undo history, so its links become chips when the user edits next to them.
        if self.take_token_context_change(cx) {
            cx.defer_in(window, |composer, window, cx| {
                composer.chip_links_without_history(window, cx);
            });
        }

        // `Textarea` with `Size::XSmall` applies 4px horizontal / 0px vertical internal
        // editor padding (versus 10px / 8px at the default `Size::Medium`), so wrapping
        // with `px(12) pt(14) pb(6)` yields Conn's exact `px-4 pt-3.5` (16px / 14px)
        // text inset aligned with the footer attach button below.
        let token_dir = self.thread_directory.clone();
        let token_root = self.workspace_root.clone();
        let token_theme = tokens.clone();
        let token_selection_bg = hsla_alpha(tokens.info_foreground, 0.20);
        let click_entity = cx.entity().downgrade();
        let click_root = self.workspace_root.clone();
        card = card
            .child(
                div().px(px(12.0)).pt(px(14.0)).pb(px(6.0)).child(
                    Textarea::new(&self.textarea)
                        .disabled(choice_only)
                        .with_size(Size::XSmall)
                        .appearance(false)
                        .bordered(false)
                        .text_size(px(14.0))
                        .line_height(px(22.0))
                        .text_color(fg)
                        .token(move |ctx, _window, _cx| {
                            if let Some(pres) = tokens::token_presentation(
                                ctx.token(),
                                token_dir.as_deref(),
                                token_root.as_deref(),
                                &token_theme,
                            ) {
                                let icon_el: AnyElement = match pres.icon {
                                    tokens::TokenIcon::File(asset) => {
                                        crate::file_icons::icon_img(asset, 14.0).into_any_element()
                                    }
                                    tokens::TokenIcon::Glyph { path, color } => {
                                        icons::icon(path, 14.0, color).into_any_element()
                                    }
                                };
                                div()
                                    .id(SharedString::from(format!(
                                        "composer-inline-token-{}-{}",
                                        ctx.range().start,
                                        ctx.range().end
                                    )))
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .gap(px(4.0))
                                    .h(ctx.line_height())
                                    .max_w(ctx.available_width())
                                    .rounded(px(4.0))
                                    .when(ctx.is_selected(), |el| el.bg(token_selection_bg))
                                    .when(ctx.is_disabled(), |el| el.opacity(0.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_size(px(14.0))
                                    .text_color(pres.color)
                                    .cursor_pointer()
                                    .child(icon_el)
                                    .child(div().min_w_0().truncate().child(pres.label))
                                    .into_any_element()
                            } else {
                                InputToken::new(ctx).into_any_element()
                            }
                        })
                        .on_token_click(move |event, _window, cx| {
                            let Some(action) =
                                tokens::token_click_action(event.token(), click_root.as_deref())
                            else {
                                return;
                            };
                            let _ = click_entity.update(cx, |_composer, cx| match action {
                                tokens::TokenAction::OpenThread(link) => {
                                    cx.emit(ComposerEvent::OpenThreadLink(link));
                                }
                                tokens::TokenAction::OpenFile(location) => {
                                    cx.emit(ComposerEvent::OpenFile(location));
                                }
                            });
                        }),
                ),
            )
            // `ComposerPromptLengthValidation`: `role="alert"`, `px-4 pb-2 text-xs`.
            .when_some(length_alert, |el, message| {
                el.child(
                    div()
                        .id("composer-prompt-length-alert")
                        .a11y(gpui_kit::Role::Alert, "composer.prompt-length", message.clone())
                        .px(px(16.0))
                        .pb(px(8.0))
                        .text_size(px(12.0))
                        .line_height(px(16.0))
                        .text_color(hsla(tokens.destructive))
                        .child(message),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .px(px(8.0))
                    .pb(px(8.0))
                    .child(attach_btn)
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_end()
                            .gap(px(4.0))
                            .min_w_0()
                            .when(!provider_unavailable, |el| {
                                el.child(model_trigger)
                                    .when_some(permissions_chip, |el, chip| el.child(chip))
                                    .when_some(mode_toggle, |el, toggle| el.child(toggle))
                            })
                            .when(provider_unavailable, |el| {
                                el.child(self.render_provider_unavailable(
                                    provider_selection.setup_instance.clone(),
                                    cx,
                                ))
                            })
                            .when_some(context_meter, |el, meter| el.child(meter))
                            .when_some(dictation_badge, |el, badge| el.child(badge))
                            .child(mic_btn)
                            .child(div().ml(px(4.0)).child(action_btn)),
                    ),
            );

        let mut root = div()
            .id("chat-composer-root")
            .a11y(gpui_kit::Role::Form, "composer.root", "Message composer")
            .relative()
            .w_full()
            .on_drop(
                cx.listener(|composer, dropped: &ExternalPaths, window, cx| {
                    composer.attach_paths(dropped.paths().to_vec(), window, cx);
                }),
            )
            .on_drop(cx.listener(
                |composer, dropped: &crate::panels::file_path::FileMentionDrag, window, cx| {
                    let mention = crate::panels::file_path::mention(&dropped.path);
                    composer.insert_mention(&mention, window, cx);
                },
            ))
            .capture_action(cx.listener(|composer, _: &Undo, window, cx| {
                composer.begin_history_replay(window, cx);
            }))
            .capture_action(cx.listener(|composer, _: &Redo, window, cx| {
                composer.begin_history_replay(window, cx);
            }))
            .capture_action(cx.listener(|composer, _: &Paste, window, cx| {
                if composer.try_paste_attachments(window, cx) {
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(|composer, _: &Escape, window, cx| {
                if let Some(session_id) = composer.dictation.session_id().map(str::to_owned) {
                    composer.cancel_dictation(session_id, cx);
                    cx.stop_propagation();
                    return;
                }
                if composer.any_overlay_open() {
                    composer.close_overlays(cx);
                    composer.focus_input(window, cx);
                    cx.stop_propagation();
                    return;
                }
                if composer.editing_queued.is_some() {
                    composer.cancel_edit_queued(window, cx);
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(|composer, _: &MoveUp, window, cx| {
                if composer.stash.menu_open {
                    composer.stash.move_highlight(-1);
                    cx.notify();
                    cx.stop_propagation();
                } else if composer.model_picker_open || composer.active_trigger.is_some() {
                    composer.move_overlay_selection(-1, cx);
                    cx.stop_propagation();
                } else if !composer.any_overlay_open() && composer.step_history(true, window, cx) {
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(|composer, _: &MoveDown, window, cx| {
                if composer.stash.menu_open {
                    composer.stash.move_highlight(1);
                    cx.notify();
                    cx.stop_propagation();
                } else if composer.model_picker_open || composer.active_trigger.is_some() {
                    composer.move_overlay_selection(1, cx);
                    cx.stop_propagation();
                } else if !composer.any_overlay_open() && composer.step_history(false, window, cx) {
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(|composer, _: &Enter, window, cx| {
                if composer.stash.menu_open {
                    composer.restore_highlighted_stash_entry(window, cx);
                    cx.stop_propagation();
                } else if composer.model_picker_open {
                    composer.confirm_highlighted_model(cx);
                    cx.stop_propagation();
                } else if composer.active_trigger.is_some() {
                    composer.confirm_active_menu(window, cx);
                    cx.stop_propagation();
                }
            }))
            .on_modifiers_changed(cx.listener(
                |composer, event: &gpui_kit::ModifiersChangedEvent, _, cx| {
                    let held = event.modifiers.platform || event.modifiers.control;
                    if composer.alternate_modifier != held {
                        composer.alternate_modifier = held;
                        cx.notify();
                    }
                },
            ))
            .capture_key_down(cx.listener(
                |composer, event: &gpui_kit::KeyDownEvent, window, cx| {
                    // The picker's settings column takes its keys first (`Tab` in, arrows, `Escape`).
                    if composer.model_picker_open && composer.handle_settings_key(event, window, cx)
                    {
                        cx.stop_propagation();
                        return;
                    }
                    let keystroke = &event.keystroke;
                    let m = keystroke.modifiers;
                    // `⌘S` (`composer.stash`).
                    if keystroke.key == "s" && m.platform && !m.shift && !m.alt && !m.control {
                        composer.stash_or_toggle(window, cx);
                        cx.stop_propagation();
                        return;
                    }
                    // `⌘Backspace` deletes the highlighted stash entry while the drawer is open.
                    if composer.stash.menu_open && keystroke.key == "backspace" && m.platform {
                        if let Some(id) = composer.stash.highlighted_id() {
                            composer.delete_stash_entry(id, cx);
                        }
                        cx.stop_propagation();
                        return;
                    }
                    // `Shift+Tab` toggles Plan / Build when no menu needs the key.
                    if keystroke.key == "tab"
                        && m.shift
                        && !m.platform
                        && !m.control
                        && !m.alt
                        && !composer.any_overlay_open()
                    {
                        composer.toggle_interaction_mode(cx);
                        cx.stop_propagation();
                        return;
                    }
                    // `⌘⇧M` toggles the model picker (`modelPicker.toggle`).
                    if keystroke.key == "m" && m.platform && m.shift && !m.alt && !m.control {
                        composer.toggle_model_picker(window, cx);
                        cx.stop_propagation();
                    }
                    // `⌘⇧G` branch picker, `⌘⇧X` workspace menu, `⌘⇧L` previous worktree.
                    if !composer.is_draft && m.platform && m.shift && !m.alt && !m.control {
                        match keystroke.key.as_str() {
                            "g" => composer.toggle_branch_picker(window, cx),
                            "x" => composer.toggle_workspace_menu(cx),
                            "l" => composer.use_previous_worktree(window, cx),
                            _ => return,
                        }
                        cx.stop_propagation();
                    }
                },
            ))
            .when_some(
                if self.stash.menu_open {
                    Some(render_stash_menu(&self.stash, &tokens, cx))
                } else {
                    render_stash_badge(&self.stash, &tokens, cx)
                },
                |el, surface| el.child(surface),
            )
            .child(card);
        if !self.is_draft {
            root = if self.persist_context_strip {
                root.child(self.render_context_strip(&tokens, cx))
            } else {
                root.pb(px(COMPOSER_BOTTOM_SPACER_PX))
            };
        }

        if let Some(trigger) = self.active_trigger.clone() {
            let menu = render_command_menu(
                &trigger,
                &self.file_mentions,
                self.file_mentions_loading,
                self.selected_provider_skills(),
                self.menu_highlighted_index,
                &tokens,
                cx,
            );
            root = root.child(
                deferred(
                    div()
                        .absolute()
                        .bottom_full()
                        .left_0()
                        .right_0()
                        .mb(px(6.0))
                        .child(menu),
                )
                .with_priority(2),
            );
        } else if self.model_picker_open {
            let query = self.model_search_input.read(cx).value().to_string();
            let viewport = window.viewport_size();
            let measured = std::rc::Rc::clone(&self.picker_room_px);
            root = root.child(
                gpui_kit::canvas(
                    move |bounds, window, _| {
                        let width = f32::from(bounds.size.width);
                        let top = f32::from(bounds.origin.y);
                        if measured.get() != Some((width, top)) {
                            measured.set(Some((width, top)));
                            window.refresh();
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            );
            let room = self.picker_room_px.get();
            let mut geometry = model_picker::PickerGeometry::measure(
                f32::from(viewport.width),
                f32::from(viewport.height),
                room.map_or(0.0, |(width, _)| width),
            );
            if let Some((_, top)) = room {
                // The new-thread composer is centered. Reserve the popup gap and top margin.
                geometry.shell_height = geometry.shell_height.min((top - 8.0).max(0.0));
            }
            self.picker_settings
                .set_layout(f32::from(viewport.height), geometry.compact);
            let popup = render_model_picker(
                &ModelPickerView {
                    catalog: &self.catalog,
                    loading: !self.config.is_loaded(),
                    active_instance_id: self.selected_instance_id.as_deref(),
                    active_model: &self.selected_model,
                    selected_provider: self.picker_provider_filter.as_deref(),
                    search_input: &self.model_search_input,
                    query: &query,
                    highlighted_index: self.picker_highlighted_index,
                    tokens: &tokens,
                    selected: selected_model.as_ref(),
                    selected_options: self.selected_options.as_ref(),
                    runtime_mode: &self.runtime_mode,
                    runtime_options: &runtime_options,
                    follow_up: self.effective_follow_up(),
                    settings: &self.picker_settings,
                    geometry,
                },
                cx,
            );
            root = root.child(
                deferred(
                    div()
                        .absolute()
                        .bottom_full()
                        .right_0()
                        .mb(px(4.0))
                        // A press outside the popup closes it; the settings menus hang below
                        // their fields, so a press on an open menu counts as inside.
                        .on_mouse_down_out(cx.listener(|composer, _, window, cx| {
                            composer.dismiss_picker_outside(window, cx);
                        }))
                        .child(popup),
                )
                .with_priority(2),
            );
        }

        root
    }
}
