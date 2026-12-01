//! Work-log rows: folded/live work groups, thinking/tool rows, working row, and their formatting
//! helpers.

use conn_state::{ItemStatus, TimelineEntry};
use gpui_kit::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, px,
};

use super::cache::CachedRow;
use super::color::{hsla, hsla_alpha, muted_icon, prose_foreground};
use super::spinner::shimmer_text;
use super::{
    BODY_FONT_PX, BODY_LINE_HEIGHT_PX, ChatView, MONO_FONT_FAMILY, THINKING_ROW_PAD_PX,
    TIMELINE_INSET_PX, UI_FONT_PX, UI_LINE_HEIGHT_PX, WORK_ICON_GAP_PX, WORK_LABEL_INDENT_PX,
    WORK_ROW_MIN_HEIGHT_PX, ax_snippet, cards, icons, now_epoch_ms, timeline_spacing,
    work_icon_box,
};
use crate::a11y::ConnA11yExt as _;

impl ChatView {
    fn work_group_duration_ms(&self, rows: &[CachedRow]) -> Option<u64> {
        let mut min_start: Option<i64> = None;
        let mut max_end: Option<i64> = None;
        let mut single_run: Option<&str> = None;
        let mut multiple_runs = false;
        for row in rows {
            if let Some(timing) = self.entry_timings.get(row.entry.id()) {
                if let Some(start) = timing.started_at_ms {
                    min_start = Some(min_start.map_or(start, |cur| cur.min(start)));
                }
                if let Some(end) = timing.completed_at_ms {
                    max_end = Some(max_end.map_or(end, |cur| cur.max(end)));
                }
                if let Some(run_id) = timing.run_id.as_deref() {
                    match single_run {
                        None => single_run = Some(run_id),
                        Some(existing) if existing != run_id => multiple_runs = true,
                        Some(_) => {}
                    }
                }
            }
        }
        if let (Some(start), Some(end)) = (min_start, max_end)
            && end > start
        {
            return u64::try_from(end - start).ok();
        }
        if !multiple_runs
            && let Some(run_id) = single_run
            && let Some(run) = self.run_timings.get(run_id)
            && let (Some(start), Some(end)) = (run.started_at_ms, run.completed_at_ms)
            && end > start
        {
            return u64::try_from(end - start).ok();
        }
        None
    }

    /// Renders a turn's grouped thinking/tool work entries.
    ///
    /// - Settled groups collapse under Conn's `"Worked"` toggle header (`TurnFoldTimelineRow`).
    /// - Active groups match Conn's `LiveWorkEntryTimelineRow`: collapsed by default to the
    ///   latest wrapped thought preview + current tool action (no spinner, no chevron), and
    ///   clicking expands to reveal every step in the active turn.
    pub(super) fn render_work_group(
        &self,
        group_id: &str,
        rows: &[CachedRow],
        has_active: bool,
        continues_steer: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let manually_expanded = self.expanded_ids.contains(group_id);
        let toggle_id = group_id.to_owned();

        if has_active && !manually_expanded {
            return self.render_live_work_group(group_id, rows, cx);
        }

        let mut container = div().flex().flex_col().w_full().min_w_0();

        if !has_active {
            // Conn `TurnFoldTimelineRow`: `border-b border-(--shell-divider)! pb-2 pt-1`,
            // button `flex items-center gap-1 rounded-md px-1 text-sm leading-relaxed
            // text-muted-foreground hover:text-foreground`, `size-3.5` (14px) chevron.
            let duration_ms = self.work_group_duration_ms(rows);
            let interrupted = self.interrupted_run_id.as_deref().is_some_and(|run| {
                rows.iter().any(|r| {
                    self.entry_timings
                        .get(r.entry.id())
                        .and_then(|t| t.run_id.as_deref())
                        == Some(run)
                })
            });
            let worked_label = format_fold_label(duration_ms, interrupted, continues_steer);
            let worked_ax_id = SharedString::from(format!("chat.work-group.{group_id}"));
            let fold_btn = div()
                .id(SharedString::from(format!("fold-{group_id}")))
                .a11y_button(worked_ax_id, worked_label.clone())
                .aria_expanded(manually_expanded)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .px(px(TIMELINE_INSET_PX))
                .rounded(px(6.0))
                .cursor_pointer()
                .text_size(px(BODY_FONT_PX))
                .line_height(px(BODY_LINE_HEIGHT_PX))
                .text_color(hsla(self.tokens.muted_foreground))
                .hover(|s| s.text_color(hsla(self.tokens.foreground)))
                .on_click(cx.listener(move |view, _, _, cx| {
                    view.toggle_expanded(&toggle_id, cx);
                }))
                .child(worked_label)
                .child(icons::icon(
                    if manually_expanded {
                        icons::CARET_DOWN
                    } else {
                        icons::CARET_RIGHT
                    },
                    14.0,
                    hsla(self.tokens.muted_foreground),
                ));

            // Collapsed or expanded, a divider separates the "Worked for" header from what
            // follows (Nick, 2026-11-26: the collapsed header reads better with its line).
            #[cfg(test)]
            let fold_btn = gpui_kit::TestSupportExt::test_support(fold_btn);
            let header = self.divider_header(
                SharedString::from(format!("work-header-{group_id}")),
                div().flex().flex_row().items_center().child(fold_btn),
            );
            container = container.child(header);
        } else {
            // Active group explicitly expanded by clicking the live summary: offer a quiet collapse toggle.
            let collapse_btn = div()
                .id(SharedString::from(format!("fold-live-{group_id}")))
                .a11y_button(
                    SharedString::from(format!("chat.work-group.{group_id}")),
                    "Collapse live steps",
                )
                .aria_expanded(true)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .px(px(TIMELINE_INSET_PX))
                .py(px(2.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .text_size(px(UI_FONT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .text_color(hsla(self.tokens.muted_foreground))
                .hover(|s| s.text_color(hsla(self.tokens.foreground)))
                .on_click(cx.listener(move |view, _, _, cx| {
                    view.toggle_expanded(&toggle_id, cx);
                }))
                .child(format!("Hide {} steps", rows.len()))
                .child(icons::icon(
                    icons::CARET_DOWN,
                    12.0,
                    hsla(self.tokens.muted_foreground),
                ));
            container = container.child(div().flex().flex_row().items_center().child(collapse_btn));
        }

        if manually_expanded && !rows.is_empty() {
            if has_active {
                let mut list = div().flex().flex_col().w_full().min_w_0().pt(px(4.0));
                for row in rows {
                    list = list.child(self.render_work_entry(row, true, cx));
                }
                container = container.child(list);
            } else {
                // Settled expanded log: leading divider, subtle per-step dividers, and trailing
                // divider (matching mobile's `WorkGroupCard`), spaced cleanly from the header.
                let divider = hsla_alpha(self.tokens.shell_divider, 0.7);
                let top_gap = timeline_spacing::DIVIDER_GAP_PX
                    - timeline_spacing::BODY_INK_BOTTOM_PX
                    - timeline_spacing::BODY_INK_TOP_PX;
                let mut list = div()
                    .flex()
                    .flex_col()
                    .w_full()
                    .min_w_0()
                    .mt(px(top_gap))
                    .border_t_1()
                    .border_b_1()
                    .border_color(divider);
                for (idx, row) in rows.iter().enumerate() {
                    let mut item = div().w_full().min_w_0().py(px(6.0));
                    if idx > 0 {
                        item = item.border_t_1().border_color(divider);
                    }
                    list = list.child(item.child(self.render_work_entry(row, false, cx)));
                }
                container = container.child(list);
            }
        }

        container.into_any_element()
    }

    /// A "Worked for" or "Working for" header label (see `timeline_spacing`).
    pub(super) fn divider_header(&self, id: SharedString, label: impl IntoElement) -> AnyElement {
        let header = div().id(id).w_full().min_w_0().child(label);
        #[cfg(test)]
        let header = gpui_kit::TestSupportExt::test_support(header);
        header.into_any_element()
    }

    /// Renders Conn's `LiveWorkEntryTimelineRow`: 1:1 port of `MessagesTimeline.logic.ts:1540-1575`
    /// and `TimelineWorkGroupRows.tsx:488-580`:
    /// - Row 1 (if any reasoning entry has text): static brain icon + frozen `liveThoughtLine`
    ///   (bold opening heading or first sentence only — never mutates as later sentences stream).
    /// - Row 2 (`LiveActivityRow`): latest running entry (or latest entry if none currently
    ///   running), shimmering continuously while the turn is active (`latestToolKeepsActivityLive`
    ///   keeps completed tools shimmering between steps, and renders shimmering `"Thinking"`
    ///   when the latest entry is that reasoning item).
    fn render_live_work_group(
        &self,
        group_id: &str,
        rows: &[CachedRow],
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let toggle_id = group_id.to_owned();
        let muted = hsla(self.tokens.muted_foreground);
        let icon_muted = muted_icon(&self.tokens);
        let destructive = hsla(self.tokens.destructive);
        let bright_fg = hsla(self.tokens.foreground);

        // Conn `latestThoughtEntry`: most recent reasoning entry with non-empty text.
        let latest_thought = rows.iter().rev().find_map(|row| match &row.entry {
            TimelineEntry::Thinking { id, text, .. } => {
                let preview = live_thought_preview(text)?;
                Some((id.as_str(), preview))
            }
            _ => None,
        });

        // Conn `latestRunningToolEntry ?? latestVisibleToolEntry`:
        let latest_running = rows
            .iter()
            .rev()
            .map(|r| &r.entry)
            .find(|entry| match entry {
                TimelineEntry::Tool { status, .. } => matches!(status, ItemStatus::Running),
                TimelineEntry::Thinking { streaming, .. } => *streaming,
                _ => false,
            });
        let active_entry = latest_running.or_else(|| rows.last().map(|r| &r.entry));

        let mut col = div()
            .id(SharedString::from(format!("live-work-{group_id}")))
            .a11y_button(
                SharedString::from(format!("chat.work-group.{group_id}")),
                "Expand live work steps",
            )
            .aria_expanded(false)
            .flex()
            .flex_col()
            .gap(px(4.0))
            .w_full()
            .min_w_0()
            .rounded(px(6.0))
            .cursor_pointer()
            .on_click(cx.listener(move |view, _, _, cx| {
                view.toggle_expanded(&toggle_id, cx);
            }));

        if let Some((thought_id, ref thought_text)) = latest_thought {
            // Conn `WorkLogRow wrapLabel`: `items-start gap-1.5 min-h-6 text-sm leading-relaxed`.
            col = col.child(
                div()
                    .id(SharedString::from(format!("live-thought-{thought_id}")))
                    .a11y_group(
                        format!("timeline.work.{thought_id}.live"),
                        format!("Thought: {}", ax_snippet(thought_text)),
                    )
                    .flex()
                    .flex_row()
                    .items_start()
                    .gap(px(WORK_ICON_GAP_PX))
                    .w_full()
                    .min_w_0()
                    .min_h(px(WORK_ROW_MIN_HEIGHT_PX))
                    .px(px(TIMELINE_INSET_PX))
                    .child(work_icon_box(
                        SharedString::from(format!("live-thought-icon-{thought_id}")),
                        icons::icon(icons::BRAIN, 16.0, icon_muted),
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(BODY_FONT_PX))
                            .line_height(px(BODY_LINE_HEIGHT_PX))
                            .text_color(muted)
                            .child(thought_text.clone()),
                    ),
            );
        }

        if let Some(entry) = active_entry {
            match entry {
                TimelineEntry::Tool {
                    id,
                    kind,
                    title,
                    status,
                    ..
                } => {
                    let rel_title = self.relative_title(title);
                    let shown_title = icons::tool_display_title(kind, &rel_title).into_owned();
                    let ax_label = tool_ax_label(kind, &shown_title, *status);
                    let failed = matches!(status, ItemStatus::Failed);
                    // Conn `latestToolKeepsActivityLive`: active when running OR succeeded during
                    // an active turn (so shimmer stays alive between consecutive tool calls).
                    let shimmer = self.working && !failed;
                    let icon_path = if failed {
                        icons::ERROR_CIRCLE
                    } else {
                        icons::tool_icon_path(kind, &rel_title)
                    };
                    let (ic_color, text_color) = if failed {
                        (destructive, destructive)
                    } else {
                        (icon_muted, muted)
                    };
                    let label_el: AnyElement = if shimmer {
                        shimmer_text(&shown_title, muted, bright_fg).into_any_element()
                    } else {
                        shown_title.into_any_element()
                    };
                    col = col.child(
                        div()
                            .id(SharedString::from(format!("live-tool-{id}")))
                            .a11y_group(format!("timeline.work.{id}.live"), ax_label)
                            .flex()
                            .flex_row()
                            .items_start()
                            .gap(px(WORK_ICON_GAP_PX))
                            .w_full()
                            .min_w_0()
                            .min_h(px(WORK_ROW_MIN_HEIGHT_PX))
                            .px(px(TIMELINE_INSET_PX))
                            .child(work_icon_box(
                                SharedString::from(format!("live-tool-icon-{id}")),
                                icons::icon(icon_path, 16.0, ic_color),
                            ))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .mt(px((24.0 - BODY_LINE_HEIGHT_PX) / 2.0))
                                    .overflow_hidden()
                                    .text_ellipsis()
                                    .whitespace_nowrap()
                                    .text_size(px(BODY_FONT_PX))
                                    .line_height(px(BODY_LINE_HEIGHT_PX))
                                    .text_color(text_color)
                                    .child(label_el),
                            ),
                    );
                }
                TimelineEntry::Thinking { id, streaming, .. } => {
                    // Conn `thoughtIsStatus`: when `row.entry === row.thought` (or thought has no
                    // preview text yet), row 2 shows shimmering `"Thinking"` while active.
                    let thought_is_status = latest_thought.is_none()
                        || latest_thought
                            .as_ref()
                            .is_some_and(|(tid, _)| *tid == id.as_str());
                    if thought_is_status {
                        let shimmer = self.working || *streaming;
                        let label_el: AnyElement = if shimmer {
                            shimmer_text("Thinking", muted, bright_fg).into_any_element()
                        } else {
                            "Thought".into_any_element()
                        };
                        let status_row = div()
                            .id(SharedString::from(format!("live-status-{id}")))
                            .a11y_group(
                                format!("timeline.work.{id}.live"),
                                if shimmer { "Thinking" } else { "Thought" },
                            )
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(WORK_ICON_GAP_PX))
                            .w_full()
                            .min_w_0()
                            .min_h(px(WORK_ROW_MIN_HEIGHT_PX))
                            .px(px(TIMELINE_INSET_PX))
                            .child(work_icon_box(
                                SharedString::from(format!("live-status-icon-{id}")),
                                icons::icon(icons::BRAIN, 16.0, icon_muted),
                            ))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_size(px(BODY_FONT_PX))
                                    .line_height(px(BODY_LINE_HEIGHT_PX))
                                    .text_color(muted)
                                    .child(label_el),
                            );
                        #[cfg(test)]
                        let status_row = gpui_kit::TestSupportExt::test_support(status_row);
                        col = col.child(status_row);
                    }
                }
                _ => {}
            }
        }

        col.into_any_element()
    }

    /// A work row. `live` is false in a settled group: its reasoning shows as settled even when
    /// the server has not closed it yet (a steer or a new message came after it).
    fn render_work_entry(
        &self,
        row: &CachedRow,
        live: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        match &row.entry {
            TimelineEntry::Thinking {
                id,
                text,
                streaming,
            } => self.render_thinking_row(id, text, *streaming && live, cx),
            TimelineEntry::Tool {
                id,
                kind,
                title,
                detail,
                status,
                output_omitted,
            } => {
                let title = self.relative_title(title);
                self.render_tool_row(
                    id,
                    kind,
                    &title,
                    detail.as_deref(),
                    *status,
                    *output_omitted,
                    cx,
                )
            }
            _ => div().into_any_element(),
        }
    }

    fn render_thinking_row(
        &self,
        id: &str,
        text: &str,
        streaming: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let expanded = self.expanded_ids.contains(id);
        let toggle_id = id.to_owned();
        let trimmed = text.trim();
        let has_body = !trimmed.is_empty();
        let preview_line = trimmed
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(str::trim);
        let label = if expanded || preview_line.is_none() {
            if streaming { "Thinking" } else { "Thought" }.to_owned()
        } else {
            preview_line.unwrap_or("Thought").to_owned()
        };

        let leading: AnyElement =
            icons::icon(icons::BRAIN, 16.0, muted_icon(&self.tokens)).into_any_element();
        let muted = hsla(self.tokens.muted_foreground);
        let bright_fg = hsla(self.tokens.foreground);
        let label_el: AnyElement = if streaming {
            shimmer_text(&label, muted, bright_fg).into_any_element()
        } else {
            label.into_any_element()
        };

        let ax_label = format!(
            "{}: {}",
            if streaming { "Thinking" } else { "Thought" },
            ax_snippet(preview_line.unwrap_or_default())
        );
        let ax_id = format!("timeline.work.{id}");
        // Conn `WorkLogRow`: `min-h-6` (24px), `gap-1.5` (6px), `px-0.5`, `24px` icon box, `text-sm leading-relaxed`.
        let mut line = div()
            .id(SharedString::from(format!("thinking-{id}")))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(WORK_ICON_GAP_PX))
            .w_full()
            .min_w_0()
            .min_h(px(WORK_ROW_MIN_HEIGHT_PX))
            .px(px(TIMELINE_INSET_PX))
            .rounded(px(6.0))
            .cursor_pointer()
            .text_size(px(BODY_FONT_PX))
            .line_height(px(BODY_LINE_HEIGHT_PX))
            .text_color(muted)
            .hover(|s| s.text_color(hsla(self.tokens.foreground)))
            .on_click(cx.listener(move |view, _, _, cx| {
                view.toggle_expanded(&toggle_id, cx);
            }))
            .child(work_icon_box(
                SharedString::from(format!("thinking-icon-{id}")),
                leading,
            ))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .text_ellipsis()
                    .whitespace_nowrap()
                    .child(label_el),
            );

        line = if has_body {
            line.a11y_button(ax_id.clone(), ax_label)
                .aria_expanded(expanded)
        } else {
            line.a11y_group(ax_id.clone(), ax_label)
        };
        if has_body {
            line = line.child(
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(16.0))
                    .flex_none()
                    .child(icons::icon(
                        if expanded {
                            icons::CARET_DOWN
                        } else {
                            icons::CARET_RIGHT
                        },
                        12.0,
                        muted_icon(&self.tokens),
                    )),
            );
        }

        #[cfg(test)]
        let line = gpui_kit::TestSupportExt::test_support(line);
        let mut container = div().flex().flex_col().w_full().min_w_0().child(line);
        if expanded && has_body {
            // Conn `WorkLogDetails kind="text"`: `ms-7` (28px), `px-0.5 py-1`.
            container = container.child(
                div()
                    .id(SharedString::from(format!("thinking-detail-{id}")))
                    .a11y_group(format!("{ax_id}.detail"), "Thought details")
                    .ml(px(WORK_LABEL_INDENT_PX))
                    .px(px(TIMELINE_INSET_PX))
                    .py(px(4.0))
                    .text_size(px(BODY_FONT_PX))
                    .line_height(px(BODY_LINE_HEIGHT_PX))
                    .text_color(prose_foreground(&self.tokens))
                    .child(trimmed.to_owned()),
            );
        }
        container.into_any_element()
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors the Conn component props one to one"
    )]
    fn render_tool_row(
        &self,
        id: &str,
        kind: &str,
        title: &str,
        detail: Option<&str>,
        status: ItemStatus,
        output_omitted: bool,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let expanded = self.expanded_ids.contains(id);
        let toggle_id = id.to_owned();
        // An omitted output fetches lazily on expand (`turnItemNeedsDetailFetch`).
        let fetched = self.fetched_details.get(id);
        let fetched_text: Option<String> = match fetched {
            Some(cards::DetailFetch::Loaded(Some(text))) => Some(text.clone()),
            Some(cards::DetailFetch::Loading) => Some("Loading output…".to_owned()),
            Some(cards::DetailFetch::Failed(err)) => Some(format!("Could not load output: {err}")),
            Some(cards::DetailFetch::Loaded(None)) | None => None,
        };
        let detail_owned: Option<String> = fetched_text.or_else(|| detail.map(str::to_owned));
        let detail = detail_owned.as_deref();
        let has_detail = output_omitted || detail.is_some_and(|d| !d.trim().is_empty());

        let muted = hsla(self.tokens.muted_foreground);
        let bright_fg = hsla(self.tokens.foreground);
        let (icon_color, title_color) = match status {
            ItemStatus::Failed => (hsla(self.tokens.destructive), hsla(self.tokens.destructive)),
            ItemStatus::Running | ItemStatus::Completed => (muted_icon(&self.tokens), muted),
        };
        let shown_title = icons::tool_display_title(kind, title);
        let title_el: AnyElement = if matches!(status, ItemStatus::Running) {
            shimmer_text(&shown_title, muted, bright_fg).into_any_element()
        } else {
            shown_title.to_string().into_any_element()
        };

        let leading: AnyElement = match status {
            ItemStatus::Failed => {
                icons::icon(icons::ERROR_CIRCLE, 16.0, icon_color).into_any_element()
            }
            ItemStatus::Running | ItemStatus::Completed => {
                icons::icon(icons::tool_icon_path(kind, title), 16.0, icon_color).into_any_element()
            }
        };

        let ax_id = format!("timeline.work.{id}");
        let ax_label = tool_ax_label(kind, &shown_title, status);
        // Conn `WorkLogRow`: `min-h-6` (24px), `gap-1.5` (6px), `px-0.5`, `24px` icon box, `text-sm leading-relaxed`.
        let mut line = div()
            .id(SharedString::from(format!("tool-{id}")))
            .flex()
            .flex_row()
            // Icon sits at the first line, like web's baseline-aligned `WorkLogLine`.
            .items_start()
            .gap(px(WORK_ICON_GAP_PX))
            .w_full()
            .min_w_0()
            .min_h(px(WORK_ROW_MIN_HEIGHT_PX))
            .px(px(TIMELINE_INSET_PX))
            .rounded(px(6.0))
            .text_size(px(BODY_FONT_PX))
            .line_height(px(BODY_LINE_HEIGHT_PX))
            .child(work_icon_box(
                SharedString::from(format!("tool-icon-{id}")),
                leading,
            ))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    // Centres the text line in the 24px icon box, as `items_center` did.
                    .mt(px((24.0 - BODY_LINE_HEIGHT_PX) / 2.0))
                    .overflow_hidden()
                    .text_ellipsis()
                    .whitespace_nowrap()
                    .text_color(title_color)
                    .child(title_el),
            );

        line = if has_detail {
            line.a11y_button(ax_id.clone(), ax_label)
                .aria_expanded(expanded)
        } else {
            line.a11y_group(ax_id.clone(), ax_label)
        };
        if has_detail {
            line = line
                .cursor_pointer()
                .hover(|s| s.text_color(hsla(self.tokens.foreground)))
                .on_click(cx.listener(move |view, _, _, cx| {
                    if output_omitted && !view.expanded_ids.contains(&toggle_id) {
                        view.fetch_omitted_detail(&toggle_id, cx);
                    }
                    view.toggle_expanded(&toggle_id, cx);
                }))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_center()
                        .size(px(16.0))
                        .flex_none()
                        // Centres the caret in the 24px first line.
                        .mt(px(4.0))
                        .child(icons::icon(
                            if expanded {
                                icons::CARET_DOWN
                            } else {
                                icons::CARET_RIGHT
                            },
                            12.0,
                            muted_icon(&self.tokens),
                        )),
                );
        }

        #[cfg(test)]
        let line = gpui_kit::TestSupportExt::test_support(line);
        let mut container = div().flex().flex_col().w_full().min_w_0().child(line);
        if expanded && let Some(detail_text) = detail.filter(|d| !d.trim().is_empty()) {
            // Conn `WorkLogDetails kind="panel"` + `toolCallExpandedBodyClassName`:
            // indented under label (`30px`), monospace `11.5px` / `18px`, `muted_foreground`.
            container = container.child(
                div()
                    .id(SharedString::from(format!("tool-detail-{id}")))
                    .a11y_group(
                        format!("{ax_id}.detail"),
                        format!("Details: {}", ax_snippet(title)),
                    )
                    .ml(px(WORK_LABEL_INDENT_PX))
                    .mt(px(2.0))
                    .mb(px(6.0))
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .bg(hsla(self.tokens.code_background))
                    .border_1()
                    .border_color(hsla(self.tokens.shell_divider))
                    .font_family(MONO_FONT_FAMILY)
                    .text_size(px(11.5))
                    .line_height(px(18.0))
                    .text_color(hsla(self.tokens.muted_foreground))
                    .child(detail_text.to_owned()),
            );
        }
        container.into_any_element()
    }

    /// Renders Conn's `WorkingTimelineRow`: `border-b border-(--shell-divider)! pb-2 pt-1`,
    /// `h-6 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums` — plain `"Working for 44s"`
    /// text with no spinner, plus Conn's `ThinkingTimelineRow` (brain icon + shimmering `"Thinking"`)
    /// when no active work group has arrived yet.
    pub(super) fn render_working_row(&self) -> AnyElement {
        let label = self
            .working_started_at_ms
            .map(|start| {
                let elapsed_ms = (now_epoch_ms() - start).max(0) as u64;
                format_working_elapsed(elapsed_ms)
            })
            .unwrap_or_else(|| "Working...".to_owned());
        let has_live_work_group = self.has_live_work_group();
        let muted = hsla(self.tokens.muted_foreground);
        let icon_muted = muted_icon(&self.tokens);
        let bright_fg = hsla(self.tokens.foreground);

        let working_label = div()
            .id("timeline-working")
            .a11y_group("timeline.working", label.clone())
            .flex()
            .flex_row()
            .items_center()
            .px(px(TIMELINE_INSET_PX))
            .text_size(px(BODY_FONT_PX))
            .line_height(px(BODY_LINE_HEIGHT_PX))
            .text_color(muted)
            .child(label);
        #[cfg(test)]
        let working_label = gpui_kit::TestSupportExt::test_support(working_label);
        let mut col = div().flex().flex_col().w_full().min_w_0().child(
            self.divider_header(SharedString::from("timeline-working-header"), working_label),
        );

        if !has_live_work_group {
            let thinking = div()
                .id("timeline-thinking")
                .flex()
                .flex_row()
                .items_center()
                .gap(px(WORK_ICON_GAP_PX))
                .w_full()
                .min_w_0()
                .min_h(px(WORK_ROW_MIN_HEIGHT_PX))
                // Match the paragraph gap under the "Working for" label.
                .pt(px(
                    timeline_spacing::DIVIDER_GAP_PX
                        - timeline_spacing::BODY_INK_BOTTOM_PX
                        - timeline_spacing::WORK_ROW_INK_TOP_PX
                ))
                .pb(px(THINKING_ROW_PAD_PX))
                .px(px(TIMELINE_INSET_PX))
                .child(work_icon_box(
                    SharedString::from("working-thinking-icon"),
                    icons::icon(icons::BRAIN, 16.0, icon_muted),
                ))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(px(BODY_FONT_PX))
                        .line_height(px(BODY_LINE_HEIGHT_PX))
                        .text_color(muted)
                        .child(shimmer_text("Thinking", muted, bright_fg)),
                );
            #[cfg(test)]
            let thinking = gpui_kit::TestSupportExt::test_support(thinking);
            col = col.child(thinking);
        }

        col.into_any_element()
    }
}

/// AX label of a work-log tool row: the kind (when the title does not say it) plus the title.
fn tool_ax_label(kind: &str, title: &str, status: ItemStatus) -> String {
    let title = ax_snippet(title);
    let mut label = match kind {
        "command" => format!("Command: {title}"),
        "web_search" => format!("Web search: {title}"),
        "subagent" => format!("Subagent: {title}"),
        "dynamic_tool" | "tool" | "mcp" => format!("Tool: {title}"),
        "file_change" | "file_read" | "read" | "file_search" | "todo_list" | "thread_created"
        | "approval" | "secret_request" | "link_request" => title,
        _ => format!("Tool: {title}"),
    };
    if matches!(status, ItemStatus::Failed) {
        label.push_str(" (failed)");
    }
    label
}

/// Formats Conn's live `WorkingTimelineRow` header (`Working for 44s` / `Working for 1m 12s`).
#[must_use]
fn format_working_elapsed(elapsed_ms: u64) -> String {
    let secs = elapsed_ms / 1000;
    if secs < 60 {
        format!("Working for {secs}s")
    } else {
        let mins = secs / 60;
        let rem = secs % 60;
        if rem == 0 {
            format!("Working for {mins}m")
        } else {
            format!("Working for {mins}m {rem}s")
        }
    }
}

/// 1:1 port of Conn's `liveThoughtLine` (`packages/client-runtime/src/work-log/presentation.ts:765-778`):
/// a bold-only opening line (Codex summary heading) wins; otherwise strips lightweight Markdown
/// and cuts after the FIRST sentence (`.`, `?`, `!` + optional closing quote/paren followed by
/// whitespace), so the preview stays frozen once the opening sentence is complete.
#[must_use]
fn live_thought_preview(markdown: &str) -> Option<String> {
    let trimmed = markdown.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Check bold-only opening line: `^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)`.
    let first_line = trimmed.lines().next().unwrap_or("").trim();
    let heading = first_line
        .strip_prefix("**")
        .and_then(|rest| rest.strip_suffix("**"))
        .filter(|inner| !inner.is_empty() && !inner.contains('*'));

    let source = heading.unwrap_or(trimmed);
    let stripped_links = strip_markdown_links(source);
    let cleaned = stripped_links
        .lines()
        .map(strip_markdown_line_prefix)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .replace("**", "")
        .replace("~~", "")
        .replace('`', "");
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if heading.is_some() {
        return Some(collapsed);
    }

    // Cut after the first `.`, `?`, or `!` (plus optional closing quote/paren) followed by space.
    let bytes = collapsed.as_bytes();
    let mut chars = collapsed.char_indices().peekable();
    while let Some((idx, ch)) = chars.next() {
        if matches!(ch, '.' | '?' | '!') {
            let mut end = idx + ch.len_utf8();
            if let Some(&(next_idx, next_ch)) = chars.peek()
                && matches!(next_ch, '"' | '\'' | '\u{201D}' | '\u{2019}' | ')')
            {
                end = next_idx + next_ch.len_utf8();
                chars.next();
            }
            if bytes.get(end).is_some_and(u8::is_ascii_whitespace) {
                return Some(collapsed[..end].to_owned());
            }
        }
    }
    Some(collapsed)
}

fn strip_markdown_line_prefix(line: &str) -> &str {
    let s = line.trim();
    if let Some(rest) = s.strip_prefix('#') {
        let rest = rest.trim_start_matches('#');
        if let Some(after) = rest.strip_prefix(' ').or_else(|| rest.strip_prefix('\t')) {
            return after.trim();
        }
    }
    if let Some(rest) = s
        .strip_prefix("- ")
        .or_else(|| s.strip_prefix("* "))
        .or_else(|| s.strip_prefix("+ "))
    {
        return rest.trim();
    }
    let digits = s.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0
        && s.as_bytes().get(digits) == Some(&b'.')
        && s.as_bytes()
            .get(digits + 1)
            .is_some_and(u8::is_ascii_whitespace)
    {
        return s[digits + 2..].trim();
    }
    s
}

fn strip_markdown_links(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(open_bracket) = rest.find('[') {
        let is_image = open_bracket > 0 && rest.as_bytes()[open_bracket - 1] == b'!';
        let prefix_end = if is_image {
            open_bracket - 1
        } else {
            open_bracket
        };
        if let Some(close_bracket_rel) = rest[open_bracket + 1..].find("](") {
            let label_start = open_bracket + 1;
            let label_end = label_start + close_bracket_rel;
            if let Some(close_paren_rel) = rest[label_end + 2..].find(')') {
                out.push_str(&rest[..prefix_end]);
                out.push_str(&rest[label_start..label_end]);
                rest = &rest[label_end + 2 + close_paren_rel + 1..];
                continue;
            }
        }
        out.push_str(&rest[..open_bracket + 1]);
        rest = &rest[open_bracket + 1..];
    }
    out.push_str(rest);
    out
}

/// Conn's turn-fold label (`MessagesTimeline.logic.ts:1176-1213`): `Worked for <d>`,
/// `You stopped after <d>` for the interrupted latest run, `Continued for <d>` after a steer,
/// and the bare `Worked` / `You stopped this response` / `Continued` without a duration.
#[must_use]
fn format_fold_label(duration_ms: Option<u64>, interrupted: bool, continues_steer: bool) -> String {
    let duration = duration_ms.map(conn_state::format_duration);
    match (continues_steer, interrupted, duration) {
        (true, _, Some(d)) => format!("Continued for {d}"),
        (true, _, None) => "Continued".to_owned(),
        (false, true, Some(d)) => format!("You stopped after {d}"),
        (false, true, None) => "You stopped this response".to_owned(),
        (false, false, Some(d)) => format!("Worked for {d}"),
        (false, false, None) => "Worked".to_owned(),
    }
}

#[cfg(test)]
mod worked_label_tests {
    use conn_state::{ItemStatus, ThreadState, TimelineEntry};

    use super::super::ax_snippet;
    use super::super::thread_sync::latest_actionable_plan_markdown;
    use super::{format_fold_label, format_working_elapsed, live_thought_preview, tool_ax_label};

    #[test]
    fn formats_worked_duration_labels() {
        assert_eq!(
            format_fold_label(None, false, false),
            "Worked",
            "missing duration"
        );
        assert_eq!(format_fold_label(Some(50), false, false), "Worked for 1s");
        assert_eq!(
            format_fold_label(Some(7_500), false, false),
            "Worked for 8s"
        );
        assert_eq!(
            format_fold_label(Some(2_000), false, false),
            "Worked for 2s"
        );
        assert_eq!(
            format_fold_label(Some(42_400), false, false),
            "Worked for 42s"
        );
        assert_eq!(
            format_fold_label(Some(59_600), false, false),
            "Worked for 1m"
        );
        assert_eq!(
            format_fold_label(Some(134_000), false, false),
            "Worked for 2m 14s"
        );
        assert_eq!(
            format_fold_label(Some(3_725_000), false, false),
            "Worked for 1h 2m 5s"
        );
        assert_eq!(
            format_fold_label(Some(12_000), true, false),
            "You stopped after 12s"
        );
        assert_eq!(
            format_fold_label(None, true, false),
            "You stopped this response"
        );
        assert_eq!(
            format_fold_label(Some(4_000), false, true),
            "Continued for 4s"
        );
        assert_eq!(format_fold_label(None, true, true), "Continued");
    }

    #[test]
    fn work_log_ax_labels_name_the_kind_and_text() {
        use conn_state::ItemStatus::{Completed, Failed};

        assert_eq!(
            tool_ax_label("command", "curl -s x\nsecond line", Completed),
            "Command: curl -s x"
        );
        assert_eq!(
            tool_ax_label("file_read", "Read /tmp/a.jpg", Completed),
            "Read /tmp/a.jpg"
        );
        assert_eq!(
            tool_ax_label("dynamic_tool", "mcp__t3-code__delegate_task", Failed),
            "Tool: mcp__t3-code__delegate_task (failed)"
        );
        assert_eq!(ax_snippet(&"é".repeat(130)).chars().count(), 121);
    }

    #[test]
    fn formats_working_elapsed_and_live_thought_preview() {
        assert_eq!(format_working_elapsed(0), "Working for 0s");
        assert_eq!(format_working_elapsed(44_200), "Working for 44s");
        assert_eq!(format_working_elapsed(120_000), "Working for 2m");
        assert_eq!(format_working_elapsed(134_000), "Working for 2m 14s");

        assert_eq!(live_thought_preview("   "), None);
        assert_eq!(
            live_thought_preview("**Checking composer layout**\n\nMore details follow here."),
            Some("Checking composer layout".to_owned())
        );
        assert_eq!(
            live_thought_preview(
                "First **sentence** with `code`. Second sentence should never mutate the preview."
            ),
            Some("First sentence with code.".to_owned())
        );
        assert_eq!(
            live_thought_preview("First paragraph.\n\nSecond paragraph should not replace first."),
            Some("First paragraph.".to_owned())
        );
    }

    #[test]
    fn resolves_latest_actionable_plan_markdown() {
        let mut thread = ThreadState::new("t-plan");
        thread.entries.push(TimelineEntry::ProposedPlan {
            id: "plan-1".to_owned(),
            run_id: Some("run-1".to_owned()),
            title: "Plan".to_owned(),
            markdown: "# Plan\n\nDo the work".to_owned(),
            streaming: false,
            status: ItemStatus::Completed,
            created_at: None,
        });
        assert_eq!(
            latest_actionable_plan_markdown(&thread, false).as_deref(),
            Some("# Plan\n\nDo the work"),
            "idle thread with trailing proposed plan should offer follow-up actions"
        );
        assert_eq!(
            latest_actionable_plan_markdown(&thread, true),
            None,
            "working thread must hide plan follow-up actions"
        );
        thread.entries.push(TimelineEntry::User {
            id: "user-2".to_owned(),
            text: "Go ahead".to_owned(),
            created_by_agent: false,
            sender: None,
            created_at: None,
            attachments: Vec::new(),
            is_steer: false,
            review_comments: Vec::new(),
            run_id: Some("run-2".to_owned()),
        });
        assert_eq!(
            latest_actionable_plan_markdown(&thread, false),
            None,
            "subsequent user turn clears prior plan follow-up"
        );
    }
}

#[cfg(test)]
mod left_align_tests {
    use conn_state::{ItemStatus, ThreadState, TimelineEntry};
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, TestAppContext};

    use super::super::{WORK_ICON_PX, inline_code};

    const GROUP: &str = "work-group-think-1";

    fn thread() -> ThreadState {
        let mut thread = ThreadState::new("thread-selected");
        thread.synchronized = true;
        thread.entries = vec![
            TimelineEntry::Thinking {
                id: "think-1".to_owned(),
                text: "Reading the thread layout first.".to_owned(),
                streaming: false,
            },
            TimelineEntry::Tool {
                id: "tool-1".to_owned(),
                kind: "command".to_owned(),
                title: "cargo test".to_owned(),
                detail: Some("test result: ok".to_owned()),
                status: ItemStatus::Completed,
                output_omitted: false,
            },
            TimelineEntry::Assistant {
                id: "answer-1".to_owned(),
                markdown: "`inline_code` starts this paragraph, then plain words follow."
                    .to_owned(),
                streaming: false,
                created_at: None,
                run_id: None,
                status: ItemStatus::Completed,
            },
        ];
        thread
    }

    /// The header text, its divider, the assistant paragraph, an inline code chip and the work-log
    /// row icons all start at one x, and the header divider and row end at one x.
    #[gpui_kit::test]
    fn divider_text_chip_and_row_icons_share_one_left_edge(cx: &mut TestAppContext) {
        let (window, app) = crate::ui_tests::mount_app(cx);
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.set_shell(crate::ui_tests::kitchen_sink_shell(), cx);
                app.set_thread_for_test("thread-selected".to_owned(), thread(), cx);
            });
        });
        let chat = app.read_with(cx, |app, _| app.chat_for_test());
        chat.update(cx, |chat, cx| chat.toggle_expanded(GROUP, cx));
        cx.run_until_parked();
        inline_code::painted_chips::take();
        // The first layout measures the lane, the next two lay the rows out with it.
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, window, cx| window.render_frame(cx));
            cx.run_until_parked();
        }

        cx.update_window(window, |_, window, _| {
            let header = window.find(format!("work-header-{GROUP}")).bounds();
            let fold = window.find(format!("fold-{GROUP}")).bounds();
            let paragraph = window.find("assistant-text-answer-1").bounds();
            let thought_icon = window.find("thinking-icon-think-1").bounds();
            let tool_icon = window.find("tool-icon-tool-1").bounds();
            let left = header.left();
            let near = |name: &str, x: gpui_kit::Pixels| {
                assert!(
                    f32::from((x - left).abs()) < 0.01,
                    "{name} starts at {x:?}, the divider at {left:?}"
                );
            };
            near("header text", fold.left());
            near("assistant paragraph", paragraph.left());
            near("reasoning row icon", thought_icon.left());
            near("tool row icon", tool_icon.left());
            assert_eq!(thought_icon.size.width, gpui_kit::px(WORK_ICON_PX));
            // The right edges line up with the divider's right end.
            let thought_row = window.find("thinking-think-1").bounds();
            let tool_row = window.find("tool-tool-1").bounds();
            let right = header.right();
            for (name, edge) in [
                ("paragraph", paragraph.right()),
                ("reasoning row", thought_row.right()),
                ("tool row", tool_row.right()),
            ] {
                assert!(
                    f32::from((edge - right).abs()) < 0.01,
                    "{name} ends at {edge:?}, the divider at {right:?}"
                );
            }
            let chips = inline_code::painted_chips::take();
            assert!(
                !chips.is_empty(),
                "the paragraph paints an inline code chip"
            );
            let (chip_left, ..) = chips[chips.len() - 1];
            near("inline code chip", chip_left);
        })
        .expect("a window");
    }
}
