//! Sending: prompts, approvals, queued messages, model and mode choices and slash commands.

use conn_client::Connection;
use gpui_kit::{Context, Window};

use super::{ConnApp, send_pending};

impl ConnApp {
    /// Sends `text` (without attachments) to the selected thread (or launches the active draft).
    pub(crate) fn send_prompt(&mut self, text: String, cx: &mut Context<'_, Self>) {
        self.send_prompt_with_attachments(
            text,
            Vec::new(),
            crate::chat::SendDispatch::Auto,
            None,
            cx,
        );
    }

    /// Sends `text` and `attachments` to the selected thread over `orchestration.dispatchCommand`,
    /// or launches the active new-thread draft via `orchestration.launchThread`.
    pub(crate) fn send_prompt_with_attachments(
        &mut self,
        text: String,
        attachments: Vec<conn_contract::ChatAttachment>,
        dispatch: crate::chat::SendDispatch,
        window: Option<&mut Window>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.draft.is_some() {
            self.launch_draft(text, attachments, window, cx);
            return;
        }
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let send_window = window.map(|w| w.window_handle());
        self.dispatch_message(
            connection,
            thread_id,
            text,
            attachments,
            dispatch,
            send_window,
            cx,
        );
    }

    /// `message.dispatch` to `thread_id`: steers or queues behind a running turn. A failed send
    /// puts `text` back in the composer.
    #[expect(
        clippy::too_many_arguments,
        reason = "one send's parts, passed straight through"
    )]
    pub(super) fn dispatch_message(
        &mut self,
        connection: Connection,
        thread_id: String,
        text: String,
        attachments: Vec<conn_contract::ChatAttachment>,
        dispatch: crate::chat::SendDispatch,
        send_window: Option<gpui_kit::AnyWindowHandle>,
        cx: &mut Context<'_, Self>,
    ) {
        let thread = self.thread(&thread_id);
        let working = thread.is_some_and(|t| t.working);
        // Steer the running turn when asked (`steer_active`); otherwise queue after it.
        let steer_target = if working && dispatch == crate::chat::SendDispatch::Steer {
            thread.and_then(|t| t.active_run_id().map(str::to_owned))
        } else {
            None
        };
        // An unchanged resend of a message that came back without an answer keeps its ids.
        let ids = self.sends.ids_for(&thread_id, &text, &attachments);
        let command = match crate::commands::send_message_with_ids(
            &thread_id,
            &text,
            &attachments,
            working,
            steer_target.as_deref(),
            &ids,
        ) {
            Ok(command) => command,
            Err(e) => {
                eprintln!("send: could not build message.dispatch: {e}");
                self.chat.update(cx, |chat, cx| {
                    chat.set_error(Some(format!("Could not build message: {e}")), cx);
                });
                return;
            }
        };
        self.chat.update(cx, |chat, cx| {
            chat.set_error(None, cx);
            // Its pictures paint from what went up, not a download, once the server echoes it.
            chat.note_sent_message(&ids.message_id, &attachments, cx);
        });
        self.run_send(
            send_pending::Outgoing {
                connection,
                thread_id,
                text,
                attachments,
                ids,
                command,
                window: send_window,
            },
            cx,
        );
    }

    /// A composer send over pending approvals (`useComposerSend`). With feedback support it
    /// declines the first approval with the text as feedback. Otherwise it declines every
    /// answerable approval, then steers with the message. The composer keeps `held` until
    /// then, and the message stays unsent when the draft changed, an approval is already
    /// being answered, a new approval arrived, or the thread changed.
    pub(crate) fn send_over_approvals(
        &mut self,
        text: String,
        attachments: Vec<conn_contract::ChatAttachment>,
        dispatch: crate::chat::SendDispatch,
        held: crate::chat::HeldDraft,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let send_window = Some(window.window_handle());
        let (Some(connection), Some(thread_id), None) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
            self.draft.as_ref(),
        ) else {
            self.chat.update(cx, |chat, cx| {
                chat.settle_held_draft(Some(&held), window, cx)
            });
            self.send_prompt_with_attachments(text, attachments, dispatch, Some(window), cx);
            return;
        };
        let pending = self
            .thread(&thread_id)
            .map(conn_state::ThreadState::pending_approvals)
            .unwrap_or_default();
        // Approvals the typing guard holds stay unseen and pending (`shownPendingApprovalIds`).
        let pending_before: Vec<String> = pending.iter().map(|a| a.request_id.clone()).collect();
        let approvals: Vec<_> = {
            let held = self.chat.read(cx).held_request_ids();
            pending
                .into_iter()
                .filter(|approval| !held.contains(&approval.request_id))
                .collect()
        };
        let plan = crate::chat::plan_approval_send(&approvals, &text, !attachments.is_empty());
        let feedback_send = matches!(plan, crate::chat::ApprovalSendPlan::Feedback { .. });
        let (shown, declines) = match plan {
            crate::chat::ApprovalSendPlan::Message => {
                self.chat.update(cx, |chat, cx| {
                    chat.settle_held_draft(Some(&held), window, cx)
                });
                self.dispatch_message(
                    connection,
                    thread_id,
                    text,
                    attachments,
                    dispatch,
                    send_window,
                    cx,
                );
                return;
            }
            crate::chat::ApprovalSendPlan::FeedbackNeedsPlainText => {
                self.chat
                    .update(cx, |chat, cx| chat.settle_held_draft(None, window, cx));
                self.chat.update(cx, |chat, cx| {
                    chat.set_error(
                        Some(crate::chat::APPROVAL_FEEDBACK_PLAIN_TEXT.to_owned()),
                        cx,
                    );
                });
                return;
            }
            crate::chat::ApprovalSendPlan::Feedback {
                request_id,
                feedback,
            } => {
                let command = crate::commands::decline_approval_with_feedback(
                    &thread_id,
                    &request_id,
                    &feedback,
                );
                (vec![request_id], command.map(|c| vec![c]))
            }
            crate::chat::ApprovalSendPlan::Redirect { shown, decline } => {
                let commands = decline
                    .iter()
                    .map(|id| crate::commands::respond_approval(&thread_id, id, "decline"))
                    .collect::<Result<Vec<_>, _>>();
                (shown, commands)
            }
        };
        let declines = match declines {
            Ok(declines) => declines,
            Err(e) => {
                eprintln!("send: could not build runtime-request.respond: {e}");
                self.chat
                    .update(cx, |chat, cx| chat.settle_held_draft(None, window, cx));
                return;
            }
        };
        if shown
            .iter()
            .any(|id| self.responding_approvals.contains(id))
        {
            self.chat
                .update(cx, |chat, cx| chat.settle_held_draft(None, window, cx));
            // Conn's feedback send stops silently here; a redirect explains why.
            if !feedback_send
                && let Some(notice) =
                    crate::chat::approval_redirect_notice(false, false, true, false)
            {
                self.show_redirect_notice(notice, cx);
            }
            return;
        }
        self.responding_approvals.extend(shown.iter().cloned());
        self.chat.update(cx, |chat, cx| chat.set_error(None, cx));
        let generation = self.connection_gen;
        cx.spawn(async move |this, cx| {
            let mut declined = Ok(());
            for decline in declines {
                if let Err(err) = connection.dispatch_command(decline).await {
                    declined = Err(format!(
                        "Could not decline the approval: {}",
                        crate::commands::format_client_error(&err)
                    ));
                    break;
                }
            }
            let _ = this.update(cx, |app, cx| {
                for id in &shown {
                    app.responding_approvals.remove(id);
                }
                if app.connection_gen != generation
                    || app.layout.selected_thread_id.as_deref() != Some(thread_id.as_str())
                {
                    app.settle_held_draft(None, send_window, cx);
                    return;
                }
                let draft_changed = app.chat.read(cx).held_draft(cx) != held;
                if feedback_send {
                    // Feedback is the whole answer: clear the draft unless it changed.
                    match declined {
                        Ok(()) => {
                            app.settle_held_draft(Some(&held), send_window, cx);
                        }
                        Err(msg) => {
                            app.settle_held_draft(None, send_window, cx);
                            app.chat
                                .update(cx, |chat, cx| chat.set_error(Some(msg), cx));
                        }
                    }
                    cx.notify();
                    return;
                }
                let arrived = crate::chat::approval_arrived(
                    &pending_before,
                    &app.thread(&thread_id)
                        .map(conn_state::ThreadState::pending_approvals)
                        .unwrap_or_default(),
                );
                if declined.is_err() || draft_changed || arrived {
                    app.settle_held_draft(None, send_window, cx);
                    let notice = crate::chat::approval_redirect_notice(
                        draft_changed,
                        declined.is_ok(),
                        false,
                        arrived,
                    );
                    match (notice, declined) {
                        (Some(notice), _) => app.show_redirect_notice(notice, cx),
                        (None, Err(msg)) => {
                            app.chat
                                .update(cx, |chat, cx| chat.set_error(Some(msg), cx));
                        }
                        (None, Ok(())) => {}
                    }
                    cx.notify();
                    return;
                }
                app.settle_held_draft(Some(&held), send_window, cx);
                app.dispatch_message(
                    connection,
                    thread_id,
                    text,
                    attachments,
                    dispatch,
                    send_window,
                    cx,
                );
            });
        })
        .detach();
    }

    /// Ends an approval send in the composer; `clear` empties it when its draft is unchanged.
    pub(super) fn settle_held_draft(
        &self,
        clear: Option<&crate::chat::HeldDraft>,
        window: Option<gpui_kit::AnyWindowHandle>,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(window) = window else {
            return;
        };
        let chat = self.chat.clone();
        let _ = window.update(cx, |_, window, cx| {
            chat.update(cx, |chat, cx| chat.settle_held_draft(clear, window, cx))
        });
    }

    /// Shows why a redirect kept the draft. Conn uses an info toast; this client has no toasts,
    /// so the composer's dismissible banner carries it.
    pub(super) fn show_redirect_notice(&self, notice: &str, cx: &mut Context<'_, Self>) {
        let message = format!("{notice} {}", crate::chat::APPROVAL_REDIRECT_RETRY);
        self.chat
            .update(cx, |chat, cx| chat.set_error(Some(message), cx));
    }

    /// Answers the approval timeline entry `entry_id` of the selected thread. A failure goes back
    /// to its card, which then answers again.
    pub(crate) fn respond_approval(
        &mut self,
        entry_id: &str,
        decision: &str,
        cx: &mut Context<'_, Self>,
    ) {
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            self.approval_failed(entry_id, "Not connected. Try again.".to_owned(), cx);
            return;
        };
        let Some(request_id) = self
            .thread(&thread_id)
            .and_then(|t| t.approval_requests.get(entry_id))
            .cloned()
        else {
            eprintln!("approval: no request id for entry {entry_id}");
            self.approval_failed(
                entry_id,
                "This approval is no longer waiting.".to_owned(),
                cx,
            );
            return;
        };
        let command = match crate::commands::respond_approval(&thread_id, &request_id, decision) {
            Ok(command) => command,
            Err(e) => {
                eprintln!("approval: could not build runtime-request.respond: {e}");
                self.approval_failed(entry_id, "Could not answer the approval.".to_owned(), cx);
                return;
            }
        };
        // A composer send meanwhile must not decline this request too (`respondingRequestIds`).
        if !self.responding_approvals.insert(request_id.clone()) {
            self.approval_failed(
                entry_id,
                "Another answer to this approval is on its way.".to_owned(),
                cx,
            );
            return;
        }
        let entry_id = entry_id.to_owned();
        cx.spawn(async move |this, cx| {
            let result = connection.dispatch_command(command).await;
            let _ = this.update(cx, |app, cx| {
                app.responding_approvals.remove(&request_id);
                if let Err(e) = result {
                    eprintln!("approval: dispatchCommand failed: {e}");
                    app.approval_failed(&entry_id, crate::commands::format_client_error(&e), cx);
                }
            });
        })
        .detach();
    }

    /// Tells the approval card of `entry_id` that its answer did not go through.
    pub(super) fn approval_failed(
        &mut self,
        entry_id: &str,
        message: String,
        cx: &mut Context<'_, Self>,
    ) {
        self.chat.update(cx, |chat, cx| {
            chat.approval_response_failed(entry_id, message, cx)
        });
    }

    /// Forks the selected thread at `run_id` into a new thread and opens it
    /// (Conn `onForkFromRun` -> `forkThreadFromRun`).
    pub(crate) fn fork_selected_from_run(&mut self, run_id: &str, cx: &mut Context<'_, Self>) {
        let (Some(connection), Some(source_thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let target_thread_id = crate::commands::new_thread_id();
        let command = match crate::commands::fork_thread_from_run(
            &source_thread_id,
            &target_thread_id,
            run_id,
        ) {
            Ok(command) => command,
            Err(e) => {
                eprintln!("fork: could not build thread.fork: {e}");
                return;
            }
        };
        cx.spawn(async move |this, cx| {
            let result = connection.dispatch_command(command).await;
            let _ = this.update(cx, |app, cx| match result {
                Ok(_) => app.select_thread(target_thread_id, cx),
                Err(err) => {
                    let message = crate::commands::format_client_error(&err);
                    app.chat
                        .update(cx, |chat, cx| chat.set_error(Some(message), cx));
                }
            });
        })
        .detach();
    }

    /// Switches the selected thread's (or active draft's) model and optional effort/provider
    /// options (`thread.model-selection.set`).
    pub(crate) fn select_model(
        &mut self,
        instance_id: &str,
        model: &str,
        options: Option<&serde_json::Map<String, serde_json::Value>>,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(draft) = &mut self.draft {
            draft.model_instance_id = Some(instance_id.to_owned());
            draft.model_slug = Some(model.to_owned());
            draft.model_options = options.cloned();
            self.sync_chat(cx);
            cx.notify();
            return;
        }
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let command =
            match crate::commands::set_model_selection(&thread_id, instance_id, model, options) {
                Ok(command) => command,
                Err(e) => {
                    eprintln!("model: could not build thread.model-selection.set: {e}");
                    return;
                }
            };
        cx.spawn(async move |_, _| {
            if let Err(e) = connection.dispatch_command(command).await {
                eprintln!("model: dispatchCommand failed: {e}");
            }
        })
        .detach();
    }

    /// Stops the selected thread's running turn.
    pub(crate) fn stop_selected(&mut self, cx: &mut Context<'_, Self>) {
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let Ok(command) = crate::commands::stop_thread(&thread_id) else {
            return;
        };
        cx.spawn(async move |_, _| {
            if let Err(e) = connection.dispatch_command(command).await {
                eprintln!("stop: dispatchCommand failed: {e}");
            }
        })
        .detach();
    }

    /// Promotes a queued message to steer the active turn, or starts it immediately when stopped.
    pub(crate) fn promote_queued_message(&mut self, run_id: &str, cx: &mut Context<'_, Self>) {
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let active_run_id = self
            .thread(&thread_id)
            .and_then(|t| t.active_run_id().map(str::to_owned));
        let command = match active_run_id {
            Some(target_run_id) => {
                crate::commands::promote_queued_to_steer(&thread_id, run_id, &target_run_id)
            }
            None => crate::commands::start_queued_run(&thread_id, run_id),
        };
        let command = match command {
            Ok(cmd) => cmd,
            Err(err) => {
                eprintln!("queue: could not build send-now command: {err}");
                self.chat.update(cx, |chat, cx| {
                    chat.set_error(Some(format!("Could not send queued message: {err}")), cx);
                });
                return;
            }
        };
        let generation = self.connection_gen;
        let run_id_owned = run_id.to_owned();
        cx.spawn(async move |this, cx| {
            if let Err(err) = connection.dispatch_command(command).await {
                let msg = crate::commands::format_client_error(&err);
                eprintln!("queue: send-now dispatchCommand failed: {msg}");
                let _ = this.update(cx, |app, cx| {
                    if app.connection_gen != generation {
                        return;
                    }
                    if msg.contains("is no longer queued") {
                        if let Some(thread) = app.thread_mut(&thread_id)
                            && thread.dismiss_queued_run(&run_id_owned)
                        {
                            app.sync_chat(cx);
                        }
                        return;
                    }
                    app.chat.update(cx, |chat, cx| {
                        chat.set_error(Some(format!("Send now failed: {msg}")), cx);
                    });
                });
            }
        })
        .detach();
    }

    /// Removes a queued message from the selected thread's queue (`queued-run.cancel`).
    pub(crate) fn cancel_queued_message(&mut self, run_id: &str, cx: &mut Context<'_, Self>) {
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let command = match crate::commands::cancel_queued_run(&thread_id, run_id) {
            Ok(cmd) => cmd,
            Err(err) => {
                eprintln!("queue: could not build queued-run.cancel: {err}");
                return;
            }
        };
        let generation = self.connection_gen;
        let run_id_owned = run_id.to_owned();
        cx.spawn(async move |this, cx| {
            if let Err(err) = connection.dispatch_command(command).await {
                let msg = crate::commands::format_client_error(&err);
                eprintln!("queue: queued-run.cancel failed: {msg}");
                let _ = this.update(cx, |app, cx| {
                    if app.connection_gen != generation {
                        return;
                    }
                    if msg.contains("is no longer queued") {
                        if let Some(thread) = app.thread_mut(&thread_id)
                            && thread.dismiss_queued_run(&run_id_owned)
                        {
                            app.sync_chat(cx);
                        }
                        return;
                    }
                    app.chat.update(cx, |chat, cx| {
                        chat.set_error(Some(format!("Could not remove queued message: {msg}")), cx);
                    });
                });
            }
        })
        .detach();
    }

    /// Moves a queued message before `before_run_id`, or to the end of the queue
    /// (`queued-run.reorder`). The server renumbers the queue and sends the messages in that order.
    pub(crate) fn reorder_queued_message(
        &mut self,
        run_id: &str,
        before_run_id: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) {
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let command = match crate::commands::reorder_queued_run(&thread_id, run_id, before_run_id) {
            Ok(cmd) => cmd,
            Err(err) => {
                eprintln!("queue: could not build queued-run.reorder: {err}");
                self.chat
                    .update(cx, |chat, cx| chat.queue_reorder_failed(cx));
                return;
            }
        };
        let generation = self.connection_gen;
        cx.spawn(async move |this, cx| {
            if let Err(err) = connection.dispatch_command(command).await {
                let msg = crate::commands::format_client_error(&err);
                eprintln!("queue: queued-run.reorder failed: {msg}");
                let _ = this.update(cx, |app, cx| {
                    if app.connection_gen != generation {
                        return;
                    }
                    app.chat.update(cx, |chat, cx| {
                        chat.queue_reorder_failed(cx);
                        chat.set_error(
                            Some(format!("Could not reorder queued message: {msg}")),
                            cx,
                        );
                    });
                });
            }
        })
        .detach();
    }

    /// Saves edits to a queued message (`queued-run.edit`).
    pub(crate) fn edit_queued_message(
        &mut self,
        run_id: &str,
        text: &str,
        attachments: Option<&[conn_contract::ChatAttachment]>,
        cx: &mut Context<'_, Self>,
    ) {
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let command = match crate::commands::edit_queued_run(&thread_id, run_id, text, attachments)
        {
            Ok(cmd) => cmd,
            Err(err) => {
                eprintln!("queue: could not build queued-run.edit: {err}");
                self.chat.update(cx, |chat, cx| {
                    chat.set_error(Some(format!("Could not update queued message: {err}")), cx);
                });
                return;
            }
        };
        let generation = self.connection_gen;
        cx.spawn(async move |this, cx| {
            if let Err(err) = connection.dispatch_command(command).await {
                let msg = crate::commands::format_client_error(&err);
                eprintln!("queue: queued-run.edit failed: {msg}");
                let _ = this.update(cx, |app, cx| {
                    if app.connection_gen != generation {
                        return;
                    }
                    app.chat.update(cx, |chat, cx| {
                        chat.set_error(Some(format!("Could not update queued message: {msg}")), cx);
                    });
                });
            }
        })
        .detach();
    }
}

impl ConnApp {
    /// Switches the selected thread's (or active draft's) runtime permission mode
    /// (`thread.runtime-mode.set`).
    pub(super) fn set_runtime_mode(&mut self, mode: &str, cx: &mut Context<'_, Self>) {
        if let Some(draft) = &mut self.draft {
            draft.runtime_mode = mode.to_owned();
            self.sync_chat(cx);
            cx.notify();
            return;
        }
        let (Some(connection), Some(thread_id)) = (
            self.connection.clone(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let Ok(cmd) = crate::commands::set_runtime_mode(&thread_id, mode) else {
            return;
        };
        cx.spawn(async move |_, _| {
            if let Err(e) = connection.dispatch_command(cmd).await {
                eprintln!("runtime mode: dispatchCommand failed: {e}");
            }
        })
        .detach();
    }

    /// Switches the selected thread's (or active draft's) interaction mode
    /// (`thread.interaction-mode.set`).
    pub(super) fn set_interaction_mode(&mut self, mode: &str, cx: &mut Context<'_, Self>) {
        if let Some(draft) = &mut self.draft {
            draft.interaction_mode = mode.to_owned();
            self.sync_chat(cx);
            cx.notify();
            return;
        }
        let (Some(connection), Some(thread_id)) = (
            self.connection.clone(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let Ok(cmd) = crate::commands::set_interaction_mode(&thread_id, mode) else {
            return;
        };
        cx.spawn(async move |_, _| {
            if let Err(e) = connection.dispatch_command(cmd).await {
                eprintln!("interaction mode: dispatchCommand failed: {e}");
            }
        })
        .detach();
    }

    /// Executes a built-in `/` slash command selected in the composer menu.
    pub(super) fn handle_slash_command(&mut self, command: &str, cx: &mut Context<'_, Self>) {
        match command {
            "plan" => {
                if let Some(draft) = &self.draft {
                    let next = if draft.interaction_mode == "plan" {
                        "default"
                    } else {
                        "plan"
                    };
                    self.set_interaction_mode(next, cx);
                    return;
                }
                let Some(thread_id) = self.layout.selected_thread_id.as_deref() else {
                    return;
                };
                let next_mode = self
                    .shell
                    .find_thread(thread_id)
                    .map(|t| conn_contract::to_json(&t.interaction_mode))
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .map(|current| if current == "plan" { "default" } else { "plan" })
                    .unwrap_or("plan");
                self.set_interaction_mode(next_mode, cx);
            }
            "settle" => {
                self.toggle_selected_thread_settled(cx);
            }
            _ => {
                // Other slash commands (`/clear`, `/compact`, `/review`, `/status`, `/usage`)
                // remain in the composer draft so the user can add arguments and press Enter.
            }
        }
    }

    pub(crate) fn set_persist_composer_context_strip(
        &mut self,
        enabled: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if self.persist_composer_context_strip == enabled {
            return;
        }
        self.persist_composer_context_strip = enabled;
        self.chat
            .update(cx, |chat, cx| chat.set_persist_context_strip(enabled, cx));
        cx.notify();
    }
}
