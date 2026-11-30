//! A task agent's conversation, shown read-only as a page of the Tasks panel (Nick, 2026-11-30):
//! the agent of an Orbit task runs in the task's copy, a machine the user did not link, so its
//! thread never takes over the main chat or lists in the sidebar. While the page is open the
//! app holds that thread open and its machine connected (a reason in [`ConnApp::linked_demand`])
//! and feeds the page's own chat.

use gpui_kit::{AppContext as _, Context, Entity, Window};

use super::ConnApp;
use super::thread_links::LinkEnvironment;
use crate::chat::ChatView;

/// The agent conversation the Tasks panel shows.
pub(super) struct TaskAgentView {
    /// The Orbit target it runs on, or the primary environment's id.
    pub(super) environment: String,
    pub(super) thread: String,
    /// The page's read-only chat.
    chat: Entity<ChatView>,
}

impl ConnApp {
    /// Shows `thread_id` on `environment_id` (as a task's agent row names it) in the Tasks
    /// panel's agent page, connecting that machine through Orbit when needed.
    pub(crate) fn open_task_agent(
        &mut self,
        environment_id: &str,
        thread_id: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let primary = self.primary_environment_id();
        let environment = match self.link_environment(environment_id) {
            LinkEnvironment::Target(target) => target,
            LinkEnvironment::Primary => primary.clone(),
            LinkEnvironment::Unknown => environment_id.to_owned(),
        };
        let chat = match self.task_agent.take() {
            Some(view) => view.chat,
            None => {
                let tokens = self.tokens.clone();
                cx.new(|cx| {
                    let mut chat = ChatView::new(tokens, None, window, cx);
                    chat.set_read_only(true, cx);
                    chat
                })
            }
        };
        // A new agent starts from an empty page, not the last one's rows.
        chat.update(cx, |chat, cx| {
            chat.set_thread(None, None, |_| crate::chat::SenderView::default(), cx);
        });
        self.task_agent = Some(TaskAgentView {
            environment: environment.clone(),
            thread: thread_id.to_owned(),
            chat: chat.clone(),
        });
        self.right_panel
            .update(cx, |panel, cx| panel.set_task_agent_chat(Some(chat), cx));
        if environment != primary && self.linked_connection(&environment).is_none() {
            self.link_child_environment(&environment, cx);
        } else {
            self.sync_linked_environments(cx);
        }
        self.sync_open_threads(cx);
        self.sync_task_agent_chat(cx);
    }

    /// Closes the Tasks panel's agent page: its thread and, when nothing else needs it, its
    /// machine are let go.
    pub(crate) fn close_task_agent(&mut self, cx: &mut Context<'_, Self>) {
        if self.task_agent.take().is_none() {
            return;
        }
        self.right_panel
            .update(cx, |panel, cx| panel.set_task_agent_chat(None, cx));
        self.sync_linked_environments(cx);
        self.sync_open_threads(cx);
    }

    /// The thread the agent page shows, when it is `thread_id` on a machine other than the
    /// primary one (for [`Self::linked_environment_of_thread`]).
    pub(super) fn task_agent_environment(&self, thread_id: &str) -> Option<&str> {
        self.task_agent
            .as_ref()
            .filter(|view| view.thread == thread_id)
            .map(|view| view.environment.as_str())
    }

    /// The agent page's thread id, for the threads the app keeps open.
    pub(super) fn task_agent_thread(&self) -> Option<&str> {
        self.task_agent.as_ref().map(|view| view.thread.as_str())
    }

    /// Draws the agent page's thread as the app holds it now. Cheap when nothing changed.
    pub(super) fn sync_task_agent_chat(&mut self, cx: &mut Context<'_, Self>) {
        let Some((chat, thread_id)) = self
            .task_agent
            .as_ref()
            .map(|view| (view.chat.clone(), view.thread.clone()))
        else {
            return;
        };
        let connection = self.connection_for_thread(&thread_id);
        chat.update(cx, |chat, cx| {
            chat.set_connection(connection, cx);
            // The page heads it with the task's title and the agent's role, not the thread's.
            chat.set_thread(
                self.thread(&thread_id),
                None,
                |sender| self.agent_sender_view(sender, None),
                cx,
            );
        });
    }

    /// Test helper: the agent page's machine and thread.
    #[cfg(test)]
    pub(crate) fn task_agent_for_test(&self) -> Option<(String, String)> {
        self.task_agent
            .as_ref()
            .map(|view| (view.environment.clone(), view.thread.clone()))
    }
}
