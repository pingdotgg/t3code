//! Moving between threads and workspaces: selection, deep links, control requests and forward
//! navigation.

use std::collections::HashSet;

use gpui_kit::Context;

use super::{ConnApp, ForwardNavigation, rail_workspaces};

impl ConnApp {
    /// Selects a thread by id, updating [`LayoutState`] and triggering a repaint.
    pub(crate) fn select_thread(
        &mut self,
        thread_id: impl Into<String>,
        cx: &mut Context<'_, Self>,
    ) {
        let thread_id = thread_id.into();
        self.leave_pending_child(&thread_id, cx);
        let project_id = self
            .shell
            .find_thread(&thread_id)
            .map(|t| t.project_id.clone());
        // Opening a thread ends a selection, and anchors the next `Shift`-click (`navigateToThread`).
        self.thread_selection.clear();
        self.thread_selection.set_anchor(&thread_id);
        // A thread the project filter hides widens the filter to every project, and its row
        // scrolls into view (`routeReveal`).
        if self.active_workspace.is_some()
            && let Some(listed) = self
                .shell
                .listed_ancestor(&thread_id)
                .and_then(|id| self.shell.find_thread(id))
            && !crate::sidebar::thread_list::thread_in_scope(
                &self.shell,
                &self.orbit.workspaces,
                self.active_workspace.as_deref(),
                listed,
            )
        {
            self.active_workspace = None;
            rail_workspaces::save_active_workspace(None);
        }
        self.reveal_open_row = true;
        self.open_thread(thread_id);
        self.release_gone_terminals(cx);
        if project_id.is_some() {
            self.layout.selected_project_id = project_id;
        }
        self.chat.update(cx, |chat, cx| chat.set_error(None, cx));
        self.sync_chat(cx);
        self.thread_details.open_in_menu_open = false;
        self.thread_details.scripts_menu_open = false;
        self.thread_details.copy_menu = None;
        if self.thread_details.open {
            self.refresh_thread_details(cx);
        }
        // The thread in view holds its machine; the one left behind may let it go.
        self.sync_linked_environments(cx);
        cx.notify();
    }

    /// Scopes the thread sidebar to one workspace (`Some(project_id)`) or all
    /// projects (`None`).
    pub(crate) fn select_workspace(
        &mut self,
        workspace_id: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        self.active_workspace = workspace_id;
        rail_workspaces::save_active_workspace(self.active_workspace.as_deref());
        // A selection made under one scope can hold threads the next scope hides.
        self.thread_selection.clear();
        self.sidebar_filter_menu_open = false;
        // The shelf pages for the projects now in scope.
        self.drive_older_pages(cx);
        cx.notify();
    }

    /// Attaches the macOS `conn://` URL receiver and Unix domain control socket server to this
    /// window so Orbit CLI, Rooms, and OS URL handlers can activate workspaces and threads.
    pub(crate) fn attach_activation_channels(
        &mut self,
        mut url_rx: tokio::sync::mpsc::UnboundedReceiver<String>,
        mut control_rx: tokio::sync::mpsc::UnboundedReceiver<
            conn_desktop::control::IncomingControlRequest,
        >,
        control_server: Option<conn_desktop::control::ControlServerHandle>,
        window: gpui_kit::AnyWindowHandle,
        cx: &mut Context<'_, Self>,
    ) {
        self._control_server = control_server;
        self.preview_window = Some(window);
        let entity = cx.entity().downgrade();
        let task = cx.spawn(async move |_, cx| {
            loop {
                enum Ev {
                    Url(String),
                    Control(conn_desktop::control::IncomingControlRequest),
                    Closed,
                }
                let next = crate::live::RT
                    .spawn(async move {
                        let ev = tokio::select! {
                            maybe_url = url_rx.recv() => match maybe_url {
                                Some(url) => Ev::Url(url),
                                None => Ev::Closed,
                            },
                            maybe_ctrl = control_rx.recv() => match maybe_ctrl {
                                Some(req) => Ev::Control(req),
                                None => Ev::Closed,
                            },
                        };
                        (ev, url_rx, control_rx)
                    })
                    .await;
                let Ok((ev, next_url_rx, next_control_rx)) = next else {
                    break;
                };
                url_rx = next_url_rx;
                control_rx = next_control_rx;
                match ev {
                    Ev::Closed => break,
                    Ev::Url(url) => {
                        let ok = entity.update(cx, |app, cx| {
                            app.handle_deep_link(&url, cx);
                        });
                        if ok.is_err() {
                            break;
                        }
                        let _ = window.update(cx, |_, window, cx| {
                            cx.activate(true);
                            window.activate_window();
                        });
                    }
                    Ev::Control((request, reply_tx)) => {
                        let reply =
                            entity.update(cx, |app, cx| app.handle_control_request(request, cx));
                        match reply {
                            Ok(response) => {
                                let _ = reply_tx.send(response);
                                let _ = window.update(cx, |_, window, cx| {
                                    cx.activate(true);
                                    window.activate_window();
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        });
        self._activation_task = Some(task);
    }

    /// Mirrors `Tooltip disabled={isRenaming || ...}`: no hover card while a thread menu is
    /// open or a title is being renamed.
    #[must_use]
    pub(crate) fn thread_hover_suppressed(&self) -> bool {
        self.thread_menu.is_some() || self.renaming_thread_id.is_some() || self.pointer_captured()
    }

    pub(super) fn workspace_candidates(&self) -> Vec<(String, String)> {
        if !self.orbit.workspaces.is_empty() {
            return self
                .orbit
                .workspaces
                .iter()
                .map(|w| (w.id.clone(), w.name.clone()))
                .collect();
        }
        self.shell
            .projects
            .iter()
            .filter(|p| p.archived_at.is_none())
            .map(|p| (p.id.clone(), p.title.clone()))
            .collect()
    }

    /// Handles a `conn://` or `t3code://` deep link URL.
    pub(crate) fn handle_deep_link(&mut self, raw_url: &str, cx: &mut Context<'_, Self>) -> bool {
        use conn_desktop::control::{DeepLink, match_workspace, parse_deep_link};
        let Some(link) = parse_deep_link(raw_url) else {
            return false;
        };
        match link {
            DeepLink::Workspace(token) => {
                let candidates = self.workspace_candidates();
                match match_workspace(&token, &candidates) {
                    Some(None) => {
                        self.select_workspace(None, cx);
                        true
                    }
                    Some(Some((id, _name))) => {
                        self.select_workspace(Some(id), cx);
                        true
                    }
                    None => false,
                }
            }
            DeepLink::Thread {
                thread_id,
                environment_id,
            } => self.activate_thread(&thread_id, environment_id.as_deref(), cx),
            DeepLink::WorkspaceRoot(root) => self.activate_workspace_root(&root, cx).is_ok(),
        }
    }

    /// Handles one request arriving over Conn's Unix domain control socket.
    pub(crate) fn handle_control_request(
        &mut self,
        request: conn_desktop::control::ControlRequest,
        cx: &mut Context<'_, Self>,
    ) -> conn_desktop::control::ControlResponse {
        use conn_desktop::control::{ControlRequest, ControlResponse, match_workspace};
        match request {
            ControlRequest::SelectWorkspace {
                request_id,
                workspace,
                ..
            } => {
                let candidates = self.workspace_candidates();
                match match_workspace(&workspace, &candidates) {
                    Some(None) => {
                        self.select_workspace(None, cx);
                        ControlResponse::workspace_ok(request_id, None, None)
                    }
                    Some(Some((id, name))) => {
                        self.select_workspace(Some(id.clone()), cx);
                        ControlResponse::workspace_ok(request_id, Some(id), Some(name))
                    }
                    None => ControlResponse::failure(
                        request_id,
                        "workspace-not-found",
                        format!("Workspace \"{workspace}\" was not found."),
                    ),
                }
            }
            ControlRequest::OpenThread {
                request_id,
                environment_id,
                thread_id,
                ..
            } => {
                if let Some(thread) = self.shell.threads.iter().find(|t| t.id == thread_id) {
                    let project_id = thread.project_id.clone();
                    self.select_thread(thread_id.clone(), cx);
                    return ControlResponse::thread_ok(request_id, project_id, thread_id);
                }
                if self.activate_thread(&thread_id, Some(&environment_id), cx) {
                    let project_id = self
                        .shell
                        .threads
                        .iter()
                        .find(|t| t.id == thread_id)
                        .map(|t| t.project_id.clone())
                        .unwrap_or_default();
                    return ControlResponse::thread_ok(request_id, project_id, thread_id);
                }
                ControlResponse::failure(
                    request_id,
                    "thread-not-found",
                    format!("Thread \"{thread_id}\" was not found."),
                )
            }
            ControlRequest::OpenWorkspace {
                request_id,
                workspace_root,
                ..
            } => match self.activate_workspace_root(&workspace_root, cx) {
                Ok((project_id, thread_id)) => {
                    ControlResponse::thread_ok(request_id, project_id, thread_id)
                }
                Err(msg) => ControlResponse::failure(request_id, "thread-open-failed", msg),
            },
        }
    }

    pub(super) fn activate_thread(
        &mut self,
        thread_id: &str,
        environment_id: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        if self.shell.threads.iter().any(|t| t.id == thread_id) {
            self.pending_open_thread = None;
            self.select_thread(thread_id.to_owned(), cx);
            return true;
        }
        if let Some(env_id) = environment_id
            && self.orbit.fleet.find_by_server_id(env_id).is_some()
        {
            self.pending_open_thread = Some(thread_id.to_owned());
            self.connect_orbit_target(env_id.to_owned(), cx);
            return true;
        }
        false
    }

    pub(super) fn activate_workspace_root(
        &mut self,
        workspace_root: &str,
        cx: &mut Context<'_, Self>,
    ) -> Result<(String, String), String> {
        let needle = workspace_root.trim().trim_end_matches('/');
        let project = self
            .shell
            .projects
            .iter()
            .find(|p| p.workspace_root.trim_end_matches('/') == needle)
            .cloned()
            .ok_or_else(|| format!("No project matches workspace root \"{workspace_root}\"."))?;

        if let Some(thread) = self
            .shell
            .threads
            .iter()
            .find(|t| t.project_id == project.id && t.settled_at.is_none())
            .or_else(|| {
                self.shell
                    .threads
                    .iter()
                    .find(|t| t.project_id == project.id)
            })
        {
            let tid = thread.id.clone();
            self.select_thread(tid.clone(), cx);
            return Ok((project.id, tid));
        }

        self.open_project_draft(project.id.clone(), None, cx);
        Ok((project.id, String::new()))
    }

    /// `planForwardNavigation`: the next active thread after `thread_id` in sidebar order
    /// (wrapping) that is not in `parked`, else a new thread in its project.
    pub(super) fn plan_forward_navigation(
        &self,
        thread_id: &str,
        parked: &HashSet<String>,
    ) -> ForwardNavigation {
        let ordered = crate::sidebar::thread_list::ordered_active_thread_ids(&self.shell);
        match conn_state::next_after_settle(&ordered, thread_id, |id| parked.contains(id)) {
            Some(next) => ForwardNavigation::Thread(next.to_owned()),
            None => ForwardNavigation::NewThread(
                self.shell
                    .find_thread(thread_id)
                    .map(|t| t.project_id.clone()),
            ),
        }
    }

    pub(super) fn go_forward(&mut self, forward: ForwardNavigation, cx: &mut Context<'_, Self>) {
        match forward {
            ForwardNavigation::Thread(next) => self.select_thread(next, cx),
            ForwardNavigation::NewThread(project_id) => {
                if let Some(project) = project_id {
                    self.open_project_draft(project, None, cx);
                } else {
                    self.start_general_draft(None, cx).detach();
                }
            }
        }
    }
}
