//! The `Render` impl and the regions it assembles: the sidebar, the header, the chat column, the
//! right panel and the seams between them.

use conn_state::RightPanelTab;
use gpui_kit::{
    Context, InteractiveElement as _, IntoElement, ParentElement as _, Render, Styled as _, Window,
    div, px,
};

use crate::a11y::ConnA11yExt as _;
use crate::header::details_card::{
    DetailsCardProps, THREAD_DETAILS_CARD_GAP_PX, render_thread_details_card,
};
use crate::header::{ChatHeaderProps, render_chat_header};
use crate::shell::{CardJoin, inset_card, two_tone_divider};
use crate::sidebar::drafts::{DraftRowView, DraftSidebar, UndoNotice};
use crate::sidebar::rail::render_workspace_rail;
use crate::sidebar::thread_list::{SidebarMarks, ThreadHoverView, render_thread_sidebar};
use crate::sidebar::thread_menu::render_thread_action_menu;
use crate::theme::hsla;
use gpui_kit::prelude::FluentBuilder as _;

use super::{
    ConnApp, NewRightPanelSurface, NewThread, RENDERS, SeamDrag, ToggleRightPanel, ToggleSidebar,
    ToggleTerminal, clamp_terminal_drawer_height, regions,
};

impl ConnApp {
    /// A full-height seam with a `16px` (`w-4`) drag handle over it (Conn's `SidebarRail`):
    /// a `1px` stripe lights on hover, dragging resizes, and double-click resets the width.
    pub(super) fn render_seam(
        &self,
        right_panel: bool,
        viewport_w: f32,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        use crate::panels::chrome::ConnTooltipExt as _;
        use gpui_kit::{CursorStyle, MouseButton, MouseDownEvent, TestSupportExt as _};
        let stripe = hsla(self.tokens.sidebar_border);
        // The panel as drawn, which may be narrower than the width kept for it: the drag starts
        // from what the user sees.
        let panel_width_now = self.right_panel_effective_width(viewport_w);
        let dragging = matches!(
            (self.seam_drag, right_panel),
            (Some(SeamDrag::RightPanel { .. }), true) | (Some(SeamDrag::Sidebar { .. }), false)
        );
        let handle = div()
            .id(if right_panel {
                "seam-right-panel"
            } else {
                "seam-sidebar"
            })
            .test_support()
            .a11y_button(
                if right_panel {
                    "shell.seam.right-panel"
                } else {
                    "shell.seam.sidebar"
                },
                if right_panel {
                    "Resize panel"
                } else {
                    "Resize sidebar"
                },
            )
            .absolute()
            .top_0()
            .bottom_0()
            .left(px(-8.0))
            .w(px(16.0))
            .flex()
            .justify_center()
            .group("seam-handle")
            .cursor(CursorStyle::ResizeLeftRight)
            .conn_tooltip(
                if right_panel {
                    "Drag to resize panel"
                } else {
                    "Drag to resize sidebar"
                },
                &self.tokens,
            )
            .child(
                div()
                    .h_full()
                    .w(px(1.0))
                    .when(dragging, move |s| s.bg(stripe))
                    .group_hover("seam-handle", move |s| s.bg(stripe)),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |app, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    let x = f32::from(event.position.x);
                    if event.click_count >= 2 {
                        // `resetSidebarWidth`: back to the default, which is then not kept.
                        let (kept_sidebar, kept_panel) = app.sidebar.saved_widths();
                        if right_panel {
                            app.layout
                                .set_right_panel_width(conn_state::RIGHT_PANEL_DEFAULT_WIDTH);
                            app.sidebar.remember_widths(kept_sidebar, None);
                        } else {
                            app.layout
                                .set_sidebar_width(conn_state::SIDEBAR_DEFAULT_WIDTH);
                            app.sidebar.remember_widths(None, kept_panel);
                        }
                        app.seam_drag = None;
                    } else if right_panel {
                        app.seam_drag = Some(SeamDrag::RightPanel {
                            from_x: x,
                            start: panel_width_now,
                        });
                    } else {
                        app.seam_drag = Some(SeamDrag::Sidebar {
                            from_x: x,
                            start: app.layout.sidebar_width,
                        });
                    }
                    cx.notify();
                }),
            );
        div()
            .relative()
            .h_full()
            .flex_shrink_0()
            .child(two_tone_divider(&self.tokens, &self.geometry))
            .child(handle)
    }

    /// The thread header: the [`regions::ShellRegion`] that draws it renders through here.
    pub(crate) fn render_header_region(&self, cx: &mut Context<'_, Self>) -> gpui_kit::AnyElement {
        render_chat_header(
            &ChatHeaderProps {
                shell: &self.shell,
                layout: &self.layout,
                draft_project_id: self.draft.as_ref().map(|d| d.project_id.as_str()),
                details_open: self.thread_details.open,
                terminal_open: self.terminal_drawer_open,
                header_rename: (self.rename_in_header && self.renaming_thread_id.is_some())
                    .then_some(&self.rename_input),
                tokens: &self.tokens,
                geometry: &self.geometry,
            },
            cx,
        )
        .into_any_element()
    }

    pub(super) fn render_chat_column(
        &self,
        viewport_h: f32,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        let header = regions::header_region(&self.regions.header, self.geometry.header_height_px);

        let join = CardJoin {
            left: self.layout.sidebar_open,
            right: self.layout.right_panel_open,
        };

        // Matches real Conn (`ChatView.tsx`): the chat card re-roots `--background` to opaque
        // `--shell-card` (`bg-background`), keeping the chat surface deeper than the glossy outer
        // shell and slightly deeper than the translucent sidebar card.
        let chat_card =
            inset_card(&self.tokens, &self.geometry, join).bg(hsla(self.tokens.shell_card));
        // Conn hosts the terminal as a bottom sheet in the chat card (`ThreadTerminalDrawer`).
        // The right panel's Terminal tab shows the same view, so the drawer yields to it.
        let drawer_visible = self.terminal_drawer_open
            && !(self.layout.right_panel_open
                && self.layout.right_panel_tab == RightPanelTab::Terminal);
        let chat_card = if drawer_visible {
            let terminal = self.right_panel.read(cx).terminal_entity();
            // A thread shown again with its drawer open starts the shell here, as the tab does.
            terminal.update(cx, |terminal, cx| terminal.ensure_started(cx));
            chat_card
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .flex_1()
                        .min_h_0()
                        .min_w_0()
                        .child(self.chat.clone()),
                )
                .child(crate::panels::terminal_drawer::render_terminal_drawer(
                    &terminal,
                    clamp_terminal_drawer_height(self.terminal_drawer_height, viewport_h),
                    &self.tokens,
                    cx,
                ))
        } else {
            chat_card.child(self.chat.clone())
        };

        let mut column = div()
            .id("conn-chat-column")
            .a11y(gpui_kit::Role::Main, "shell.chat-column", "Conversation")
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .h_full()
            .child(header)
            .child(chat_card);

        // `ThreadDetailsCard` popover: `side="bottom" align="end"` under the `SquareMenu`
        // toggle, `max-h-[calc(100dvh-6.5rem)]`.
        if self.thread_details.open
            && self.draft.is_none()
            && let Some(thread) = self.selected_thread_record()
        {
            let environment_label = self
                .hover_environment_label(self.layout.selected_thread_id.as_deref())
                .unwrap_or_else(|| "Local".to_owned());
            let subagent_children = self
                .selected_timeline()
                .map(|timeline| {
                    self.subagent_children(timeline, self.layout.selected_thread_id.as_deref())
                })
                .unwrap_or_default();
            let card = render_thread_details_card(
                &DetailsCardProps {
                    shell: &self.shell,
                    thread,
                    state: &self.thread_details,
                    task_links: self.selected_timeline().map(|t| &t.task_links),
                    timeline: self.selected_timeline(),
                    catalog: self.server_config.catalog(),
                    subagent_children: &subagent_children,
                    environment_label: &environment_label,
                    max_height: (viewport_h
                        - self.geometry.header_height_px
                        - self.geometry.shell_inset_px
                        - 2.0 * THREAD_DETAILS_CARD_GAP_PX)
                        .max(160.0),
                    tokens: &self.tokens,
                },
                cx,
            );
            // Sits inside the chat card with Conn's `THREAD_DETAILS_CARD_GAP` (12px) from its
            // top and right edges (`threadDetailsCardLayout.ts`); the card has no right margin
            // when the right panel is joined to it.
            let card_right_margin = if self.layout.right_panel_open {
                0.0
            } else {
                self.geometry.shell_inset_px
            };
            column = column.child(
                gpui_kit::deferred(
                    div()
                        .absolute()
                        .top(px(
                            self.geometry.header_height_px + THREAD_DETAILS_CARD_GAP_PX
                        ))
                        .right(px(card_right_margin + THREAD_DETAILS_CARD_GAP_PX))
                        .child(card),
                )
                .with_priority(4),
            );
        }
        column
    }

    /// A `1`-`9` key with no control focused picks the pending question's option, as a key
    /// pressed on a page's body does in Conn. The chat must be showing.
    pub(super) fn pick_question_option_from_idle_focus(
        &mut self,
        event: &gpui_kit::KeyDownEvent,
        window: &mut gpui_kit::Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        let chat_hidden = self.layout.right_panel_open && self.right_panel_maximized;
        // A sidebar row focused by the pointer is as idle as the page body; one focused by keys
        // keeps its keys (`[data-sidebar-row]:focus-visible`).
        let idle = window.focused(cx).is_none_or(|focused| {
            focused == self.focus_handle
                || (!window.last_input_was_keyboard() && self.sidebar_tree.owns(&focused))
        });
        if chat_hidden || !idle {
            return false;
        }
        self.chat
            .update(cx, |chat, cx| chat.on_question_key(event, window, cx, true))
    }

    pub(super) fn render_right_panel_column(
        &self,
        viewport_w: f32,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        use crate::panels::header::{
            PanelHeaderCallbacks, PanelHeaderProps, PanelRouteSwitcher, render_panel_header,
        };
        use std::rc::Rc;
        let app = cx.entity();
        let available_tabs = self.available_right_panel_tabs();
        let open_tabs = self.visible_right_panel_tabs();
        let active_surface =
            self.right_panel
                .read(cx)
                .displayed_surface(self.right_panel_surface(), &open_tabs, cx);
        let browser_titles = self
            .right_panel
            .read(cx)
            .browser_titles(self.right_panel_tabs.browser_ids(), cx);
        let terminal_machine = self.right_panel.read(cx).terminal_machine(cx);
        let active_route_addon = match &active_surface {
            conn_state::PanelSurface::Kind(RightPanelTab::Addon(id)) => self
                .panel_addons
                .iter()
                .find(|addon| addon.manifest.id == *id)
                .and_then(|addon| addon.external_url().map(|active_url| (addon, active_url))),
            _ => None,
        };
        let active_route_default = active_route_addon
            .as_ref()
            .and_then(|(addon, _)| addon.default_url());
        let route_switcher = active_route_addon.as_ref().map(|(addon, active_url)| {
            let panel_id = addon.manifest.id.clone();
            let orbit_project = addon.orbit_project();
            let instances = orbit_project
                .and_then(|slug| self.orbit_project_instances.get(slug))
                .map_or(&[][..], Vec::as_slice);
            let is_preview = addon.preview_url().is_some();
            PanelRouteSwitcher {
                panel_id: &addon.manifest.id,
                active_url: active_url.as_str(),
                default_url: active_route_default.as_deref(),
                is_preview,
                orbit_project,
                instances,
                menu_open: self.panel_route_menu_open,
                on_toggle_menu: {
                    let app = app.clone();
                    let orbit_slug = orbit_project.map(str::to_owned);
                    Rc::new(move |_, cx| {
                        app.update(cx, |this, cx| {
                            this.right_panel_add_menu_open = false;
                            this.panel_route_menu_open = !this.panel_route_menu_open;
                            if this.panel_route_menu_open
                                && let Some(slug) = orbit_slug.as_deref()
                            {
                                this.refresh_orbit_project_instances(slug, cx);
                            }
                            cx.notify();
                        });
                    })
                },
                on_select_route: {
                    let app = app.clone();
                    let panel_id = panel_id.clone();
                    Rc::new(move |url, _, cx| {
                        app.update(cx, |this, cx| {
                            let _ = this.set_panel_route(&panel_id, url, cx);
                        });
                    })
                },
                on_reload: {
                    let app = app.clone();
                    Rc::new(move |_, cx| {
                        app.update(cx, |this, cx| {
                            this.panel_route_menu_open = false;
                            this.right_panel
                                .update(cx, |panel, cx| panel.reload_addon(&panel_id, cx));
                            cx.notify();
                        });
                    })
                },
            }
        });
        let header = render_panel_header(
            PanelHeaderProps {
                open_tabs: &open_tabs,
                browser_titles: &browser_titles,
                active_tab: &active_surface,
                maximized: self.right_panel_maximized,
                owns_window_leading_edge: self.right_panel_maximized && !self.layout.sidebar_open,
                panel_open: self.layout.right_panel_open,
                add_menu_open: self.right_panel_add_menu_open,
                available_tabs: &available_tabs,
                addons: &self.panel_addons,
                has_project: self.shown_thread_has_project(),
                terminal_machine: terminal_machine.as_deref(),
                route_switcher,
                tokens: &self.tokens,
            },
            PanelHeaderCallbacks {
                on_select_tab: {
                    let app = app.clone();
                    Rc::new(move |tab, _, cx| {
                        app.update(cx, |this, cx| {
                            this.panel_route_menu_open = false;
                            this.select_right_panel_surface(tab, cx);
                        });
                    })
                },
                on_close_tab: Some({
                    let app = app.clone();
                    Rc::new(move |tab, _, cx| {
                        app.update(cx, |this, cx| {
                            this.panel_route_menu_open = false;
                            this.close_right_panel_tab(&tab, cx);
                        });
                    })
                }),
                on_toggle_add_menu: {
                    let app = app.clone();
                    Rc::new(move |window, cx| {
                        app.update(cx, |this, cx| {
                            this.panel_route_menu_open = false;
                            this.right_panel_add_menu_open = !this.right_panel_add_menu_open;
                            if this.right_panel_add_menu_open {
                                this.reload_panel_addons(cx);
                                // Conn focuses the trigger, so the menu's letter keys and
                                // Escape reach it whatever had the keyboard before.
                                window.focus(&this.focus_handle, cx);
                            }
                            cx.notify();
                        });
                    })
                },
                on_add_tab: {
                    let app = app.clone();
                    Rc::new(move |tab, _, cx| {
                        app.update(cx, |this, cx| this.add_right_panel_tab(tab, cx));
                    })
                },
                on_toggle_maximize: {
                    let app = app.clone();
                    Rc::new(move |_, cx| {
                        app.update(cx, |this, cx| this.toggle_right_panel_maximized(cx));
                    })
                },
                on_toggle_panel: {
                    let app = app.clone();
                    Rc::new(move |_, cx| {
                        app.update(cx, |this, cx| {
                            this.right_panel_add_menu_open = false;
                            this.toggle_right_panel(cx);
                        });
                    })
                },
                on_open_sidebar: Rc::new(move |_, cx| {
                    app.update(cx, |this, cx| this.toggle_sidebar(cx));
                }),
            },
        );

        // Matches real Conn (`RightPanelTabs.tsx`): right-panel cards paint opaque `--shell-card`
        // (`[--background:var(--shell-card)]`), preserving crisp contrast against the lighter
        // glossy outer shell.
        let card = inset_card(
            &self.tokens,
            &self.geometry,
            CardJoin {
                left: true,
                right: false,
            },
        )
        .bg(hsla(self.tokens.shell_card));
        let card = if self.right_panel_shows_launcher() {
            card.child(crate::panels::header::render_panel_launcher(
                &self.tokens,
                &available_tabs,
                &self.panel_addons,
                self.shown_thread_has_project(),
                Rc::new({
                    let app = cx.entity();
                    move |tab, _, cx| {
                        app.update(cx, |this, cx| this.add_right_panel_tab(tab, cx));
                    }
                }),
            ))
        } else {
            card.child(self.right_panel.clone())
        };

        let column = div()
            .id("conn-right-panel-column")
            .a11y(
                gpui_kit::Role::Complementary,
                "shell.right-panel-column",
                "Right panel",
            )
            .flex()
            .flex_col()
            .h_full();
        let column = if self.right_panel_maximized {
            column.flex_1().min_w_0()
        } else {
            column
                .w(px(self.right_panel_effective_width(viewport_w)))
                .flex_shrink_0()
        };
        column.child(header).child(card)
    }
}

impl ConnApp {
    /// The workspace rail and the thread sidebar: the [`regions::ShellRegion`] that draws them
    /// renders through here. What the sidebar shows that changes the app (a held drop the server
    /// has shown through, the ranked message matches) is settled here, as it is drawn.
    pub(crate) fn render_sidebar_region(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> gpui_kit::AnyElement {
        if !self.layout.sidebar_open {
            return div().into_any_element();
        }
        // What the sidebar draws that changes the app: a drop the server has shown through ends,
        // the search ranks what it found, and the shelf starts its scope.
        self.release_settled_drop();
        let search_text = self.sidebar_search_query(cx);
        if !search_text.trim().is_empty() {
            self.refresh_message_matches(&search_text);
        }
        let shelf_scope = self.settled_scope_key();
        let shelf_visible = self.sidebar.visible_count(&shelf_scope);
        let shelf_more = self.older_more_state();
        // A held row shows the lists as they would be with it dropped where it is.
        let drag_view = self.sidebar.drag.as_ref().map(|drag| {
            let projection = match &drag.target {
                Some(target) => conn_state::sidebar_drag::project(
                    &drag.id,
                    target,
                    &drag.pinned,
                    &drag.active,
                    &drag.settled,
                    // The held row shows in the shelf where it would settle, closed or not.
                    true,
                ),
                None => conn_state::sidebar_drag::Projection {
                    pinned: drag.pinned.clone(),
                    active: drag.active.clone(),
                    settled: drag.settled.clone(),
                },
            };
            (
                drag.id.clone(),
                drag.from,
                drag.target.as_ref().map(|t| t.section),
                projection,
            )
        });
        let draft_rows = self.sidebar_draft_rows(cx);
        let draft_environment_id = self.environment_id();
        let draft_sidebar = DraftSidebar {
            rows: draft_rows
                .iter()
                .map(|row| DraftRowView {
                    row,
                    project: self
                        .shell
                        .project_in_environment(Some(&draft_environment_id), &row.project_id),
                })
                .collect(),
            undo: self
                .discard_failure
                .map(UndoNotice::Failed)
                .or_else(|| self.discards.notice().map(UndoNotice::Undoable)),
            undo_focus: &self.undo_focus,
            unsent_threads: self.sidebar_unsent_threads(cx),
        };
        self.sidebar_jump_hints_shown = self.jump_hints_visible(window, cx);
        let jump_order = self.jump_hint_order(window, cx);
        let hover_open_for = self
            .thread_hover
            .open_for()
            .filter(|_| !self.thread_hover_suppressed());
        let hover_environment_label = self.hover_environment_label(hover_open_for);
        let hover_server_config = self.active_server_config();
        let machine_icons = self.linked.machine_icons();
        let scratch_projects = self.scratch_project_ids();
        div()
            .flex()
            .flex_row()
            .size_full()
            .child(render_workspace_rail(
                &self.orbit.workspaces,
                &self.workspace_images,
                self.active_workspace.as_deref(),
                &self.tokens,
                &self.geometry,
                &self.rail_gesture,
                cx,
            ))
            .child(render_thread_sidebar(
                &self.shell,
                &self.layout,
                &self.orbit.workspaces,
                self.active_workspace.as_deref(),
                &draft_sidebar,
                &SidebarMarks {
                    jump_order: &jump_order,
                    selection: &self.thread_selection,
                    shelf: crate::sidebar::thread_list::ShelfMarks {
                        expanded: self.sidebar.settled_expanded,
                        visible_count: shelf_visible,
                        more: shelf_more,
                    },
                    search: crate::sidebar::thread_list::SearchMarks {
                        order: &self.sidebar.search.order,
                        excerpts: &self.sidebar.search.excerpts,
                        matched_query: &self.sidebar.search.matched_query,
                        pending: self.sidebar.search.pending(),
                        failed: self.sidebar.search.failed(),
                    },
                    pending_drop: self
                        .sidebar
                        .pending_drop
                        .as_ref()
                        .map(|p| (&p.drop, &p.thread)),
                    drag: drag_view.as_ref().map(|(held, from, target, projection)| {
                        crate::sidebar::thread_list::DragMarks {
                            held,
                            from: *from,
                            target: *target,
                            pinned: &projection.pinned,
                            active: &projection.active,
                            settled: &projection.settled,
                        }
                    }),
                    sweep: self.sidebar.sweep.as_ref().map(|sweep| {
                        crate::sidebar::thread_list::SweepMarks {
                            keys: &sweep.keys,
                            action: sweep.action,
                        }
                    }),
                },
                &self.sidebar_search_input,
                self.sidebar_search_highlight.as_deref(),
                self.renaming_thread_id
                    .as_deref()
                    .filter(|_| !self.rename_in_header),
                &self.rename_input,
                self.sidebar_filter_menu_open,
                &ThreadHoverView {
                    open_for: hover_open_for,
                    environment_label: hover_environment_label.as_deref(),
                    catalog: hover_server_config.catalog(),
                    origins: Some(self.linked.origins()),
                    machine_icons: &machine_icons,
                    scratch_projects: &scratch_projects,
                    primary_machine_icon: self.primary_machine_icon(),
                    rect: self.thread_hover.row_rect(),
                },
                &mut self.sidebar_tree,
                &self.tokens,
                &self.geometry,
                window,
                cx,
            ))
            .into_any_element()
    }
}

impl Render for ConnApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        self.sync_details_task_history(cx);
        self.sync_details_schedules(cx);
        self.refresh_workspace_images();
        RENDERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        #[cfg(test)]
        crate::render_stats::rendered(|c| &mut c.root);
        // Another thread on screen drops the viewer, as web drops its preview.
        if self.image_viewer.as_ref().is_some_and(|viewer| {
            viewer.read(cx).thread_id() != self.layout.selected_thread_id.as_deref()
        }) {
            self.close_image_viewer(false, window, cx);
        }
        self.sync_thread_menu_focus(window, cx);
        self.sync_undo_notice_focus(window, cx);
        #[cfg(feature = "zed-files")]
        if self.layout.right_panel_open
            && self.layout.right_panel_tab == RightPanelTab::File
            && window.focused(cx).is_none()
        {
            self.focus_handle.focus(window, cx);
        }
        let viewport = window.viewport_size();
        let viewport_w = f32::from(viewport.width);
        let viewport_h = f32::from(viewport.height);
        let mut root = div()
            .id("conn-shell-root")
            .a11y_group("shell.root", "Conn workspace")
            .track_focus(&self.focus_handle)
            .capture_key_down(
                cx.listener(|app, event: &gpui_kit::KeyDownEvent, window, cx| {
                    if std::mem::take(&mut app.keystroke_consumed) {
                        return;
                    }
                    if app.handle_image_viewer_key(event, window, cx) {
                        cx.stop_propagation();
                        return;
                    }
                    if std::env::var_os("CONN_GPUI_FRAME_LOG").is_some() {
                        eprintln!(
                            "key: {:?} {:?}",
                            event.keystroke.modifiers, event.keystroke.key
                        );
                    }
                    if app.thread_traversal_key_down(event, cx) {
                        cx.stop_propagation();
                        return;
                    }
                    if app.handle_add_menu_key(event, cx) {
                        cx.stop_propagation();
                        return;
                    }
                    if app.handle_launcher_key(event, window, cx) {
                        cx.stop_propagation();
                        return;
                    }
                    if app.pick_question_option_from_idle_focus(event, window, cx) {
                        return;
                    }
                    if event.keystroke.key == "escape" && app.escape_shell_popovers(cx) {
                        cx.stop_propagation();
                        return;
                    }
                    // Escape drops a selection in the thread's text, and only then: with none, it
                    // goes on to whatever else wants it. An open message or link menu has it
                    // first, and closes without touching the selection.
                    if event.keystroke.key == "escape" && app.chat.read(cx).has_open_menu() {
                        return;
                    }
                    if crate::chat::selection::clear_on_escape(event, window, cx) {
                        cx.stop_propagation();
                    }
                }),
            )
            .on_modifiers_changed(cx.listener(
                |app, event: &gpui_kit::ModifiersChangedEvent, window, cx| {
                    #[cfg(feature = "zed-files")]
                    app.right_panel.update(cx, |panel, cx| {
                        panel.file_modifiers_changed(event.modifiers, window, cx)
                    });
                    app.modifiers_changed(&event.modifiers, window, cx);
                },
            ))
            .on_mouse_down(
                gpui_kit::MouseButton::Left,
                cx.listener(|app, _, _window, cx| {
                    // A click outside open header popovers closes them (their triggers and items
                    // stop propagation).
                    let mut changed = false;
                    if app.right_panel_add_menu_open {
                        app.right_panel_add_menu_open = false;
                        changed = true;
                    }
                    if app.panel_route_menu_open {
                        app.panel_route_menu_open = false;
                        changed = true;
                    }
                    if app.sidebar_filter_menu_open {
                        app.sidebar_filter_menu_open = false;
                        changed = true;
                    }
                    changed |= app.dismiss_transient_popovers(cx);
                    if changed {
                        cx.notify();
                    }
                }),
            )
            .on_mouse_down(
                gpui_kit::MouseButton::Right,
                cx.listener(|app, _, _window, cx| {
                    app.dismiss_transient_popovers(cx);
                }),
            )
            .on_action(cx.listener(|app, _: &ToggleSidebar, _window, cx| {
                app.toggle_sidebar(cx);
            }))
            .on_action(cx.listener(|app, _: &ToggleRightPanel, _window, cx| {
                app.toggle_right_panel(cx);
            }))
            .on_action(cx.listener(|app, _: &ToggleTerminal, window, cx| {
                app.toggle_terminal_drawer(window, cx);
            }))
            .on_action(cx.listener(|app, _: &NewRightPanelSurface, window, cx| {
                app.open_right_panel_add_menu(window, cx);
            }))
            .on_action(cx.listener(|app, _: &NewThread, window, cx| {
                app.start_general_draft(Some(window), cx).detach();
            }))
            .on_action(
                cx.listener(|app, _: &crate::palette::OpenCommandPalette, window, cx| {
                    if std::env::var_os("CONN_GPUI_FRAME_LOG").is_some() {
                        eprintln!("action: open command palette");
                    }
                    app.open_command_palette(window, cx);
                }),
            )
            .on_action(
                cx.listener(|app, _: &crate::settings::OpenSettings, window, cx| {
                    app.open_settings(window, cx);
                }),
            )
            .relative()
            .flex()
            .flex_row()
            .size_full()
            .overflow_hidden()
            .bg(hsla(self.tokens.shell_fill))
            .font_family(".SystemUIFont")
            .text_size(px(self.geometry.ui_font_size_px))
            .line_height(px(self.geometry.ui_line_height_px))
            .text_color(hsla(self.tokens.foreground));

        if std::mem::take(&mut self.reveal_open_row)
            && let Some(open) = self.layout.selected_thread_id.clone()
        {
            // The row is drawn by the end of this frame, which is when its place is known.
            let app = cx.entity().downgrade();
            window.on_next_frame(move |_, cx| {
                let _ = app.update(cx, |app, cx| {
                    app.sidebar_tree.reveal_row(&open);
                    cx.notify();
                });
            });
        }
        self.sync_sidebar_inputs(window, cx);
        if self.layout.sidebar_open {
            let width = crate::shell::WORKSPACE_RAIL_WIDTH_PX + self.layout.sidebar_width;
            root = root
                .child(regions::sidebar_region(&self.regions.sidebar, width))
                .child(self.render_seam(false, viewport_w, cx));
        }

        let maximized = self.layout.right_panel_open && self.right_panel_maximized;
        if !maximized {
            root = root.child(self.render_chat_column(viewport_h, cx));
        }

        if self.layout.right_panel_open {
            if !maximized {
                root = root.child(self.render_seam(true, viewport_w, cx));
            }
            root = root.child(self.render_right_panel_column(viewport_w, cx));
        }

        // A row held or swept (`SidebarPointerSensor`): window-level capture listeners follow the
        // pointer over any surface, end the gesture on release, and `Escape` cancels it.
        if self.pointer_captured() {
            let entity = cx.entity().downgrade();
            root = root.child(
                gpui_kit::canvas(
                    |_, _, _| {},
                    move |_, (), window, _| {
                        let move_entity = entity.clone();
                        window.on_mouse_event(
                            move |event: &gpui_kit::MouseMoveEvent, phase, _window, cx| {
                                if phase != gpui_kit::DispatchPhase::Capture {
                                    return;
                                }
                                let _ = move_entity.update(cx, |app, cx| {
                                    if event.pressed_button == Some(gpui_kit::MouseButton::Left) {
                                        app.sidebar_pointer_moved(event.position, cx);
                                    } else {
                                        // The button went up where nothing saw it.
                                        app.cancel_pointer_gesture(cx);
                                    }
                                });
                            },
                        );
                        let up_entity = entity;
                        window.on_mouse_event(
                            move |_: &gpui_kit::MouseUpEvent, phase, _window, cx| {
                                if phase != gpui_kit::DispatchPhase::Capture {
                                    return;
                                }
                                let _ = up_entity.update(cx, |app, cx| {
                                    app.sidebar_pointer_released(false, cx);
                                });
                            },
                        );
                    },
                )
                .absolute()
                .size_full(),
            );
        }

        // Seam drag-resize (`SidebarRail`): window-level capture listeners follow the pointer
        // over any surface (terminal, browser) and end the drag on release, even off-window.
        if self.seam_drag.is_some() {
            let entity = cx.entity().downgrade();
            root = root.child(
                gpui_kit::canvas(
                    |_, _, _| {},
                    move |_, (), window, _| {
                        let move_entity = entity.clone();
                        window.on_mouse_event(
                            move |event: &gpui_kit::MouseMoveEvent, phase, _window, cx| {
                                if phase != gpui_kit::DispatchPhase::Capture {
                                    return;
                                }
                                let _ = move_entity.update(cx, |app, cx| {
                                    let Some(drag) = app.seam_drag else {
                                        return;
                                    };
                                    if event.pressed_button == Some(gpui_kit::MouseButton::Left) {
                                        app.apply_seam_drag(
                                            drag,
                                            f32::from(event.position.x),
                                            f32::from(event.position.y),
                                            (viewport_w, viewport_h),
                                        );
                                    } else {
                                        app.seam_drag = None;
                                    }
                                    cx.notify();
                                });
                            },
                        );
                        let up_entity = entity.clone();
                        window.on_mouse_event(
                            move |_: &gpui_kit::MouseUpEvent, phase, _window, cx| {
                                if phase != gpui_kit::DispatchPhase::Capture {
                                    return;
                                }
                                let _ = up_entity.update(cx, |app, cx| {
                                    if let Some(drag) = app.seam_drag.take() {
                                        app.remember_seam_width(drag);
                                        app.save_thread_panels(cx);
                                        cx.notify();
                                    }
                                });
                            },
                        );
                    },
                )
                .absolute()
                .size_full(),
            );
        }

        if let Some(anchor) = &self.thread_menu
            && let Some(items) = self.thread_menu_items(anchor)
        {
            let anchor = anchor.clone();
            root = root.child(render_thread_action_menu(
                &items,
                &anchor,
                viewport,
                &self.thread_menu_focus,
                &self.tokens,
                cx,
            ));
        }

        if let Some(anchor) = &self.rail_menu {
            let anchor = anchor.clone();
            root = root.child(crate::sidebar::rail::render_rail_menu(
                &anchor,
                &self.tokens,
                cx,
            ));
        }

        if let Some(viewer) = &self.image_viewer {
            root = root.child(crate::chat::image_viewer::render_overlay(viewer));
        }
        if let Some(modal) = &self.settings_modal {
            root = root.child(crate::settings::render_overlay(modal));
        }
        if let Some(editor) = &self.workspace_editor {
            root = root.child(editor.clone());
        }
        if let Some(palette) = &self.command_palette {
            root = root.child(crate::palette::render_overlay(palette));
        }

        root
    }
}
