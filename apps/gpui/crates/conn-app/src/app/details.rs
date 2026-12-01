//! The thread details card: its menus, editors, git setup and scheduled tasks.

use conn_state::RightPanelTab;
use gpui_kit::{Context, Window};

use crate::header::details_card::{DetailsCopyTarget, EditorTarget, thread_cwd};

use super::ConnApp;

impl ConnApp {
    pub(crate) fn open_task_in_panel(&mut self, task_id: i64, cx: &mut Context<'_, Self>) {
        self.right_panel
            .update(cx, |panel, cx| panel.open_task(task_id, cx));
        self.select_right_panel_tab(RightPanelTab::Tasks, cx);
    }

    /// Toggles the top-right Thread Details card and loads its data when it opens.
    pub(crate) fn toggle_thread_details(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_details.open = !self.thread_details.open;
        self.thread_details.open_in_menu_open = false;
        self.thread_details.scripts_menu_open = false;
        self.thread_details.copy_menu = None;
        if self.thread_details.open {
            window.focus(&self.focus_handle, cx);
            self.refresh_thread_details(cx);
        }
        cx.notify();
    }

    /// Loads VCS status (`vcs.refreshStatus`) and scheduled tasks for the open thread.
    pub(super) fn refresh_thread_details(&mut self, cx: &mut Context<'_, Self>) {
        let Some(thread) = self.selected_thread_record() else {
            return;
        };
        let thread_id = thread.id().to_owned();
        let cwd = thread_cwd(&self.shell, thread);
        if self.thread_details.loaded_for.as_deref() != Some(thread_id.as_str()) {
            self.thread_details.vcs = None;
            self.thread_details.prs_expanded = false;
            self.thread_details.previous_agents_expanded = false;
        }
        self.thread_details.loaded_for = Some(thread_id.clone());
        let Some(connection) = self.context_connection() else {
            return;
        };
        if let Some(cwd) = cwd {
            self.thread_details.vcs_loading = true;
            cx.spawn(async move |this, cx| {
                let payload = conn_contract::VcsRefreshStatusPayload {
                    cwd,
                    local_only: Some(true),
                };
                let result = connection
                    .call::<_, conn_contract::VcsStatusResult>("vcs.refreshStatus", &payload)
                    .await;
                let _ = this.update(cx, |app, cx| {
                    if app.thread_details.loaded_for.as_deref() != Some(thread_id.as_str()) {
                        return;
                    }
                    app.thread_details.vcs_loading = false;
                    match result {
                        Ok(status) => app.thread_details.vcs = Some(status),
                        Err(e) => eprintln!("thread details: vcs.refreshStatus failed: {e}"),
                    }
                    cx.notify();
                });
            })
            .detach();
        }
        // The scheduled tasks arrive on the live `scheduledTasks.subscribe` stream that
        // `sync_details_schedules` keeps open on the thread's own connection.
    }

    pub(crate) fn open_details_copy_menu(
        &mut self,
        target: DetailsCopyTarget,
        position: gpui_kit::Point<gpui_kit::Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_details.copy_menu = Some((target, position));
        cx.notify();
    }

    pub(crate) fn close_details_copy_menu(&mut self, cx: &mut Context<'_, Self>) {
        if self.thread_details.copy_menu.take().is_some() {
            cx.notify();
        }
    }

    pub(crate) fn toggle_details_open_in_menu(&mut self, cx: &mut Context<'_, Self>) {
        self.thread_details.open_in_menu_open = !self.thread_details.open_in_menu_open;
        self.thread_details.scripts_menu_open = false;
        cx.notify();
    }

    pub(crate) fn toggle_details_scripts_menu(&mut self, cx: &mut Context<'_, Self>) {
        self.thread_details.scripts_menu_open = !self.thread_details.scripts_menu_open;
        self.thread_details.open_in_menu_open = false;
        cx.notify();
    }

    pub(crate) fn toggle_details_prs(&mut self, cx: &mut Context<'_, Self>) {
        self.thread_details.prs_expanded = !self.thread_details.prs_expanded;
        cx.notify();
    }

    pub(crate) fn toggle_details_previous_agents(&mut self, cx: &mut Context<'_, Self>) {
        self.thread_details.previous_agents_expanded =
            !self.thread_details.previous_agents_expanded;
        cx.notify();
    }

    /// Picks the `Open in` editor (Conn persists the preferred editor).
    pub(crate) fn set_preferred_editor(
        &mut self,
        editor: EditorTarget,
        cx: &mut Context<'_, Self>,
    ) {
        self.thread_details.preferred_editor = Some(editor);
        self.thread_details.open_in_menu_open = false;
        self.chat
            .update(cx, |chat, _| chat.set_preferred_editor(Some(editor)));
        cx.notify();
    }

    /// Opens the thread's workspace in `editor` (`open -a <App> <path>`, or Finder).
    pub(crate) fn open_thread_in_editor(
        &mut self,
        editor: EditorTarget,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(path) = self
            .selected_thread_record()
            .and_then(|t| thread_cwd(&self.shell, t))
        else {
            return;
        };
        let mut command = std::process::Command::new("open");
        if let Some(app) = editor.app_name() {
            command.arg("-a").arg(app);
        }
        if let Err(e) = command.arg(&path).spawn() {
            eprintln!("open in {}: {e}", editor.label());
        }
        cx.notify();
    }

    /// `vcs.init` for a non-git workspace (`Initialize Git`).
    pub(crate) fn init_git_for_thread(&mut self, cx: &mut Context<'_, Self>) {
        let Some(cwd) = self
            .selected_thread_record()
            .and_then(|t| thread_cwd(&self.shell, t))
        else {
            return;
        };
        let Some(connection) = self.context_connection() else {
            return;
        };
        self.thread_details.git_init_pending = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let payload = conn_contract::VcsInitInput { cwd, kind: None };
            let result = connection
                .call::<_, serde_json::Value>("vcs.init", &payload)
                .await;
            let _ = this.update(cx, |app, cx| {
                app.thread_details.git_init_pending = false;
                if let Err(e) = result {
                    eprintln!("thread details: vcs.init failed: {e}");
                }
                app.refresh_thread_details(cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// `scheduledTasks.runNow` from the Automations section.
    pub(crate) fn run_scheduled_task_now(&mut self, task_id: String, cx: &mut Context<'_, Self>) {
        self.scheduled_task_call(
            task_id.clone(),
            "scheduledTasks.runNow",
            serde_json::json!({ "id": task_id }),
            cx,
        );
    }

    /// `scheduledTasks.setEnabled` from the Automations section switch.
    pub(crate) fn set_scheduled_task_enabled(
        &mut self,
        task_id: String,
        enabled: bool,
        cx: &mut Context<'_, Self>,
    ) {
        self.scheduled_task_call(
            task_id.clone(),
            "scheduledTasks.setEnabled",
            serde_json::json!({ "id": task_id, "enabled": enabled }),
            cx,
        );
    }

    pub(super) fn scheduled_task_call(
        &mut self,
        task_id: String,
        method: &'static str,
        payload: serde_json::Value,
        cx: &mut Context<'_, Self>,
    ) {
        // The tasks live on the thread's environment: act there, never on the primary server.
        let Some(connection) = self.details_schedule_connection() else {
            return;
        };
        if self.thread_details.busy_task_id.is_some() {
            return;
        }
        self.thread_details.busy_task_id = Some(task_id);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = connection
                .call::<_, conn_state::ScheduledTaskRunNowResult>(method, &payload)
                .await;
            let _ = this.update(cx, |app, cx| {
                app.thread_details.busy_task_id = None;
                match result {
                    Ok(updated) => {
                        if let Some(slot) = app
                            .thread_details
                            .tasks
                            .iter_mut()
                            .find(|t| t.id == updated.task.id)
                        {
                            *slot = updated.task;
                        }
                        app.thread_details.tasks_error = None;
                    }
                    Err(e) => {
                        app.thread_details.tasks_error =
                            Some(format!("Could not update task: {e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }
}

impl ConnApp {
    pub(super) fn scheduled_task_projects(
        &self,
    ) -> Vec<crate::settings::ScheduledTaskProjectOption> {
        self.shell
            .projects
            .iter()
            .filter(|p| p.archived_at.is_none())
            .map(|p| crate::settings::ScheduledTaskProjectOption {
                id: p.id.clone(),
                name: p.title.clone(),
            })
            .collect()
    }

    pub(super) fn default_scheduled_task_model(&self) -> (Option<String>, String) {
        if let Some(thread_id) = &self.layout.selected_thread_id
            && let Some(thread) = self.shell.threads.iter().find(|t| &t.id == thread_id)
        {
            let instance = conn_state::extract_model_instance(&thread.model_selection);
            let slug = conn_state::extract_model_slug(&thread.model_selection);
            if !slug.is_empty() {
                return (instance, slug);
            }
        }
        (
            Some("claudeAgent".to_owned()),
            "claude-sonnet-4-6".to_owned(),
        )
    }
}
