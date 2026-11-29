//! Agent panel requests: `panel_open` and the file, preview, database and MCP calls agents make.

use conn_state::{PanelOwner, PanelSurface};
use gpui_kit::Context;

use super::{ConnApp, NO_PROJECT_FILES, NO_PROJECT_MCP, PanelOrigin, PanelReply, agent_panel_tab};

impl ConnApp {
    /// Dispatches one agent panel request received on `conn-client`'s auto-resubscribed
    /// `panels.requests` stream (`panel_open`, `database_query`, `mcp_connect`, `mcp_call`) and
    /// replies via `panels.respond`.
    ///
    /// `origin` is the connection the request came from. It reaches only the panel whose owner
    /// is that environment's `request.thread_id`, resolved when the request is handled: a
    /// thread id another environment also holds is a different thread.
    pub(crate) fn dispatch_agent_panel_request(
        &self,
        request: conn_contract::source::DesktopPanelRequest,
        origin: PanelOrigin,
        reply: PanelReply,
        cx: &mut Context<'_, Self>,
    ) {
        const NOT_ON_THREAD: &str = "The user is looking at another thread, so Conn did not run this. Ask them to open your thread, then try again.";

        let device_name = self.device_name();
        cx.spawn(async move |this, cx| {
            let thread = request.panel.thread_id.clone();
            let owner = this
                .read_with(cx, |app, _| app.request_owner(&origin, &thread))
                .map_err(|_| "Conn window closed.".to_owned())
                .and_then(|owner| owner);
            let owner = match owner {
                Ok(owner) => owner,
                Err(error) => {
                    let response = conn_contract::source::DesktopPanelResponse {
                        panel: conn_contract::AgentPanelResponse {
                            request_id: request.panel.request_id,
                            ok: false,
                            device_name: Some(device_name),
                            error: Some(error),
                            database: None,
                            mcp: None,
                            mcp_call: None,
                        },
                        selection: None,
                    };
                    reply.send(response).await;
                    return;
                }
            };
            let response = if let Some(action) = request.files_action {
                Self::handle_files_action(this, request.panel, owner, action, device_name, cx).await
            } else {
                let panel = Self::handle_agent_panel_request(
                    this,
                    request.panel,
                    owner,
                    device_name,
                    NOT_ON_THREAD,
                    cx,
                )
                .await;
                conn_contract::source::DesktopPanelResponse {
                    panel,
                    selection: None,
                }
            };
            reply.send(response).await;
        })
        .detach();
    }

    pub(super) async fn handle_files_action(
        this: gpui_kit::WeakEntity<Self>,
        request: conn_contract::AgentPanelRequest,
        owner: PanelOwner,
        action: conn_contract::source::FilesAction,
        device: String,
        cx: &mut gpui_kit::AsyncApp,
    ) -> conn_contract::source::DesktopPanelResponse {
        use conn_contract::source::FilesAction;
        let mut selection = None;
        let result = async {
            // A thread without a project shows Tasks in place of Files, so no Files view ever
            // answers a reveal and the agent would wait out the server's timeout. Say so now.
            let has_project = this
                .read_with(cx, |app, _| app.thread_has_project(&owner.thread))
                .map_err(|e| e.to_string())?;
            if !has_project {
                return Err(NO_PROJECT_FILES.to_owned());
            }
            let valid = |app: &Self| app.thread_panels.owner() == Some(&owner);
            match action {
                FilesAction::Selection => {
                    selection = this
                        .read_with(cx, |app, cx| {
                            if !valid(app) {
                                return Err("The active thread changed.".to_owned());
                            }
                            let selected = app
                                .right_panel_surface_visible()
                                .then(|| app.right_panel.read(cx).selected_source(cx))
                                .flatten();
                            if selected
                                .as_ref()
                                .is_some_and(|source| source.text.len() > 64 * 1024)
                            {
                                return Err("Select a passage smaller than 64 KiB.".to_owned());
                            }
                            Ok(selected)
                        })
                        .map_err(|e| e.to_string())??;
                }
                FilesAction::Reveal {
                    path,
                    lines,
                    excerpt,
                } => {
                    let result = this
                        .update(cx, |app, cx| {
                            if !valid(app) {
                                return Err("The active thread changed.".to_owned());
                            }
                            if !conn_contract::source::workspace_relative(&path) {
                                return Err("Expected a workspace-relative path.".to_owned());
                            }
                            app.select_right_panel_surface(PanelSurface::File(path.clone()), cx);
                            if !app.right_panel_surface_visible() {
                                return Err(
                                    "Close the overlay to reveal source in Files.".to_owned()
                                );
                            }
                            Ok(app.right_panel.update(cx, |panel, cx| {
                                panel.reveal_lines(path, lines, Some(excerpt), cx)
                            }))
                        })
                        .map_err(|e| e.to_string())??;
                    result.await.map_err(|_| {
                        "The file or window changed before Conn could reveal the range.".to_string()
                    })??;
                }
            }
            Ok::<(), String>(())
        }
        .await;
        conn_contract::source::DesktopPanelResponse {
            panel: conn_contract::AgentPanelResponse {
                request_id: request.request_id,
                ok: result.is_ok(),
                device_name: Some(device),
                error: result.err(),
                database: None,
                mcp: None,
                mcp_call: None,
            },
            selection,
        }
    }

    pub(super) async fn handle_agent_panel_request(
        this: gpui_kit::WeakEntity<Self>,
        request: conn_contract::AgentPanelRequest,
        owner: PanelOwner,
        device_name: String,
        not_on_thread: &str,
        cx: &mut gpui_kit::AsyncApp,
    ) -> conn_contract::AgentPanelResponse {
        use conn_contract::{AgentPanelKind, AgentPanelResponse};

        let mut resp = AgentPanelResponse {
            request_id: request.request_id.clone(),
            ok: true,
            device_name: Some(device_name),
            error: None,
            database: None,
            mcp: None,
            mcp_call: None,
        };

        // The shown panel is this environment's thread, not one with the same id elsewhere.
        let Some((on_thread, window_handle)) = this
            .read_with(cx, |app, _| {
                (
                    app.thread_panels.owner() == Some(&owner),
                    app.preview_window,
                )
            })
            .ok()
        else {
            resp.ok = false;
            resp.error = Some("Conn window closed.".to_owned());
            return resp;
        };

        if !on_thread {
            let Some(window_handle) = window_handle else {
                resp.ok = false;
                resp.error = Some("Conn window closed.".to_owned());
                return resp;
            };
            let result = window_handle.update(cx, |_, window, cx| {
                this.update(cx, |app, cx| {
                    app.prepare_background_panel(&owner, &request, not_on_thread, window, cx)
                })
            });
            if let Ok(Ok(Some(error))) = result {
                resp.ok = false;
                resp.error = Some(error);
            }
            return resp;
        }

        let target_tab = agent_panel_tab(request.panel);

        // A thread without a project opens Tasks in place of Files or MCP, so there is no MCP
        // panel to run a server or a call in.
        let redirected = this
            .update(cx, |app, cx| {
                let redirected = target_tab != app.tab_for_shown_thread(target_tab.clone());
                app.select_right_panel_tab(target_tab, cx);
                redirected
            })
            .unwrap_or(false);
        if redirected {
            if request.mcp_server.is_some() || request.mcp_call.is_some() {
                resp.ok = false;
                resp.error = Some(NO_PROJECT_MCP.to_owned());
            }
            return resp;
        }

        let action = match request.panel {
            AgentPanelKind::Database => request.sql.map(|sql| {
                if request.run == Some(true) {
                    crate::panels::AgentPanelAction::DatabaseQuery {
                        sql,
                        connection: request.connection,
                    }
                } else {
                    crate::panels::AgentPanelAction::DatabaseQueueSql {
                        owner: owner.clone(),
                        sql,
                    }
                }
            }),
            AgentPanelKind::Mcp => {
                if let Some(call) = request.mcp_call {
                    Some(crate::panels::AgentPanelAction::McpCall(call))
                } else {
                    request
                        .mcp_server
                        .map(crate::panels::AgentPanelAction::McpConnect)
                }
            }
            // A named tab is one of this thread's desktop tabs (the server checked it is hosted):
            // show that one instead of the tab the Browser panel showed last.
            AgentPanelKind::Browser => {
                if let Some(record) = request.tab_id
                    && let Ok(Err(error)) = this.update(cx, |app, cx| {
                        app.show_agent_browser_tab(&owner.environment, &record, cx)
                    })
                {
                    resp.ok = false;
                    resp.error = Some(error);
                }
                None
            }
            AgentPanelKind::Diff | AgentPanelKind::Files | AgentPanelKind::Terminal => None,
        };

        if let Some(action) = action {
            let Some(window_handle) = window_handle else {
                resp.ok = false;
                resp.error = Some("Conn window closed.".to_owned());
                return resp;
            };
            let dispatched = window_handle.update(cx, |_, window, cx| {
                this.update(cx, |app, cx| {
                    app.right_panel.update(cx, |panel, cx| {
                        panel.dispatch_agent_action(action, window, cx)
                    })
                })
            });
            match dispatched {
                Ok(Ok(crate::panels::AgentPanelDispatch::Immediate(Ok(())))) => {}
                Ok(Ok(crate::panels::AgentPanelDispatch::Immediate(Err(refused)))) => {
                    resp.ok = false;
                    resp.error = Some(refused);
                }
                Ok(Ok(crate::panels::AgentPanelDispatch::Database(rx))) => match rx.await {
                    Ok(Ok(db_res)) => resp.database = Some(db_res),
                    Ok(Err(err)) => {
                        resp.ok = false;
                        resp.error = Some(err);
                    }
                    Err(_) => {
                        resp.ok = false;
                        resp.error = Some("Database query cancelled.".to_owned());
                    }
                },
                Ok(Ok(crate::panels::AgentPanelDispatch::McpCall(rx))) => match rx.await {
                    Ok(Ok(call_res)) => resp.mcp_call = Some(call_res),
                    Ok(Err(err)) => {
                        resp.ok = false;
                        resp.error = Some(err);
                    }
                    Err(_) => {
                        resp.ok = false;
                        resp.error = Some("MCP tool call cancelled.".to_owned());
                    }
                },
                Ok(Ok(crate::panels::AgentPanelDispatch::McpConnect(rx))) => match rx.await {
                    Ok(Ok(mcp_res)) => resp.mcp = Some(mcp_res),
                    Ok(Err(err)) => {
                        resp.ok = false;
                        resp.error = Some(err);
                    }
                    Err(_) => {
                        resp.ok = false;
                        resp.error = Some("MCP connect cancelled.".to_owned());
                    }
                },
                _ => {
                    resp.ok = false;
                    resp.error = Some("Conn window closed.".to_owned());
                }
            }
        }

        resp
    }
}
