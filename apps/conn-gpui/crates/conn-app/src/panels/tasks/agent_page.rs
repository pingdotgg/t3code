//! A task agent's conversation as a page of the Tasks panel: `Tasks / #id / agent` breadcrumbs,
//! the task's title with the agent's role and model, and the agent's thread drawn read-only in
//! a chat the shell feeds. The task's own agent thread never takes over the main chat or the
//! sidebar.

use std::rc::Rc;

use conn_theme::Tokens;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::{AnyElement, App, Entity, FontWeight, Window, div, px};

use super::detail::AgentOpen;
use crate::a11y::ConnA11yExt as _;
use crate::chat::ChatView;
use crate::panels::chrome::{UI_LINE_HEIGHT_PX, UI_TEXT_PX};
use crate::panels::color::to_hsla;
use crate::panels::header::superhero_icon;

const PAD_X_PX: f32 = 18.0;
const NAV_HEIGHT_PX: f32 = 49.0;

/// Where the page's breadcrumbs lead.
pub(super) struct AgentPageCallbacks {
    /// `Tasks`: back to the board.
    pub(super) on_board: Rc<dyn Fn(&mut Window, &mut App)>,
    /// `#id`: back to the task, on its Agents tab.
    pub(super) on_task: Rc<dyn Fn(&mut Window, &mut App)>,
}

pub(super) fn render_agent_page(
    tokens: &Tokens,
    task_id: i64,
    task_title: Option<&str>,
    agent: &AgentOpen,
    chat: Option<Entity<ChatView>>,
    callbacks: AgentPageCallbacks,
) -> AnyElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let divider = to_hsla(tokens.shell_divider);
    let hover = to_hsla(tokens.shell_highlight);

    let on_board = Rc::clone(&callbacks.on_board);
    let on_task = Rc::clone(&callbacks.on_task);
    let nav = h_flex()
        .id("tasks-agent-nav")
        .a11y_group("panel.tasks.agent.breadcrumbs", "Agent breadcrumbs")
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
                .id("tasks-agent-back")
                .a11y_button("panel.tasks.agent.back", "Tasks")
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
                .hover(move |s| s.bg(hover))
                .on_click(move |_, window, cx| on_board(window, cx))
                .child(superhero_icon("superhero/chevron-left.svg", 16.0, muted))
                .child("Tasks"),
        )
        .child(div().text_color(muted.opacity(0.60)).child("/"))
        .child(
            div()
                .id("tasks-agent-crumb-task")
                .a11y_button(
                    "panel.tasks.agent.crumb-task",
                    task_title.unwrap_or("Task").to_owned(),
                )
                .flex_shrink_0()
                .cursor_pointer()
                .text_color(muted)
                .hover(move |s| s.text_color(fg))
                .on_click(move |_, window, cx| on_task(window, cx))
                .child(format!("#{task_id}")),
        )
        .child(div().text_color(muted.opacity(0.60)).child("/"))
        .child(
            div()
                .min_w_0()
                .truncate()
                .text_color(fg.opacity(0.85))
                .child(agent.title.clone()),
        );

    let title_block = v_flex()
        .id("tasks-agent-title")
        .a11y_group(
            "panel.tasks.agent.title",
            task_title.unwrap_or(agent.title.as_str()).to_owned(),
        )
        .w_full()
        .flex_shrink_0()
        .px(px(PAD_X_PX))
        .py(px(14.0))
        .gap(px(2.0))
        .border_b_1()
        .border_color(divider)
        .child(
            div()
                .text_size(px(18.0))
                .line_height(px(24.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(fg)
                .child(task_title.unwrap_or(agent.title.as_str()).to_owned()),
        )
        .child(
            div()
                .truncate()
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .text_color(muted)
                .child(if agent.detail.is_empty() {
                    agent.title.clone()
                } else {
                    format!("{} · {}", agent.title, agent.detail)
                }),
        );

    let body = match chat {
        Some(chat) => div()
            .id("tasks-agent-conversation")
            .a11y_group("panel.tasks.agent.conversation", "Agent conversation")
            .flex_1()
            .min_h_0()
            .w_full()
            .relative()
            .child(chat)
            .into_any_element(),
        None => div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .items_center()
            .justify_center()
            .child(superhero_icon("superhero/spinner.svg", 18.0, muted))
            .into_any_element(),
    };

    v_flex()
        .id("tasks-agent-page")
        .a11y_group("panel.tasks.agent", format!("Agent {}", agent.title))
        .size_full()
        .min_h_0()
        .child(nav)
        .child(title_block)
        .child(body)
        .into_any_element()
}
