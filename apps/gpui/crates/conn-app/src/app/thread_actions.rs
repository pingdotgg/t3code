//! Thread actions: settling, pinning, deleting and renaming threads, and the thread menu's
//! commands.

use std::collections::HashSet;

use conn_state::ShellState;
use gpui_kit::{Context, Window};

use crate::header::details_card::thread_cwd;
use crate::sidebar::thread_menu::ThreadMenuAction;

use super::{ConnApp, ThreadUndoKind, settle_facts};

impl ConnApp {
    /// Moves `thread_id` into (`settled = true`) or out of (`settled = false`) the Settled shelf.
    pub(crate) fn settle_thread(
        &mut self,
        thread_id: String,
        settled: bool,
        cx: &mut Context<'_, Self>,
    ) {
        self.settle_thread_along(thread_id, settled, &HashSet::new(), cx);
    }

    /// [`Self::settle_thread`] for a thread settled together with others (`settleThreads`): the
    /// open thread moves on to one that is not being settled with it.
    pub(super) fn settle_thread_along(
        &mut self,
        thread_id: String,
        settled: bool,
        co_settling: &HashSet<String>,
        cx: &mut Context<'_, Self>,
    ) {
        self.settle_thread_reporting(thread_id, settled, co_settling, cx, |_, _, _| {});
    }

    /// [`Self::settle_thread_along`] that says whether the server took the command, for a drop
    /// that holds the settle on screen until it does.
    pub(super) fn settle_thread_reporting(
        &mut self,
        thread_id: String,
        settled: bool,
        co_settling: &HashSet<String>,
        cx: &mut Context<'_, Self>,
        done: impl FnOnce(&mut Self, bool, &mut Context<'_, Self>) + 'static,
    ) {
        let Some(connection) = self.connection_for_thread(&thread_id) else {
            done(self, false, cx);
            return;
        };
        let Ok(cmd) = crate::commands::settle_thread(&thread_id, settled) else {
            done(self, false, cx);
            return;
        };
        // The undo restores the thread as it is now (`planThreadUndo("settle", thread)`); a
        // settled thread that is un-settled by hand has nothing left to undo.
        let undo_plan = settled.then(|| {
            conn_state::plan_settle_undo(self.shell.find_thread(&thread_id).map(settle_facts))
        });
        if settled {
            // Settling supersedes an older unpin undo, which the server would read as a promotion
            // that un-settles.
            self.forget_thread_undo(&thread_id, &[ThreadUndoKind::Pin]);
        } else {
            self.forget_thread_undo(&thread_id, &[ThreadUndoKind::Settle]);
        }
        // `planForwardNavigation`: settling the open thread moves on, planned before the shell
        // changes under it.
        let forward = (settled
            && self.layout.selected_thread_id.as_deref() == Some(thread_id.as_str())
            && self.draft.is_none())
        .then(|| self.plan_forward_navigation(&thread_id, co_settling));
        cx.spawn(
            async move |this, cx| match connection.dispatch_command(cmd).await {
                Ok(_) => {
                    let _ = this.update(cx, |app, cx| {
                        if let Some(forward) = forward
                            && app.layout.selected_thread_id.as_deref() == Some(thread_id.as_str())
                        {
                            app.go_forward(forward, cx);
                        }
                        // Only a settle the server took shows the notice (`showThreadUndoNotice`).
                        if let Some(plan) = undo_plan {
                            app.offer_thread_undo(thread_id, ThreadUndoKind::Settle, plan, cx);
                        }
                        done(app, true, cx);
                    });
                }
                Err(e) => {
                    eprintln!("settle: dispatchCommand failed: {e}");
                    let _ = this.update(cx, |app, cx| done(app, false, cx));
                }
            },
        )
        .detach();
    }

    /// Dispatches one orchestration command, logging failures under `what`.
    pub(super) fn dispatch_thread_command(
        &self,
        what: &'static str,
        cmd: Result<conn_contract::OrchestrationV2Command, serde_json::Error>,
        cx: &mut Context<'_, Self>,
    ) {
        self.dispatch_thread_command_then(what, cmd, cx, |_, _| {});
    }

    /// Like [`Self::dispatch_thread_command`], and runs `done` once the server took the command.
    pub(super) fn dispatch_thread_command_then(
        &self,
        what: &'static str,
        cmd: Result<conn_contract::OrchestrationV2Command, serde_json::Error>,
        cx: &mut Context<'_, Self>,
        done: impl FnOnce(&mut Self, &mut Context<'_, Self>) + 'static,
    ) {
        let cmd = match cmd {
            Ok(cmd) => cmd,
            Err(e) => {
                eprintln!("{what}: could not build command: {e}");
                return;
            }
        };
        let Some(connection) = self.connection_for_command(&cmd) else {
            return;
        };
        cx.spawn(
            async move |this, cx| match connection.dispatch_command(cmd).await {
                Ok(_) => {
                    let _ = this.update(cx, done);
                }
                Err(e) => eprintln!("{what}: dispatchCommand failed: {e}"),
            },
        )
        .detach();
    }

    /// `thread.pin` / `thread.unpin`.
    pub(crate) fn pin_thread(
        &mut self,
        thread_id: String,
        pinned: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if pinned {
            // Pinning un-settles, so an older unpin or settle undo would fight this pin
            // (`sendPin` invalidates them).
            self.forget_thread_undo(&thread_id, &[ThreadUndoKind::Pin, ThreadUndoKind::Settle]);
            self.dispatch_thread_command("pin", crate::commands::pin_thread(&thread_id, true), cx);
            return;
        }
        // The undo pins the thread again in the place it had (`planThreadUndo("unpin", thread)`),
        // and the notice shows once the server took the unpin (`unpinThread`).
        let plan =
            conn_state::plan_unpin_undo(self.shell.find_thread(&thread_id).map(settle_facts));
        let undo_id = thread_id.clone();
        self.dispatch_thread_command_then(
            "unpin",
            crate::commands::pin_thread(&thread_id, false),
            cx,
            move |app, cx| app.offer_thread_undo(undo_id, ThreadUndoKind::Pin, plan, cx),
        );
    }

    /// Runs one Thread Actions menu item (`handleThreadContextMenu` switch).
    pub(crate) fn run_thread_menu_action(
        &mut self,
        thread_id: String,
        action: ThreadMenuAction,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let bulk = self.thread_menu.as_ref().is_some_and(|menu| menu.bulk);
        self.thread_menu = None;
        cx.notify();
        if bulk {
            self.run_bulk_action(action, window, cx);
            return;
        }
        let Some(thread) = self.shell.find_thread(&thread_id).cloned() else {
            return;
        };
        match action {
            ThreadMenuAction::Pin => self.pin_thread(thread_id, true, cx),
            ThreadMenuAction::Unpin => self.pin_thread(thread_id, false, cx),
            ThreadMenuAction::Settle => self.settle_thread(thread_id, true, cx),
            ThreadMenuAction::Unsettle => self.settle_thread(thread_id, false, cx),
            ThreadMenuAction::Rename => {
                self.start_thread_rename(thread_id, thread.title, window, cx);
            }
            ThreadMenuAction::RegenerateTitle => {
                if thread
                    .title_regeneration
                    .as_ref()
                    .is_some_and(Option::is_some)
                {
                    return;
                }
                self.dispatch_thread_command(
                    "regenerate title",
                    crate::commands::regenerate_thread_title(&thread_id),
                    cx,
                );
            }
            ThreadMenuAction::MarkUnread => self.dispatch_thread_command(
                "mark unread",
                crate::commands::mark_thread_unread(&thread_id),
                cx,
            ),
            ThreadMenuAction::FilterByProject => {
                let key = conn_state::sidebar_project_key(&thread);
                let next = (self.active_workspace.as_deref() != Some(key.as_ref()))
                    .then(|| key.into_owned());
                self.select_workspace(next, cx);
            }
            ThreadMenuAction::Copy => {}
            ThreadMenuAction::CopyPath => {
                if let Some(path) = thread_cwd(&self.shell, &thread) {
                    self.copy_to_clipboard(path, cx);
                }
            }
            ThreadMenuAction::CopyBranch => {
                if let Some(branch) = thread.branch.filter(|b| !b.is_empty()) {
                    self.copy_to_clipboard(branch, cx);
                }
            }
            ThreadMenuAction::CopyThread => self.copy_to_clipboard(thread.title, cx),
            ThreadMenuAction::CopyThreadId => self.copy_to_clipboard(thread.id, cx),
            ThreadMenuAction::CopyThreadLink => {
                let link = self.thread_link_for(&thread.id);
                self.copy_to_clipboard(link, cx);
            }
            ThreadMenuAction::ProjectSettings => {
                if self.settings_modal.is_none() {
                    self.open_settings(window, cx);
                }
            }
            ThreadMenuAction::Delete => {
                self.confirm_delete_thread(thread_id, thread.title, window, cx)
            }
            // Only a draft row's menu offers it; `run_draft_menu_action` handles that.
            ThreadMenuAction::DiscardDraft => {}
        }
    }

    /// `Delete thread "<title>"?` destructive confirmation, then `thread.delete`.
    pub(super) fn confirm_delete_thread(
        &mut self,
        thread_id: String,
        title: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let answer = window.prompt(
            gpui_kit::PromptLevel::Critical,
            &format!("Delete thread \"{title}\"?"),
            Some("This permanently clears conversation history for this thread."),
            &["Delete", "Cancel"],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await != Ok(0) {
                return;
            }
            let _ = this.update(cx, |app, cx| {
                app.delete_thread_now(&thread_id, &HashSet::new(), cx);
            });
        })
        .detach();
    }

    /// `Delete N threads?` for the threads picked for a bulk action, then `thread.delete` for
    /// each (`handleMultiSelectContextMenu` `delete`).
    pub(super) fn confirm_delete_threads(
        &mut self,
        thread_ids: Vec<String>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let count = thread_ids.len();
        let answer = window.prompt(
            gpui_kit::PromptLevel::Critical,
            &format!(
                "Delete {count} {}?",
                if count == 1 { "thread" } else { "threads" }
            ),
            Some("This permanently clears conversation history for these threads."),
            &["Delete", "Cancel"],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await != Ok(0) {
                return;
            }
            let _ = this.update(cx, |app, cx| {
                let deleting: HashSet<String> = thread_ids.iter().cloned().collect();
                for thread_id in &thread_ids {
                    app.delete_thread_now(thread_id, &deleting, cx);
                }
                app.thread_selection.remove(&thread_ids);
                cx.notify();
            });
        })
        .detach();
    }

    /// Sends `thread.delete`. The open thread moves on to one that is not deleted with it, the
    /// undos that restore its place end, and its unsent input goes with it.
    pub(super) fn delete_thread_now(
        &mut self,
        thread_id: &str,
        deleting: &HashSet<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.layout.selected_thread_id.as_deref() == Some(thread_id) {
            let forward = self.plan_forward_navigation(thread_id, deleting);
            self.go_forward(forward, cx);
        }
        // Deleting ends every undo that restores the thread's place (`expireThreadUndos`).
        self.forget_thread_undo(thread_id, &[ThreadUndoKind::Settle, ThreadUndoKind::Pin]);
        // The thread's unsent input goes with it (`clearComposerDraftForThread`).
        let deleted = thread_id.to_owned();
        // Before the thread leaves the shell, which tells its environment.
        let owner = self.panel_owner_of_thread(thread_id);
        let terminal_env = self
            .linked_environment_of_thread(thread_id)
            .map(str::to_owned);
        self.dispatch_thread_command_then(
            "delete thread",
            crate::commands::delete_thread(thread_id),
            cx,
            move |app, cx| {
                app.forget_thread_draft(&deleted, cx);
                app.release_thread_panel(&owner, cx);
                app.forget_thread_terminal(terminal_env.as_deref(), &deleted, cx);
            },
        );
    }

    /// Starts inline renaming for `thread_id` in the sidebar (double-click, `Rename thread`).
    pub(crate) fn start_thread_rename(
        &mut self,
        thread_id: String,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.begin_rename(thread_id, current_title, false, window, cx);
    }

    /// Starts inline renaming of the chat header title (double-click on the title).
    pub(crate) fn start_header_rename(
        &mut self,
        thread_id: String,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        // A double-click cancels the pending single-click menu open.
        self.header_menu_generation = self.header_menu_generation.wrapping_add(1);
        self.thread_menu = None;
        self.begin_rename(thread_id, current_title, true, window, cx);
    }

    pub(super) fn begin_rename(
        &mut self,
        thread_id: String,
        current_title: String,
        in_header: bool,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_hover.dismiss();
        self.renaming_thread_id = Some(thread_id);
        self.rename_in_header = in_header;
        self.rename_input.update(cx, |input, cx| {
            input.set_value(current_title, window, cx);
            input.focus(window, cx);
        });
        // Select the whole title on focus, as Conn's rename inputs do.
        window.defer(cx, |window, cx| {
            window.dispatch_action(Box::new(gpui_kit::component::input::SelectAll), cx);
        });
        cx.notify();
    }

    /// Commits the active inline thread rename via `thread.metadata.update`.
    pub(crate) fn commit_thread_rename(&mut self, cx: &mut Context<'_, Self>) {
        let Some(thread_id) = self.renaming_thread_id.take() else {
            return;
        };
        self.rename_in_header = false;
        let next_title = self.rename_input.read(cx).value().trim().to_owned();
        let unchanged = self
            .shell
            .find_thread(&thread_id)
            .is_some_and(|t| t.title == next_title);
        if next_title.is_empty() || unchanged {
            cx.notify();
            return;
        }
        let Some(connection) = self.connection_for_thread(&thread_id) else {
            cx.notify();
            return;
        };
        let Ok(cmd) = crate::commands::rename_thread(&thread_id, &next_title) else {
            cx.notify();
            return;
        };
        cx.spawn(async move |_, _| {
            if let Err(e) = connection.dispatch_command(cmd).await {
                eprintln!("rename thread: dispatchCommand failed: {e}");
            }
        })
        .detach();
        cx.notify();
    }

    /// Cancels inline thread renaming without saving.
    pub(crate) fn cancel_thread_rename(&mut self, cx: &mut Context<'_, Self>) {
        self.rename_in_header = false;
        if self.renaming_thread_id.take().is_some() {
            cx.notify();
        }
    }
}

impl ConnApp {
    /// Toggles the selected thread's settled state (`thread.settle` / `thread.unsettle`).
    pub(super) fn toggle_selected_thread_settled(&mut self, cx: &mut Context<'_, Self>) {
        let Some(thread_id) = self.layout.selected_thread_id.clone() else {
            return;
        };
        let is_settled = self
            .shell
            .find_thread(&thread_id)
            .is_some_and(ShellState::is_settled);
        self.settle_thread(thread_id, !is_settled, cx);
    }
}
