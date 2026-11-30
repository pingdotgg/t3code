//! The app's side of hosting browser tabs for agents (see [`crate::preview_host`]): which tabs
//! and connections the host serves, and the pages it asks the window to make.

use std::collections::HashMap;

use conn_client::ConnectionStatus;
use conn_preview_driver::PagePolicy;
use conn_state::{BrowserTabId, PanelOwner};
use gpui_kit::Context;
use tokio::sync::mpsc;

use super::ConnApp;
use crate::preview_host::{DesiredTab, EnvConnection, UiRequest, is_panel_tab, panel_tab_id};

impl ConnApp {
    /// Brings the preview host in line with the tabs of every thread and the connections of
    /// every environment. Cheap when nothing changed.
    pub(super) fn sync_preview_host(&mut self, cx: &mut Context<'_, Self>) {
        let envs = self.preview_envs();
        let panel = self.right_panel.read(cx);
        let mut tabs: Vec<DesiredTab> = self
            .thread_panels
            .all_browser_tabs(&self.right_panel_tabs)
            .into_iter()
            // A draft has no thread on the server yet.
            .filter(|(owner, _)| self.shell.find_thread(&owner.thread).is_some())
            .map(|(owner, id)| {
                let (url, title) = panel.browser_tab_facts(id, cx);
                DesiredTab {
                    owner,
                    id,
                    url,
                    title,
                    policy: PagePolicy::default(),
                }
            })
            .collect();
        // Each thread's open web panel is a desktop tab of its own, so agents drive it as they
        // drive Browser tabs.
        let addons = panel.addons_arc();
        let mut panel_tabs: HashMap<String, Vec<BrowserTabId>> = HashMap::new();
        for (owner, addon_id) in self.preview_panel_tabs() {
            let Some(addon) = addons.iter().find(|addon| addon.manifest.id == addon_id) else {
                continue;
            };
            let Some((url, origin, title)) = panel.addon_preview_facts(&addon_id, cx) else {
                continue;
            };
            let id = panel_tab_id(&owner, &addon_id);
            panel_tabs.entry(addon_id).or_default().push(id);
            tabs.push(DesiredTab {
                owner,
                id,
                url,
                title,
                policy: addon.preview_policy(origin),
            });
        }
        let device = self.device_name();
        self.preview_host.set_device_name(device);
        self.preview_host.sync(envs, tabs);
        self.right_panel
            .update(cx, |panel, cx| panel.set_addon_preview_tabs(panel_tabs, cx));
    }

    /// Every thread's open web-panel tab, as `(owner, add-on id)`. Drafts have no server thread.
    fn preview_panel_tabs(&self) -> Vec<(PanelOwner, String)> {
        self.thread_panels
            .all_addon_tabs(&self.right_panel_tabs)
            .into_iter()
            .filter(|(owner, _)| self.shell.find_thread(&owner.thread).is_some())
            .collect()
    }

    /// The connections the host registers tabs through: the primary server's and each linked
    /// environment's. An environment stays listed while it reconnects; it is not `connected`
    /// until it is (and, for the primary, until its config snapshot confirmed who it is).
    fn preview_envs(&self) -> Vec<EnvConnection> {
        #[cfg(test)]
        if let Some(envs) = &self.preview_test_envs {
            return envs.clone();
        }
        let mut envs = Vec::new();
        if let (Some(connection), Some(_)) = (&self.connection, &self.primary_environment) {
            let connected =
                self.primary_confirmed && matches!(self.status, Some(ConnectionStatus::Connected));
            envs.push(EnvConnection::of(
                self.primary_panel_environment(),
                connection,
                connected,
            ));
        }
        for (id, connection, connected) in self.linked_links() {
            envs.push(EnvConnection::of(id, &connection, connected));
        }
        envs
    }

    /// Answers the host's requests for pages, which only the window can make.
    pub(super) fn pump_preview_requests(
        mut requests: mpsc::UnboundedReceiver<UiRequest>,
        cx: &mut Context<'_, Self>,
    ) {
        cx.spawn(async move |this, cx| {
            while let Some(request) = requests.recv().await {
                match request {
                    UiRequest::Materialize(id) => {
                        let Ok(window) = this.read_with(cx, |app, _| app.preview_window) else {
                            break;
                        };
                        let Some(window) = window else {
                            continue;
                        };
                        let _ = window.update(cx, |_, window, cx| {
                            this.update(cx, |app, cx| app.materialize_preview_tab(id, window, cx))
                        });
                    }
                    UiRequest::Navigate { tab, url } => {
                        let Ok(window) = this.read_with(cx, |app, _| app.preview_window) else {
                            break;
                        };
                        let Some(window) = window else {
                            continue;
                        };
                        let _ = window.update(cx, |_, window, cx| {
                            this.update(cx, |app, cx| {
                                app.navigate_preview_tab(tab, url, window, cx)
                            })
                        });
                    }
                    UiRequest::SyncTab { tab, navigated_url } => {
                        if this
                            .update(cx, |app, cx| app.sync_preview_tab(tab, navigated_url, cx))
                            .is_err()
                        {
                            break;
                        }
                    }
                    UiRequest::NewBrowserTab { from, reply } => {
                        let Ok(made) =
                            this.update(cx, |app, cx| app.new_agent_browser_tab(from, cx))
                        else {
                            break;
                        };
                        let _ = reply.send(made);
                    }
                    UiRequest::SetColorScheme { tab, scheme } => {
                        if this
                            .update(cx, |app, cx| app.set_preview_color_scheme(tab, &scheme, cx))
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        })
        .detach();
    }

    fn preview_tab_owner_key(&self, id: BrowserTabId) -> Option<String> {
        self.thread_panels
            .all_browser_tabs(&self.right_panel_tabs)
            .into_iter()
            .find_map(|(owner, tab)| (tab == id).then(|| format!("thread:{}", owner.thread)))
    }

    /// Makes browser tab `id`'s page while it is hidden, if a thread still holds the tab. A
    /// web-panel tab mounts its panel and makes the panel's page.
    fn materialize_preview_tab(
        &mut self,
        id: BrowserTabId,
        window: &mut gpui_kit::Window,
        cx: &mut Context<'_, Self>,
    ) {
        if is_panel_tab(id) {
            let addon = self
                .preview_panel_tabs()
                .into_iter()
                .find_map(|(owner, addon)| (panel_tab_id(&owner, &addon) == id).then_some(addon));
            if let Some(addon) = addon {
                self.right_panel.update(cx, |panel, cx| {
                    panel.host_addon_preview(&addon, window, cx);
                });
                self.sync_preview_host(cx);
            }
            return;
        }
        if let Some(owner_key) = self.preview_tab_owner_key(id) {
            self.right_panel.update(cx, |panel, cx| {
                panel.host_preview_tab(id, Some(owner_key), window, cx);
            });
        }
    }

    /// Navigates browser tab `id` to `url` when an adopted desktop tab opened with an initial URL.
    fn navigate_preview_tab(
        &mut self,
        id: BrowserTabId,
        url: String,
        window: &mut gpui_kit::Window,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(owner_key) = self.preview_tab_owner_key(id) {
            self.right_panel.update(cx, |panel, cx| {
                panel.navigate_preview_tab(id, Some(owner_key), url, window, cx);
            });
        }
    }

    /// Refreshes the panel's UI state and `PageFacts` after an agent operated on tab `id`.
    fn sync_preview_tab(
        &mut self,
        id: BrowserTabId,
        navigated_url: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        // A web panel reports its own loads.
        if is_panel_tab(id) {
            return;
        }
        self.right_panel.update(cx, |panel, cx| {
            panel.sync_preview_tab(id, navigated_url, cx);
        });
    }

    /// Syncs an agent-requested color scheme change onto tab `id`.
    fn set_preview_color_scheme(
        &mut self,
        id: BrowserTabId,
        scheme: &str,
        cx: &mut Context<'_, Self>,
    ) {
        if is_panel_tab(id) {
            return;
        }
        self.right_panel.update(cx, |panel, cx| {
            panel.set_preview_color_scheme(id, scheme, cx);
        });
    }

    /// Gives the preview host these environments instead of the app's own connections.
    #[cfg(test)]
    pub(crate) fn set_preview_envs_for_test(
        &mut self,
        envs: Vec<EnvConnection>,
        cx: &mut Context<'_, Self>,
    ) {
        self.preview_test_envs = Some(envs);
        self.sync_preview_host(cx);
    }

    /// The tabs the preview host serves, and the server tab of each that has a record.
    #[cfg(test)]
    pub(crate) fn preview_hosted_for_test(&self) -> Vec<(BrowserTabId, Option<String>)> {
        self.preview_host.hosted_for_test()
    }

    /// The address desktop tab `id` reports to its thread's agent.
    #[cfg(test)]
    pub(crate) fn preview_url_for_test(&self, id: BrowserTabId) -> String {
        self.preview_host.handles().get_or_create(id).facts().url
    }
}
