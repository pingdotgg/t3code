//! Native iced UI for T3 Code. No webview: the whole interface is rendered
//! with wgpu-backed widgets, which is where the RAM savings come from.

use std::sync::Arc;

use iced::widget::{button, column, container, row, scrollable, text, text_input};
use iced::{Element, Length, Subscription, Task, Theme};
use serde_json::Value;

use crate::api::{self, Client};

#[derive(Clone)]
pub enum Message {
    UrlChanged(String),
    TokenChanged(String),
    ConnectPressed,
    Connected(Result<Arc<Client>, String>),
    CwdChanged(String),
    LoadProjectsPressed,
    ProjectsLoaded(Result<Vec<ProjectEntry>, String>),
    ProjectSelected(String),
    SearchChanged(String),
    SearchPressed,
    ThreadsLoaded(Result<Vec<ThreadMatch>, String>),
    NewThreadPressed,
    ThreadLaunched(Result<String, String>),
    ThreadSelected(String),
    ThreadEvent(Value),
    ThreadStreamEnded,
    ComposerChanged(String),
    SendPressed,
    MessageSent(Result<u64, String>),
}

impl std::fmt::Debug for Message {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Message::UrlChanged(_) => write!(f, "UrlChanged(..)"),
            Message::TokenChanged(_) => write!(f, "TokenChanged(..)"),
            Message::ConnectPressed => write!(f, "ConnectPressed"),
            Message::Connected(_) => write!(f, "Connected(..)"),
            Message::CwdChanged(_) => write!(f, "CwdChanged(..)"),
            Message::LoadProjectsPressed => write!(f, "LoadProjectsPressed"),
            Message::ProjectsLoaded(_) => write!(f, "ProjectsLoaded(..)"),
            Message::ProjectSelected(_) => write!(f, "ProjectSelected(..)"),
            Message::SearchChanged(_) => write!(f, "SearchChanged(..)"),
            Message::SearchPressed => write!(f, "SearchPressed"),
            Message::ThreadsLoaded(_) => write!(f, "ThreadsLoaded(..)"),
            Message::NewThreadPressed => write!(f, "NewThreadPressed"),
            Message::ThreadLaunched(_) => write!(f, "ThreadLaunched(..)"),
            Message::ThreadSelected(_) => write!(f, "ThreadSelected(..)"),
            Message::ThreadEvent(_) => write!(f, "ThreadEvent(..)"),
            Message::ThreadStreamEnded => write!(f, "ThreadStreamEnded"),
            Message::ComposerChanged(_) => write!(f, "ComposerChanged(..)"),
            Message::SendPressed => write!(f, "SendPressed"),
            Message::MessageSent(_) => write!(f, "MessageSent(..)"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProjectEntry {
    pub id: String,
    pub title: String,
    pub workspace_root: String,
}

#[derive(Debug, Clone)]
pub struct ThreadMatch {
    pub thread_id: String,
    pub snippet: String,
}

#[derive(Debug, Clone)]
struct ChatMsg {
    role: &'static str,
    message_id: String,
    text: String,
}

pub struct App {
    client: Option<Arc<Client>>,
    url: String,
    token: String,
    status: String,
    cwd: String,
    projects: Vec<ProjectEntry>,
    selected_project: Option<String>,
    search_query: String,
    threads: Vec<ThreadMatch>,
    open_thread: Option<String>,
    messages: Vec<ChatMsg>,
    composer: String,
}

impl App {
    pub fn new() -> (Self, Task<Message>) {
        (
            Self {
                client: None,
                url: "http://127.0.0.1:8791".to_string(),
                token: String::new(),
                status: "Not connected. Start a server with `t3 serve`, paste its token.".to_string(),
                cwd: std::env::current_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                projects: Vec::new(),
                selected_project: None,
                search_query: String::new(),
                threads: Vec::new(),
                open_thread: None,
                messages: Vec::new(),
                composer: String::new(),
            },
            Task::none(),
        )
    }

    pub fn title(&self) -> String {
        "T3 Code (native)".to_string()
    }

    pub fn theme(&self) -> Theme {
        Theme::Dark
    }

    pub fn update(&mut self, message: Message) -> Task<Message> {
        match message {
            Message::UrlChanged(v) => {
                self.url = v;
                Task::none()
            }
            Message::TokenChanged(v) => {
                self.token = v;
                Task::none()
            }
            Message::ConnectPressed => {
                let url = self.url.clone();
                let token = self.token.clone();
                self.status = "Connecting...".to_string();
                Task::perform(
                    async move { api::connect(&url, &token).await.map(Arc::new) },
                    |res| Message::Connected(res.map_err(|e| e.to_string())),
                )
            }
            Message::Connected(result) => {
                match result {
                    Ok(client) => {
                        self.client = Some(client.clone());
                        self.status = format!("Connected to {}", client.base_url());
                        let client = client.clone();
                        let _cwd = self.cwd.clone();
                        Task::perform(
                            async move {
                                client.probe().await?;
                                let projects = client.shell_projects().await?;
                                parse_projects(&Value::Array(projects))
                            },
                            |res| Message::ProjectsLoaded(res.map_err(|e| e.to_string())),
                        )
                    }
                    Err(e) => {
                        self.status = format!("Connect failed: {e}");
                        Task::none()
                    }
                }
            }
            Message::CwdChanged(v) => {
                self.cwd = v;
                Task::none()
            }
            Message::LoadProjectsPressed => {
                match &self.client {
                    Some(client) => {
                        let client = client.clone();
                        let _cwd = self.cwd.clone();
                        Task::perform(
                            async move {
                                let projects = client.shell_projects().await?;
                                parse_projects(&Value::Array(projects))
                            },
                            |res| Message::ProjectsLoaded(res.map_err(|e| e.to_string())),
                        )
                    }
                    None => Task::none(),
                }
            }
            Message::ProjectsLoaded(result) => {
                match result {
                    Ok(projects) => {
                        if let Some(first) = projects.first() {
                            self.selected_project = Some(first.id.clone());
                        }
                        self.projects = projects;
                    }
                    Err(e) => self.status = format!("projects.listEntries failed: {e}"),
                }
                Task::none()
            }
            Message::ProjectSelected(id) => {
                self.selected_project = Some(id);
                Task::none()
            }
            Message::SearchChanged(v) => {
                self.search_query = v;
                Task::none()
            }
            Message::SearchPressed => {
                match &self.client {
                    Some(client) if self.search_query.trim().len() >= 2 => {
                        let client = client.clone();
                        let query = self.search_query.clone();
                        Task::perform(
                            async move {
                                let res = client.search_threads(&query, 25).await?;
                                parse_threads(&res)
                            },
                            |res| Message::ThreadsLoaded(res.map_err(|e| e.to_string())),
                        )
                    }
                    _ => Task::none(),
                }
            }
            Message::ThreadsLoaded(result) => {
                match result {
                    Ok(threads) => self.threads = threads,
                    Err(e) => self.status = format!("searchThreads failed: {e}"),
                }
                Task::none()
            }
            Message::NewThreadPressed => {
                match (&self.client, &self.selected_project) {
                    (Some(client), Some(project)) => {
                        let client = client.clone();
                        let project = project.clone();
                        let prompt = if self.composer.trim().is_empty() {
                            "Hello from the native Rust client".to_string()
                        } else {
                            self.composer.clone()
                        };
                        Task::perform(
                            async move {
                                let res = client
                                    .launch_thread(&project, "New thread", &prompt)
                                    .await?;
                                let thread_id = res
                                    .get("threadId")
                                    .and_then(Value::as_str)
                                    .ok_or_else(|| anyhow::anyhow!("no threadId in {res}"))?
                                    .to_string();
                                Ok::<_, anyhow::Error>(thread_id)
                            },
                            |res| Message::ThreadLaunched(res.map_err(|e| e.to_string())),
                        )
                    }
                    _ => Task::none(),
                }
            }
            Message::ThreadLaunched(result) => {
                match result {
                    Ok(thread_id) => {
                        self.open_thread = Some(thread_id.clone());
                        self.threads.insert(
                            0,
                            ThreadMatch {
                                thread_id,
                                snippet: "(new)".to_string(),
                            },
                        );
                        self.messages.clear();
                    }
                    Err(e) => self.status = format!("launchThread failed: {e}"),
                }
                Task::none()
            }
            Message::ThreadSelected(thread_id) => {
                if self.open_thread.as_deref() != Some(thread_id.as_str()) {
                    self.open_thread = Some(thread_id);
                    self.messages.clear();
                }
                Task::none()
            }
            Message::ThreadEvent(item) => {
                apply_thread_event(&mut self.messages, &item);
                Task::none()
            }
            Message::ThreadStreamEnded => Task::none(),
            Message::ComposerChanged(v) => {
                self.composer = v;
                Task::none()
            }
            Message::SendPressed => {
                match (&self.client, &self.open_thread) {
                    (Some(client), Some(thread)) if !self.composer.trim().is_empty() => {
                        let client = client.clone();
                        let thread = thread.clone();
                        let text = self.composer.clone();
                        self.composer.clear();
                        Task::perform(
                            async move {
                                let res = client.dispatch_message(&thread, &text).await?;
                                let seq = res
                                    .get("sequence")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                Ok::<_, anyhow::Error>(seq)
                            },
                            |res| Message::MessageSent(res.map_err(|e| e.to_string())),
                        )
                    }
                    _ => Task::none(),
                }
            }
            Message::MessageSent(result) => {
                if let Err(e) = result {
                    self.status = format!("dispatchCommand failed: {e}");
                }
                Task::none()
            }
        }
    }

    pub fn subscription(&self) -> Subscription<Message> {
        match (&self.client, &self.open_thread) {
            (Some(client), Some(thread)) => {
                let client = client.clone();
                let thread = thread.clone();
                Subscription::run_with_id(
                    thread.clone(),
                    iced::stream::channel(256, move |mut sender| {
                        let client = client.clone();
                        let thread = thread.clone();
                        async move {
                            match client.subscribe_thread(&thread).await {
                                Ok(mut rx) => {
                                    while let Some(item) = rx.recv().await {
                                        if sender
                                            .try_send(Message::ThreadEvent(item))
                                            .is_err()
                                        {
                                            break;
                                        }
                                    }
                                }
                                Err(_) => {}
                            }
                            let _ = sender.try_send(Message::ThreadStreamEnded);
                        }
                    }),
                )
            }
            _ => Subscription::none(),
        }
    }

    pub fn view(&self) -> Element<'_, Message> {
        if self.client.is_none() {
            return connect_view(self).into();
        }
        let sidebar = container(
            column![
                text("T3 Code (native)").size(20),
                text(self.status.clone()).size(12),
                text_input("Working directory (cwd)", &self.cwd)
                    .on_input(Message::CwdChanged),
                button("Load projects").on_press(Message::LoadProjectsPressed),
                text("Projects").size(14),
                column(
                    self.projects.iter().map(|p| {
                        let selected = self.selected_project.as_deref() == Some(p.id.as_str());
                        button(text(p.title.clone()).size(13))
                            .on_press(Message::ProjectSelected(p.id.clone()))
                            .style(if selected {
                                button::primary
                            } else {
                                button::secondary
                            })
                            .into()
                    })
                    .collect::<Vec<Element<'_, Message>>>()
                )
                .spacing(4),
                text_input("Search threads (min 2 chars)", &self.search_query)
                    .on_input(Message::SearchChanged)
                    .on_submit(Message::SearchPressed),
                button("Search").on_press(Message::SearchPressed),
                text("Threads").size(14),
                scrollable(
                    column(
                        self.threads
                            .iter()
                            .map(|t| {
                                button(
                                    text(format!("{} {}", &t.thread_id[..8.min(t.thread_id.len())], t.snippet))
                                        .size(12)
                                )
                                .on_press(Message::ThreadSelected(t.thread_id.clone()))
                                .width(Length::Fill)
                                .into()
                            })
                            .collect::<Vec<Element<'_, Message>>>()
                    )
                    .spacing(4)
                )
                .height(Length::Fill),
                button("New thread (uses composer text)").on_press(Message::NewThreadPressed),
            ]
            .spacing(8)
            .padding(10),
        )
        .width(300)
        .height(Length::Fill)
        .style(container::rounded_box);

        let chat = column![
            text(if let Some(t) = &self.open_thread {
                format!("Thread {}", &t[..8.min(t.len())])
            } else {
                "No thread open".to_string()
            })
            .size(16),
            scrollable(
                column(
                    self.messages
                        .iter()
                        .map(|m| {
                            let label = if m.role == "user" { "You" } else { "Agent" };
                            container(
                                column![
                                    text(label).size(11),
                                    text(m.text.clone()).size(14),
                                ]
                                .spacing(2)
                            )
                            .padding(8)
                            .width(Length::Fill)
                            .style(if m.role == "user" {
                                container::rounded_box
                            } else {
                                container::bordered_box
                            })
                            .into()
                        })
                        .collect::<Vec<Element<'_, Message>>>()
                )
                .spacing(8)
            )
            .height(Length::Fill),
            row![
                text_input("Message...", &self.composer)
                    .on_input(Message::ComposerChanged)
                    .on_submit(Message::SendPressed)
                    .width(Length::Fill),
                button("Send").on_press(Message::SendPressed),
            ]
            .spacing(8),
        ]
        .spacing(8)
        .padding(10)
        .width(Length::Fill);

        row![sidebar, chat].height(Length::Fill).into()
    }
}

fn connect_view(app: &App) -> Element<'_, Message> {
    container(
        column![
            text("T3 Code — native Rust GUI (no webview)").size(24),
            text(app.status.clone()).size(13),
            text_input("Server URL", &app.url).on_input(Message::UrlChanged),
            text_input("Bootstrap token", &app.token)
                .on_input(Message::TokenChanged)
                .on_submit(Message::ConnectPressed),
            button("Connect").on_press(Message::ConnectPressed),
        ]
        .spacing(10)
        .width(420),
    )
    .center(Length::Fill)
    .into()
}

fn parse_projects(value: &Value) -> anyhow::Result<Vec<ProjectEntry>> {
    let entries = value
        .get("projects")
        .and_then(Value::as_array)
        .or_else(|| value.get("entries").and_then(Value::as_array))
        .or_else(|| value.as_array())
        .ok_or_else(|| anyhow::anyhow!("unexpected projects.listEntries shape: {value}"))?;
    let mut out = Vec::new();
    for e in entries {
        let id = e.get("projectId").or_else(|| e.get("id")).and_then(Value::as_str);
        let title = e.get("title").and_then(Value::as_str).unwrap_or("(untitled)");
        let root = e
            .get("workspaceRoot")
            .and_then(Value::as_str)
            .unwrap_or("");
        if let Some(id) = id {
            out.push(ProjectEntry {
                id: id.to_string(),
                title: title.to_string(),
                workspace_root: root.to_string(),
            });
        }
    }
    Ok(out)
}

fn parse_threads(value: &Value) -> anyhow::Result<Vec<ThreadMatch>> {
    let matches = value
        .get("matches")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("unexpected searchThreads shape: {value}"))?;
    Ok(matches
        .iter()
        .filter_map(|m| {
            Some(ThreadMatch {
                thread_id: m.get("threadId")?.as_str()?.to_string(),
                snippet: m
                    .get("snippet")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            })
        })
        .collect())
}

/// Fold a thread stream item into the visible message list. Handles the
/// bounded-snapshot projection and live `user_message` / `assistant_message` events.
fn apply_thread_event(messages: &mut Vec<ChatMsg>, item: &Value) {
    // Stream items: { kind: "snapshot", projection: {...} } | { kind: "event", event: {...} } | ...
    match item.get("kind").and_then(Value::as_str) {
        Some("snapshot") => {
            messages.clear();
            // Bounded snapshot: the projection carries a `messages` array with
            // { role: "user" | "assistant", text, streaming, id } entries.
            if let Some(msgs) = item
                .get("projection")
                .and_then(|p| p.get("messages"))
                .and_then(Value::as_array)
            {
                for m in msgs {
                    let role = m.get("role").and_then(Value::as_str).unwrap_or("");
                    let text = m.get("text").and_then(Value::as_str).unwrap_or("");
                    let id = m.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    match role {
                        "user" => messages.push(ChatMsg { role: "user", message_id: id, text: text.to_string() }),
                        "assistant" => messages.push(ChatMsg { role: "agent", message_id: id, text: text.to_string() }),
                        _ => {}
                    }
                }
            }
        }
        Some("event") => {
            if let Some(event) = item.get("event") {
                push_event(messages, event);
            }
        }
        _ => {}
    }
}

fn push_event(messages: &mut Vec<ChatMsg>, event: &Value) {
    // Live domain events arrive as { id, payload: { kind, ... } } on the wire.
    let payload = event.get("payload").unwrap_or(event);
    let ty = payload
        .get("kind")
        .or_else(|| event.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
    let message_id = payload
        .get("messageId")
        .or_else(|| event.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match ty {
        "user_message" => messages.push(ChatMsg {
            role: "user",
            message_id,
            text: text.to_string(),
        }),
        "assistant_message" => {
            let streaming = payload
                .get("streaming")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if streaming {
                if let Some(existing) = messages
                    .iter_mut()
                    .rev()
                    .find(|m| m.role == "agent" && m.message_id == message_id)
                {
                    existing.text = text.to_string();
                    return;
                }
            }
            messages.push(ChatMsg {
                role: "agent",
                message_id,
                text: text.to_string(),
            });
        }
        _ => {}
    }
}

pub fn run() -> iced::Result {
    iced::application(App::title, App::update, App::view)
        .subscription(App::subscription)
        .theme(App::theme)
        .run_with(App::new)
}
