//! The composer's branch picker: listing, selecting and creating branches for a thread.

use gpui_kit::Context;

use super::ConnApp;

impl ConnApp {
    /// Workspace facts for the composer's context strip.
    pub(super) fn branch_context(
        &self,
        shell_thread: Option<&conn_state::ThreadShell>,
        branch: &Option<String>,
    ) -> crate::chat::BranchContext {
        let project_id = shell_thread
            .map(|t| t.project_id.as_str())
            .or_else(|| self.draft.as_ref().map(|d| d.project_id.as_str()));
        let project_cwd = project_id
            .and_then(|id| self.shell.project(id))
            .map(|p| p.workspace_root.clone());
        let worktree_path = match (shell_thread, &self.draft) {
            (Some(t), _) => t.worktree_path.clone(),
            (None, Some(d)) => d.worktree_path.clone(),
            (None, None) => None,
        };
        let previous_worktree = self.draft.as_ref().and_then(|d| {
            crate::chat::previous_worktree(
                self.shell.threads_for_project(&d.project_id).map(|t| {
                    crate::chat::ThreadWorkspace {
                        branch: t.branch.as_deref(),
                        worktree_path: t.worktree_path.as_deref(),
                        updated_at: &t.updated_at,
                        archived: t.archived_at.is_some(),
                    }
                }),
                d.worktree_path.as_deref(),
            )
        });
        crate::chat::BranchContext {
            project_cwd,
            worktree_path,
            branch: branch.clone(),
            start_from_origin: self.draft.as_ref().is_some_and(|d| d.start_from_origin),
            previous_worktree,
            worktree_change_blocked: shell_thread.is_some()
                && self
                    .layout
                    .selected_thread_id
                    .as_deref()
                    .and_then(|id| self.thread(id))
                    .is_some_and(|t| t.working),
        }
    }

    /// Carries out a branch or workspace change from the composer context strip.
    pub(super) fn handle_branch_action(
        &mut self,
        action: crate::chat::BranchAction,
        cx: &mut Context<'_, Self>,
    ) {
        use crate::chat::BranchAction;
        match action {
            BranchAction::WorkspaceMode(use_worktree) => {
                if let Some(draft) = &mut self.draft {
                    draft.worktree_path = None;
                }
                self.set_draft_workspace_strategy(use_worktree, cx);
            }
            BranchAction::StartFromOrigin(on) => {
                if let Some(draft) = &mut self.draft {
                    draft.start_from_origin = on;
                    self.sync_chat(cx);
                }
            }
            BranchAction::UsePreviousWorktree(seed) => {
                if let Some(draft) = &mut self.draft
                    && !draft.launching
                {
                    draft.use_worktree = false;
                    draft.worktree_path = Some(seed.worktree_path);
                    draft.branch = seed.branch;
                    self.sync_chat(cx);
                }
            }
            BranchAction::SelectRef(entry) => self.select_branch_ref(entry, cx),
            BranchAction::CreateRef(name) => self.create_branch_ref(name, cx),
        }
    }

    /// The thread's branch cwd and project root (`branchCwd`, `activeProjectCwd`).
    pub(super) fn branch_cwds(&self) -> Option<(String, Option<String>, bool)> {
        let selected = self.layout.selected_thread_id.as_deref();
        if let Some(draft) = &self.draft {
            let root = self
                .shell
                .project(&draft.project_id)?
                .workspace_root
                .clone();
            return Some((root, draft.worktree_path.clone(), false));
        }
        let thread = selected.and_then(|id| self.shell.find_thread(id))?;
        let root = self
            .shell
            .project_for_thread(&thread.id, &thread.project_id)?
            .workspace_root
            .clone();
        let working = self.thread(&thread.id).is_some_and(|t| t.working);
        Some((root, thread.worktree_path.clone(), working))
    }

    pub(super) fn select_branch_ref(
        &mut self,
        entry: crate::chat::RefEntry,
        cx: &mut Context<'_, Self>,
    ) {
        let Some((project_cwd, worktree_path, working)) = self.branch_cwds() else {
            return;
        };
        if let Some(draft) = &mut self.draft
            && draft.use_worktree
            && draft.worktree_path.is_none()
        {
            draft.branch = Some(entry.name);
            self.sync_chat(cx);
            return;
        }
        let target =
            crate::chat::branch_selection_target(&project_cwd, worktree_path.as_deref(), &entry);
        if working && target.next_worktree_path != worktree_path {
            self.chat.update(cx, |chat, cx| {
                chat.set_error(
                    Some("Stop the current turn to switch worktrees.".to_owned()),
                    cx,
                );
            });
            return;
        }
        if target.reuse_existing_worktree && !target.stays_in_active_checkout {
            self.apply_thread_branch(Some(entry.name), target.next_worktree_path, cx);
            return;
        }
        let Some(connection) = self.context_connection() else {
            return;
        };
        let fallback = if entry.is_remote {
            crate::chat::local_branch_name_from_remote_ref(&entry.name).to_owned()
        } else {
            entry.name.clone()
        };
        let payload = conn_contract::VcsSwitchRefInput {
            cwd: target.checkout_cwd,
            ref_name: entry.name,
        };
        let next_worktree = target.next_worktree_path;
        cx.spawn(async move |this, cx| {
            let res = connection
                .call::<conn_contract::rpc::vcs::switch_ref::Payload, conn_contract::rpc::vcs::switch_ref::Success>(
                    "vcs.switchRef",
                    &payload,
                )
                .await;
            let _ = this.update(cx, |app, cx| match res {
                Ok(result) => {
                    let branch = result.ref_name.unwrap_or(fallback);
                    app.apply_thread_branch(Some(branch), next_worktree, cx);
                }
                Err(err) => app.chat.update(cx, |chat, cx| {
                    chat.set_error(Some(format!("Failed to switch ref. {err}")), cx);
                }),
            });
        })
        .detach();
    }

    pub(super) fn create_branch_ref(&mut self, name: String, cx: &mut Context<'_, Self>) {
        let (Some(connection), Some((project_cwd, worktree_path, _))) =
            (self.context_connection(), self.branch_cwds())
        else {
            return;
        };
        let payload = conn_contract::VcsCreateRefInput {
            cwd: worktree_path.clone().unwrap_or(project_cwd),
            ref_name: name,
            switch_ref: Some(true),
        };
        cx.spawn(async move |this, cx| {
            let res = connection
                .call::<conn_contract::rpc::vcs::create_ref::Payload, conn_contract::rpc::vcs::create_ref::Success>(
                    "vcs.createRef",
                    &payload,
                )
                .await;
            let _ = this.update(cx, |app, cx| match res {
                Ok(result) => app.apply_thread_branch(Some(result.ref_name), worktree_path, cx),
                Err(err) => app.chat.update(cx, |chat, cx| {
                    chat.set_error(Some(format!("Failed to create and switch ref. {err}")), cx);
                }),
            });
        })
        .detach();
    }

    /// Records the branch and worktree on the draft, or on the thread (`thread.metadata.update`).
    pub(super) fn apply_thread_branch(
        &mut self,
        branch: Option<String>,
        worktree_path: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(draft) = &mut self.draft {
            if worktree_path.is_some() {
                draft.use_worktree = false;
            }
            draft.branch = branch;
            draft.worktree_path = worktree_path;
            self.sync_chat(cx);
            return;
        }
        let (Some(connection), Some(thread_id)) = (
            self.context_connection(),
            self.layout.selected_thread_id.clone(),
        ) else {
            return;
        };
        let command =
            conn_contract::from_json::<conn_contract::OrchestrationV2Command>(serde_json::json!({
                "type": "thread.metadata.update",
                "commandId": format!("cmd-{}", crate::commands::new_thread_id()),
                "threadId": thread_id,
                "branch": branch,
                "worktreePath": worktree_path,
            }));
        let Ok(command) = command else {
            return;
        };
        cx.spawn(async move |_, _| {
            if let Err(e) = connection.dispatch_command(command).await {
                eprintln!("branch: thread.metadata.update failed: {e}");
            }
        })
        .detach();
    }
}
