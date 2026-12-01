//! The right panel: its tabs and surfaces, who owns them, the browser, the terminal drawer and the
//! panel width.

use std::collections::HashSet;

use conn_state::{PanelOwner, PanelSurface, RightPanelTab, ShellState, ThreadPanel};
use gpui_kit::{App, Context, Focusable, Window};

use super::{
    ConnApp, FilesSubscription, PRIMARY_NOT_READY, PanelOrigin, SeamDrag,
    TERMINAL_DRAWER_DEFAULT_PX, agent_panel_tab, clamp_terminal_drawer_height,
};

impl ConnApp {
    /// Tells the right panel whether its surfaces are on screen, so the native browser view
    /// hides while the panel is closed or a GPUI overlay covers it.
    /// The right panel is open and no GPUI overlay covers it.
    pub(super) fn right_panel_surface_visible(&self) -> bool {
        self.layout.right_panel_open
            && !self.visible_right_panel_tabs().is_empty()
            && self.command_palette.is_none()
            && self.settings_modal.is_none()
            && self.workspace_editor.is_none()
            && self.image_viewer.is_none()
    }

    pub(super) fn sync_browser_visibility(&self, cx: &mut Context<'_, Self>) {
        let visible = self.right_panel_surface_visible();
        self.right_panel
            .update(cx, |panel, cx| panel.set_surface_visible(visible, cx));
    }

    pub(super) fn sync_files_subscription(&mut self) {
        let next = self
            .layout
            .selected_thread_id
            .as_ref()
            .filter(|_| self.draft.is_none())
            .and_then(|thread| {
                Some(FilesSubscription {
                    connection: self.connection_for_thread(thread)?,
                    thread: thread.clone(),
                })
            });
        if let (Some(old), Some(next)) = (&self.files_subscription, &next)
            && next.connection.same_connection(&old.connection)
            && next.thread == old.thread
        {
            return;
        }
        if let Some(old) = self.files_subscription.take()
            && !next
                .as_ref()
                .is_some_and(|new| new.connection.same_connection(&old.connection))
        {
            old.connection
                .subscribe_panel_requests(Some(self.device_name()));
        }
        if let Some(next) = &next {
            next.connection.subscribe_files_thread(
                Some(self.device_name()),
                Some(next.thread.clone()),
                false,
            );
        }
        self.files_subscription = next;
    }

    /// What the Browser panel keeps its history under for `project_id`: the sidebar's project
    /// grouping key (git clones share one, a plain folder is scoped to its server, so it waits for
    /// the server's config) and the host the server runs on, so a page on that host is the page on
    /// `localhost`.
    pub(super) fn browser_history_context(
        &self,
        project_id: Option<&str>,
    ) -> (Option<String>, Option<String>) {
        let environment = self.context_environment();
        let key = project_id.and_then(|id| {
            let project = self.shell.project(id)?;
            let config = self.active_server_config();
            conn_state::project_groups::project_group_key(
                project,
                config.environment_id(),
                self.shell.projects.iter().filter(|candidate| {
                    self.linked_environment_of_project(&candidate.id) == environment.as_deref()
                }),
            )
        });
        let hostname = self
            .context_server_url(environment.as_deref())
            .and_then(|raw| url::Url::parse(raw).ok())
            .and_then(|url| url.host_str().map(str::to_owned));
        (key, hostname)
    }

    /// The project of the open thread, else of the open draft.
    pub(super) fn context_project_id(&self) -> Option<String> {
        let selected = self.layout.selected_thread_id.as_deref();
        selected
            .and_then(|id| self.shell.find_thread(id))
            .map(|thread| thread.project_id.clone())
            .or_else(|| self.draft.as_ref().map(|draft| draft.project_id.clone()))
    }

    /// Opens the Browser tab and loads `url`.
    #[cfg(feature = "automation")]
    pub(crate) fn browse(&mut self, url: String, cx: &mut Context<'_, Self>) {
        let surface = self.right_panel_tabs.open(RightPanelTab::Browser);
        self.show_right_panel_surface(cx);
        if let PanelSurface::Browser(id) = surface {
            self.right_panel
                .update(cx, |panel, cx| panel.navigate_browser(id, url, cx));
        }
    }

    /// A page in browser tab `from` asked to open `url` in a new tab. The tab joins `from`'s
    /// thread: a thread that is not shown gets it in its parked panel, where its agent can
    /// drive it, and the shown panel stays as the user left it.
    pub(crate) fn open_browser_tab_from(
        &mut self,
        url: String,
        background: bool,
        from: Option<conn_state::BrowserTabId>,
        cx: &mut Context<'_, Self>,
    ) {
        let parked_owner = from
            .and_then(|id| {
                self.thread_panels
                    .owner_of_browser(id, &self.right_panel_tabs)
            })
            .filter(|owner| self.thread_panels.owner() != Some(owner));
        let Some(owner) = parked_owner else {
            self.open_browser_tab(url, background, cx);
            return;
        };
        let id =
            self.thread_panels
                .open_parked_browser(&owner, background, &mut self.right_panel_tabs);
        self.right_panel
            .update(cx, |panel, _| panel.queue_browser_url(id, url));
        self.save_thread_panels(cx);
        self.sync_preview_host(cx);
    }

    /// An agent's new Browser tab in the thread of Browser tab `from`, behind the active one, so
    /// it never takes the user's view. `None` when no thread holds `from`.
    pub(crate) fn new_agent_browser_tab(
        &mut self,
        from: conn_state::BrowserTabId,
        cx: &mut Context<'_, Self>,
    ) -> Option<conn_state::BrowserTabId> {
        let owner = self
            .thread_panels
            .owner_of_browser(from, &self.right_panel_tabs)?;
        let id = if self.thread_panels.owner() == Some(&owner) {
            self.right_panel_tabs.new_background_browser()
        } else {
            self.thread_panels
                .open_parked_browser(&owner, true, &mut self.right_panel_tabs)
        };
        self.save_thread_panels(cx);
        self.sync_preview_host(cx);
        cx.notify();
        Some(id)
    }

    /// Opens `url` in a new browser tab (`openUrlInPreview`): it shows, unless `background`
    /// keeps the tab behind the active one.
    pub(crate) fn open_browser_tab(
        &mut self,
        url: String,
        background: bool,
        cx: &mut Context<'_, Self>,
    ) {
        let id = if background {
            self.right_panel_tabs.new_background_browser()
        } else {
            self.right_panel_tabs.new_browser()
        };
        self.right_panel
            .update(cx, |panel, cx| panel.navigate_browser(id, url, cx));
        if background && self.layout.right_panel_open {
            self.save_thread_panels(cx);
            self.sync_preview_host(cx);
            cx.notify();
        } else {
            self.show_right_panel_surface(cx);
        }
    }

    /// Toggles the left workspace rail + thread sidebar (`Cmd+B`).
    pub(crate) fn toggle_sidebar(&mut self, cx: &mut Context<'_, Self>) {
        self.layout.sidebar_open = !self.layout.sidebar_open;
        cx.notify();
    }

    /// Toggles the right panel slot (`Cmd+Alt+B`).
    pub(crate) fn toggle_right_panel(&mut self, cx: &mut Context<'_, Self>) {
        self.layout.right_panel_open = !self.layout.right_panel_open;
        self.sync_browser_visibility(cx);
        self.save_thread_panels(cx);
        cx.notify();
    }

    /// Fills the window with the right panel, or gives the chat its column back.
    pub(crate) fn toggle_right_panel_maximized(&mut self, cx: &mut Context<'_, Self>) {
        self.right_panel_maximized = !self.right_panel_maximized;
        self.save_thread_panels(cx);
        cx.notify();
    }

    /// Opens or closes the terminal drawer under the chat (`terminal.toggle`, `Cmd+J`). Opening
    /// starts the shell on first use and focuses it; closing returns focus to the shell root.
    pub(crate) fn toggle_terminal_drawer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.terminal_drawer_open = !self.terminal_drawer_open;
        let terminal = self.right_panel.read(cx).terminal_entity();
        if self.terminal_drawer_open {
            terminal.update(cx, |terminal, cx| {
                terminal.ensure_started(cx);
                terminal.focus(window, cx);
            });
        } else {
            self.seam_drag = None;
            window.focus(&self.focus_handle, cx);
        }
        self.save_thread_panels(cx);
        cx.notify();
    }

    /// Starts dragging the terminal drawer's top edge from pointer height `y`.
    pub(crate) fn begin_terminal_drawer_drag(&mut self, y: f32, cx: &mut Context<'_, Self>) {
        self.seam_drag = Some(SeamDrag::TerminalDrawer {
            from_y: y,
            start: self.terminal_drawer_height,
        });
        cx.notify();
    }

    /// Resets the terminal drawer to its default height (double-click on its handle).
    pub(crate) fn reset_terminal_drawer_height(&mut self, cx: &mut Context<'_, Self>) {
        self.terminal_drawer_height = TERMINAL_DRAWER_DEFAULT_PX;
        self.seam_drag = None;
        cx.notify();
    }

    /// The open right panel has no tab, so it lists the surfaces to open.
    pub(super) fn right_panel_shows_launcher(&self) -> bool {
        self.layout
            .shows_surface_launcher(self.visible_right_panel_tabs().len())
    }

    /// Puts the shown thread's (or draft's) right panel in place. Panels are keyed by environment
    /// and thread or draft id: two environments can hold the same thread id. The panel it leaves
    /// keeps its tabs, and its browsers keep their pages, until the thread shows again.
    /// Its maximize state, terminal drawer and width go with it. `true` when the owner changed.
    pub(super) fn sync_panel_owner(&mut self) -> bool {
        let owner = match (&self.layout.selected_thread_id, &self.draft) {
            (Some(thread), _) => Some(self.panel_owner_of_thread(thread)),
            (None, Some(draft)) => {
                Some(self.panel_owner_of_draft(&draft.draft_id, &draft.project_id))
            }
            (None, None) => None,
        };
        let mut panel = ThreadPanel {
            tabs: std::mem::take(&mut self.right_panel_tabs),
            open: self.layout.right_panel_open,
            maximized: self.right_panel_maximized,
            terminal_open: self.terminal_drawer_open,
            width: Some(self.layout.right_panel_width),
        };
        let switched = self.thread_panels.switch(owner, &mut panel);
        if switched {
            self.right_panel_add_menu_open = false;
            self.panel_route_menu_open = false;
            self.seam_drag = None;
            self.layout.right_panel_tab = panel
                .tabs
                .active()
                .map_or(RightPanelTab::Files, PanelSurface::kind);
            if let Some(width) = panel.width {
                self.layout.set_right_panel_width(width);
            }
        }
        self.right_panel_tabs = panel.tabs;
        self.layout.right_panel_open = panel.open;
        self.right_panel_maximized = panel.maximized;
        self.terminal_drawer_open = panel.terminal_open;
        switched
    }

    /// An agent's `panel_open` for a thread the user is not looking at: its tab waits in that
    /// thread's panel (`preparePanel`), and nothing reaches the shown thread's panel. SQL waits
    /// in that thread's Database editor (`openDatabaseQuery`). Running it, or an MCP action,
    /// needs the panel on screen, so it does not run and the agent hears why. Returns that.
    pub(super) fn prepare_background_panel(
        &mut self,
        owner: &PanelOwner,
        request: &conn_contract::AgentPanelRequest,
        not_on_thread: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Option<String> {
        use conn_contract::AgentPanelKind;
        if request.panel == AgentPanelKind::Mcp
            && (request.mcp_server.is_some() || request.mcp_call.is_some())
        {
            return Some(not_on_thread.to_owned());
        }
        if request.panel == AgentPanelKind::Addon
            && request.addon_action.as_deref() == Some("call_tool")
        {
            return Some(not_on_thread.to_owned());
        }
        let mut error = None;
        if request.panel == AgentPanelKind::Database
            && let Some(sql) = request.sql.clone()
        {
            let outcome = self.right_panel.update(cx, |panel, cx| {
                panel.dispatch_agent_action(
                    crate::panels::AgentPanelAction::DatabaseQueueSql {
                        owner: owner.clone(),
                        sql,
                    },
                    window,
                    cx,
                )
            });
            if let crate::panels::AgentPanelDispatch::Immediate(Err(refused)) = outcome {
                return Some(refused);
            }
            if request.run == Some(true) {
                error = Some(format!(
                    "{not_on_thread} The query is in its Database panel."
                ));
            }
        }
        let tab = agent_panel_tab(
            request.panel,
            request.addon_id.as_deref(),
            &self.panel_addons,
        );
        let tab = if self.thread_has_project(&owner.thread) || !self.tab_needs_project(&tab) {
            tab
        } else {
            RightPanelTab::Tasks
        };
        // A named tab is one of this thread's desktop tabs: it shows when the thread does,
        // not the tab the thread showed last.
        let named = match (&request.tab_id, request.panel) {
            (Some(record), AgentPanelKind::Browser) => {
                let id = self
                    .preview_host
                    .browser_tab_of(&owner.environment, record)
                    .filter(|id| {
                        self.thread_panels
                            .owner_of_browser(*id, &self.right_panel_tabs)
                            .as_ref()
                            == Some(owner)
                    });
                match id {
                    Some(id) => Some(id),
                    None => {
                        return Some(format!("Conn has no browser tab {record} for this thread."));
                    }
                }
            }
            _ => None,
        };
        match named {
            Some(id) => self
                .thread_panels
                .prepare_browser(owner, id, &mut self.right_panel_tabs),
            None => self
                .thread_panels
                .prepare(owner, tab, &mut self.right_panel_tabs),
        }
        self.save_thread_panels(cx);
        // The server waits for a new Browser tab to register; without it the agent falls back
        // to the server's own browser, which cannot reach this Mac's local sites.
        self.sync_preview_host(cx);
        error
    }

    /// Re-scans installed web-panel add-ons on disk, merges dynamic Orbit-discovered panels
    /// (plus any `CONN_ORBIT_PANEL_URL` override and runtime route overrides), and updates both
    /// the app and right panel.
    pub(crate) fn reload_panel_addons(
        &mut self,
        cx: &mut Context<'_, Self>,
    ) -> std::sync::Arc<[crate::panels::addons::PanelAddon]> {
        let effective = self.orbit.effective_orbit_panels();
        let shared: std::sync::Arc<[crate::panels::addons::PanelAddon]> =
            std::sync::Arc::from(crate::panels::addons::load_addons_with_orbit_and_overrides(
                &effective,
                &self.panel_route_overrides,
            ));
        self.panel_addons = std::sync::Arc::clone(&shared);
        self.right_panel.update(cx, |panel, cx| {
            panel.set_addons(std::sync::Arc::clone(&shared), cx)
        });
        cx.notify();
        shared
    }

    /// The add-on agent id `id` reaches, rescanning when the cache could be stale (see
    /// [`crate::panels::addons::addon_lookup_may_be_stale`]).
    pub(crate) fn resolve_panel_addon(
        &mut self,
        id: &str,
        tool_name: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) -> Option<crate::panels::addons::PanelAddon> {
        use crate::panels::addons::{addon_lookup_may_be_stale, find_addon};
        let cached = find_addon(id, &self.panel_addons).cloned();
        if !addon_lookup_may_be_stale(cached.as_ref(), tool_name) {
            return cached;
        }
        let reloaded = self.reload_panel_addons(cx);
        find_addon(id, &reloaded).cloned()
    }

    /// Switches the active route powering external web-panel add-on `panel_id`, or resets it to
    /// its canonical default route when `next_url` is `None`.
    ///
    /// Applies immediately in `RightPanel` (recreating/navigating any mounted `WebPanelHost`), and
    /// persists `previewUrl` back to the bound Orbit profile when the panel is profile-synced.
    pub(crate) fn set_panel_route(
        &mut self,
        panel_id: &str,
        next_url: Option<String>,
        cx: &mut Context<'_, Self>,
    ) -> Result<serde_json::Value, String> {
        let id = panel_id.trim();
        let addon = self.resolve_panel_addon(id, None, cx);
        let Some(addon) = addon else {
            return Err(format!("Add-on panel '{id}' is not installed."));
        };
        let id = addon.manifest.id.as_str();

        let normalized = match next_url {
            None => None,
            Some(raw) => {
                let trimmed = raw.trim().to_owned();
                if trimmed.is_empty() {
                    None
                } else if !crate::panels::addons::is_valid_panel_url(&trimmed) {
                    return Err(format!(
                        "Panel route '{trimmed}' must be an https:// or loopback http:// URL without embedded credentials."
                    ));
                } else {
                    Some(trimmed)
                }
            }
        };

        let default_url = addon.default_url();
        let effective_preview =
            normalized.filter(|candidate| default_url.as_deref() != Some(candidate.as_str()));

        self.panel_route_overrides
            .insert(id.to_owned(), effective_preview.clone());
        self.panel_route_menu_open = false;

        let mut synced_to_profile = false;
        // A local panel that shadows a profile panel's id keeps its route on this device.
        if addon.synced
            && let Some(profile_panel) = self
                .orbit
                .profile_panels
                .iter_mut()
                .find(|panel| panel.id == id)
        {
            profile_panel.preview_url = effective_preview.clone();
            if let Some(snap_panel) = self
                .orbit
                .snapshot
                .panels
                .iter_mut()
                .find(|panel| panel.id == id)
            {
                snap_panel.preview_url = effective_preview.clone();
            }
            if let Some(profile_id) = self.orbit.active_profile_id() {
                synced_to_profile = true;
                self.push_orbit_panel_preview_url(
                    profile_id,
                    id.to_owned(),
                    effective_preview.clone(),
                    cx,
                );
            }
        }

        let reloaded = self.reload_panel_addons(cx);
        let updated = reloaded.iter().find(|a| a.manifest.id == id);
        let active_url = updated
            .and_then(crate::panels::addons::PanelAddon::external_url)
            .or(effective_preview)
            .or_else(|| default_url.clone());
        let orbit_project = updated
            .and_then(crate::panels::addons::PanelAddon::orbit_project)
            .map(str::to_owned);
        let preview_url = updated
            .and_then(crate::panels::addons::PanelAddon::preview_url)
            .map(str::to_owned);

        Ok(serde_json::json!({
            "url": active_url,
            "defaultUrl": default_url,
            "previewUrl": preview_url,
            "orbitProject": orbit_project,
            "syncedToProfile": synced_to_profile,
        }))
    }

    /// Shows the browser tab whose record on `environment` is `record`, for an agent's
    /// `panel_open` with a `tabId`.
    pub(super) fn show_agent_browser_tab(
        &mut self,
        environment: &str,
        record: &str,
        cx: &mut Context<'_, Self>,
    ) -> Result<conn_state::BrowserTabId, String> {
        let id = self
            .preview_host
            .browser_tab_of(environment, record)
            .ok_or_else(|| format!("Conn has no browser tab {record} for this thread."))?;
        self.select_right_panel_surface(PanelSurface::Browser(id), cx);
        Ok(id)
    }

    /// Whose panel an agent's request for `thread` from `origin` reaches. The primary's needs
    /// its environment id confirmed by the server since it last connected: a request that
    /// arrives before is refused, never filed under a guessed id.
    pub(super) fn request_owner(
        &self,
        origin: &PanelOrigin,
        thread: &str,
    ) -> Result<PanelOwner, String> {
        match origin {
            PanelOrigin::Linked(environment) => Ok(PanelOwner::new(environment.clone(), thread)),
            PanelOrigin::Primary => match (&self.primary_environment, self.primary_confirmed) {
                (Some(environment), true) => Ok(PanelOwner::new(environment.clone(), thread)),
                _ => Err(PRIMARY_NOT_READY.to_owned()),
            },
        }
    }

    /// Whose right panel thread `thread` shows: the thread on its own environment.
    pub(super) fn panel_owner_of_thread(&self, thread: &str) -> PanelOwner {
        let environment = self
            .linked_environment_of_thread(thread)
            .map_or_else(|| self.primary_panel_environment(), str::to_owned);
        PanelOwner::new(environment, thread)
    }

    /// Whose right panel draft `draft` shows: the draft on its project's environment.
    pub(super) fn panel_owner_of_draft(&self, draft: &str, project_id: &str) -> PanelOwner {
        let environment = self
            .linked_environment_of_project(project_id)
            .map_or_else(|| self.primary_panel_environment(), str::to_owned);
        PanelOwner::new(environment, draft)
    }

    /// A thread deleted here takes its right panel and browsers with it. Shell events do not:
    /// `thread.removed` also means archived, and the thread can come back. The browser cap
    /// bounds what threads deleted elsewhere leave behind.
    pub(crate) fn release_thread_panel(&mut self, owner: &PanelOwner, cx: &mut Context<'_, Self>) {
        self.sync_panel_owner();
        self.forget_thread_panel(owner, cx);
    }

    /// A deleted thread's terminal session goes with it: emulator, scrollback and shell.
    pub(crate) fn forget_thread_terminal(
        &mut self,
        environment: Option<&str>,
        thread: &str,
        cx: &mut Context<'_, Self>,
    ) {
        let terminal = self.right_panel.read(cx).terminal_entity();
        terminal.update(cx, |panel, cx| {
            panel.forget_thread(environment, thread, cx);
        });
    }

    /// Frees the parked terminals of threads that left the lists (archived, settled or deleted
    /// elsewhere) when their shell lives on the server or has ended. Runs on thread switches.
    pub(super) fn release_gone_terminals(&mut self, cx: &mut Context<'_, Self>) {
        let terminal = self.right_panel.read(cx).terminal_entity();
        let parked = terminal.read(cx).parked_keys();
        if parked.is_empty() {
            return;
        }
        let gone: HashSet<crate::panels::terminal_target::SessionKey> = parked
            .into_iter()
            .filter(|key| {
                key.thread.as_deref().is_some_and(|thread| {
                    // The thread being opened shows its session next.
                    self.layout.selected_thread_id.as_deref() != Some(thread)
                        && self
                            .shell
                            .threads
                            .iter()
                            .find(|t| t.id == thread)
                            .is_none_or(|t| t.deleted_at.is_some() || ShellState::is_settled(t))
                })
            })
            .collect();
        if gone.is_empty() {
            return;
        }
        terminal.update(cx, |panel, _| panel.release_gone(|key| gone.contains(key)));
    }

    /// A deleted thread's right panel goes with it, and so do its browsers, its waiting
    /// Database query and its saved layout.
    pub(super) fn forget_thread_panel(&mut self, owner: &PanelOwner, cx: &mut Context<'_, Self>) {
        let browsers = self.thread_panels.forget(owner);
        self.right_panel.update(cx, |panel, cx| {
            for id in browsers {
                panel.close_surface(&PanelSurface::Browser(id), cx);
            }
            panel.forget_owner(owner, cx);
        });
        self.save_thread_panels(cx);
        self.sync_preview_host(cx);
    }

    /// The active right-panel surface.
    /// With no tab open it is never a browser: the right panel holds other threads' browsers,
    /// and an empty thread shows the launcher, not one of them.
    pub(super) fn right_panel_surface(&self) -> PanelSurface {
        let fallback = match &self.layout.right_panel_tab {
            RightPanelTab::Browser => RightPanelTab::Files,
            tab => tab.clone(),
        };
        self.right_panel_tabs
            .active()
            .cloned()
            .unwrap_or(PanelSurface::Kind(fallback))
    }

    pub(crate) fn show_source_location(
        &mut self,
        location: &conn_contract::source::SourceLocation,
        cx: &mut Context<'_, Self>,
    ) {
        // A link to a workspace folder opens it in the Files tree.
        if let Some(folder) = location.path.strip_suffix('/')
            && conn_contract::source::workspace_relative(folder)
        {
            let folder = folder.to_owned();
            self.select_right_panel_tab(RightPanelTab::Files, cx);
            self.right_panel
                .update(cx, |panel, cx| panel.reveal_folder(folder, cx));
            return;
        }
        self.select_right_panel_surface(PanelSurface::File(location.path.clone()), cx);
        if let Some(lines) = location.lines {
            self.right_panel.update(cx, |panel, cx| {
                panel.reveal_lines(location.path.clone(), lines, None, cx)
            });
        }
    }

    /// Selects a right-panel tab and opens the right panel if it was closed. Browser shows the
    /// browser tab shown last, or a new one (`togglePreviewPanel`).
    pub(crate) fn select_right_panel_tab(
        &mut self,
        tab: RightPanelTab,
        cx: &mut Context<'_, Self>,
    ) {
        let tab = self.tab_for_shown_thread(tab);
        self.right_panel_tabs.open(tab);
        self.show_right_panel_surface(cx);
    }

    /// The add menu's choice (`+`, its letter keys, the launcher): Browser always adds a new
    /// tab (`createBrowserSurface`); other kinds show their one tab.
    pub(crate) fn add_right_panel_tab(&mut self, tab: RightPanelTab, cx: &mut Context<'_, Self>) {
        let tab = self.tab_for_shown_thread(tab);
        self.right_panel_tabs.add(tab);
        self.show_right_panel_surface(cx);
    }

    /// Shows `surface` (opening its tab) and opens the right panel if it was closed.
    pub(crate) fn select_right_panel_surface(
        &mut self,
        surface: PanelSurface,
        cx: &mut Context<'_, Self>,
    ) {
        let surface = if self.shown_thread_has_project() || !self.surface_needs_project(&surface) {
            surface
        } else {
            PanelSurface::Kind(RightPanelTab::Tasks)
        };
        self.right_panel_tabs.activate(surface);
        self.show_right_panel_surface(cx);
    }

    fn addon_needs_project(&self, id: &str) -> bool {
        self.panel_addons
            .iter()
            .find(|addon| addon.manifest.id == id)
            .is_some_and(|addon| addon.manifest.needs_project)
    }

    fn tab_needs_project(&self, tab: &RightPanelTab) -> bool {
        match tab {
            RightPanelTab::Addon(id) => self.addon_needs_project(id),
            other => other.needs_project(),
        }
    }

    fn surface_needs_project(&self, surface: &PanelSurface) -> bool {
        match surface {
            PanelSurface::Kind(tab) => self.tab_needs_project(tab),
            PanelSurface::File(_) | PanelSurface::Browser(_) => false,
        }
    }

    /// Whether the thread (or draft) in view has a project. A General thread is on the server's
    /// scratch project and has none (`useHasProject` in the lab). With nothing in view there is no
    /// project to lack, and the menu offers only Browser and Tasks anyway.
    pub(super) fn shown_thread_has_project(&self) -> bool {
        match (&self.layout.selected_thread_id, &self.draft) {
            (Some(thread), _) => self.thread_has_project(thread),
            (None, Some(draft)) => self.project_has_project(&draft.project_id),
            (None, None) => true,
        }
    }

    /// Whether thread `thread` has a project of its own, not General's scratch one.
    pub(super) fn thread_has_project(&self, thread: &str) -> bool {
        self.shell
            .find_thread(thread)
            .is_none_or(|t| self.project_has_project(&t.project_id))
    }

    pub(super) fn project_has_project(&self, project_id: &str) -> bool {
        let root = self
            .shell
            .project(project_id)
            .map(|p| p.workspace_root.as_str());
        !self.is_scratch_project(project_id, root)
    }

    /// `tab`, or Tasks when the shown thread has no project and `tab` needs one.
    pub(super) fn tab_for_shown_thread(&self, tab: RightPanelTab) -> RightPanelTab {
        if self.shown_thread_has_project() || !self.tab_needs_project(&tab) {
            tab
        } else {
            RightPanelTab::Tasks
        }
    }

    /// The tabs the strip shows: those the shown thread may have. Open tabs that need a project
    /// stay open behind them for when the thread has one.
    pub(super) fn visible_right_panel_tabs(&self) -> Vec<PanelSurface> {
        let has_project = self.shown_thread_has_project();
        self.right_panel_tabs
            .visible(has_project)
            .into_iter()
            .filter(|surface| has_project || !self.surface_needs_project(surface))
            .collect()
    }

    /// Opens the right panel on the active tab.
    pub(super) fn show_right_panel_surface(&mut self, cx: &mut Context<'_, Self>) {
        self.right_panel_add_menu_open = false;
        self.layout.right_panel_tab = self.right_panel_surface().kind();
        self.layout.right_panel_open = true;
        self.sync_chat(cx);
        self.sync_browser_visibility(cx);
        self.save_thread_panels(cx);
        cx.notify();
    }

    /// A dialog, menu or popover is open, so a panel shortcut must leave the keyboard where it is
    /// (`LAUNCHER_SHORTCUT_BLOCKING_LAYERS` in `RightPanelTabs.tsx`).
    pub(super) fn shortcut_blocking_layer_open(&self, cx: &App) -> bool {
        self.settings_modal.is_some()
            || self.command_palette.is_some()
            || self.workspace_editor.is_some()
            || self.image_viewer.is_some()
            || self.thread_menu.is_some()
            || self.rail_menu.is_some()
            || self.sidebar_filter_menu_open
            || self.chat.read(cx).model_picker_open(cx)
    }

    /// `rightPanel.new` (`Cmd+T`): opens the `+` menu while the right panel shows and the
    /// terminal does not have the keyboard.
    pub(super) fn open_right_panel_add_menu(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let terminal = self.right_panel.read(cx).terminal_entity();
        let terminal_focused = terminal.focus_handle(cx).contains_focused(window, cx);
        let blocked = !self.right_panel_add_menu_open && self.shortcut_blocking_layer_open(cx);
        if !self.layout.right_panel_open || terminal_focused || blocked {
            cx.propagate();
            return;
        }
        if !self.right_panel_add_menu_open {
            self.reload_panel_addons(cx);
            self.right_panel_add_menu_open = true;
            window.focus(&self.focus_handle, cx);
            cx.notify();
        }
    }

    /// Closes a right panel tab (`closeSurface`); closing the last one closes the panel.
    pub(crate) fn close_right_panel_tab(
        &mut self,
        surface: &PanelSurface,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(closed) = self.right_panel_tabs.close(surface) else {
            return;
        };
        self.right_panel
            .update(cx, |panel, cx| panel.close_surface(surface, cx));
        if closed.was_last {
            self.right_panel_add_menu_open = false;
            if self.layout.right_panel_open {
                self.toggle_right_panel(cx);
            }
            self.save_thread_panels(cx);
            cx.notify();
        } else if closed.activated.is_some() {
            self.show_right_panel_surface(cx);
        } else {
            self.save_thread_panels(cx);
            cx.notify();
        }
        // The closed tab's registration and record go with it.
        self.sync_preview_host(cx);
    }

    /// Toggles the right panel when clicking the already-active tab toggle, or
    /// opens and switches to `tab` otherwise.
    pub(crate) fn activate_or_toggle_right_panel_tab(
        &mut self,
        tab: RightPanelTab,
        cx: &mut Context<'_, Self>,
    ) {
        if self.layout.right_panel_open && self.layout.right_panel_tab == tab {
            self.layout.right_panel_open = false;
            self.right_panel_maximized = false;
            self.sync_chat(cx);
            self.sync_browser_visibility(cx);
            self.save_thread_panels(cx);
            cx.notify();
        } else {
            self.select_right_panel_tab(tab, cx);
        }
    }

    /// Applies one pointer move of a seam drag: the width follows the pointer between its
    /// minimum and what the window leaves (`LayoutState::drag_sidebar_width`).
    pub(super) fn apply_seam_drag(&mut self, drag: SeamDrag, x: f32, y: f32, viewport: (f32, f32)) {
        let (viewport_w, viewport_h) = viewport;
        let rail = crate::shell::WORKSPACE_RAIL_WIDTH_PX;
        match drag {
            SeamDrag::TerminalDrawer { from_y, start } => {
                self.terminal_drawer_height =
                    clamp_terminal_drawer_height(start + (from_y - y), viewport_h);
            }
            SeamDrag::Sidebar { from_x, start } => {
                self.layout
                    .drag_sidebar_width(start + (x - from_x), viewport_w, rail);
            }
            SeamDrag::RightPanel { from_x, start } => {
                self.layout
                    .drag_right_panel_width(start - (x - from_x), viewport_w, rail);
            }
        }
    }

    /// The right panel's width as drawn: the width kept for it, held to what the window and the
    /// sidebar leave (`getPreviewPanelMaxWidth`).
    pub(super) fn right_panel_effective_width(&self, viewport_w: f32) -> f32 {
        let left = if self.layout.sidebar_open {
            crate::shell::WORKSPACE_RAIL_WIDTH_PX + self.layout.sidebar_width
        } else {
            0.0
        };
        self.layout
            .right_panel_width
            .min(conn_state::right_panel_max_width(viewport_w, left))
            .max(conn_state::RIGHT_PANEL_MIN_WIDTH)
    }

    /// Keeps the width a finished seam drag ended on, when it moved (`finish` in
    /// `useResizableWidth`).
    pub(super) fn remember_seam_width(&mut self, drag: SeamDrag) {
        let (mut sidebar, mut panel) = self.sidebar.saved_widths();
        match drag {
            SeamDrag::Sidebar { start, .. } if self.layout.sidebar_width != start => {
                sidebar = Some(self.layout.sidebar_width);
            }
            SeamDrag::RightPanel { start, .. } if self.layout.right_panel_width != start => {
                panel = Some(self.layout.right_panel_width);
            }
            _ => return,
        }
        self.sidebar.remember_widths(sidebar, panel);
    }

    /// Surfaces the add menu enables, by Conn's rules (`SURFACE_DISABLED_REASONS`): Browser and
    /// Tasks are always available; project/thread surfaces (including Pull request and Linked
    /// items, which render Conn's link/empty states when no PR is attached yet) need a thread.
    /// A thread without a project also lacks Files (MCP and API work in every thread).
    pub(super) fn available_right_panel_tabs(&self) -> Vec<RightPanelTab> {
        let thread = self.layout.selected_thread_id.is_some();
        let has_project = self.shown_thread_has_project();
        let mut tabs: Vec<RightPanelTab> = RightPanelTab::MENU_ORDER
            .into_iter()
            .filter(crate::panels::is_tab_enabled)
            .filter(|tab| has_project || !tab.needs_project())
            .filter(|tab| match tab {
                RightPanelTab::Browser | RightPanelTab::Tasks => true,
                _ => thread,
            })
            .collect();
        for addon in self.panel_addons.iter() {
            if !has_project && addon.manifest.needs_project {
                continue;
            }
            if addon.manifest.needs_project && !thread {
                continue;
            }
            tabs.push(RightPanelTab::Addon(addon.manifest.id.clone()));
        }
        tabs
    }

    /// The surface a menu letter opens; `R` opens the API Client add-on where it replaces API.
    fn menu_shortcut_tab(&self, key: &str) -> Option<RightPanelTab> {
        let tab = RightPanelTab::from_menu_shortcut(key)?;
        if tab == RightPanelTab::Api
            && let Some(addon) = crate::panels::api_client_addon(&self.panel_addons)
        {
            return Some(RightPanelTab::Addon(addon.manifest.id.clone()));
        }
        Some(tab)
    }

    /// Handles a surface's letter while the launcher shows and nothing has the keyboard, as
    /// Conn's launcher does. Returns whether the key was used.
    pub(super) fn handle_launcher_key(
        &mut self,
        event: &gpui_kit::KeyDownEvent,
        window: &mut gpui_kit::Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        if !self.right_panel_shows_launcher() {
            return false;
        }
        let modifiers = event.keystroke.modifiers;
        if modifiers.control || modifiers.platform || modifiers.alt || modifiers.shift {
            return false;
        }
        if window
            .focused(cx)
            .is_some_and(|focused| focused != self.focus_handle)
        {
            return false;
        }
        match self.menu_shortcut_tab(&event.keystroke.key) {
            Some(tab) if self.available_right_panel_tabs().contains(&tab) => {
                self.add_right_panel_tab(tab, cx);
                true
            }
            _ => false,
        }
    }

    /// Handles a key while the add-surface menu is open: a surface's letter opens it, Escape
    /// closes the menu. Returns whether the key was used.
    pub(super) fn handle_add_menu_key(
        &mut self,
        event: &gpui_kit::KeyDownEvent,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        if !self.right_panel_add_menu_open {
            return false;
        }
        let keystroke = &event.keystroke;
        let modifiers = keystroke.modifiers;
        if modifiers.control || modifiers.platform || modifiers.alt {
            return false;
        }
        if keystroke.key == "escape" {
            self.right_panel_add_menu_open = false;
            cx.notify();
            return true;
        }
        if let Some(tab) = self.menu_shortcut_tab(&keystroke.key)
            && self.available_right_panel_tabs().contains(&tab)
        {
            self.right_panel_add_menu_open = false;
            self.add_right_panel_tab(tab, cx);
            return true;
        }
        false
    }
}
