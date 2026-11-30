//! The Task detail view: breadcrumb header, key-value metadata, line tabs (Brief, Subtasks,
//! Agents), Markdown brief renderer, subtask rows, and agent rows.
//!
//! Port of `apps/web/src/orbit/tasks/TaskDetail.tsx`.

use crate::a11y::ConnA11yExt as _;
use std::cell::Cell;
use std::collections::HashSet;
use std::rc::Rc;

use conn_desktop::orbit::board::tasks_error_notice;
use conn_desktop::orbit::client::TasksError;
use conn_desktop::orbit::detail::{
    AgentRow, AgentsModel, StatusTone, SubtaskLead, agent_state_text, agent_state_tone, agents_for,
    orbit_agent_driver_kind, subtask_lead, subtask_status_text, task_status_text, task_usage,
};
use conn_desktop::orbit::format::{format_duration, format_tokens};
use conn_desktop::orbit::panel::{TasksDetailTab, TasksNavigation};
use conn_desktop::orbit::realtime::TasksLiveStatus;
use conn_desktop::orbit::tasks::{
    AgentState, AttentionKind, PullRequestState, Subtask, TaskAgent, TaskDetail, TaskEnvironment,
    TaskMetrics,
};
use conn_theme::Tokens;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::{AnyElement, App, FontWeight, Hsla, ScrollHandle, SharedString, Window, div, px};

use super::board::pull_request_presentation;
use super::format::{format_diff_count, live_status_label};
use crate::chat::markdown::{HeadingStyle, MarkdownOptions, render_markdown};
use crate::icons::provider_mark;
use crate::panels::chrome::{self, ConnTooltipExt as _, UI_LINE_HEIGHT_PX, UI_TEXT_PX};
use crate::panels::color::to_hsla;
use crate::panels::header::superhero_icon;

const DETAIL_PAD_X_PX: f32 = 18.0;
const NAV_HEIGHT_PX: f32 = 49.0;
const TABS_HEIGHT_PX: f32 = 48.0;
const META_LABEL_WIDTH_PX: f32 = 120.0;
const SM_TEXT_PX: f32 = 14.0;
const SM_LINE_HEIGHT_PX: f32 = 20.0;
const DASH: &str = "\u{2013}";

/// Loaded state for the open task detail.
#[derive(Clone, Debug)]
pub(super) enum DetailLoadState {
    Loading,
    Ready(Box<TaskDetail>),
    Error(TasksError),
}

/// Callbacks wired from the task detail view back into `TasksPanel`.
pub(super) struct DetailCallbacks<'a> {
    pub(super) expanded: &'a HashSet<i64>,
    pub(super) toggle_expanded: Rc<dyn Fn(i64, &mut Window, &mut App)>,
    pub(super) on_show_board: Rc<dyn Fn(&mut Window, &mut App)>,
    pub(super) on_open_subtask:
        Rc<dyn Fn(Option<i64>, Option<TasksDetailTab>, &mut Window, &mut App)>,
    pub(super) on_set_tab: Rc<dyn Fn(TasksDetailTab, &mut Window, &mut App)>,
    pub(super) on_retry: Rc<dyn Fn(&mut Window, &mut App)>,
    pub(super) on_open_pr: Rc<dyn Fn(i64, String, &mut Window, &mut App)>,
    pub(super) on_open_agent: Rc<dyn Fn(AgentOpen, &mut Window, &mut App)>,
}

/// A task agent's conversation to show: where it runs and how its row names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AgentOpen {
    pub(crate) environment_id: String,
    pub(crate) thread_id: String,
    /// The agent's assignment (its subtask's title, else the task's).
    pub(crate) title: String,
    /// Its role and model, as the row shows them (`Implementer · claude-opus-5-5`).
    pub(crate) detail: String,
}

/// Renders the entire Task detail surface (breadcrumb nav + loading/error/content body).
#[expect(
    clippy::too_many_arguments,
    reason = "renders the detail screen from borrowed panel state"
)]
pub(super) fn render_task_detail(
    tokens: &Tokens,
    navigation: &TasksNavigation,
    live_status: TasksLiveStatus,
    state: &DetailLoadState,
    list_title: Option<&str>,
    notice: Option<&str>,
    scroll: &ScrollHandle,
    padded: &Cell<bool>,
    callbacks: DetailCallbacks<'_>,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let divider = to_hsla(tokens.shell_divider);

    let title = match state {
        DetailLoadState::Ready(task) => Some(task.summary.title.as_str()),
        _ => list_title,
    };
    let subtask_title = match (state, navigation.subtask_id) {
        (DetailLoadState::Ready(task), Some(sub_id)) => task
            .subtasks
            .iter()
            .find(|s| s.id == sub_id)
            .map(|s| s.title.as_str()),
        _ => None,
    };

    let on_board = Rc::clone(&callbacks.on_show_board);
    let mut nav = h_flex()
        .id("tasks-detail-nav")
        .a11y_group("panel.tasks.detail.breadcrumbs", "Task breadcrumbs")
        .w_full()
        .h(px(NAV_HEIGHT_PX))
        .flex_shrink_0()
        .items_center()
        .gap(px(8.0))
        .px(px(8.0))
        .border_b_1()
        .border_color(divider)
        .text_size(px(UI_TEXT_PX))
        .line_height(px(UI_LINE_HEIGHT_PX))
        .child(
            h_flex()
                .id("tasks-detail-back")
                .a11y_button("panel.tasks-detail-back", "Tasks")
                .flex_shrink_0()
                .items_center()
                .gap(px(4.0))
                .h(px(32.0))
                .pl(px(8.0))
                .pr(px(10.0))
                .rounded_full()
                .border_1()
                .border_color(divider)
                .bg(to_hsla(tokens.shell_control))
                .tab_index(0)
                .cursor_pointer()
                .text_color(fg)
                .hover({
                    let hover = to_hsla(tokens.shell_highlight);
                    move |s| s.bg(hover)
                })
                .on_click(move |_, window, cx| on_board(window, cx))
                .child(superhero_icon("superhero/chevron-left.svg", 16.0, muted))
                .child("Tasks"),
        );

    if let Some(task_id) = navigation.task_id {
        nav = nav.child(div().text_color(muted.opacity(0.60)).child("/"));
        if let Some(sub_title) = subtask_title {
            let on_up = Rc::clone(&callbacks.on_open_subtask);
            nav = nav
                .child(
                    div()
                        .id("tasks-detail-crumb-task")
                        .a11y_button(
                            "panel.tasks-detail-crumb-task",
                            title.unwrap_or("Task").to_owned(),
                        )
                        .max_w(gpui_kit::relative(0.45))
                        .min_w_0()
                        .flex_shrink(1.0)
                        .truncate()
                        .cursor_pointer()
                        .text_color(muted)
                        .hover(move |s| s.text_color(fg))
                        .on_click(move |_, window, cx| on_up(None, None, window, cx))
                        .child(format!("#{task_id}")),
                )
                .child(div().text_color(muted.opacity(0.60)).child("/"))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_color(fg.opacity(0.85))
                        .child(sub_title.to_owned()),
                );
        } else {
            nav = nav.child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(fg.opacity(0.85))
                    .child(format!("#{task_id}")),
            );
        }
    }

    nav = nav.child(
        div()
            .id("tasks-detail-live-status")
            .a11y_group("panel.tasks.detail.live-status", "Live status")
            .ml_auto()
            .flex_shrink_0()
            .text_color(muted.opacity(0.70))
            .child(live_status_label(live_status)),
    );

    let body: AnyElement = match state {
        DetailLoadState::Loading => div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .items_center()
            .justify_center()
            .child(superhero_icon("superhero/spinner.svg", 18.0, muted))
            .into_any_element(),
        DetailLoadState::Error(error) => {
            let notice_info = tasks_error_notice(error.reason);
            let on_retry = Rc::clone(&callbacks.on_retry);
            let hover = to_hsla(tokens.shell_highlight);
            v_flex()
                .flex_1()
                .min_h_0()
                .w_full()
                .items_center()
                .justify_center()
                .gap(px(12.0))
                .p(px(24.0))
                .child(superhero_icon("superhero/unplug.svg", 20.0, muted))
                .child(
                    v_flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            div()
                                .text_size(px(UI_TEXT_PX))
                                .line_height(px(UI_LINE_HEIGHT_PX))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(fg)
                                .child(notice_info.title),
                        )
                        .child(
                            div()
                                .text_size(px(UI_TEXT_PX))
                                .line_height(px(UI_LINE_HEIGHT_PX))
                                .text_color(muted)
                                .child(error.message.clone()),
                        ),
                )
                .child(
                    div()
                        .id("tasks-detail-retry")
                        .a11y_button("panel.tasks-detail-retry", "Retry")
                        .h(px(28.0))
                        .px(px(12.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.0))
                        .border_1()
                        .border_color(to_hsla(tokens.shell_divider_header))
                        .bg(to_hsla(tokens.shell_control))
                        .cursor_pointer()
                        .text_size(px(UI_TEXT_PX))
                        .line_height(px(UI_LINE_HEIGHT_PX))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(fg)
                        .hover(move |s| s.bg(hover))
                        .on_click(move |_, window, cx| on_retry(window, cx))
                        .child("Retry"),
                )
                .into_any_element()
        }
        DetailLoadState::Ready(task) => {
            render_detail_body(tokens, navigation, task, scroll, padded, &callbacks)
        }
    };

    v_flex()
        .flex_1()
        .min_h_0()
        .w_full()
        .child(nav)
        .when_some(notice, |col, msg| {
            col.child(chrome::warning_notice(tokens, msg.to_owned()))
        })
        .child(body)
        .into_any_element()
}

/// Space under the scrolling content (`pb-8` in Conn's `TaskDetailBody`).
const DETAIL_BOTTOM_PAD_PX: f32 = 32.0;

/// The bottom spacing for this frame, given the scroll range of the last one.
///
/// The spacing only exists while the content itself overflows. Otherwise a brief that fits the
/// box but not its 32px of spacing would scroll by the difference (a "two-pixel scroll").
/// `padded` remembers whether the last frame had the spacing, since the range then includes it.
fn bottom_padding(padded: &Cell<bool>, range: f32) -> f32 {
    let overflows = if padded.get() {
        range > DETAIL_BOTTOM_PAD_PX + 0.5
    } else {
        range > 0.5
    };
    padded.set(overflows);
    if overflows { DETAIL_BOTTOM_PAD_PX } else { 0.0 }
}

fn render_detail_body(
    tokens: &Tokens,
    navigation: &TasksNavigation,
    task: &TaskDetail,
    scroll: &ScrollHandle,
    padded: &Cell<bool>,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let subtask = navigation
        .subtask_id
        .and_then(|id| task.subtasks.iter().find(|s| s.id == id));
    let tab = if subtask.is_some() && navigation.tab == TasksDetailTab::Subtasks {
        TasksDetailTab::Brief
    } else {
        navigation.tab
    };
    let agents = agents_for(task, subtask.map(|s| s.id));
    let agents_count = agents.current.len() + agents.earlier.len();

    let title_text = subtask
        .map(|s| s.title.as_str())
        .unwrap_or(task.summary.title.as_str());

    let title_block = div()
        .id("tasks-detail-title")
        .a11y_group("panel.tasks.detail.title", title_text.to_owned())
        .w_full()
        .px(px(DETAIL_PAD_X_PX))
        .py(px(14.0))
        .child(
            div()
                .text_size(px(18.0))
                .line_height(px(24.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(fg)
                .child(title_text.to_owned()),
        );

    let key_values = subtask.is_none().then(|| {
        div()
            .w_full()
            .px(px(DETAIL_PAD_X_PX))
            .py(px(16.0))
            .child(render_key_values(tokens, task, callbacks))
    });

    let tabs = render_task_tabs(
        tokens,
        task,
        subtask.is_some(),
        tab,
        agents_count,
        callbacks,
    );

    let tab_body: AnyElement = match tab {
        TasksDetailTab::Agents => render_agents_list(tokens, task, subtask, &agents, callbacks),
        TasksDetailTab::Subtasks if subtask.is_none() => {
            render_subtasks_list(tokens, task, callbacks)
        }
        _ => render_brief(tokens, task, subtask),
    };

    // The title stays fixed under the breadcrumbs; only the content below it scrolls.
    let bottom_padding = bottom_padding(padded, scroll.max_offset().y.into());
    v_flex()
        .id("tasks-detail-body")
        .a11y_group("panel.tasks.detail", "Task detail")
        .flex_1()
        .min_h_0()
        .w_full()
        .overflow_hidden()
        .child(title_block.flex_shrink_0())
        .child(
            div()
                .id("tasks-detail-scroll")
                .a11y_group("panel.tasks.detail.content", "Task detail content")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_x_hidden()
                .overflow_y_scroll()
                .track_scroll(scroll)
                .pb(px(bottom_padding))
                .child(
                    v_flex()
                        .w_full()
                        .min_w_0()
                        .when_some(key_values, |col, kv| col.child(kv))
                        .child(tabs)
                        .child(
                            div()
                                .w_full()
                                .px(px(DETAIL_PAD_X_PX))
                                .pt(px(18.0))
                                .child(tab_body),
                        ),
                ),
        )
        .into_any_element()
}

fn render_meta_row(
    tokens: &Tokens,
    icon_path: &'static str,
    label: &'static str,
    value: AnyElement,
) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);
    h_flex()
        .w_full()
        .min_h(px(28.0))
        .items_center()
        .gap(px(8.0))
        .text_size(px(SM_TEXT_PX))
        .line_height(px(SM_LINE_HEIGHT_PX))
        .child(
            h_flex()
                .w(px(META_LABEL_WIDTH_PX))
                .flex_shrink_0()
                .items_center()
                .gap(px(6.0))
                .text_color(muted)
                .child(superhero_icon(icon_path, 14.0, muted))
                .child(label),
        )
        .child(
            h_flex()
                .min_w_0()
                .flex_1()
                .items_center()
                .gap(px(6.0))
                .text_color(to_hsla(tokens.foreground))
                .child(value),
        )
        .into_any_element()
}

fn render_key_values(
    tokens: &Tokens,
    task: &TaskDetail,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);
    let destructive_fg = to_hsla(tokens.destructive_foreground);
    let environment = task.summary.environment();
    let usage = task_usage(&task.metrics);

    let env_state = match environment {
        TaskEnvironment::Disposed => Some(("removed", true)),
        TaskEnvironment::Stopped => Some(("asleep", false)),
        TaskEnvironment::Unreachable => Some(("offline", true)),
        TaskEnvironment::NotStarted | TaskEnvironment::Ready { .. } => None,
    };

    let workspace_value: AnyElement = if let Some(ws) = &task.summary.workspace {
        let machine = ws.node.as_ref().map(|n| format!("on {}", n.name));
        let mut suffix_parts = Vec::new();
        if let Some(m) = machine {
            suffix_parts.push(m);
        }
        if let Some((state_text, _)) = env_state {
            suffix_parts.push(state_text.to_owned());
        }
        let suffix_color = if env_state.is_some_and(|(_, bad)| bad) {
            destructive_fg
        } else {
            muted
        };
        h_flex()
            .min_w_0()
            .items_center()
            .gap(px(6.0))
            .child(div().min_w_0().truncate().child(ws.name.clone()))
            .when(!suffix_parts.is_empty(), |row| {
                row.child(
                    div()
                        .flex_shrink_0()
                        .text_color(suffix_color)
                        .child(suffix_parts.join(" \u{00b7} ")),
                )
            })
            .into_any_element()
    } else {
        let text = if environment == TaskEnvironment::NotStarted {
            "No workspace yet"
        } else {
            "Removed"
        };
        div().text_color(muted).child(text).into_any_element()
    };

    let mut rows = v_flex()
        .w_full()
        .gap(px(6.0))
        .child(render_meta_row(
            tokens,
            "superhero/circle.svg",
            "Status",
            div()
                .child(task_status_text(task.summary.status))
                .into_any_element(),
        ))
        .child(render_meta_row(
            tokens,
            "superhero/server.svg",
            "Workspace",
            workspace_value,
        ));

    if let Some(branch) = task
        .summary
        .workspace
        .as_ref()
        .and_then(|ws| ws.branch.as_ref())
    {
        rows = rows.child(render_meta_row(
            tokens,
            "superhero/branch.svg",
            "Branch",
            div()
                .min_w_0()
                .truncate()
                .text_color(muted)
                .child(branch.clone())
                .into_any_element(),
        ));
    }

    if let Some(pr) = &task.summary.pull_request {
        let (icon_path, color) = pull_request_presentation(pr.state, tokens);
        let state_label = match pr.state {
            Some(PullRequestState::Open) => "Open",
            Some(PullRequestState::Merged) => "Merged",
            Some(PullRequestState::Closed) => "Closed",
            None => "Pull request",
        };
        let url = pr.url.clone();
        let task_id = task.summary.id;
        let on_pr = Rc::clone(&callbacks.on_open_pr);
        rows = rows.child(render_meta_row(
            tokens,
            "superhero/pull-request.svg",
            "Pull request",
            h_flex()
                .id("tasks-detail-pr-link")
                .a11y_button("panel.tasks-detail-pr-link", "Linked pull request")
                .tab_index(0)
                .px(px(4.0))
                .ml(px(-4.0))
                .rounded(px(4.0))
                .hover({
                    let fill = to_hsla(tokens.shell_highlight);
                    move |s| s.bg(fill)
                })
                .min_w_0()
                .items_center()
                .gap(px(6.0))
                .cursor_pointer()
                .on_click(move |_, window, cx| on_pr(task_id, url.clone(), window, cx))
                .child(superhero_icon(icon_path, 14.0, color))
                .child(div().min_w_0().truncate().child(state_label))
                .child(
                    div()
                        .flex_shrink_0()
                        .text_color(muted)
                        .child(format!("#{}", pr.number)),
                )
                .into_any_element(),
        ));
    }

    rows = rows.child(render_meta_row(
        tokens,
        "superhero/usage.svg",
        "Usage",
        div()
            .id("tasks-detail-usage")
            .a11y_group("panel.tasks.detail.usage", "Usage")
            .min_w_0()
            .truncate()
            .conn_tooltip(usage.description, tokens)
            .child(usage.text)
            .into_any_element(),
    ));

    let changes_value: AnyElement = match usage.lines {
        None => div()
            .text_color(muted)
            .child("Not reported yet")
            .into_any_element(),
        Some((a, d)) if a == 0.0 && d == 0.0 => div()
            .text_color(muted)
            .child("No changes")
            .into_any_element(),
        Some((a, d)) => render_diff_stat(tokens, a, d),
    };
    rows = rows.child(render_meta_row(
        tokens,
        "superhero/file-diff.svg",
        "Changes",
        changes_value,
    ));

    rows.into_any_element()
}

fn render_diff_stat(tokens: &Tokens, additions: f64, deletions: f64) -> AnyElement {
    h_flex()
        .flex_shrink_0()
        .items_baseline()
        .gap(px(4.0))
        .child(
            div()
                .text_color(to_hsla(tokens.diff_added))
                .child(format!("+{}", format_diff_count(additions))),
        )
        .child(
            div()
                .text_color(to_hsla(tokens.diff_removed))
                .child(format!("-{}", format_diff_count(deletions))),
        )
        .into_any_element()
}

fn render_task_tabs(
    tokens: &Tokens,
    task: &TaskDetail,
    is_subtask: bool,
    active: TasksDetailTab,
    agents_count: usize,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let divider = to_hsla(tokens.shell_divider);
    let done = task
        .subtasks
        .iter()
        .filter(|s| s.status == conn_desktop::orbit::tasks::SubtaskStatus::Completed)
        .count();

    let make_tab = |tab: TasksDetailTab, label: &'static str, count: Option<String>| {
        let selected = tab == active;
        let on_select = Rc::clone(&callbacks.on_set_tab);
        h_flex()
            .id(SharedString::from(format!("tasks-detail-tab-{tab:?}")))
            .a11y_tab(format!("panel.tasks.detail.tab.{tab:?}"), label, selected)
            .relative()
            .h(px(TABS_HEIGHT_PX))
            .px(px(2.0))
            .when(tab == TasksDetailTab::Brief, |el| el.pl(px(0.0)))
            .tab_index(0)
            .items_center()
            .gap(px(6.0))
            .cursor_pointer()
            .text_size(px(SM_TEXT_PX))
            .line_height(px(SM_LINE_HEIGHT_PX))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if selected { fg } else { muted })
            .when(!selected, |el| {
                el.hover(move |s| s.text_color(fg.opacity(0.85)))
            })
            .on_click(move |_, window, cx| on_select(tab, window, cx))
            .child(label)
            .when_some(count, |el, c| {
                el.child(
                    div()
                        .font_weight(FontWeight::NORMAL)
                        .text_color(muted)
                        .child(c),
                )
            })
            .when(selected, |el| {
                el.child(
                    div()
                        .absolute()
                        .left_0()
                        .right_0()
                        .bottom(px(-1.0))
                        .h(px(2.0))
                        .bg(fg.opacity(0.80)),
                )
            })
    };

    h_flex()
        .w_full()
        .flex_shrink_0()
        .items_center()
        .gap(px(20.0))
        .px(px(DETAIL_PAD_X_PX))
        .border_b_1()
        .border_color(divider)
        .child(make_tab(TasksDetailTab::Brief, "Brief", None))
        .when(!is_subtask, |row| {
            row.child(make_tab(
                TasksDetailTab::Subtasks,
                "Subtasks",
                Some(format!("{done}/{}", task.subtasks.len())),
            ))
        })
        .child(make_tab(
            TasksDetailTab::Agents,
            "Agents",
            Some(agents_count.to_string()),
        ))
        .into_any_element()
}

fn render_brief(tokens: &Tokens, task: &TaskDetail, subtask: Option<&Subtask>) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);

    let attention = subtask
        .and_then(|s| s.attention.as_ref())
        .or(task.summary.attention.as_ref());
    let attention_banner = attention
        .filter(|a| a.kind != AttentionKind::Observation)
        .and_then(|a| {
            let text = a.question.as_deref().or(a.reason.as_deref())?;
            let is_warn = matches!(a.kind, AttentionKind::Question | AttentionKind::Direction);
            let (bg, color) = if is_warn {
                (
                    to_hsla(tokens.warning.with_alpha(0.10)),
                    to_hsla(tokens.warning_foreground),
                )
            } else {
                (
                    to_hsla(tokens.destructive.with_alpha(0.10)),
                    to_hsla(tokens.destructive_foreground),
                )
            };
            Some(
                div()
                    .w_full()
                    .rounded(px(8.0))
                    .bg(bg)
                    .px(px(12.0))
                    .py(px(8.0))
                    .text_size(px(UI_TEXT_PX))
                    .line_height(px(UI_LINE_HEIGHT_PX))
                    .text_color(color)
                    .child(text.to_owned()),
            )
        });

    let brief_src = subtask
        .map(|s| s.brief.as_str())
        .unwrap_or(task.brief.as_str());
    let brief_id = match subtask {
        Some(sub) => format!("task-{}-subtask-{}", task.summary.id, sub.id),
        None => format!("task-{}-brief", task.summary.id),
    };
    let brief_body: AnyElement = if brief_src.trim().is_empty() {
        div()
            .text_size(px(UI_TEXT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .text_color(muted)
            .child("No brief.")
            .into_any_element()
    } else {
        // Conn `TaskDetail.tsx:507`: headings inside a task brief stay at body size (`14px` medium).
        let options = MarkdownOptions {
            heading_style: HeadingStyle::BodySize,
            ..MarkdownOptions::default()
        };
        div()
            .w_full()
            .min_w_0()
            .when(subtask.is_some(), |el| el.mt(px(10.0)))
            .child(render_markdown(&brief_id, brief_src, tokens, &options))
            .into_any_element()
    };

    let deliverables = subtask.and_then(|s| render_deliverables(tokens, s));
    v_flex()
        .w_full()
        .gap(px(20.0))
        .when_some(subtask, |col, sub| {
            col.child(render_subtask_summary_rows(tokens, task, sub))
        })
        .when_some(attention_banner, |col, banner| col.child(banner))
        .child(brief_body)
        .when_some(deliverables, |col, deliv| col.child(deliv))
        .into_any_element()
}

fn render_deliverables(tokens: &Tokens, s: &Subtask) -> Option<AnyElement> {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    (!s.deliverables.is_empty()).then(|| {
        let mut list = v_flex().gap(px(4.0)).pl(px(16.0));
        for item in &s.deliverables {
            list = list.child(
                h_flex()
                    .items_start()
                    .gap(px(8.0))
                    .text_size(px(SM_TEXT_PX))
                    .line_height(px(SM_LINE_HEIGHT_PX))
                    .text_color(fg.opacity(0.85))
                    .child(div().text_color(muted).child("\u{2022}"))
                    .child(div().min_w_0().flex_1().child(item.description.clone())),
            );
        }
        v_flex()
            .gap(px(4.0))
            .child(
                div()
                    .text_size(px(14.0))
                    .line_height(px(20.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(fg)
                    .child("Deliverables"),
            )
            .child(list)
            .into_any_element()
    })
}

fn render_subtask_summary_rows(
    tokens: &Tokens,
    task: &TaskDetail,
    subtask: &Subtask,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let lead = subtask_lead(task, subtask);

    v_flex()
        .w_full()
        .gap(px(4.0))
        .child(
            h_flex()
                .w_full()
                .min_h(px(28.0))
                .items_center()
                .gap(px(8.0))
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .child(render_subtask_lead_icon(tokens, lead))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(fg.opacity(0.90))
                        .child(subtask_status_text(subtask, task)),
                )
                .child(div().flex_shrink_0().text_color(muted).child(format!(
                    "{} of {}",
                    subtask.position,
                    task.subtasks.len()
                ))),
        )
        .child(
            h_flex()
                .w_full()
                .min_h(px(28.0))
                .items_center()
                .gap(px(8.0))
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .text_color(muted)
                .child(superhero_icon("superhero/usage.svg", 14.0, muted))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .child(subtask_meta_text(&subtask.metrics)),
                )
                .child(render_subtask_diff(tokens, &subtask.metrics)),
        )
        .into_any_element()
}

fn render_subtasks_list(
    tokens: &Tokens,
    task: &TaskDetail,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);
    if task.subtasks.is_empty() {
        return div()
            .text_size(px(UI_TEXT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .text_color(muted)
            .child("No subtasks yet.")
            .into_any_element();
    }
    let mut list = v_flex().w_full();
    for (index, subtask) in task.subtasks.iter().enumerate() {
        list = list.child(render_subtask_row(
            tokens,
            task,
            subtask,
            index == 0,
            callbacks,
        ));
    }
    list.into_any_element()
}

fn render_subtask_row(
    tokens: &Tokens,
    task: &TaskDetail,
    subtask: &Subtask,
    first: bool,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let highlight = to_hsla(tokens.shell_highlight);
    let lead = subtask_lead(task, subtask);
    let id = subtask.id;
    let expanded = callbacks.expanded.contains(&id);
    let toggle = Rc::clone(&callbacks.toggle_expanded);

    let lead_icon = div()
        .flex_shrink_0()
        .w(px(18.0))
        .h(px(21.0))
        .flex()
        .items_center()
        .justify_center();
    let lead_el = if matches!(lead, SubtaskLead::Agent { .. }) {
        let on_agents = Rc::clone(&callbacks.on_open_subtask);
        lead_icon
            .id(SharedString::from(format!("tasks-subtask-agent-{id}")))
            .a11y_button(format!("panel.tasks.subtask-agent.{id}"), "Open agents")
            .tab_index(0)
            .rounded(px(4.0))
            .cursor_pointer()
            .hover(move |s| s.bg(highlight))
            .on_click(move |_, window, cx| {
                cx.stop_propagation();
                on_agents(Some(id), Some(TasksDetailTab::Agents), window, cx);
            })
            .child(render_subtask_lead_icon(tokens, lead))
            .into_any_element()
    } else {
        lead_icon
            .child(render_subtask_lead_icon(tokens, lead))
            .into_any_element()
    };

    let mut metadata = vec![subtask_status_text(subtask, task).to_owned()];
    if let Some(tokens) = subtask.metrics.tokens {
        metadata.push(format!("{} tokens", format_tokens(tokens)));
    }
    if let Some(duration) = subtask.metrics.duration_ms {
        metadata.push(format_duration(duration));
    }
    let summary = h_flex()
        .id(SharedString::from(format!("tasks-subtask-row-{id}")))
        .a11y_button(format!("panel.tasks.subtask.{id}"), subtask.title.clone())
        .aria_expanded(expanded)
        .tab_index(0)
        .w_full()
        .min_h(px(46.0))
        .pt(px(if first { 0.0 } else { 8.0 }))
        .pb(px(8.0))
        .items_start()
        .gap(px(8.0))
        .cursor_pointer()
        .on_click(move |_, window, cx| toggle(id, window, cx))
        .child(lead_el)
        .child(
            v_flex()
                .min_w_0()
                .flex_1()
                .child(
                    h_flex()
                        .w_full()
                        .items_start()
                        .gap(px(8.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(14.0))
                                .line_height(px(21.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(fg)
                                .child(subtask.title.clone()),
                        )
                        .when(
                            subtask.status == conn_desktop::orbit::tasks::SubtaskStatus::Completed,
                            |row| match (subtask.metrics.lines_added, subtask.metrics.lines_deleted)
                            {
                                (Some(added), Some(deleted)) => {
                                    row.child(render_diff_stat(tokens, added, deleted))
                                }
                                _ => row,
                            },
                        ),
                )
                .child(
                    div()
                        .text_size(px(UI_TEXT_PX))
                        .line_height(px(19.0))
                        .text_color(muted)
                        .child(metadata.join(" · ")),
                ),
        );
    let row = v_flex().w_full().child(summary);
    if !expanded {
        return row.into_any_element();
    }

    let on_open = Rc::clone(&callbacks.on_open_subtask);
    let mut detail = v_flex()
        .id(SharedString::from(format!("tasks-subtask-preview-{id}")))
        .a11y_group(
            format!("panel.tasks.subtask-preview.{id}"),
            "Subtask preview",
        )
        .pl(px(26.0))
        .pt(px(3.0))
        .pb(px(10.0))
        .gap(px(8.0));
    if !subtask.brief.trim().is_empty() {
        detail = detail.child(render_markdown(
            &format!("task-{}-expanded-{id}", task.summary.id),
            &subtask.brief,
            tokens,
            &MarkdownOptions {
                heading_style: HeadingStyle::BodySize,
                ..MarkdownOptions::default()
            },
        ));
    }
    row.child(
        detail.children(render_deliverables(tokens, subtask)).child(
            h_flex()
                .id(SharedString::from(format!("tasks-subtask-open-{id}")))
                .a11y_button(format!("panel.tasks.subtask-open.{id}"), "Open subtask")
                .tab_index(0)
                .self_start()
                .items_center()
                .gap(px(4.0))
                .text_color(muted)
                .text_size(px(UI_TEXT_PX))
                .cursor_pointer()
                .hover(move |s| s.text_color(fg))
                .on_click(move |_, window, cx| on_open(Some(id), None, window, cx))
                .child("Open subtask")
                .child(superhero_icon("superhero/chevron-right.svg", 14.0, muted)),
        ),
    )
    .into_any_element()
}

fn subtask_meta_text(metrics: &TaskMetrics) -> String {
    let dur = metrics
        .duration_ms
        .map(format_duration)
        .unwrap_or_else(|| DASH.to_owned());
    let tok = metrics
        .tokens
        .map(|t| format!("{} tokens", format_tokens(t)))
        .unwrap_or_else(|| DASH.to_owned());
    format!("{dur} \u{00b7} {tok}")
}

fn render_subtask_diff(tokens: &Tokens, metrics: &TaskMetrics) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);
    let inner: AnyElement = match (metrics.lines_added, metrics.lines_deleted) {
        (Some(a), Some(d)) if a == 0.0 && d == 0.0 => div()
            .text_color(muted)
            .child("No changes")
            .into_any_element(),
        (Some(a), Some(d)) => render_diff_stat(tokens, a, d),
        _ => div()
            .text_color(muted.opacity(0.50))
            .child(DASH)
            .into_any_element(),
    };
    div()
        .flex_shrink_0()
        .text_size(px(UI_TEXT_PX))
        .line_height(px(UI_LINE_HEIGHT_PX))
        .child(inner)
        .into_any_element()
}

fn render_subtask_lead_icon(tokens: &Tokens, lead: SubtaskLead<'_>) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);
    match lead {
        SubtaskLead::Agent { agent, tone } => render_agent_icon(tokens, agent, tone),
        SubtaskLead::Done => superhero_icon("superhero/check.svg", 16.0, muted).into_any_element(),
        SubtaskLead::NotStarted => {
            superhero_icon("superhero/circle.svg", 16.0, muted.opacity(0.40)).into_any_element()
        }
        SubtaskLead::State { tone } => match tone {
            StatusTone::Success => {
                superhero_icon("superhero/check.svg", 16.0, muted).into_any_element()
            }
            StatusTone::Info => superhero_icon(
                "superhero/circle-dashed.svg",
                16.0,
                to_hsla(tokens.info_foreground),
            )
            .into_any_element(),
            StatusTone::Warning => superhero_icon(
                "superhero/error-circle.svg",
                16.0,
                to_hsla(tokens.warning_foreground),
            )
            .into_any_element(),
            StatusTone::Destructive => superhero_icon(
                "superhero/close.svg",
                16.0,
                to_hsla(tokens.destructive_foreground),
            )
            .into_any_element(),
            StatusTone::Muted => {
                superhero_icon("superhero/circle.svg", 16.0, muted).into_any_element()
            }
        },
    }
}

fn render_agents_list(
    tokens: &Tokens,
    task: &TaskDetail,
    selected_subtask: Option<&Subtask>,
    agents: &AgentsModel<'_>,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);

    let current_el: AnyElement = if agents.current.is_empty() {
        div()
            .text_size(px(UI_TEXT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .text_color(muted)
            .child("No agent has started.")
            .into_any_element()
    } else {
        let mut ul = v_flex().w_full();
        for (index, row) in agents.current.iter().enumerate() {
            ul = ul.child(render_agent_row(
                tokens,
                task,
                selected_subtask,
                row,
                index == 0,
                callbacks,
            ));
        }
        ul.into_any_element()
    };

    let earlier_el = (!agents.earlier.is_empty()).then(|| {
        let mut ul = v_flex().w_full();
        for row in &agents.earlier {
            ul = ul.child(render_agent_row(
                tokens,
                task,
                selected_subtask,
                row,
                false,
                callbacks,
            ));
        }
        v_flex()
            .gap(px(8.0))
            .child(
                div()
                    .text_size(px(SM_TEXT_PX))
                    .line_height(px(SM_LINE_HEIGHT_PX))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(muted)
                    .child("Earlier attempts"),
            )
            .child(ul)
    });

    v_flex()
        .w_full()
        .gap(px(24.0))
        .child(current_el)
        .when_some(earlier_el, |col, earlier| col.child(earlier))
        .into_any_element()
}

fn render_agent_row(
    tokens: &Tokens,
    task: &TaskDetail,
    selected_subtask: Option<&Subtask>,
    row: &AgentRow<'_>,
    first: bool,
    callbacks: &DetailCallbacks<'_>,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let highlight = to_hsla(tokens.shell_highlight);
    let tone = agent_state_tone(row.agent);

    let assignment = match row.agent.subtask_ids.as_slice() {
        [id] => task.subtasks.iter().find(|sub| sub.id == *id),
        _ => selected_subtask,
    };
    let title = assignment.map_or(task.summary.title.as_str(), |sub| sub.title.as_str());
    let mut detail: Vec<&str> = row
        .label
        .split(" · ")
        .filter(|part| *part != title)
        .collect();
    if let Some(model) = &row.agent.model {
        detail.push(model);
    }
    let detail = detail.join(" · ");

    let mut el = h_flex()
        .id(SharedString::from(format!("tasks-agent-{}", row.agent.id)))
        .a11y(
            if row.conversation.is_some() {
                gpui_kit::Role::Button
            } else {
                gpui_kit::Role::Group
            },
            format!("panel.tasks.agent.{}", row.agent.id),
            title.to_owned(),
        )
        .w_full()
        .min_h(px(46.0))
        .pt(px(if first { 0.0 } else { 8.0 }))
        .pb(px(8.0))
        .gap(px(8.0))
        .items_start()
        .rounded(px(8.0))
        .child(
            div()
                .mt(px(2.0))
                .child(render_agent_icon(tokens, row.agent, tone)),
        )
        .child(
            v_flex()
                .min_w_0()
                .flex_1()
                .child(
                    div()
                        .text_size(px(14.0))
                        .line_height(px(21.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(fg)
                        .child(title.to_owned()),
                )
                .when(!detail.is_empty(), |col| {
                    col.child(
                        div()
                            .truncate()
                            .text_size(px(UI_TEXT_PX))
                            .line_height(px(19.0))
                            .text_color(muted)
                            .child(detail.clone()),
                    )
                }),
        )
        .child(render_agent_state(tokens, row.agent));

    if let Some(conv) = row.conversation {
        let open = AgentOpen {
            environment_id: conv.environment_id.clone(),
            thread_id: conv.thread_id.clone(),
            title: title.to_owned(),
            detail,
        };
        let on_agent = Rc::clone(&callbacks.on_open_agent);
        el = el
            .tab_index(0)
            .cursor_pointer()
            .hover(move |s| s.bg(highlight))
            .on_click(move |_, window, cx| {
                on_agent(open.clone(), window, cx);
            });
    }

    el.into_any_element()
}

fn render_agent_icon(tokens: &Tokens, agent: &TaskAgent, tone: StatusTone) -> AnyElement {
    let muted = to_hsla(tokens.muted_foreground);
    let glyph = match orbit_agent_driver_kind(agent.provider.as_deref()) {
        Some(driver) => provider_mark(&driver, 14.0, muted),
        None => superhero_icon("superhero/agent.svg", 14.0, muted).into_any_element(),
    };
    let dot_color = tone_dot_color(tokens, tone);
    div()
        .relative()
        .size(px(16.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .child(glyph)
        .child(
            div()
                .absolute()
                .right(px(-3.0))
                .bottom(px(-3.0))
                .size(px(8.0))
                .rounded_full()
                .bg(dot_color)
                .border(px(1.5))
                .border_color(to_hsla(tokens.shell_card)),
        )
        .into_any_element()
}

fn tone_dot_color(tokens: &Tokens, tone: StatusTone) -> Hsla {
    match tone {
        StatusTone::Success => to_hsla(tokens.success),
        StatusTone::Info => to_hsla(tokens.info),
        StatusTone::Warning => to_hsla(tokens.warning),
        StatusTone::Destructive => to_hsla(tokens.destructive),
        StatusTone::Muted => to_hsla(tokens.muted_foreground).opacity(0.45),
    }
}

fn render_agent_state(tokens: &Tokens, agent: &TaskAgent) -> AnyElement {
    if agent.needs_input || agent.state == Some(AgentState::AskingForInput) {
        let warn = to_hsla(tokens.warning_foreground);
        return h_flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(4.0))
            .text_size(px(UI_TEXT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .font_weight(FontWeight::MEDIUM)
            .text_color(warn)
            .child(superhero_icon("superhero/question.svg", 14.0, warn))
            .child("Input")
            .into_any_element();
    }
    if agent.state == Some(AgentState::Working) {
        return div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .child(superhero_icon(
                "superhero/circle-dashed.svg",
                14.0,
                to_hsla(tokens.info_foreground),
            ))
            .into_any_element();
    }
    let color = if agent.state == Some(AgentState::Failed) {
        to_hsla(tokens.destructive_foreground)
    } else {
        to_hsla(tokens.muted_foreground)
    };
    div()
        .flex_shrink_0()
        .text_size(px(UI_TEXT_PX))
        .line_height(px(UI_LINE_HEIGHT_PX))
        .text_color(color)
        .child(agent_state_text(agent))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bottom_spacing_never_makes_fitting_content_scroll() {
        let padded = Cell::new(true);
        // Content fits, but spacing pushes the range to 2px: the spacing goes away.
        assert_eq!(bottom_padding(&padded, 2.0), 0.0);
        // With no spacing the range is 0 and stays settled.
        assert_eq!(bottom_padding(&padded, 0.0), 0.0);
        assert_eq!(bottom_padding(&padded, 0.0), 0.0);
    }

    #[test]
    fn bottom_spacing_returns_when_the_content_overflows() {
        let padded = Cell::new(false);
        // Without spacing the content overflows by 10px: the spacing is added.
        assert_eq!(bottom_padding(&padded, 10.0), DETAIL_BOTTOM_PAD_PX);
        // With spacing the range is 42px (10 + 32): it stays.
        assert_eq!(bottom_padding(&padded, 42.0), DETAIL_BOTTOM_PAD_PX);
        // A taller brief keeps it too.
        assert_eq!(bottom_padding(&padded, 900.0), DETAIL_BOTTOM_PAD_PX);
    }

    #[test]
    fn formats_subtask_meta_text_with_dashes_for_missing_values() {
        let empty = TaskMetrics::default();
        assert_eq!(
            subtask_meta_text(&empty),
            "\u{2013} \u{00b7} \u{2013}",
            "missing metrics show dashes"
        );
        let filled = TaskMetrics {
            duration_ms: Some(120_000.0),
            tokens: Some(12_500.0),
            lines_added: None,
            lines_deleted: None,
        };
        assert_eq!(
            subtask_meta_text(&filled),
            "2m \u{00b7} 12.5K tokens",
            "present metrics format duration and tokens"
        );
    }
}
