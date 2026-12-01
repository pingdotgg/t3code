//! Server events: the shell and thread streams, server config, and the chat view they feed.

use conn_client::{ClientEvent, ConnectionStatus};
use gpui_kit::{Context, Window};

use super::{ConnApp, PanelOrigin, PanelReply, thread_stream_item_kind};

impl ConnApp {
    /// The child thread of each subagent card of `thread` (open as `selected`), from the shell,
    /// with the catalog of the environment it runs on. A local child lives on the parent's
    /// environment; a remote child on its own.
    pub(crate) fn subagent_children(
        &self,
        thread: &conn_state::ThreadState,
        selected: Option<&str>,
    ) -> std::collections::HashMap<String, crate::chat::SubagentChild> {
        let parent_environment = selected.and_then(|id| self.linked_environment_of_thread(id));
        let primary = self.primary_environment_id();
        crate::chat::subagent_children(thread, |child, remote_environment| {
            let wanted = match remote_environment {
                Some(environment) => (environment != primary).then_some(environment),
                None => parent_environment,
            };
            if self.linked_environment_of_thread(child) != wanted {
                return None;
            }
            let shell = self.shell.find_thread(child)?;
            Some((shell, self.environment_catalog(wanted)))
        })
    }

    /// Pushes the selected thread's timeline (or active draft state) into the chat view and right panel.
    pub(super) fn sync_chat(&mut self, cx: &mut Context<'_, Self>) {
        if self.sync_panel_owner() {
            self.save_thread_panels(cx);
        }
        self.sync_preview_host(cx);
        if self
            .right_panel_tabs
            .settle(self.shown_thread_has_project())
        {
            // The active tab needed a project this thread lacks, so Tasks shows instead.
            self.layout.right_panel_tab = self.right_panel_surface().kind();
            self.save_thread_panels(cx);
        }
        self.refresh_selected_outline(cx);
        self.sync_chat_environment(cx);
        self.sync_thread_directory(cx);
        let child_approvals = self.sync_child_approvals(cx);
        self.sync_files_subscription();
        let selected = self.layout.selected_thread_id.as_deref();
        let shell_thread = selected.and_then(|id| self.shell.find_thread(id));
        let draft_view = self.draft.as_ref().map(|draft| crate::chat::DraftViewInfo {
            draft_id: draft.draft_id.clone(),
            launching: draft.launching,
        });
        let title = if self.draft.is_some() {
            Some("New thread".to_owned())
        } else {
            shell_thread.map(|t| t.title.clone())
        };
        let root = shell_thread
            .and_then(|t| {
                t.worktree_path.clone().or_else(|| {
                    self.shell
                        .project_for_thread(&t.id, &t.project_id)
                        .map(|p| p.workspace_root.clone())
                })
            })
            .or_else(|| {
                self.draft
                    .as_ref()
                    .and_then(|d| self.shell.project(&d.project_id))
                    .map(|p| p.workspace_root.clone())
            });
        let perf_open = if self.perf_open_pending_chat {
            self.perf_open_pending_chat = false;
            self.perf_open.clone()
        } else {
            None
        };
        let perf_source = selected
            .filter(|_| conn_client::perf::enabled())
            .and_then(|id| self.thread_source(id));
        let thread_connected = selected.is_some_and(|id| self.thread_connected(id));
        let outline = selected.and_then(|id| self.cached_outline(id));
        let timeline = selected.and_then(|id| self.thread(id));
        let fallback = selected.map(conn_state::ThreadState::new);
        let thread = timeline.or(fallback.as_ref());
        let subagent_children = thread
            .map(|thread| self.subagent_children(thread, selected))
            .unwrap_or_default();
        let project_id = shell_thread
            .map(|t| t.project_id.clone())
            .or_else(|| self.draft.as_ref().map(|d| d.project_id.clone()));
        let thread_id = selected.map(str::to_owned);
        let surface = self.right_panel_surface();
        let surface_visible = self.right_panel_surface_visible();
        let panel_root = root.clone();
        let environment_id = self.environment_id();
        let panel_owner = self.thread_panels.owner().cloned();
        let linked_environment = self.context_environment();
        let terminal_thread = thread_id
            .clone()
            .or_else(|| self.draft.as_ref().map(|draft| draft.draft_id.clone()));
        let terminal_target = self.terminal_target(terminal_thread.as_deref(), root.clone());
        let terminal_connection = self.context_connection();
        // Files reads a linked thread's files on its own machine, like its terminal, and never
        // falls back to this Mac's server. Other threads read over the primary connection.
        let files_connection = match self.context_environment() {
            Some(_) => Some(terminal_connection.clone()),
            None => self.connection.clone().map(Some),
        };
        let (history_key, history_hostname) = self.browser_history_context(project_id.as_deref());
        self.right_panel.update(cx, |panel, cx| {
            if let Some(connection) = files_connection {
                panel.set_files_connection(connection, cx);
            }
            panel.set_terminal_target(terminal_target, terminal_connection, cx);
            panel.set_environment(environment_id, cx);
            panel.set_browser_history_context(history_key, history_hostname, cx);
            panel.set_owner(panel_owner, cx);
            panel.set_linked_environment(linked_environment, cx);
            panel.set_context(project_id.clone(), panel_root, thread_id, shell_thread, cx);
            panel.show_surface(&surface, surface_visible, cx);
        });
        let (
            model_instance,
            model,
            model_options,
            branch,
            worktree_active,
            runtime_mode,
            interaction_mode,
        ) = if let Some(draft) = &self.draft {
            (
                draft.model_instance_id.clone(),
                draft.model_slug.clone(),
                draft.model_options.clone(),
                draft.branch.clone(),
                draft.use_worktree || draft.worktree_path.is_some(),
                draft.runtime_mode.clone(),
                draft.interaction_mode.clone(),
            )
        } else {
            let model =
                shell_thread.and_then(|t| t.model_selection.model.as_str().map(str::to_owned));
            let model_instance = shell_thread.map(|t| t.provider_instance_id.clone());
            let model_options = shell_thread
                .map(|t| conn_contract::to_json(&t.model_selection))
                // `options` is `[{ id, value }]` on the wire; reading it as an object found nothing
                // and the picker showed the catalog default effort (Nick, #333).
                .and_then(|v| {
                    v.get("options")
                        .and_then(conn_state::providers::model_options_from_json)
                });
            let branch = shell_thread.and_then(|t| t.branch.clone());
            let worktree_active = shell_thread.is_some_and(|t| t.worktree_path.is_some());
            let runtime_mode = shell_thread
                .map(|t| conn_contract::to_json(&t.runtime_mode))
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "full-access".to_owned());
            let interaction_mode = shell_thread
                .map(|t| conn_contract::to_json(&t.interaction_mode))
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "default".to_owned());
            (
                model_instance,
                model,
                model_options,
                branch,
                worktree_active,
                runtime_mode,
                interaction_mode,
            )
        };
        let linked_pull_requests: Vec<crate::chat::LinkedPullRequest> = shell_thread
            .and_then(|t| t.pull_requests.as_deref())
            .map(|links| {
                crate::panels::linked_items::pr_link::visible_thread_pull_requests(links)
                    .iter()
                    .map(|link| {
                        crate::chat::LinkedPullRequest::new(
                            &link.host,
                            &link.repository,
                            link.number,
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let branch_context = self.branch_context(shell_thread, &branch);
        let has_projects = self.shell.projects.iter().any(|p| p.archived_at.is_none());
        let connected = self.connection.is_some();
        let preferred_editor = self.thread_details.preferred_editor;
        self.chat.update(cx, |chat, cx| {
            if let Some((perf_thread, opened_at)) = perf_open {
                chat.set_perf_open(perf_thread, opened_at);
            }
            if let Some(source) = perf_source {
                chat.set_perf_source(source);
            }
            chat.set_shell_availability(has_projects, connected, cx);
            chat.set_draft(draft_view, cx);
            chat.set_project_id(project_id.clone(), cx);
            chat.set_workspace_root(root, cx);
            chat.set_thread(
                thread,
                title,
                |sender| self.agent_sender_view(sender, selected),
                cx,
            );
            chat.set_linked_pull_requests(linked_pull_requests, cx);
            chat.set_preferred_editor(preferred_editor);
            chat.set_outline(outline, cx);
            if thread_connected {
                chat.clear_offline_prompt_notice(cx);
            }
            chat.set_child_approvals(child_approvals, cx);
            chat.set_subagent_children(subagent_children, cx);
            chat.set_branch_context(branch_context, cx);
            chat.set_thread_context(branch, worktree_active, runtime_mode, interaction_mode, cx);
            if let Some(model) = model {
                chat.set_model_selection(model_instance, model, model_options, cx);
            }
        });
        self.sync_pending_sends(cx);
        self.sync_annotations_state(project_id.as_deref(), cx);
    }

    /// Moves connection events onto the GPUI thread, one batch per wake.
    pub(super) fn pump_events(
        generation: u64,
        orbit_server_id: Option<String>,
        mut events: tokio::sync::mpsc::Receiver<ClientEvent>,
        cx: &mut Context<'_, Self>,
    ) {
        cx.spawn(async move |this, cx| {
            while let Some(first) = events.recv().await {
                let mut batch = vec![first];
                while let Ok(more) = events.try_recv() {
                    batch.push(more);
                }
                let keep_going = this
                    .update(cx, |app, cx| {
                        if app.connection_gen != generation {
                            return false;
                        }
                        let shows = batch.iter().any(|event| app.event_shows(event));
                        app.apply_batch(batch, orbit_server_id.as_deref(), cx);
                        if shows {
                            app.sync_chat(cx);
                            cx.notify();
                        }
                        true
                    })
                    .unwrap_or(false);
                if !keep_going {
                    break;
                }
            }
        })
        .detach();
    }

    /// Applies one batch of the primary connection's events. A run of shell items is applied
    /// item by item but settled once ([`Self::settle_shell`]), before the next event of another
    /// kind and at the end, so a burst re-merges the linked shells and brings the kept threads in
    /// line once, not once per item.
    pub(super) fn apply_batch(
        &mut self,
        batch: Vec<ClientEvent>,
        orbit_server_id: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) {
        let mut status_changed = false;
        let mut shell_changed = false;
        for event in batch {
            match event {
                ClientEvent::Shell(item) => {
                    shell_changed = true;
                    self.apply_shell_item(item);
                }
                event => {
                    status_changed |=
                        matches!(event, ClientEvent::Status(_) | ClientEvent::BearerIssued(_));
                    self.settle_shell(cx);
                    self.apply_event(event, orbit_server_id, cx);
                }
            }
        }
        self.settle_shell(cx);
        if shell_changed {
            self.schedule_kept(cx);
        }
        if status_changed {
            self.refresh_settings_orbit_info(cx);
        }
    }

    /// Applies one primary shell item to the merged shell. [`Self::settle_shell`] catches up.
    pub(super) fn apply_shell_item(&mut self, item: conn_state::ShellStreamItem) {
        let change = self.shell.apply(item);
        match &mut self.pending_shell {
            Some(pending) => {
                pending.projects_changed |= change.projects_changed;
                pending.snapshot_required |= change.snapshot_required;
                pending.threads_changed.extend(change.threads_changed);
            }
            None => self.pending_shell = Some(change),
        }
    }

    /// Catches up with the primary shell items applied since the last call: merges the linked
    /// shells again only when the items need it, then does once what every item used to do.
    pub(super) fn settle_shell(&mut self, cx: &mut Context<'_, Self>) {
        let Some(change) = self.pending_shell.take() else {
            return;
        };
        self.merge_after_primary_change(&change);
        // A parent settled or came back, or a thread arrived: the machines work needs may move.
        self.schedule_work_demand(cx);
        if self.shell.synchronized && std::mem::take(&mut self.perf_shell_pending) {
            conn_client::perf::shell_current();
        }
        self.save_primary_shell(false);
        if self.shell.synchronized
            && self
                .layout
                .selected_thread_id
                .as_deref()
                .is_some_and(|id| self.shell.find_thread(id).is_none())
        {
            self.layout.selected_thread_id = None;
        }
        self.release_settled_drop();
        if change.snapshot_required || !change.threads_changed.is_empty() {
            self.drive_older_pages(cx);
        }
        if !change.threads_changed.is_empty() {
            self.resubscribe_ended_threads();
        }
        if change.snapshot_required
            && let Some(connection) = &self.connection
        {
            connection.subscribe_shell_with_idle_subagents();
        }
        if let Some(pending_id) = self.pending_open_thread.clone()
            && self.shell.find_thread(&pending_id).is_some()
        {
            self.pending_open_thread = None;
            self.select_thread(pending_id, cx);
        } else if self.layout.selected_thread_id.is_none()
            && self.draft.is_none()
            // A saved list's order is the last launch's: open the newest thread only once the
            // server's list says which one that is now.
            && self.shell.synchronized
        {
            let initial = self
                .shell
                .top_level_active_threads()
                .next()
                .or_else(|| self.shell.threads.iter().find(|t| self.shell.is_listed(t)))
                .map(|first| (first.project_id.clone(), first.id.clone()));
            if let Some((project_id, thread_id)) = initial {
                self.layout.selected_project_id = Some(project_id);
                self.open_thread(thread_id);
            }
        }
    }

    /// Whether `event` can change what the window shows. Items of the engine's kept thread
    /// streams cannot, and there are hundreds of those streams.
    pub(super) fn event_shows(&self, event: &ClientEvent) -> bool {
        match event {
            ClientEvent::Thread { thread_id, .. } => self.thread_on_screen(thread_id),
            _ => true,
        }
    }

    /// Whether `thread_id`'s timeline feeds the window: it is selected, or a child whose approval
    /// its parent shows.
    pub(super) fn thread_on_screen(&self, thread_id: &str) -> bool {
        self.layout.selected_thread_id.as_deref() == Some(thread_id)
            || self.child_approvals.holds(thread_id)
    }

    pub(super) fn apply_event(
        &mut self,
        event: ClientEvent,
        orbit_server_id: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) {
        match event {
            ClientEvent::Status(status) => {
                if let ConnectionStatus::Failed(ref msg) = status
                    && let Some(sid) = orbit_server_id
                    && (msg.contains("401")
                        || msg.to_ascii_lowercase().contains("auth")
                        || msg.to_ascii_lowercase().contains("unauthorized"))
                {
                    self.orbit.sessions.remove_bearer(sid);
                    self.orbit.persist_sessions();
                }
                if matches!(status, ConnectionStatus::Connected) {
                    self.orbit.connecting_server_id = None;
                } else {
                    // A reconnect may reach another server: its next snapshot confirms who.
                    self.primary_confirmed = false;
                }
                self.perf_shell_pending = true;
                self.status = Some(status);
            }
            ClientEvent::BearerIssued(token) => {
                if let Some(sid) = orbit_server_id {
                    let url = self.server_url.clone().unwrap_or_default();
                    let label = self.server_label.clone().unwrap_or_else(|| sid.to_owned());
                    self.orbit.sessions.record_bearer(sid, url, label, token);
                    self.orbit.persist_sessions();
                } else if !self.env_pinned_server
                    && let Some(url) = self.server_url.clone()
                {
                    let saved = conn_desktop::server_store::SavedServerConfig::new(
                        url,
                        self.server_label.clone(),
                        token,
                    );
                    if let Err(err) = saved.save_default() {
                        eprintln!("server store: failed to persist bearer: {err}");
                    }
                }
            }
            ClientEvent::Shell(item) => {
                self.apply_shell_item(item);
                self.settle_shell(cx);
            }
            ClientEvent::Thread {
                thread_id,
                item,
                generation,
            } => {
                let perf_kind = self
                    .perf_open
                    .as_ref()
                    .filter(|(id, _)| *id == thread_id)
                    .map(|(_, opened_at)| (thread_stream_item_kind(&item), *opened_at));
                let apply_start = std::time::Instant::now();
                let env = self.server_url.clone();
                self.apply_thread_item(env.as_deref(), &thread_id, generation, item);
                self.refresh_work_demand_if_dirty(cx);
                if self.task_agent_thread() == Some(thread_id.as_str()) {
                    self.sync_task_agent_chat(cx);
                }
                if let Some((kind, opened_at)) = perf_kind
                    && kind != "event"
                {
                    conn_client::perf_log!(
                        "app.applied thread={thread_id} kind={kind} entries={} apply_ms={:.1} +{:.1}ms",
                        self.thread(&thread_id).map_or(0, |t| t.entries.len()),
                        conn_client::perf::ms_since(apply_start),
                        conn_client::perf::ms_since(opened_at),
                    );
                }
            }
            ClientEvent::ThreadStale {
                thread_id,
                generation,
            } => {
                let env = self.server_url.clone();
                self.thread_stale(env.as_deref(), &thread_id, generation);
            }
            ClientEvent::ServerConfig(event) => self.apply_server_config_event(*event, cx),
            ClientEvent::PanelRequest(request) => {
                if let Some(connection) = self.connection.clone() {
                    self.dispatch_agent_panel_request(
                        request,
                        PanelOrigin::Primary,
                        PanelReply::Server(connection),
                        cx,
                    );
                }
            }
            ClientEvent::Annotations {
                project_id,
                annotations,
            } => {
                if self.subscribed_annotation_project.as_deref() == Some(project_id.as_str()) {
                    self.annotations = annotations;
                }
            }
            ClientEvent::StreamEnded {
                tag,
                key,
                error,
                generation,
            } => {
                if tag == "subscribeServerConfig" {
                    // A stream that ends cleanly is asked for again. One that fails stays down:
                    // a server without the method would fail again at once.
                    match (&error, &self.connection) {
                        (None, Some(connection)) => connection.subscribe_server_config(),
                        (Some(error), _) => eprintln!("server config stream ended: {error}"),
                        (None, None) => {}
                    }
                }
                if tag == "orchestration.subscribeThread" {
                    let env = self.server_url.clone();
                    if !self.is_current_thread_generation(env.as_deref(), &key, generation) {
                        return;
                    }
                    if error
                        .as_deref()
                        .is_some_and(conn_cache::is_thread_not_found_error)
                    {
                        self.forget_missing_thread(env.as_deref(), &key, generation);
                        return;
                    }
                    if self.keeps_stream(&key) {
                        // A refused stream stays down until the next connection: asking again at once
                        // loops against a server that refuses it.
                        if let Some(error) = error {
                            eprintln!("thread stream {key} ended: {error}");
                        } else {
                            self.ended_threads.insert(key);
                            self.resubscribe_ended_threads();
                        }
                    }
                }
            }
        }
    }

    /// Applies one `subscribeServerConfig` event and hands the new catalog to every reader.
    pub(super) fn apply_server_config_event(
        &mut self,
        event: conn_contract::ServerConfigStreamEvent,
        cx: &mut Context<'_, Self>,
    ) {
        self.record_primary_machine(&event);
        if let conn_contract::ServerConfigStreamEvent::Snapshot(snapshot) = &event {
            self.learn_primary_environment(snapshot.config.environment.environment_id.clone(), cx);
        }
        let change = std::sync::Arc::make_mut(&mut self.server_config).apply(event);
        if change.config_changed {
            self.sync_environment_aliases();
            let root = self
                .server_config
                .scratch_workspace_root()
                .map(str::to_owned);
            if self.scratch_workspace_root != root {
                self.scratch_workspace_root = root;
                self.sync_chat(cx);
            }
        }
        if change.any() {
            self.push_server_config(cx);
        }
    }

    /// Gives the chat and an open Settings window the current server config.
    pub(super) fn push_server_config(&mut self, cx: &mut Context<'_, Self>) {
        // The composer and the right panel offer the catalog of the open thread's environment;
        // Settings stays on the connected one.
        let config = self.active_server_config();
        self.chat.update(cx, |chat, cx| {
            chat.set_server_config(std::sync::Arc::clone(&config), cx)
        });
        self.right_panel.update(cx, |panel, cx| {
            panel.set_server_config(std::sync::Arc::clone(&config), cx)
        });
        // A plain folder's history key needs the server's environment id, which arrives here.
        let (history_key, history_hostname) =
            self.browser_history_context(self.context_project_id().as_deref());
        self.right_panel.update(cx, |panel, cx| {
            panel.set_browser_history_context(history_key, history_hostname, cx)
        });
        let primary_config = std::sync::Arc::clone(&self.server_config);
        if let Some(modal) = &self.settings_modal {
            let shells = self
                .shell
                .projects
                .iter()
                .filter(|p| p.archived_at.is_none())
                .cloned()
                .collect();
            modal.update(cx, |modal, cx| {
                modal.set_project_shells(shells, cx);
                modal.set_server_config(primary_config, cx);
            });
        }
        cx.notify();
    }

    /// `Open provider setup`: Settings on the Providers page, on `instance_id`.
    pub(crate) fn open_provider_setup(
        &mut self,
        instance_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.open_settings_page(Some(crate::settings::SettingsPage::Providers), window, cx);
        if let Some(modal) = &self.settings_modal {
            let instance_id = instance_id.to_owned();
            modal.update(cx, |modal, cx| modal.focus_provider(instance_id, cx));
        }
    }

    /// Resubscribes ended thread streams whose thread the shell now lists.
    pub(super) fn resubscribe_ended_threads(&mut self) {
        let ready: Vec<String> = self
            .ended_threads
            .iter()
            .filter(|id| self.shell.find_thread(id).is_some())
            .cloned()
            .collect();
        for id in ready {
            self.ended_threads.remove(&id);
            self.resubscribe_thread(&id);
        }
    }

    /// Selects `thread_id`; the next chat sync opens it in its environment's engine.
    pub(super) fn open_thread(&mut self, thread_id: String) {
        self.park_active_draft();
        if conn_client::perf::enabled()
            && self.layout.selected_thread_id.as_deref() != Some(thread_id.as_str())
        {
            let cached = self.thread(&thread_id).map(|t| t.entries.len());
            conn_client::perf_log!("app.open_thread thread={thread_id} cached_entries={cached:?}");
            self.perf_open = Some((thread_id.clone(), std::time::Instant::now()));
            self.perf_open_pending_chat = true;
        }
        // A hover prefetch of this thread is the open thread now.
        self.speculative.promote(&thread_id);
        self.layout.selected_thread_id = Some(thread_id);
    }
}
