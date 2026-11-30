//! Test-only hooks into the app's state.

use conn_client::ClientEvent;
use conn_state::{PanelOwner, PanelSurface, RightPanelTab, RightPanelTabs, ThreadState};
use conn_theme::Tokens;
use gpui_kit::{App, Context, Entity, Window};

use super::{ConnApp, PanelOrigin, PanelReply};

impl ConnApp {
    pub(crate) fn open_draft_id_for_test(&self) -> Option<String> {
        self.draft.as_ref().map(|d| d.draft_id.clone())
    }

    pub(crate) fn right_panel_add_menu_open_for_test(&self) -> bool {
        self.right_panel_add_menu_open
    }

    pub(crate) fn right_panel_shows_launcher_for_test(&self) -> bool {
        self.right_panel_shows_launcher()
    }

    pub(crate) fn right_panel_for_test(&self) -> &Entity<crate::panels::RightPanel> {
        &self.right_panel
    }

    pub(crate) fn set_panel_addons_for_test(
        &mut self,
        addons: Vec<crate::panels::addons::PanelAddon>,
        cx: &mut Context<'_, Self>,
    ) {
        let shared: std::sync::Arc<[crate::panels::addons::PanelAddon]> =
            std::sync::Arc::from(addons);
        self.panel_addons = std::sync::Arc::clone(&shared);
        self.right_panel
            .update(cx, |panel, _| panel.set_addons_for_test(shared));
        cx.notify();
    }

    pub(crate) fn apply_orbit_panels_for_test(
        &mut self,
        panels: Vec<conn_desktop::orbit::OrbitPanelDescriptor>,
        cx: &mut Context<'_, Self>,
    ) {
        self.apply_orbit_panels(panels, cx);
    }

    pub(crate) fn apply_orbit_profile_fetch_for_test(
        &mut self,
        result: crate::orbit_sync::OrbitFetchResult,
        cx: &mut Context<'_, Self>,
    ) {
        self.finish_orbit_fetch(Ok(result), false, cx);
    }

    /// One batch of server events, applied as the connection's batch loop applies it.
    pub(crate) fn apply_batch_for_test(
        &mut self,
        batch: Vec<ClientEvent>,
        cx: &mut Context<'_, Self>,
    ) {
        self.apply_batch(batch, None, cx);
        self.sync_chat(cx);
        cx.notify();
    }

    /// One server event, applied as the connection's batch loop applies it.
    pub(crate) fn apply_event_for_test(&mut self, event: ClientEvent, cx: &mut Context<'_, Self>) {
        self.apply_event(event, None, cx);
        self.sync_chat(cx);
        cx.notify();
    }

    /// What a server switch does to the app's state, without opening a connection.
    pub(crate) fn switch_server_state_for_test(&mut self, cx: &mut Context<'_, Self>) {
        self.reset_environment_state();
        self.sync_chat(cx);
        cx.notify();
    }

    /// An agent's panel request from `environment` (`None`: the primary connection), through
    /// the same dispatch as a connection's; the answer comes back on the receiver.
    pub(crate) fn dispatch_agent_panel_request_for_test(
        &self,
        request: conn_contract::AgentPanelRequest,
        environment: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) -> tokio::sync::oneshot::Receiver<conn_contract::source::DesktopPanelResponse> {
        self.dispatch_files_action_for_test(request, None, environment, cx)
    }

    /// As `dispatch_agent_panel_request_for_test`, for an agent's Files tool (`files_action`).
    pub(crate) fn dispatch_files_action_for_test(
        &self,
        request: conn_contract::AgentPanelRequest,
        files_action: Option<conn_contract::source::FilesAction>,
        environment: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) -> tokio::sync::oneshot::Receiver<conn_contract::source::DesktopPanelResponse> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let origin =
            environment.map_or(PanelOrigin::Primary, |e| PanelOrigin::Linked(e.to_owned()));
        let request = conn_contract::source::DesktopPanelRequest {
            panel: request,
            files_action,
        };
        self.dispatch_agent_panel_request(request, origin, PanelReply::Test(tx), cx);
        rx
    }

    #[cfg(feature = "panel-database")]
    pub(crate) fn prepare_background_panel_for_test(
        &mut self,
        request: &conn_contract::AgentPanelRequest,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Option<String> {
        let owner = self.panel_owner_of_thread(&request.thread_id);
        self.prepare_background_panel(&owner, request, "not on thread", window, cx)
    }

    /// The panel owner of thread `thread`, as requests and the Database panel key it.
    pub(crate) fn panel_owner_for_test(&self, thread: &str) -> PanelOwner {
        self.panel_owner_of_thread(thread)
    }

    pub(crate) fn right_panel_tabs(&self) -> &RightPanelTabs {
        &self.right_panel_tabs
    }

    /// Test helper: marks `project_id` as the server's scratch (General) project, or none.
    pub(crate) fn set_scratch_project_for_test(&mut self, project_id: Option<&str>) {
        self.scratch_project_id = project_id.map(str::to_owned);
    }

    /// Test helper: opens the right panel's `+` menu.
    pub(crate) fn open_right_panel_add_menu_for_test(&mut self, cx: &mut Context<'_, Self>) {
        self.right_panel_add_menu_open = true;
        cx.notify();
    }

    /// Test helper: the surfaces the `+` menu offers, and the tabs the strip shows.
    pub(crate) fn offered_and_visible_tabs_for_test(
        &self,
    ) -> (Vec<RightPanelTab>, Vec<PanelSurface>) {
        (
            self.available_right_panel_tabs(),
            self.visible_right_panel_tabs(),
        )
    }

    /// Maximized, terminal drawer open, and the panel's width.
    pub(crate) fn right_panel_state_for_test(&self) -> (bool, bool, f32) {
        (
            self.right_panel_maximized,
            self.terminal_drawer_open,
            self.layout.right_panel_width,
        )
    }

    /// The drawer flag and width as a toggle and a seam drag leave them, without a shell.
    pub(crate) fn set_drawer_and_width_for_test(&mut self, drawer: bool, width: f32) {
        self.terminal_drawer_open = drawer;
        self.layout.set_right_panel_width(width);
    }

    pub(crate) fn browser_weak_for_test(
        &self,
        id: conn_state::BrowserTabId,
        cx: &App,
    ) -> Option<gpui_kit::WeakEntity<crate::panels::BrowserPanelHandle>> {
        self.right_panel.read(cx).browser_handle(id, cx)
    }

    /// The address browser tab `id` loads, once its browser exists.
    pub(crate) fn browser_target_for_test(
        &self,
        id: conn_state::BrowserTabId,
        cx: &App,
    ) -> Option<String> {
        self.right_panel.read(cx).browser_target(id, cx)
    }

    /// Test helper: injects a synthetic [`ThreadState`], selects it, and syncs the chat timeline.
    pub(crate) fn set_thread_for_test(
        &mut self,
        thread_id: String,
        thread: ThreadState,
        cx: &mut Context<'_, Self>,
    ) {
        self.insert_local_thread(thread_id.clone(), thread);
        self.layout.selected_thread_id = Some(thread_id.clone());
        if let Some(shell_thread) = self.shell.find_thread(&thread_id) {
            self.layout.selected_project_id = Some(shell_thread.project_id.clone());
        }
        self.sync_chat(cx);
        cx.notify();
    }

    #[must_use]
    pub(crate) fn image_viewer_for_test(
        &self,
    ) -> Option<Entity<crate::chat::image_viewer::ImageViewer>> {
        self.image_viewer.clone()
    }

    /// Test helper: opens the viewer on `items[index]` without a thumbnail click.
    pub(crate) fn open_image_viewer_for_test(
        &mut self,
        items: Vec<crate::chat::image_viewer::ViewerItem>,
        index: usize,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.open_image_viewer(items, index, window, cx);
    }

    #[must_use]
    pub(crate) fn chat_for_test(&self) -> Entity<crate::chat::ChatView> {
        self.chat.clone()
    }

    /// Keeps drafts in `path` for this test, as a run with a config directory does.
    pub(crate) fn set_drafts_path_for_test(&mut self, path: std::path::PathBuf) {
        self.drafts_path = Some(path);
    }

    pub(crate) fn settle_drafts_for_test(&mut self, cx: &mut Context<'_, Self>) {
        self.settle_drafts(cx);
    }

    /// Reads the drafts file back in, as a start does.
    pub(crate) fn restore_saved_drafts_for_test(&mut self, cx: &mut Context<'_, Self>) {
        self.restore_saved_drafts(cx);
        cx.notify();
    }

    /// The widths kept for the next launch: the thread sidebar's and the right panel's.
    pub(crate) fn saved_panel_widths_for_test(&self) -> (Option<f32>, Option<f32>) {
        self.sidebar.saved_widths()
    }

    /// The right panel's width as drawn in a window `viewport_w` wide.
    pub(crate) fn right_panel_effective_width_for_test(&self, viewport_w: f32) -> f32 {
        self.right_panel_effective_width(viewport_w)
    }

    pub(crate) fn dismiss_shell_popovers_for_test(&mut self, cx: &mut Context<'_, Self>) {
        self.dismiss_shell_popovers(cx);
    }

    /// The open new-thread draft's id and project.
    #[must_use]
    pub(crate) fn open_draft_for_test(&self) -> Option<(String, String)> {
        self.draft
            .as_ref()
            .map(|d| (d.draft_id.clone(), d.project_id.clone()))
    }

    #[must_use]
    pub(crate) fn thread_menu_copy_open_for_test(&self) -> bool {
        self.thread_menu.as_ref().is_some_and(|m| m.copy_open)
    }

    #[must_use]
    pub(crate) fn thread_menu_open_for_test(&self) -> bool {
        self.thread_menu.is_some()
    }

    #[must_use]
    pub(crate) fn theme_id_for_test(&self) -> &str {
        &self.theme_id
    }

    pub(crate) fn tokens_for_test(&self) -> &Tokens {
        &self.tokens
    }

    pub(crate) fn theme_changes_for_test(&self) -> u64 {
        self.theme_changes
    }

    /// Test helper: the provider catalog this machine reports.
    pub(crate) fn set_server_config_for_test(
        &mut self,
        config: std::sync::Arc<conn_state::providers::ServerConfigState>,
        cx: &mut Context<'_, Self>,
    ) {
        self.server_config = config;
        self.push_server_config(cx);
    }

    pub(crate) fn open_thread_hover_for_test(
        &mut self,
        thread_id: &str,
        cx: &mut Context<'_, Self>,
    ) {
        let now = std::time::Instant::now();
        if let crate::sidebar::hover_card_state::Entered::Wait(generation) =
            self.thread_hover.enter(thread_id, now)
        {
            self.thread_hover.elapse(generation);
        }
        cx.notify();
    }
}
