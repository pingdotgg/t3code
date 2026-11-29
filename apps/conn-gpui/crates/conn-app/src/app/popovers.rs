//! The command palette, Settings, the image viewer, and the sidebar's thread and draft menus.

use gpui_kit::{App, AppContext as _, Context, Window};

use crate::sidebar::thread_menu::{
    DraftMenuState, MenuCursor, ThreadMenuAction, ThreadMenuAnchor, ThreadMenuState,
    build_bulk_menu_items, build_draft_action_menu_items, build_thread_action_menu_items,
};

use super::ConnApp;

impl ConnApp {
    /// Opens (or closes) the `Cmd+K` command palette.
    pub(crate) fn open_command_palette(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        use crate::palette::{CommandPalette, PaletteAction, PaletteEvent, PaletteItems};
        if self.command_palette.take().is_some() {
            self.restore_focus(window, cx);
            self.sync_browser_visibility(cx);
            cx.notify();
            return;
        }
        self.remember_focus(window, cx);
        let active_server_id = self.orbit.active_server_id.clone().or_else(|| {
            self.server_url
                .as_deref()
                .and_then(|url| self.orbit.fleet.find_by_url(url))
                .map(|t| t.server_id.clone())
        });
        let items = PaletteItems::from_shell(
            &self.shell,
            self.layout.selected_thread_id.as_deref(),
            &self.theme_id,
            &self.orbit.custom_themes,
            &self.orbit.fleet,
            active_server_id.as_deref(),
        );
        let tokens = self.tokens.clone();
        let palette = cx.new(|cx| CommandPalette::new(items, tokens, window, cx));
        let sub = cx.subscribe_in(
            &palette,
            window,
            |app, _entity, event: &PaletteEvent, window, cx| {
                app.command_palette = None;
                app.restore_focus(window, cx);
                match event {
                    PaletteEvent::SelectThread(id) => app.select_thread(id.clone(), cx),
                    PaletteEvent::ConnectOrbitTarget(server_id) => {
                        app.connect_orbit_target(server_id.clone(), cx);
                    }
                    PaletteEvent::ApplyTheme(id) => {
                        app.set_theme(id, cx);
                    }
                    PaletteEvent::Action(PaletteAction::NewThread) => {
                        app.start_general_draft(Some(window), cx).detach();
                    }
                    PaletteEvent::Action(PaletteAction::ToggleSidebar) => app.toggle_sidebar(cx),
                    PaletteEvent::Action(PaletteAction::ToggleRightPanel) => {
                        app.toggle_right_panel(cx);
                    }
                    PaletteEvent::Action(PaletteAction::OpenPanel(tab)) => {
                        app.select_right_panel_tab(tab.clone(), cx);
                    }
                    PaletteEvent::Action(PaletteAction::SelectProject(id)) => {
                        app.select_workspace(Some(id.clone()), cx);
                    }
                    PaletteEvent::Action(PaletteAction::OpenSettings) => {
                        app.open_settings(window, cx);
                    }
                    PaletteEvent::Dismiss => cx.notify(),
                }
                app.sync_browser_visibility(cx);
            },
        );
        self.overlay_subscriptions.push(sub);
        self.command_palette = Some(palette);
        self.sync_browser_visibility(cx);
        cx.notify();
    }

    /// Notes what has the keyboard before an overlay takes it.
    pub(super) fn remember_focus(&mut self, window: &Window, cx: &App) {
        self.focus_before_overlay = window.focused(cx);
    }

    /// Gives the keyboard back after an overlay closes: to what had it before, or to the shell
    /// root. Without this nothing keeps focus, and the app's shortcuts (Cmd+K, Cmd+N) stop
    /// working until a click.
    pub(super) fn restore_focus(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        let handle = self
            .focus_before_overlay
            .take()
            .unwrap_or_else(|| self.focus_handle.clone());
        window.focus(&handle, cx);
    }

    /// Opens (or closes) the Settings route modal.
    pub(crate) fn open_settings(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.open_settings_page(None, window, cx);
    }

    /// Opens the Settings route modal, optionally landing directly on `page` (or closing it when
    /// toggled with `page == None`).
    pub(crate) fn open_settings_page(
        &mut self,
        page: Option<crate::settings::SettingsPage>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        use crate::settings::{SettingsConnectionInfo, SettingsEvent, SettingsModal};
        if let Some(existing) = &self.settings_modal {
            if let Some(target_page) = page {
                existing.update(cx, |m, cx| m.select_page(target_page, cx));
                return;
            }
            self.settings_modal = None;
            self.restore_focus(window, cx);
            self.sync_browser_visibility(cx);
            cx.notify();
            return;
        }
        self.remember_focus(window, cx);
        let connection = SettingsConnectionInfo {
            server_label: self.server_label.clone(),
            server_url: self.server_url.clone(),
            status: self.status.clone(),
        };
        let orbit_info = self.orbit.settings_info(self.server_url.as_deref());
        let custom_themes = self.orbit.custom_themes.clone();
        let theme_id = self.theme_id.clone();
        let tokens = self.tokens.clone();
        let reduce_transparency = self.reduce_transparency;
        let persist_composer_context_strip = self.persist_composer_context_strip;
        let live_connection = self.connection.clone();
        let projects = self.scheduled_task_projects();
        let default_model = self.default_scheduled_task_model();
        let modal = cx.new(|cx| {
            let mut m = SettingsModal::new(
                theme_id,
                tokens,
                reduce_transparency,
                persist_composer_context_strip,
                connection,
                live_connection,
                projects,
                default_model,
                orbit_info,
                &custom_themes,
                window,
                cx,
            );
            if let Some(target_page) = page {
                m.select_page(target_page, cx);
            }
            m
        });
        let sub = cx.subscribe_in(
            &modal,
            window,
            |app, _entity, event: &SettingsEvent, window, cx| match event {
                SettingsEvent::ApplyTheme(id) => {
                    // set_theme pushes the new tokens into the open modal too.
                    app.set_theme(id, cx);
                }
                SettingsEvent::ReduceTransparency(enabled) => {
                    app.set_reduce_transparency(*enabled, cx);
                }
                SettingsEvent::PersistComposerContextStrip(enabled) => {
                    app.set_persist_composer_context_strip(*enabled, cx);
                }
                SettingsEvent::OrbitSyncNow => {
                    app.sync_orbit_profile(true, cx);
                }
                SettingsEvent::OrbitBindProfile(profile_id) => {
                    app.bind_orbit_profile(*profile_id, cx);
                }
                SettingsEvent::OrbitCreateProfile(name) => {
                    app.create_orbit_profile(name.clone(), cx);
                }
                SettingsEvent::OrbitForcePush => {
                    app.force_push_orbit_profile(cx);
                }
                SettingsEvent::OrbitForcePull => {
                    app.force_pull_orbit_profile(cx);
                }
                SettingsEvent::OrbitRestoreBackup => {
                    app.restore_orbit_backup(cx);
                }
                SettingsEvent::OrbitConnectTarget(server_id) => {
                    app.connect_orbit_target(server_id.clone(), cx);
                }
                SettingsEvent::OrbitWakeInstance {
                    instance_id,
                    server_id,
                } => {
                    app.wake_orbit_instance(*instance_id, server_id.clone(), cx);
                }
                SettingsEvent::LinkedEnvironmentEnabled {
                    environment_id,
                    enabled,
                } => {
                    app.set_linked_environment_enabled(environment_id, *enabled, cx);
                }
                SettingsEvent::LinkInstance { server_id, linked } => {
                    app.set_linked_instance(server_id, *linked, cx);
                }
                SettingsEvent::OrbitToggleSyncWorkspaces(enabled) => {
                    app.orbit.snapshot.prefs.sync_workspaces = *enabled;
                    app.orbit.persist_snapshot();
                    if *enabled {
                        app.sync_orbit_profile(false, cx);
                    }
                }
                SettingsEvent::OrbitToggleSyncAppearance(enabled) => {
                    app.orbit.snapshot.prefs.sync_appearance = *enabled;
                    app.orbit.persist_snapshot();
                    if *enabled {
                        app.sync_orbit_profile(true, cx);
                    }
                }
                SettingsEvent::OrbitToggleSyncDesktopSettings(enabled) => {
                    app.orbit.snapshot.prefs.sync_desktop_settings = *enabled;
                    app.orbit.persist_snapshot();
                    if *enabled {
                        app.sync_orbit_profile(false, cx);
                    }
                }
                SettingsEvent::ConnectDirectServer {
                    raw_url,
                    bearer_token,
                } => {
                    app.connect_direct_server(raw_url.clone(), bearer_token.clone(), cx);
                }
                SettingsEvent::Close => {
                    app.settings_modal = None;
                    app.restore_focus(window, cx);
                    app.sync_browser_visibility(cx);
                    cx.notify();
                }
            },
        );
        self.overlay_subscriptions.push(sub);
        self.settings_modal = Some(modal);
        self.push_server_config(cx);
        self.sync_browser_visibility(cx);
        cx.notify();
    }

    /// Opens the full-image viewer on `items[index]`. It takes the keyboard and gives it back to
    /// what had it when it closes.
    pub(super) fn open_image_viewer(
        &mut self,
        items: Vec<crate::chat::image_viewer::ViewerItem>,
        index: usize,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        use crate::chat::image_viewer::{ImageViewer, ImageViewerEvent, ViewerOpen};
        if items.is_empty() {
            return;
        }
        // One viewer at a time: a second open (a double click) replaces the first.
        self.close_image_viewer(false, window, cx);
        let return_focus = window
            .focused(cx)
            .or_else(|| Some(self.focus_handle.clone()));
        let thread_id = self.layout.selected_thread_id.clone();
        // The thread's own connection: a linked environment's attachments live on that
        // environment, not on the primary connection. Stepping through the gallery reuses it.
        let connection = self.context_connection();
        let environment = self
            .context_server_url(self.context_environment().as_deref())
            .map(str::to_owned);
        let store = self.chat.read(cx).image_store();
        let tokens = self.tokens.clone();
        let open = ViewerOpen {
            items,
            index,
            connection,
            environment,
            store,
            thread_id,
            return_focus,
        };
        let viewer = cx.new(|cx| ImageViewer::new(open, tokens, window, cx));
        let sub = cx.subscribe_in(
            &viewer,
            window,
            |app, _viewer, event: &ImageViewerEvent, window, cx| match event {
                ImageViewerEvent::Close => app.close_image_viewer(true, window, cx),
            },
        );
        self.image_viewer_subscription = Some(sub);
        self.image_viewer = Some(viewer);
        self.sync_browser_visibility(cx);
        cx.notify();
    }

    /// Closes the image viewer. `restore` gives the keyboard back to what had it before; a thread
    /// switch skips that, as the old composer is gone.
    pub(super) fn close_image_viewer(
        &mut self,
        restore: bool,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(viewer) = self.image_viewer.take() else {
            return;
        };
        self.image_viewer_subscription = None;
        let focus = viewer.update(cx, |viewer, cx| {
            viewer.release_images(cx);
            viewer.take_return_focus()
        });
        let focus = focus
            .filter(|_| restore)
            .unwrap_or_else(|| self.focus_handle.clone());
        window.focus(&focus, cx);
        self.sync_browser_visibility(cx);
        cx.notify();
    }

    /// Routes a key to the open image viewer: Escape, arrows and zoom keys. Returns whether it
    /// was used. The palette and Settings, opened on top of it, keep their own keys.
    pub(super) fn handle_image_viewer_key(
        &mut self,
        event: &gpui_kit::KeyDownEvent,
        window: &Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        if self.command_palette.is_some() || self.settings_modal.is_some() {
            return false;
        }
        let Some(viewer) = self.image_viewer.clone() else {
            return false;
        };
        viewer.update(cx, |viewer, cx| viewer.handle_key(event, window, cx))
    }

    /// Items of the open sidebar menu: a draft row's, or a thread's.
    pub(super) fn thread_menu_items(
        &self,
        anchor: &ThreadMenuAnchor,
    ) -> Option<Vec<crate::sidebar::thread_menu::ThreadMenuItem>> {
        if anchor.draft {
            let draft = self.draft_session(&anchor.thread_id)?;
            return Some(build_draft_action_menu_items(DraftMenuState {
                has_path: self.draft_workspace_path(draft).is_some(),
                has_branch: draft.branch.as_deref().is_some_and(|b| !b.is_empty()),
                has_project: self.shell.project(&draft.project_id).is_some(),
            }));
        }
        if anchor.bulk {
            let ids = self.bulk_targets();
            return (!ids.is_empty()).then(|| build_bulk_menu_items(self.bulk_facts(&ids)));
        }
        let thread = self.shell.find_thread(&anchor.thread_id)?;
        let state =
            ThreadMenuState::for_thread(&self.shell, thread, self.active_workspace.as_deref());
        Some(build_thread_action_menu_items(&state))
    }

    /// Opens the menu of a draft row at `position` (window coordinates).
    pub(crate) fn open_draft_menu(
        &mut self,
        draft_id: String,
        position: gpui_kit::Point<gpui_kit::Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.draft_session(&draft_id).is_none_or(|d| d.launching) {
            return;
        }
        self.thread_details.copy_menu = None;
        self.thread_hover.dismiss();
        self.thread_menu_copy_close_gen = self.thread_menu_copy_close_gen.wrapping_add(1);
        self.thread_menu_focus_pending = true;
        self.thread_menu = Some(ThreadMenuAnchor {
            thread_id: draft_id,
            draft: true,
            bulk: false,
            position,
            copy_open: false,
            cursor: MenuCursor::default(),
        });
        cx.notify();
    }

    /// Runs one item of a draft row's menu (`handleDraftContextMenu`).
    pub(crate) fn run_draft_menu_action(
        &mut self,
        draft_id: String,
        action: ThreadMenuAction,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_menu = None;
        cx.notify();
        let Some(draft) = self.draft_session(&draft_id).cloned() else {
            return;
        };
        match action {
            ThreadMenuAction::CopyPath => {
                if let Some(path) = self.draft_workspace_path(&draft) {
                    self.copy_to_clipboard(path, cx);
                }
            }
            ThreadMenuAction::CopyBranch => {
                if let Some(branch) = draft.branch.filter(|b| !b.is_empty()) {
                    self.copy_to_clipboard(branch, cx);
                }
            }
            ThreadMenuAction::ProjectSettings => {
                if self.settings_modal.is_none() {
                    self.open_settings(window, cx);
                }
            }
            // The menu may outlive the send: a launching draft is not discarded.
            ThreadMenuAction::DiscardDraft if !draft.launching => {
                self.discard_draft_row(&draft_id, window, cx);
            }
            _ => {}
        }
    }

    /// Toggles the sidebar project-scope filter popover menu.
    pub(crate) fn toggle_sidebar_filter_menu(&mut self, cx: &mut Context<'_, Self>) {
        self.sidebar_filter_menu_open = !self.sidebar_filter_menu_open;
        cx.notify();
    }

    /// Opens the Thread Actions menu for `thread_id` at `position` (window coordinates).
    pub(crate) fn open_thread_menu(
        &mut self,
        thread_id: String,
        position: gpui_kit::Point<gpui_kit::Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        self.open_thread_menu_as(thread_id, false, position, cx);
    }

    /// Opens the menu of a sidebar row: on a picked row it acts on every picked thread
    /// (`handleThreadContextMenu`).
    pub(crate) fn open_row_menu(
        &mut self,
        thread_id: String,
        position: gpui_kit::Point<gpui_kit::Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        let bulk = self.thread_selection.contains(&thread_id);
        self.open_thread_menu_as(thread_id, bulk, position, cx);
    }

    pub(super) fn open_thread_menu_as(
        &mut self,
        thread_id: String,
        bulk: bool,
        position: gpui_kit::Point<gpui_kit::Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_details.copy_menu = None;
        self.thread_hover.dismiss();
        self.thread_menu_copy_close_gen = self.thread_menu_copy_close_gen.wrapping_add(1);
        self.thread_menu_focus_pending = true;
        self.thread_menu = Some(ThreadMenuAnchor {
            thread_id,
            draft: false,
            bulk,
            position,
            copy_open: false,
            cursor: MenuCursor::default(),
        });
        cx.notify();
    }

    /// Opens the header title's menu after the `500ms` double-click window, unless a
    /// double-click (rename) arrives first.
    pub(crate) fn schedule_header_title_menu(
        &mut self,
        thread_id: String,
        position: gpui_kit::Point<gpui_kit::Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        self.header_menu_generation = self.header_menu_generation.wrapping_add(1);
        let generation = self.header_menu_generation;
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(500))
                .await;
            let _ = this.update(cx, |app, cx| {
                if app.header_menu_generation == generation && app.renaming_thread_id.is_none() {
                    app.open_thread_menu(thread_id, position, cx);
                }
            });
        })
        .detach();
    }

    /// Immediately opens the Thread Actions `Copy` submenu and cancels any pending close.
    pub(crate) fn open_thread_menu_copy_submenu(&mut self, cx: &mut Context<'_, Self>) {
        self.thread_menu_copy_close_gen = self.thread_menu_copy_close_gen.wrapping_add(1);
        if let Some(menu) = &mut self.thread_menu
            && !menu.copy_open
        {
            menu.copy_open = true;
            cx.notify();
        }
    }

    /// Keeps the `Copy` submenu open when the pointer enters the submenu or its hover bridge.
    pub(crate) fn keep_thread_menu_copy_open(&mut self, cx: &mut Context<'_, Self>) {
        self.open_thread_menu_copy_submenu(cx);
    }

    /// Closes the `Copy` submenu after a short grace delay unless the pointer enters it.
    pub(crate) fn schedule_thread_menu_copy_close(&mut self, cx: &mut Context<'_, Self>) {
        if !self.thread_menu.as_ref().is_some_and(|m| m.copy_open) {
            return;
        }
        self.thread_menu_copy_close_gen = self.thread_menu_copy_close_gen.wrapping_add(1);
        let generation = self.thread_menu_copy_close_gen;
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(crate::sidebar::thread_menu::SUBMENU_CLOSE_DELAY)
                .await;
            let _ = this.update(cx, |app, cx| {
                if app.thread_menu_copy_close_gen == generation
                    && let Some(menu) = &mut app.thread_menu
                    && menu.copy_open
                {
                    menu.copy_open = false;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Closes transient shell popovers (Thread Actions menu, rail menu, and details card sub-menus)
    /// while preserving the Thread Details panel's open/closed state.
    /// Returns whether anything closed.
    pub(super) fn dismiss_transient_popovers(&mut self, cx: &mut Context<'_, Self>) -> bool {
        let mut changed = self.thread_menu.take().is_some();
        changed |= self.rail_menu.take().is_some();
        if changed {
            self.thread_menu_copy_close_gen = self.thread_menu_copy_close_gen.wrapping_add(1);
        }
        let details = &mut self.thread_details;
        if details.copy_menu.take().is_some() {
            changed = true;
        } else if details.open_in_menu_open || details.scripts_menu_open {
            details.open_in_menu_open = false;
            details.scripts_menu_open = false;
            changed = true;
        }
        if changed {
            cx.notify();
        }
        changed
    }

    /// Closes open shell popovers (Thread Actions menu, details card and its menus).
    /// Returns whether anything closed.
    pub(super) fn dismiss_shell_popovers(&mut self, cx: &mut Context<'_, Self>) -> bool {
        if self.dismiss_transient_popovers(cx) {
            return true;
        }
        if self.thread_details.open {
            self.thread_details.open = false;
            cx.notify();
            return true;
        }
        false
    }

    /// Writes `text` to the system clipboard.
    pub(crate) fn copy_to_clipboard(&mut self, text: String, cx: &mut Context<'_, Self>) {
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(text));
    }
}
