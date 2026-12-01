//! Connecting to a server: direct servers, Orbit targets and the environment reset between them.

use conn_client::{ClientEvent, Connection, ConnectionStatus, ServerConfig};
use conn_state::ShellState;
use gpui_kit::Context;

use super::{ConnApp, default_device_name};

impl ConnApp {
    /// Display name advertised to `conn-server` on the `panels.requests` stream.
    pub(super) fn device_name(&self) -> String {
        self.orbit
            .node
            .as_ref()
            .map(|n| n.name.clone())
            .unwrap_or_else(default_device_name)
    }

    /// Opens a connection with every app-wide stream: the shell, the server config (the provider
    /// catalog) and panel requests. The launch and a server switch both connect through here.
    pub(super) fn start_connection(
        config: ServerConfig,
        device_name: String,
    ) -> (Connection, tokio::sync::mpsc::Receiver<ClientEvent>) {
        let (connection, events) = Connection::start(config, crate::live::RT.handle());
        connection.subscribe_shell_with_idle_subagents();
        connection.subscribe_server_config();
        connection.subscribe_panel_requests(Some(device_name));
        (connection, events)
    }

    /// Forgets the old server's shell, threads and selection when the app switches servers.
    /// Right-panel tabs stay: they are not the server's, and the thread may come back.
    pub(super) fn reset_environment_state(&mut self) {
        self.threads.reset();
        self.primary_confirmed = false;
        self.reset_linked_environments();
        self.scratch_project_id = None;
        self.scratch_workspace_root = None;
        self.shell = ShellState::default();
        self.server_config = std::sync::Arc::default();
        self.ended_threads.clear();
        self.reset_child_approvals();
        self.reset_speculative();
        self.subscribed_annotation_project = None;
        self.files_subscription = None;
        self.annotations.clear();
        self.annotation_last_sent.clear();
        self.layout.selected_thread_id = None;
        self.layout.selected_project_id = None;
        // Drafts belong to their environment; this connection ends any launch in flight.
        self.park_active_draft();
        self.drafts.clear_launching();
    }

    /// Switches the active live `conn-server` connection to a new [`ServerConfig`] (e.g. an Orbit
    /// Node or Instance), cleanly resetting shell/thread state and updating chat & right panels.
    pub(super) fn connect_to_server_config(
        &mut self,
        config: ServerConfig,
        orbit_server_id: Option<String>,
        label: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        self.connection_gen = self.connection_gen.wrapping_add(1);
        let generation = self.connection_gen;
        self.server_url = Some(config.http_base_url.to_string());
        self.server_label = label;
        self.status = Some(ConnectionStatus::Connecting);
        self.orbit.active_server_id = orbit_server_id.clone();
        self.orbit.connecting_server_id = orbit_server_id.clone();
        self.orbit.notice = None;
        self.reset_environment_state();

        let (connection, events) = Self::start_connection(config, self.device_name());
        Self::pump_events(generation, orbit_server_id, events, cx);

        self.connection = Some(connection.clone());
        if let Some(env) = self.server_url.clone() {
            self.start_engine(&env, connection.clone(), cx);
        }
        let environment_key = self.server_url.clone();
        self.chat.update(cx, |chat, cx| {
            chat.set_error(None, cx);
            chat.set_environment_key(environment_key);
            chat.set_connection(Some(connection.clone()), cx);
        });
        self.push_server_config(cx);
        self.right_panel
            .update(cx, |panel, cx| panel.set_connection(Some(connection), cx));
        self.sync_chat(cx);
        self.sync_linked_environments(cx);
        self.refresh_settings_orbit_info(cx);
        cx.notify();
    }

    /// Connects directly to a user-entered `conn-server` pairing URL or base URL + bearer token
    /// from Settings → Connections, persisting the bearer for automatic reconnect on next launch.
    pub(super) fn connect_direct_server(
        &mut self,
        raw_url: String,
        bearer_token: String,
        cx: &mut Context<'_, Self>,
    ) {
        let token_opt = (!bearer_token.trim().is_empty()).then_some(bearer_token.as_str());
        let parsed = match conn_desktop::server_store::parse_server_input(&raw_url, token_opt) {
            Ok(parsed) => parsed,
            Err(err) => {
                self.orbit.notice = Some(err);
                self.refresh_settings_orbit_info(cx);
                cx.notify();
                return;
            }
        };
        self.env_pinned_server = false;
        let (http_base_url, credential, immediate_bearer) = match parsed {
            conn_desktop::server_store::ParsedServerInput::Pairing {
                http_base_url,
                pairing_code,
            } => (
                http_base_url,
                conn_client::Credential::PairingCode(pairing_code),
                None,
            ),
            conn_desktop::server_store::ParsedServerInput::Bearer {
                http_base_url,
                bearer,
            } => (
                http_base_url,
                conn_client::Credential::Bearer(bearer.clone()),
                Some(bearer),
            ),
        };
        let label = http_base_url
            .host_str()
            .map(|h| match http_base_url.port() {
                Some(port) => format!("{h}:{port}"),
                None => h.to_owned(),
            });
        if let Some(bearer) = immediate_bearer {
            let saved = conn_desktop::server_store::SavedServerConfig::new(
                http_base_url.to_string(),
                label.clone(),
                bearer,
            );
            if let Err(err) = saved.save_default() {
                eprintln!("server store: failed to persist direct server: {err}");
            }
        }
        self.connect_to_server_config(
            ServerConfig {
                http_base_url,
                credential,
            },
            None,
            label,
            cx,
        );
    }

    /// Connects to an Orbit Node or running Orbit Instance, reusing a cached local bearer token
    /// when available or minting a one-time pairing URL automatically from Orbit Gateway.
    pub(crate) fn connect_orbit_target(&mut self, server_id: String, cx: &mut Context<'_, Self>) {
        let Some(target) = self.orbit.fleet.find_by_server_id(&server_id).cloned() else {
            self.orbit.notice = Some(format!("Orbit target {server_id} was not found."));
            self.refresh_settings_orbit_info(cx);
            return;
        };

        if let Some(bearer) = self
            .orbit
            .sessions
            .bearer_for(&server_id)
            .map(str::to_owned)
            && let Ok(http_base_url) = url::Url::parse(&target.url)
        {
            let config = ServerConfig {
                http_base_url,
                credential: conn_client::Credential::Bearer(bearer),
            };
            self.connect_to_server_config(
                config,
                Some(target.server_id.clone()),
                Some(target.display_title()),
                cx,
            );
            return;
        }

        self.orbit.connecting_server_id = Some(server_id.clone());
        self.orbit.notice = Some(format!("Pairing with {}…", target.display_title()));
        self.refresh_settings_orbit_info(cx);
        cx.notify();

        let target_title = target.display_title();
        let target_url = target.url;
        cx.spawn(async move |this, cx| {
            let task =
                crate::live::RT.spawn(crate::orbit_sync::mint_orbit_pairing(server_id.clone()));
            let outcome = match task.await {
                Ok(res) => res,
                Err(err) => Err(conn_desktop::orbit::ProfileError::Unreachable(
                    err.to_string(),
                )),
            };
            let _ = this.update(cx, |app, cx| match outcome {
                Ok(ticket) => {
                    let Some(code) = ticket.pairing_code() else {
                        app.orbit.connecting_server_id = None;
                        app.orbit.notice = Some(format!(
                            "Gateway returned invalid pairing URL for {target_title}."
                        ));
                        app.refresh_settings_orbit_info(cx);
                        cx.notify();
                        return;
                    };
                    let base = ticket
                        .http_base_url()
                        .or_else(|| url::Url::parse(&target_url).ok());
                    let Some(http_base_url) = base else {
                        app.orbit.connecting_server_id = None;
                        app.orbit.notice = Some(format!("Invalid server URL for {target_title}."));
                        app.refresh_settings_orbit_info(cx);
                        cx.notify();
                        return;
                    };
                    let config = ServerConfig {
                        http_base_url,
                        credential: conn_client::Credential::PairingCode(code),
                    };
                    app.connect_to_server_config(config, Some(server_id), Some(target_title), cx);
                }
                Err(err) => {
                    eprintln!("orbit pairing failed for {target_title}: {err}");
                    app.orbit.connecting_server_id = None;
                    app.orbit.notice = Some(format!("Pairing failed for {target_title}: {err}"));
                    app.refresh_settings_orbit_info(cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
