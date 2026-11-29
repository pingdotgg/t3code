//! Drafts: starting, opening, discarding and restoring them, and launching a draft as a thread.

use std::collections::{HashMap, HashSet};

use gpui_kit::{App, Context, Window};

use crate::drafts::{DraftContent, DraftThreadState, new_draft_id, now_ms};

use super::{ConnApp, DiscardedDraft, draft_workspace_strategy};

impl ConnApp {
    /// Sets the runtime mode (`approval-required`, `full-access`, ...) for the active draft.
    #[cfg(feature = "automation")]
    pub(crate) fn set_draft_runtime_mode(
        &mut self,
        mode: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if let (Some(draft), Some(mode)) = (&mut self.draft, mode) {
            draft.runtime_mode = mode;
            self.sync_chat(cx);
            cx.notify();
        }
    }

    /// Opens General on the fleet's primary agent Node when it is connected as a linked
    /// environment, else on the primary server, whatever thread is selected.
    pub(crate) fn start_general_draft(
        &mut self,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) -> gpui_kit::Task<Option<String>> {
        let (environment, connection) = match self.general_environment() {
            Some((environment, connection)) => (Some(environment), Some(connection)),
            None => (None, self.connection.clone()),
        };
        if let Some(project) = self.shell.projects.iter().find(|p| {
            p.archived_at.is_none()
                && self.linked_environment_of_project(&p.id) == environment.as_deref()
                && self.is_scratch_project(&p.id, Some(&p.workspace_root))
        }) {
            return gpui_kit::Task::ready(Some(self.open_project_draft(
                project.id.clone(),
                window,
                cx,
            )));
        }
        let Some(connection) = connection else {
            self.chat.update(cx, |chat, cx| {
                chat.set_error(
                    Some("Connect to the agent node to start a thread.".to_owned()),
                    cx,
                )
            });
            return gpui_kit::Task::ready(None);
        };
        let generation = self.connection_gen;
        let previous_thread = self.layout.selected_thread_id.clone();
        let previous_draft = self.draft.as_ref().map(|d| d.draft_id.clone());
        let window = window.map(|w| w.window_handle());
        cx.spawn(async move |this, cx| {
            use conn_contract::rpc::projects::ensure_scratch;
            let result = connection
                .call::<ensure_scratch::Payload, ensure_scratch::Success>(
                    "projects.ensureScratch",
                    &conn_contract::ServerProbePayload {},
                )
                .await;
            this.update(cx, |app, cx| {
                if app.connection_gen != generation
                    || app.layout.selected_thread_id != previous_thread
                    || app.draft.as_ref().map(|d| &d.draft_id) != previous_draft.as_ref()
                {
                    return None;
                }
                match result {
                    Ok(project) => {
                        match environment {
                            Some(environment) => {
                                app.record_linked_scratch(project.project_id.clone(), environment);
                            }
                            None => app.scratch_project_id = Some(project.project_id.clone()),
                        }
                        let id = app.open_project_draft(project.project_id, None, cx);
                        if let Some(window) = window {
                            let chat = app.chat.clone();
                            let _ = window.update(cx, |_, window, cx| {
                                chat.update(cx, |chat, cx| chat.focus_composer(window, cx))
                            });
                        }
                        Some(id)
                    }
                    Err(err) => {
                        app.chat.update(cx, |chat, cx| {
                            chat.set_error(
                                Some(format!("Could not open a General thread. {err}")),
                                cx,
                            )
                        });
                        None
                    }
                }
            })
            .ok()
            .flatten()
        })
    }

    pub(crate) fn open_project_draft(
        &mut self,
        project_id: String,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) -> String {
        let template = self.shell.threads_for_project(&project_id).next();
        let project_model = self
            .shell
            .project(&project_id)
            .and_then(|p| p.default_model_selection.as_ref())
            .or_else(|| template.map(|t| &t.model_selection));
        let (model_instance_id, model_slug, model_options) = if let Some(sel) = project_model {
            let val = conn_contract::to_json(sel);
            let instance = val
                .get("instanceId")
                .or_else(|| val.get("provider"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
                .or_else(|| template.map(|t| t.provider_instance_id.clone()));
            let slug = val
                .get("model")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            let opts = val
                .get("options")
                .and_then(conn_state::providers::model_options_from_json);
            (instance, slug, opts)
        } else if let Some((inst, slug, opts)) = self.chat.read(cx).current_model_selection(cx) {
            (Some(inst), Some(slug), opts)
        } else {
            (None, None, None)
        };
        let runtime_mode = template
            .map(|t| conn_contract::to_json(&t.runtime_mode))
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "full-access".to_owned());
        let interaction_mode = template
            .filter(|_| {
                !self.is_scratch_project(
                    &project_id,
                    self.shell
                        .project(&project_id)
                        .map(|p| p.workspace_root.as_str()),
                )
            })
            .map(|t| conn_contract::to_json(&t.interaction_mode))
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "default".to_owned());

        // Each project opens its own draft: coming back restores its model, modes and workspace
        // choice (the composer's draft store restores the text).
        let project_key = self.project_draft_key(&project_id);
        self.park_active_draft();
        let session = self
            .drafts
            .take_for_project(&project_key)
            .unwrap_or_else(|| {
                let session = DraftThreadState {
                    draft_id: new_draft_id(),
                    environment_id: self.environment_id(),
                    project_id,
                    created_at_ms: now_ms(),
                    model_instance_id,
                    model_slug,
                    model_options,
                    runtime_mode,
                    interaction_mode,
                    use_worktree: false,
                    branch: None,
                    worktree_path: None,
                    start_from_origin: false,
                    launching: false,
                };
                self.drafts.map(&project_key, &session.draft_id);
                session
            });
        let id = session.draft_id.clone();
        self.activate_draft(session, window, cx);
        id
    }

    /// Shows `session` as the open draft: the chat card switches to it and the sidebar row of
    /// the draft it replaced comes back from the parked set.
    pub(super) fn activate_draft(
        &mut self,
        session: DraftThreadState,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        self.layout.selected_project_id = Some(session.project_id.clone());
        self.layout.selected_thread_id = None;
        let frozen = self.sidebar_row_of_opening_draft(&session, cx);
        self.drafts.set_frozen_active(frozen);
        self.draft = Some(session);
        self.chat.update(cx, |chat, cx| chat.set_error(None, cx));
        self.sync_chat(cx);
        if let Some(window) = window {
            self.chat
                .update(cx, |chat, cx| chat.focus_composer(window, cx));
        }
        self.settle_drafts(cx);
        cx.notify();
    }

    /// Opens a draft from its sidebar row, after parking the open one. Opening an unmapped draft
    /// does not remap its project: `New thread` there still opens the project's own draft.
    pub(crate) fn open_draft(
        &mut self,
        draft_id: &str,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.draft.as_ref().is_some_and(|d| d.draft_id == draft_id) {
            if let Some(window) = window {
                self.chat
                    .update(cx, |chat, cx| chat.focus_composer(window, cx));
            }
            return;
        }
        if !self.drafts.get(draft_id).is_some_and(|d| !d.launching) {
            return;
        }
        self.park_active_draft();
        if let Some(session) = self.drafts.take(draft_id) {
            self.activate_draft(session, window, cx);
        }
    }

    /// Discards a draft (`discardComposerDraft`): its text, attachments and project slot go, and
    /// `Undo` brings them back for a while. Discarding the open draft falls back to the most
    /// recent active thread.
    pub(crate) fn discard_draft_row(
        &mut self,
        draft_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        // The keyboard may be on the row or its `x`, both about to go; the sidebar hands it to
        // the row that takes the place.
        self.sidebar_tree
            .take_focus(&conn_state::draft_tree_key(draft_id), window, cx);
        let was_open = self.draft.as_ref().is_some_and(|d| d.draft_id == draft_id);
        let session = if was_open {
            self.draft.take()
        } else {
            self.drafts.take(draft_id)
        };
        let Some(session) = session else {
            return;
        };
        if session.launching {
            // The thread is being created from it; discarding now would strand the send.
            if was_open {
                self.draft = Some(session);
            } else {
                self.drafts.park(session);
            }
            return;
        }
        let project_key = self.drafts.project_key_of(draft_id);
        self.drafts.forget(draft_id);
        self.drafts.set_frozen_active(None);
        let content = self
            .chat
            .update(cx, |chat, cx| chat.discard_draft(draft_id, cx));
        self.offer_draft_undo(
            DiscardedDraft::New {
                session,
                content,
                project_key,
            },
            cx,
        );
        if was_open {
            self.chat.update(cx, |chat, cx| chat.set_error(None, cx));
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
        self.sync_chat(cx);
        self.settle_drafts(cx);
        cx.notify();
    }

    /// The `X` on a started thread's row: clears the unsent input in its composer and offers
    /// `Undo` (`discardComposerDraft` on a thread target).
    pub(crate) fn discard_thread_draft_row(
        &mut self,
        thread_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.layout.selected_thread_id.as_deref() == Some(thread_id) && self.draft.is_none() {
            return;
        }
        // The `x` leaves with the pen mark; the keyboard goes to the row.
        self.sidebar_tree.take_focus(thread_id, window, cx);
        let content = self
            .chat
            .update(cx, |chat, cx| chat.discard_thread_draft(thread_id, cx));
        if let Some(content) = content {
            self.offer_draft_undo(
                DiscardedDraft::Thread {
                    thread_id: thread_id.to_owned(),
                    content,
                },
                cx,
            );
        }
        self.settle_drafts(cx);
        cx.notify();
    }

    /// The draft `draft_id` names: the open one, or a parked one.
    pub(super) fn draft_session(&self, draft_id: &str) -> Option<&DraftThreadState> {
        self.draft
            .as_ref()
            .filter(|d| d.draft_id == draft_id)
            .or_else(|| self.drafts.get(draft_id))
    }

    /// The path `Copy > Path` gives for a draft: its worktree, else its project's folder.
    pub(super) fn draft_workspace_path(&self, draft: &DraftThreadState) -> Option<String> {
        draft.worktree_path.clone().or_else(|| {
            self.shell
                .project(&draft.project_id)
                .map(|p| p.workspace_root.clone())
        })
    }

    /// Parks the open draft, a launching one included so its launch can finish.
    pub(super) fn park_active_draft(&mut self) {
        if let Some(draft) = self.draft.take() {
            self.drafts.park(draft);
        }
        self.drafts.set_frozen_active(None);
    }

    /// The connected environment drafts belong to.
    pub(super) fn environment_id(&self) -> String {
        self.orbit
            .active_server_id
            .clone()
            .or_else(|| self.server_url.clone())
            .unwrap_or_default()
    }

    pub(super) fn project_draft_key(&self, project_id: &str) -> String {
        conn_state::project_draft_key(&self.environment_id(), project_id)
    }

    /// The sidebar row `session` gets while it is open: fixed when it opens, so the list does not
    /// move while the user types, and none when the draft was empty.
    pub(super) fn sidebar_row_of_opening_draft(
        &self,
        session: &DraftThreadState,
        cx: &App,
    ) -> Option<conn_state::SidebarDraftRow> {
        let mut row = None;
        self.chat.read(cx).visit_drafts(cx, |id, text, count| {
            if id == session.draft_id {
                row = conn_state::freeze_active_draft_row(&conn_state::SidebarDraft {
                    draft_id: id,
                    project_id: &session.project_id,
                    created_at_ms: session.created_at_ms,
                    launching: session.launching,
                    prompt: text,
                    attachment_count: count,
                });
            }
        });
        row
    }

    /// The draft rows of the thread sidebar: the parked drafts that hold content, and the open
    /// draft's frozen row, newest first, limited to the sidebar's project scope.
    pub(super) fn sidebar_draft_rows(&self, cx: &App) -> Vec<conn_state::SidebarDraftRow> {
        let environment = self.environment_id();
        let open_id = self.draft.as_ref().map(|d| d.draft_id.as_str());
        let mut rows: Vec<conn_state::SidebarDraftRow> =
            self.drafts.frozen_active().cloned().into_iter().collect();
        self.chat.read(cx).visit_drafts(cx, |id, text, count| {
            if Some(id) == open_id {
                return;
            }
            let Some(session) = self
                .drafts
                .get(id)
                .filter(|session| session.environment_id == environment)
            else {
                return;
            };
            rows.extend(conn_state::sidebar_draft_row(&conn_state::SidebarDraft {
                draft_id: id,
                project_id: &session.project_id,
                created_at_ms: session.created_at_ms,
                launching: session.launching,
                prompt: text,
                attachment_count: count,
            }));
        });
        conn_state::sidebar_draft_rows(rows, |project_id| {
            self.shell.project(project_id).is_some()
                && crate::sidebar::thread_list::project_in_scope(
                    &self.shell,
                    &self.orbit.workspaces,
                    self.active_workspace.as_deref(),
                    project_id,
                )
        })
    }

    /// Started threads whose composer holds unsent input: their rows carry the pen mark. The
    /// open thread is left out, its composer is on screen.
    pub(super) fn sidebar_unsent_threads(&self, cx: &App) -> HashSet<String> {
        let open_thread = self
            .layout
            .selected_thread_id
            .as_deref()
            .filter(|_| self.draft.is_none());
        let mut unsent = HashSet::new();
        self.chat
            .read(cx)
            .visit_thread_drafts(cx, |thread_id, text, count| {
                unsent.extend(conn_state::threads_with_unsent_input(
                    [(thread_id, text, count)],
                    open_thread,
                ));
            });
        unsent
    }

    /// Parks the drafts saved by the last run, with their text and attachments.
    pub(super) fn restore_saved_drafts(&mut self, cx: &mut Context<'_, Self>) {
        let Some(mut saved) = self
            .drafts_path
            .as_deref()
            .and_then(crate::drafts::load_saved_drafts)
        else {
            return;
        };
        for (thread_id, content) in saved.take_threads() {
            self.chat.update(cx, |chat, cx| {
                chat.restore_thread_draft(&thread_id, content, cx)
            });
        }
        for (draft_id, content) in self.drafts.restore(saved) {
            self.chat
                .update(cx, |chat, cx| chat.restore_draft(&draft_id, content, cx));
        }
    }

    /// Drops parked drafts nothing opens and that hold nothing, then saves the drafts file when
    /// it changed. Runs after every change to the drafts and once a second.
    pub(super) fn settle_drafts(&mut self, cx: &mut Context<'_, Self>) {
        let contents: HashMap<String, DraftContent> =
            self.chat.read(cx).saved_drafts(cx).into_iter().collect();
        let mut with_content = HashSet::new();
        self.chat.read(cx).visit_drafts(cx, |id, text, count| {
            if conn_state::draft_has_content(text, count) {
                with_content.insert(id.to_owned());
            }
        });
        self.drafts.drop_unreachable(|id| with_content.contains(id));
        let Some(path) = &self.drafts_path else {
            return;
        };
        let Some(json) = self
            .drafts
            .capture(
                self.draft.as_ref(),
                &contents,
                self.chat.read(cx).saved_thread_drafts(cx),
            )
            .to_json()
        else {
            return;
        };
        if self.saved_drafts_json.as_deref() == Some(json.as_str()) {
            return;
        }
        match conn_ui::prefs::write_private_file(path, &json) {
            Ok(()) => self.saved_drafts_json = Some(json),
            Err(err) => eprintln!("drafts: could not save {}: {err}", path.display()),
        }
    }

    /// Whether `project_id` is the server's scratch project (`isScratchProject`).
    pub(super) fn is_scratch_project(
        &self,
        project_id: &str,
        workspace_root: Option<&str>,
    ) -> bool {
        if self.scratch_project_id.as_deref() == Some(project_id) {
            return true;
        }
        let trim = |path: &str| path.trim_end_matches('/').to_owned();
        match (self.scratch_root_for_project(project_id), workspace_root) {
            (Some(scratch), Some(root)) => trim(&scratch) == trim(root),
            _ => false,
        }
    }

    /// Toggles whether the active new-thread draft launches in a fresh git worktree or local root.
    pub(crate) fn set_draft_workspace_strategy(
        &mut self,
        use_worktree: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(draft) = &mut self.draft
            && !draft.launching
        {
            draft.use_worktree = use_worktree;
            self.sync_chat(cx);
            cx.notify();
        }
    }

    /// Launches the draft thread with `text` and `attachments` as its first message.
    pub(super) fn launch_draft(
        &mut self,
        text: String,
        attachments: Vec<conn_contract::ChatAttachment>,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(connection) = self.context_connection() else {
            self.chat.update(cx, |chat, cx| {
                chat.set_error(
                    Some(
                        "Not connected to a conn-server. Open Settings → Connections to connect."
                            .to_owned(),
                    ),
                    cx,
                );
            });
            if let Some(window) = window {
                self.chat
                    .update(cx, |chat, cx| chat.set_draft_text(text, window, cx));
            }
            return;
        };
        let Some(draft) = self.draft.clone() else {
            return;
        };
        if draft.launching {
            return;
        }
        let project_id = draft.project_id.clone();
        let draft_id = draft.draft_id.clone();

        // Resolve model selection: explicit draft selection -> live composer catalog -> project
        // default -> latest thread in project -> any thread on server.
        let model_json = if let (Some(inst), Some(slug)) = (
            draft.model_instance_id.as_deref(),
            draft.model_slug.as_deref(),
        ) {
            let mut obj = serde_json::Map::new();
            obj.insert("instanceId".to_owned(), serde_json::json!(inst));
            obj.insert("model".to_owned(), serde_json::json!(slug));
            if let Some(opts) = &draft.model_options
                && !opts.is_empty()
            {
                obj.insert(
                    "options".to_owned(),
                    conn_state::providers::model_options_to_json(opts),
                );
            }
            Some(serde_json::Value::Object(obj))
        } else if let Some((inst, slug, opts)) = self.chat.read(cx).current_model_selection(cx) {
            let mut obj = serde_json::Map::new();
            obj.insert("instanceId".to_owned(), serde_json::json!(inst));
            obj.insert("model".to_owned(), serde_json::json!(slug));
            if let Some(opts) = opts
                && !opts.is_empty()
            {
                obj.insert(
                    "options".to_owned(),
                    conn_state::providers::model_options_to_json(&opts),
                );
            }
            Some(serde_json::Value::Object(obj))
        } else {
            self.shell
                .project(&project_id)
                .and_then(|p| p.default_model_selection.clone())
                .or_else(|| {
                    self.shell
                        .threads_for_project(&project_id)
                        .next()
                        .map(|t| t.model_selection.clone())
                })
                .or_else(|| {
                    self.shell
                        .threads
                        .first()
                        .map(|t| t.model_selection.clone())
                })
                .map(|m| conn_contract::to_json(&m))
        };

        let Some(model_json) = model_json else {
            self.chat.update(cx, |chat, cx| {
                chat.set_error(
                    Some("Pick a model in the composer before creating a thread.".to_owned()),
                    cx,
                );
            });
            if let Some(window) = window {
                self.chat
                    .update(cx, |chat, cx| chat.set_draft_text(text, window, cx));
            }
            return;
        };

        let strategy = if draft.use_worktree {
            crate::commands::WorkspaceStrategyChoice::Worktree
        } else {
            crate::commands::WorkspaceStrategyChoice::Local
        };
        let thread_id = crate::commands::new_thread_id();
        let mut payload = crate::commands::launch_thread_payload(
            &thread_id,
            &project_id,
            &text,
            &attachments,
            model_json,
            &draft.runtime_mode,
            &draft.interaction_mode,
            strategy,
        );
        payload["workspaceStrategy"] = draft_workspace_strategy(&draft);
        if let Some(message_id) = payload["initialMessage"]["messageId"].as_str() {
            let message_id = message_id.to_owned();
            self.chat.update(cx, |chat, cx| {
                chat.note_sent_message(&message_id, &attachments, cx);
            });
        }

        if let Some(active_draft) = &mut self.draft {
            active_draft.launching = true;
        }
        self.chat.update(cx, |chat, cx| chat.set_error(None, cx));
        self.sync_chat(cx);
        cx.notify();

        let generation = self.connection_gen;
        let fallback_text = text;
        let launch_window = window.map(|w| w.window_handle());
        cx.spawn(async move |this, cx| {
            let result = connection
                .call_json("orchestration.launchThread", payload)
                .await;
            let _ = this.update(cx, |app, cx| {
                if app.connection_gen != generation {
                    return;
                }
                match result {
                    Ok(value) => {
                        let parsed = conn_contract::from_json::<
                            conn_contract::OrchestrationV2ThreadLaunchResult,
                        >(value.clone());
                        let final_thread_id = match &parsed {
                            Ok(res) => res.thread_id.clone(),
                            Err(_) => value
                                .get("threadId")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or(&thread_id)
                                .to_owned(),
                        };
                        if let Ok(res) = parsed {
                            app.remember_launch(
                                final_thread_id.clone(),
                                res.projection,
                                res.sequence,
                            );
                        }
                        // The thread replaces the draft (`finalizePromotedDraftThread`). Someone who
                        // moved on to another thread meanwhile stays there.
                        let was_open = app.draft.as_ref().is_some_and(|d| d.draft_id == draft_id);
                        app.chat.update(cx, |chat, cx| {
                            chat.discard_draft(&draft_id, cx);
                        });
                        if was_open {
                            app.draft = None;
                            app.drafts.set_frozen_active(None);
                        }
                        app.drafts.forget(&draft_id);
                        let draft_owner = app.panel_owner_of_draft(&draft_id, &project_id);
                        app.thread_panels
                            .rename(&draft_owner, final_thread_id.clone());
                        app.save_thread_panels(cx);
                        if was_open {
                            app.layout.selected_project_id = Some(project_id.clone());
                            app.layout.selected_thread_id = Some(final_thread_id.clone());
                        }
                        app.record_launched_thread(&final_thread_id, &project_id);
                        app.ended_threads.remove(&final_thread_id);
                        app.chat.update(cx, |chat, cx| chat.set_error(None, cx));
                        app.sync_chat(cx);
                        app.settle_drafts(cx);
                        cx.notify();
                    }
                    Err(err) => {
                        let msg = crate::commands::format_client_error(&err);
                        eprintln!("new thread: launchThread failed: {msg}");
                        let was_open = app.draft.as_ref().is_some_and(|d| d.draft_id == draft_id);
                        if let Some(active_draft) = app.draft.as_mut().filter(|_| was_open) {
                            active_draft.launching = false;
                        } else if let Some(parked) = app.drafts.get_mut(&draft_id) {
                            parked.launching = false;
                        }
                        app.chat.update(cx, |chat, cx| {
                            chat.set_error(Some(format!("Could not create thread: {msg}")), cx);
                        });
                        if was_open && let Some(win) = launch_window {
                            let chat = app.chat.clone();
                            let restore = fallback_text.clone();
                            let _ = win.update(cx, |_, window, cx| {
                                chat.update(cx, |c, cx| c.set_draft_text(restore, window, cx));
                            });
                        } else if !was_open {
                            // The user moved on; the text goes back to the draft they left.
                            app.chat.update(cx, |chat, cx| {
                                chat.restore_draft(
                                    &draft_id,
                                    DraftContent {
                                        text: fallback_text.clone(),
                                        attachments: Vec::new(),
                                    },
                                    cx,
                                );
                            });
                        }
                        app.sync_chat(cx);
                        app.settle_drafts(cx);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }
}
