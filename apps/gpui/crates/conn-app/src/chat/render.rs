//! The `Render` impl for [`ChatView`] and its top-level timeline assembly: empty states, error
//! banner, virtual list item dispatch, spacing tails, card dispatch, and markdown options.

use std::rc::Rc;

use conn_state::{NoticeLevel, TimelineEntry};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Window, div, list, px,
};

use super::cache::VirtualItem;
use super::color::{hsla, hsla_alpha};
use super::spinner::TurningArc;
use super::user_bubble::UserBubble;
use super::{
    ASSISTANT_META_HEIGHT_PX, BODY_FONT_PX, BODY_LINE_HEIGHT_PX, CHAT_CONTENT_MAX_WIDTH_PX,
    CHAT_LANE_PADDING_X_PX, COMPOSER_CARD_INSET_PX, ChatEvent, ChatView, THINKING_ROW_PAD_PX,
    TIMELINE_INSET_PX, UI_FONT_PX, UI_LINE_HEIGHT_PX, USER_ACTIONS_HEIGHT_PX, artifact_template,
    background_command, background_work, composer_state, icons, markdown, selection,
    timeline_spacing, toc,
};
use crate::a11y::ConnA11yExt as _;

impl ChatView {
    /// Markdown options shared by assistant rows and plan cards (copy/wrap code, file links).
    pub(super) fn markdown_options(
        &self,
        cx: &mut Context<'_, Self>,
    ) -> markdown::MarkdownOptions<'_> {
        let entity_copy = cx.entity().downgrade();
        let entity_wrap = cx.entity().downgrade();
        let entity_file = cx.entity().downgrade();
        let entity_link = cx.entity().downgrade();
        let entity_hover = cx.entity().downgrade();
        let entity_template = cx.entity().downgrade();
        let entity_thread = cx.entity().downgrade();
        markdown::MarkdownOptions {
            surface: markdown::MarkdownSurface::Chat,
            heading_style: markdown::HeadingStyle::Scale,
            copied_code_blocks: Some(&self.copied_code_blocks),
            on_copy_code: Some(Rc::new(move |key, _window, cx| {
                let _ = entity_copy.update(cx, |view, cx| view.mark_code_copied(key, cx));
            })),
            wrapped_code_keys: Some(&self.wrapped_code_keys),
            on_toggle_wrap_code: Some(Rc::new(move |key, _window, cx| {
                let _ = entity_wrap.update(cx, |view, cx| view.toggle_code_wrap(key, cx));
            })),
            workspace_root: self.workspace_root.as_deref(),
            on_open_file: Some(Rc::new(move |path, _window, cx| {
                let _ = entity_file.update(cx, |_view, cx| {
                    cx.emit(ChatEvent::OpenFile(path));
                });
            })),
            on_link_menu: Some(Rc::new(move |target, position, window, cx| {
                let _ = entity_link.update(cx, |view, cx| match &target {
                    markdown::LinkMenuTarget::Web(url) => {
                        view.open_link_menu(url, position, window, cx);
                    }
                    markdown::LinkMenuTarget::File(path) => {
                        view.open_file_menu(path, position, window, cx);
                    }
                    // A thread chip has no menu; the click is swallowed so the right-click
                    // does not open it.
                    markdown::LinkMenuTarget::Thread(_) => {}
                });
            })),
            on_link_hover: Some(Rc::new(move |event, _window, cx| {
                let _ = entity_hover.update(cx, |view, cx| view.link_hover(event, cx));
            })),
            on_use_artifact_template: Some(Rc::new(move |template, window, cx| {
                let _ = entity_template.update(cx, |view, cx| {
                    view.use_artifact_template(&template, window, cx);
                });
            })),
            thread_directory: self.thread_directory.clone(),
            on_open_thread: Some(Rc::new(move |link, _window, cx| {
                let _ = entity_thread.update(cx, |_view, cx| {
                    cx.emit(ChatEvent::OpenThreadLink(link));
                });
            })),
            prose: None,
            // The caller of a row sets its scope: only assistant text takes part in selection.
            selection: None,
        }
    }

    /// Opens the message menu in this view when a message's text is right-clicked.
    pub(super) fn message_menu_hook(cx: &mut Context<'_, Self>) -> selection::MessageMenuHook {
        let view = cx.entity().downgrade();
        Rc::new(move |request, window, cx| {
            let _ = view.update(cx, |view, cx| view.open_message_menu(request, window, cx));
        })
    }

    fn render_empty_no_thread(&self, cx: &mut Context<'_, Self>) -> AnyElement {
        let fg = hsla(self.tokens.foreground);
        let muted = hsla(self.tokens.muted_foreground);
        let control_bg = hsla(self.tokens.shell_control);
        let border = hsla(self.tokens.shell_inner_border);
        let hover_bg = hsla(self.tokens.shell_highlight);

        let mut card = div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(12.0))
            .max_w(px(420.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(44.0))
                    .rounded(px(12.0))
                    .bg(hsla(self.tokens.shell_tile))
                    .border_1()
                    .border_color(hsla(self.tokens.shell_tile_border))
                    .child(icons::icon(icons::CHAT_CIRCLE, 20.0, muted)),
            )
            .child(
                div()
                    .text_size(px(15.0))
                    .line_height(px(22.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(fg)
                    .child(if self.has_projects {
                        "Pick a thread or start a new one"
                    } else if self.connected {
                        "Start a new thread"
                    } else {
                        "Connect to a conn-server"
                    }),
            )
            .child(
                div()
                    .text_size(px(UI_FONT_PX))
                    .line_height(px(UI_LINE_HEIGHT_PX))
                    .text_color(muted)
                    .child(if self.has_projects {
                        "Select an existing thread in the sidebar or press ⌘N to compose a new one."
                    } else if self.connected {
                        "Press ⌘N to compose your first message."
                    } else {
                        "Open Settings → Connections to connect to an Orbit Node or local conn-server."
                    }),
            );

        if self.has_projects || self.connected {
            card = card.child(
                div()
                    .id("chat-empty-new-thread")
                    .a11y_button("chat.empty.new-thread", "New thread")
                    .mt(px(4.0))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(6.0))
                    .h(px(32.0))
                    .px(px(14.0))
                    .rounded(px(8.0))
                    .bg(hsla(self.tokens.primary))
                    .text_size(px(UI_FONT_PX))
                    .line_height(px(UI_LINE_HEIGHT_PX))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(hsla(self.tokens.primary_foreground))
                    .cursor_pointer()
                    .hover(|s| s.opacity(0.90))
                    .on_click(cx.listener(|_, _, _, cx| {
                        cx.emit(ChatEvent::StartNewThread);
                    }))
                    .child(icons::icon(
                        "superhero/edit.svg",
                        14.0,
                        hsla(self.tokens.primary_foreground),
                    ))
                    .child("New thread"),
            );
        } else if !self.connected {
            card = card.child(
                div()
                    .id("chat-empty-open-connections")
                    .a11y_button("chat.empty.connections", "Open Connections")
                    .mt(px(4.0))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(6.0))
                    .h(px(32.0))
                    .px(px(14.0))
                    .rounded(px(8.0))
                    .bg(control_bg)
                    .border_1()
                    .border_color(border)
                    .text_size(px(UI_FONT_PX))
                    .line_height(px(UI_LINE_HEIGHT_PX))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(fg)
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|_, _, _, cx| {
                        cx.emit(ChatEvent::OpenConnections);
                    }))
                    .child("Open Connections"),
            );
        }

        div()
            .flex()
            .flex_1()
            .size_full()
            .items_center()
            .justify_center()
            .px(px(32.0))
            .py(px(48.0))
            .flex_col()
            .child(card)
            .when_some(self.error_banner.as_deref(), |el, error| {
                el.child(self.render_error_banner(error, cx))
            })
            .when(self.error_banner.is_none(), |el| {
                el.when_some(self.visible_notice(), |el, notice| {
                    el.child(self.render_notice_banner(notice))
                })
            })
            .into_any_element()
    }

    pub(super) fn render_error_banner(
        &self,
        message: &str,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let destructive = hsla(self.tokens.destructive);
        let hover_bg = hsla(self.tokens.shell_highlight);
        div()
            .w_full()
            .max_w(px(CHAT_CONTENT_MAX_WIDTH_PX))
            .mx_auto()
            .mb(px(8.0))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(10.0))
            .bg(hsla_alpha(self.tokens.destructive, 0.10))
            .border_1()
            .border_color(hsla_alpha(self.tokens.destructive, 0.30))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .text_size(px(UI_FONT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .text_color(destructive)
            .child(icons::icon(icons::ERROR_CIRCLE, 15.0, destructive))
            .child(div().flex_1().min_w_0().child(message.to_owned()))
            .child(
                div()
                    .id("chat-error-banner-dismiss")
                    .a11y_button("chat.error.dismiss", "Dismiss error")
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(20.0))
                    .flex_shrink_0()
                    .rounded(px(5.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|view, _, _, cx| {
                        view.error_banner = None;
                        cx.notify();
                    }))
                    .child(icons::icon("superhero/close.svg", 12.0, destructive)),
            )
            .into_any_element()
    }

    /// The error banner's frame in neutral colours, for progress such as "Connecting to …".
    pub(super) fn render_notice_banner(&self, message: &str) -> AnyElement {
        let muted = hsla(self.tokens.muted_foreground);
        div()
            .id("chat-notice-banner")
            .a11y(gpui_kit::Role::Status, "chat.notice", message.to_owned())
            .w_full()
            .max_w(px(CHAT_CONTENT_MAX_WIDTH_PX))
            .mx_auto()
            .mb(px(8.0))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(10.0))
            .bg(hsla(self.tokens.shell_control))
            .border_1()
            .border_color(hsla(self.tokens.shell_divider_header))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .text_size(px(UI_FONT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .text_color(muted)
            .child(icons::icon("superhero/refresh.svg", 15.0, muted))
            .child(div().flex_1().min_w_0().child(message.to_owned()))
            .into_any_element()
    }

    fn render_virtual_item(
        &self,
        idx: usize,
        window: &Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let items = self.cache.items();
        let Some(item) = items.get(idx) else {
            return div().into_any_element();
        };
        let rows = self.cache.rows();

        let body = match item {
            VirtualItem::LoadEarlier { loading } => self.render_load_earlier_row(*loading, cx),
            VirtualItem::User {
                row_idx,
                grouped_with_previous,
                grouped_with_next,
            } => {
                if let TimelineEntry::User {
                    id,
                    text,
                    created_by_agent,
                    sender,
                    created_at,
                    attachments,
                    review_comments,
                    is_steer,
                    ..
                } = &rows[*row_idx].entry
                {
                    if *created_by_agent {
                        self.render_agent_message_card(id, text, sender.as_ref(), cx)
                    } else {
                        self.render_user_bubble(
                            UserBubble {
                                id,
                                row_idx: *row_idx,
                                text,
                                attachments,
                                review_comments,
                                is_steer: *is_steer,
                                created_at: created_at.as_deref(),
                                grouped_with_previous: *grouped_with_previous,
                                grouped_with_next: *grouped_with_next,
                            },
                            window,
                            cx,
                        )
                    }
                } else {
                    div().into_any_element()
                }
            }
            VirtualItem::Assistant {
                row_idx, show_meta, ..
            } => {
                let row = &rows[*row_idx];
                if let TimelineEntry::Assistant {
                    id,
                    markdown: text,
                    streaming,
                    created_at,
                    run_id,
                    status,
                } = &row.entry
                {
                    // Lazily parse & cache Markdown only when this row enters the viewport.
                    let blocks = row.markdown_blocks();
                    let mut options = self.markdown_options(cx);
                    let mut scope = selection::SelectionScope::for_row(*row_idx);
                    if !text.trim().is_empty() {
                        scope = scope.with_message_menu(
                            artifact_template::message_copy_text(text),
                            Self::message_menu_hook(cx),
                        );
                    }
                    options.selection = Some(scope);
                    let group = SharedString::from(format!("assistant-row-{id}"));
                    let body: AnyElement = if text.is_empty() && !*streaming {
                        // Conn: `text || (streaming ? "" : "(empty response)")`.
                        div()
                            .text_size(px(BODY_FONT_PX))
                            .line_height(px(BODY_LINE_HEIGHT_PX))
                            .text_color(hsla(self.tokens.muted_foreground))
                            .child("(empty response)")
                            .into_any_element()
                    } else {
                        markdown::render_blocks(id, &blocks, &self.tokens, &options)
                    };
                    let body = div()
                        .id(SharedString::from(format!("assistant-body-{id}")))
                        .w_full()
                        .min_w_0()
                        .child(body);
                    #[cfg(test)]
                    let body = gpui_kit::TestSupportExt::test_support(body);
                    let mut inner = div()
                        .id(SharedString::from(format!("assistant-text-{id}")))
                        .w_full()
                        .min_w_0()
                        .px(px(TIMELINE_INSET_PX))
                        .child(body);
                    if *show_meta {
                        inner = inner.child(self.render_assistant_meta(
                            id,
                            text,
                            *status,
                            run_id.as_deref(),
                            created_at.as_deref(),
                            &group,
                            cx,
                        ));
                    }
                    #[cfg(test)]
                    let inner = gpui_kit::TestSupportExt::test_support(inner);
                    // The space around the row comes from `timeline_spacing`.
                    let row = div()
                        .id(SharedString::from(format!("chat-assistant-{id}")))
                        .a11y(
                            gpui_kit::Role::Article,
                            SharedString::from(format!("chat.message.assistant.{id}")),
                            "Assistant message",
                        )
                        .group(group)
                        .w_full()
                        .min_w_0()
                        .child(inner);
                    #[cfg(test)]
                    let row = gpui_kit::TestSupportExt::test_support(row);
                    row.into_any_element()
                } else {
                    div().into_any_element()
                }
            }
            VirtualItem::WorkGroup {
                id,
                row_start,
                row_end,
                has_active,
                continues_steer,
            } => self.render_work_group(
                id,
                &rows[*row_start..*row_end],
                *has_active,
                *continues_steer,
                cx,
            ),
            VirtualItem::Card { row_idx } => self.render_card(&rows[*row_idx].entry, cx),
            // A pending approval lives in the request stack above the composer. The row only
            // keeps its place between the work groups it splits.
            VirtualItem::Approval { .. } => div().into_any_element(),
            VirtualItem::Notice { row_idx } => {
                if let TimelineEntry::Notice { id, text, level } = &rows[*row_idx].entry {
                    self.render_notice_row(id, text, *level, cx)
                } else {
                    div().into_any_element()
                }
            }
            VirtualItem::ChangedFiles { summary, .. } => {
                self.render_changed_files_card(summary, cx)
            }
            VirtualItem::WorktreeSetup { .. } => self.render_worktree_setup_row(cx),
            VirtualItem::Working => self.render_working_row(),
        };

        // Conn `.chat-content-lane`: centered `max-w-(--chat-content-max-width)` (736px) with
        // 48px horizontal padding and 16px top/bottom timeline insets carried on first/last row.
        // Scoping each row with `("chat-vitem", idx)` guarantees distinct GPUI element / a11y
        // node IDs across list items even if two timeline entries share an underlying id.
        let mut outer = div()
            .id(("chat-vitem", idx))
            .w_full()
            .min_w_0()
            .px(px(CHAT_LANE_PADDING_X_PX))
            .child(
                div()
                    .w_full()
                    .max_w(px(CHAT_CONTENT_MAX_WIDTH_PX))
                    .mx_auto()
                    .min_w_0()
                    .child(body),
            );
        if idx == 0 {
            outer = outer.pt(px(timeline_spacing::START_GAP_PX));
        }
        // One rule sets the space under every block (see `timeline_spacing`). The last block
        // keeps the end gap to the composer instead, from its layout bottom: a message's hover
        // actions row is part of the block, so hovering moves nothing.
        let space_below = match timeline_spacing::next_lead(items, idx, rows, self.is_light()) {
            Some(next) => self
                .block_tail(item)
                .map_or(0.0, |tail| timeline_spacing::space_between(tail, next)),
            None => {
                timeline_spacing::END_GAP_PX - COMPOSER_CARD_INSET_PX + self.composer_height_applied
            }
        };
        outer = outer.pb(px(space_below.max(0.0)));
        #[cfg(test)]
        let outer = gpui_kit::TestSupportExt::test_support(outer);
        outer.into_any_element()
    }

    /// What `item` shows the block below it (see `timeline_spacing`). `None` for a row that
    /// draws nothing.
    fn block_tail(&self, item: &VirtualItem) -> Option<timeline_spacing::Tail> {
        use timeline_spacing::{
            ALERT_ROW_INK_PX, BODY_INK_BOTTOM_PX, Role, Tail, WORK_ROW_INK_BOTTOM_PX,
        };
        let rows = self.cache.rows();
        Some(match item {
            VirtualItem::Approval { .. } => return None,
            // The control's `py-1.5` and the space under its 12px label.
            VirtualItem::LoadEarlier { .. } => Tail::block(6.0 + 4.0),
            VirtualItem::User {
                row_idx,
                grouped_with_next,
                ..
            } => match &rows[*row_idx].entry {
                TimelineEntry::User {
                    created_by_agent: true,
                    ..
                } => Tail::block(0.0),
                // A grouped bubble floats its actions beside it; the last keeps its row below.
                _ => Tail {
                    role: Role::User,
                    bottom: if *grouped_with_next {
                        0.0
                    } else {
                        USER_ACTIONS_HEIGHT_PX
                    },
                    divider: false,
                },
            },
            VirtualItem::Assistant { show_meta, .. } => Tail::block(
                BODY_INK_BOTTOM_PX
                    + if *show_meta {
                        ASSISTANT_META_HEIGHT_PX
                    } else {
                        0.0
                    },
            ),
            // A settled fold keeps the tight paragraph-matched divider gap before what follows:
            // collapsed ends on text (`BODY_INK_BOTTOM_PX`), while an expanded log ends on its
            // solid trailing hairline (`0.0` ink inset). A live group ends on a work row.
            VirtualItem::WorkGroup {
                id,
                row_start,
                row_end,
                has_active,
                ..
            } => {
                if *has_active {
                    Tail::block(WORK_ROW_INK_BOTTOM_PX)
                } else if self.expanded_ids.contains(id) && row_start < row_end {
                    Tail {
                        role: Role::Block,
                        bottom: 0.0,
                        divider: true,
                    }
                } else {
                    Tail::divider()
                }
            }
            VirtualItem::Card { row_idx } => {
                Tail::block(timeline_spacing::card_ink(&rows[*row_idx].entry, self.is_light()).1)
            }
            VirtualItem::Notice { row_idx } => {
                match timeline_spacing::notice_level(&rows[*row_idx].entry) {
                    NoticeLevel::Warning => Tail {
                        role: Role::Warning,
                        bottom: ALERT_ROW_INK_PX,
                        divider: false,
                    },
                    level if level.is_error() => Tail::block(ALERT_ROW_INK_PX),
                    // The divider pill ends on its border.
                    _ => Tail::block(0.0),
                }
            }
            VirtualItem::ChangedFiles { .. } | VirtualItem::WorktreeSetup { .. } => {
                Tail::block(0.0)
            }
            // Over the live group, the "Working for" row ends on its divider; alone, on its
            // "Thinking" row.
            VirtualItem::Working => {
                if self.has_live_work_group() {
                    Tail::divider()
                } else {
                    Tail::block(THINKING_ROW_PAD_PX + WORK_ROW_INK_BOTTOM_PX)
                }
            }
        })
    }

    pub(super) fn is_light(&self) -> bool {
        self.tokens.appearance == conn_theme::Appearance::Light
    }

    /// Whether the live work group shows under the "Working for" row.
    pub(super) fn has_live_work_group(&self) -> bool {
        matches!(
            self.cache.items().last(),
            Some(VirtualItem::WorkGroup {
                has_active: true,
                ..
            })
        )
    }

    /// Renders Conn's quiet top-of-timeline history pagination control (`TimelineHistoryControl`).
    fn render_load_earlier_row(&self, loading: bool, cx: &mut Context<'_, Self>) -> AnyElement {
        let fg = hsla(self.tokens.foreground);
        let muted = hsla(self.tokens.muted_foreground);
        let hairline = hsla_alpha(self.tokens.shell_divider, 0.7);
        let label = if loading {
            "Loading earlier…"
        } else {
            "Load earlier messages"
        };

        let mut center = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .flex_shrink_0();
        if loading {
            center = center.child(TurningArc::new(12.0, muted));
        }
        center = center.child(label);

        let mut button = div()
            .id("chat-load-earlier")
            .a11y_button("chat.load-earlier", label)
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .w_full()
            .py(px(6.0))
            .text_size(px(12.0))
            .line_height(px(16.0))
            .text_color(muted)
            .child(div().flex_1().h(px(1.0)).bg(hairline))
            .child(center)
            .child(div().flex_1().h(px(1.0)).bg(hairline));

        if !loading {
            button = button
                .cursor_pointer()
                .hover(move |s| s.text_color(fg))
                .on_click(cx.listener(|view, _, _, cx| {
                    view.request_earlier_history(cx);
                }));
        }

        div().w_full().pb(px(8.0)).child(button).into_any_element()
    }

    /// Dispatches a [`VirtualItem::Card`] row to its Conn card renderer.
    fn render_card(&self, entry: &TimelineEntry, cx: &mut Context<'_, Self>) -> AnyElement {
        match entry {
            TimelineEntry::EmbeddedDocument { .. } => self.render_embedded_document(entry),
            TimelineEntry::UserInputRequest {
                id,
                title,
                questions,
                status,
                pending,
                answers,
                ..
            } => self.render_user_input_card(
                id,
                title.as_deref(),
                questions,
                *pending,
                *status,
                answers,
                cx,
            ),
            TimelineEntry::SecretRequest {
                id,
                label,
                status,
                pending,
                ..
            } => self.render_secret_card(id, label, *status, *pending),
            TimelineEntry::ProposedPlan {
                id,
                title,
                markdown,
                ..
            } => self.render_plan_card(id, title, markdown, cx),
            TimelineEntry::Subagent {
                id,
                child_thread_id,
                title,
                role,
                status,
                summary,
                remote_child,
                started_at,
                completed_at,
                ..
            } => self.render_subagent_row(
                id,
                child_thread_id.as_deref(),
                title,
                role,
                *status,
                summary.as_deref(),
                remote_child.as_ref(),
                started_at.as_deref(),
                completed_at.as_deref(),
                cx,
            ),
            TimelineEntry::OrbitTask { id, task, .. } => self.render_orbit_task_card(id, task, cx),
            TimelineEntry::McpSignIn {
                id,
                server,
                message,
                provider_thread_id,
                notice_at_ms,
            } => self.render_mcp_sign_in_card(
                id,
                server,
                message,
                provider_thread_id.as_deref(),
                *notice_at_ms,
                cx,
            ),
            TimelineEntry::BackgroundCommand {
                id,
                summary,
                label,
                outcome,
                exit_code,
                detail,
            } => self.render_background_command_row(
                &background_command::BackgroundCommandCard {
                    id,
                    summary,
                    label: label.as_deref(),
                    outcome: *outcome,
                    exit_code: *exit_code,
                    detail: detail.as_deref(),
                },
                cx,
            ),
            TimelineEntry::BackgroundWork {
                id,
                summary,
                outcome,
                count,
                kind,
                items,
                detail,
            } => self.render_background_work_card(
                &background_work::BackgroundWorkCard {
                    id,
                    summary,
                    outcome: *outcome,
                    count: *count,
                    kind: *kind,
                    items,
                    detail: detail.as_deref(),
                },
                cx,
            ),
            _ => div().into_any_element(),
        }
    }
}

impl Render for ChatView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        self.log_first_paint();
        #[cfg(test)]
        crate::render_stats::rendered(|c| &mut c.chat);
        self.sweep_thumb_loads(cx);
        if !self.pending_card_ids.is_empty()
            || !self.user_input_cards.is_empty()
            || !self.secret_forms.is_empty()
        {
            self.ensure_card_inputs(window, cx);
        }
        if !self.has_thread && self.draft.is_none() {
            return div()
                .flex()
                .flex_col()
                .size_full()
                .min_h_0()
                .min_w_0()
                .child(self.render_empty_no_thread(cx));
        }

        self.clear_stale_queue_drag(cx);
        self.refresh_request_stack();
        let draft_key = if let Some(draft) = &self.draft {
            Some(composer_state::new_thread_draft_key(&draft.draft_id))
        } else {
            self.thread_id
                .as_deref()
                .map(composer_state::thread_draft_key)
        };
        // A question's answer lives apart from the thread's draft, as in Conn.
        let draft_key = self
            .pending_question_id
            .as_deref()
            .filter(|_| self.draft.is_none())
            .map(composer_state::question_answer_draft_key)
            .or(draft_key);
        let pending_request = self.composer_pending_request();
        self.composer.update(cx, |c, cx| {
            c.set_pending_request(pending_request, cx);
            c.sync_draft_key(draft_key.as_deref(), window, cx)
        });

        if self.draft.is_some() {
            return div()
                .flex()
                .flex_col()
                .size_full()
                .min_h_0()
                .min_w_0()
                .child(self.render_draft_hero(cx));
        }

        let lane = self.sent_lane_px.get();
        if (self.sent_lane_applied - lane).abs() > 0.5 {
            self.sent_lane_applied = lane;
            self.list_state.remeasure_items(0..self.cache.items().len());
        }
        let composer_height = self.composer_height.get();
        if (composer_height - self.composer_height_applied).abs() > 0.5 {
            self.composer_height_applied = composer_height;
            let count = self.cache.items().len();
            if count > 0 {
                self.list_state.remeasure_items(count - 1..count);
            }
        }
        let empty = self.cache.items().is_empty() && self.toc_entries().is_empty();
        let timeline: AnyElement = if empty && !self.synchronized {
            let muted = hsla(self.tokens.muted_foreground);
            div()
                .id("chat-timeline-scroll")
                .a11y(gpui_kit::Role::Log, "chat.timeline", "Loading conversation")
                .flex_1()
                .min_h_0()
                .w_full()
                .px(px(CHAT_LANE_PADDING_X_PX))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .py(px(64.0))
                        .text_size(px(BODY_FONT_PX))
                        .line_height(px(BODY_LINE_HEIGHT_PX))
                        .text_color(muted)
                        .child(TurningArc::new(14.0, muted))
                        .child("Loading thread…"),
                )
                .into_any_element()
        } else if empty {
            div()
                .id("chat-timeline-scroll")
                .a11y(
                    gpui_kit::Role::Log,
                    "chat.timeline",
                    "Conversation timeline",
                )
                .flex_1()
                .min_h_0()
                .w_full()
                .px(px(CHAT_LANE_PADDING_X_PX))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .py(px(64.0))
                        .text_size(px(BODY_FONT_PX))
                        .line_height(px(BODY_LINE_HEIGHT_PX))
                        .text_color(hsla(self.tokens.muted_foreground))
                        .child("Send a message to start the conversation."),
                )
                .into_any_element()
        } else {
            let list_state = self.list_state.clone();
            let virtual_list = list(
                list_state.clone(),
                cx.processor(|this, ix: usize, window, cx| {
                    this.thumb_scale = window.scale_factor();
                    this.render_virtual_item(ix, window, cx)
                }),
            )
            .size_full()
            .min_h_0();

            let active_toc = self.active_toc_index();
            let hovered_slot = self.toc_hovered_slot.or(self.toc_pinned_slot);
            let show_latest_pill = self.anchored_prompt.is_some() || !self.is_at_bottom();

            let timeline_bounds = Rc::clone(&self.timeline_bounds);
            let mut container = div()
                .id("chat-timeline-scroll")
                .a11y(
                    gpui_kit::Role::Log,
                    "chat.timeline",
                    "Conversation timeline",
                )
                .relative()
                .flex_1()
                .min_h_0()
                .w_full()
                .min_w_0()
                .overflow_hidden()
                .on_mouse_down(
                    gpui_kit::MouseButton::Left,
                    cx.listener(|view, _, _, _| {
                        view.selection_drag_active = true;
                    }),
                )
                .child(
                    gpui_kit::canvas(
                        move |bounds, _, _| {
                            timeline_bounds.set(Some(bounds));
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .size_full(),
                )
                .child(virtual_list);
            // The scrollbar and the jump pill stay above the composer the timeline runs under.
            let mut above_composer = div()
                .absolute()
                .top_0()
                .left_0()
                .right_0()
                .bottom(px(composer_height))
                .child(
                    div()
                        .absolute()
                        .inset_0()
                        .child(div().size_full().vertical_scrollbar(&list_state)),
                );

            if let Some(toc_overlay) = toc::render_toc_overlay(
                self.toc_entries(),
                active_toc,
                hovered_slot,
                &self.tokens,
                cx,
            ) {
                container = container.child(toc_overlay);
            }
            if show_latest_pill {
                above_composer =
                    above_composer.child(toc::render_scroll_to_bottom_pill(&self.tokens, cx));
            }
            container.child(above_composer).into_any_element()
        };

        let provider_banner = self.render_provider_banner(cx);
        let request_stack = self.render_request_stack(window, cx);
        let queue_tray = self.render_queue_tray(cx);
        let queue_menu = self.render_queue_menu(window, cx);

        // The lane floats over the timeline's bottom edge; the timeline pads its last row by the
        // measured height so the final message still scrolls fully above the card.
        let measured_height = Rc::clone(&self.composer_height);
        let mut composer_lane = div()
            .absolute()
            .bottom_0()
            .left_0()
            .right_0()
            .px(px(CHAT_LANE_PADDING_X_PX))
            .pt(px(8.0))
            .child(
                gpui_kit::canvas(
                    move |bounds, window, _| {
                        let height = f32::from(bounds.size.height);
                        if (measured_height.get() - height).abs() > 0.5 {
                            measured_height.set(height);
                            window.refresh();
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            );
        if let Some(error) = self.error_banner.as_deref() {
            composer_lane = composer_lane.child(self.render_error_banner(error, cx));
        } else if let Some(notice) = self.visible_notice() {
            composer_lane = composer_lane.child(self.render_notice_banner(notice));
        }
        let measured_width = Rc::clone(&self.sent_lane_px);
        composer_lane = composer_lane.child(
            div()
                .relative()
                .w_full()
                .max_w(px(CHAT_CONTENT_MAX_WIDTH_PX))
                .mx_auto()
                .child(
                    gpui_kit::canvas(
                        move |bounds, window, _| {
                            let width = f32::from(bounds.size.width);
                            if (measured_width.get() - width).abs() > 0.5 {
                                measured_width.set(width);
                                window.refresh();
                            }
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .size_full(),
                )
                .when_some(request_stack, |lane, stack| lane.child(stack))
                // The queued messages sit in a tray whose bottom edge tucks behind the composer.
                .when_some(queue_tray, |lane, tray| lane.child(tray))
                .child(self.composer.clone()),
        );

        let link_menu = {
            let tokens = self.tokens.clone();
            self.render_link_menu(window, &tokens, cx)
        };
        let link_preview = {
            let tokens = self.tokens.clone();
            self.render_link_preview(window, &tokens, cx)
        };
        div()
            .flex()
            .flex_col()
            .size_full()
            .min_h_0()
            .min_w_0()
            .relative()
            .on_mouse_move(
                cx.listener(|view, event: &gpui_kit::MouseMoveEvent, window, cx| {
                    view.update_selection_autoscroll(event, window, cx);
                }),
            )
            .on_mouse_up(
                gpui_kit::MouseButton::Left,
                cx.listener(|view, _, _, _| {
                    view.stop_selection_autoscroll();
                }),
            )
            .on_mouse_up_out(
                gpui_kit::MouseButton::Left,
                cx.listener(|view, _, _, _| {
                    view.stop_selection_autoscroll();
                }),
            )
            .child(div().absolute().inset_0().flex().flex_col().child(timeline))
            .when(!self.read_only, |root| root.child(composer_lane))
            .when_some(link_menu, |root, menu| root.child(menu))
            .when_some(queue_menu, |root, menu| root.child(menu))
            .when_some(link_preview, |root, card| root.child(card))
            .when_some(provider_banner, |root, banner| {
                root.child(
                    div()
                        .absolute()
                        .top_0()
                        .left_0()
                        .right_0()
                        .flex()
                        .justify_center()
                        .px(px(CHAT_LANE_PADDING_X_PX))
                        .pt(px(12.0))
                        .child(banner),
                )
            })
    }
}
