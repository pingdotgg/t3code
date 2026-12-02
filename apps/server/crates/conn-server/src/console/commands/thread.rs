//! `conn-server thread list|start|send|show`: delegates to `cli_thread` with exact exit codes.

use laravel::console::{Console, clap};

use crate::{cli::thread, console::GlobalStateDirArgs};

/// List, start, send to, and inspect threads on a running Conn server.
#[derive(Debug, clap::Parser)]
#[command(name = "thread")]
pub struct ThreadCommand {
    #[command(flatten)]
    pub state: GlobalStateDirArgs,
    #[command(subcommand)]
    pub action: ThreadAction,
}

#[derive(Debug, clap::Subcommand)]
pub enum ThreadAction {
    /// List threads for a project.
    List {
        /// Project id or workspace path.
        #[arg(long = "project", default_value = ".")]
        project: String,
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// Start a new thread in a project.
    Start {
        /// Project id or workspace path.
        project: String,
        /// Initial message, or `-` to read from stdin.
        message: String,
        /// Optional thread title.
        #[arg(long = "title")]
        title: Option<String>,
        /// Provider id.
        #[arg(long = "provider")]
        provider: Option<String>,
        /// Model slug.
        #[arg(long = "model")]
        model: Option<String>,
        /// Base ref for a new worktree.
        #[arg(long = "worktree")]
        worktree: Option<String>,
        /// Branch name for the new worktree.
        #[arg(long = "branch")]
        branch: Option<String>,
        /// Wait for the run to settle (exit 1 on failure, 2 when waiting for an answer).
        #[arg(long = "wait")]
        wait: bool,
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// Send a follow-up message to an existing thread.
    Send {
        /// Thread id.
        thread: String,
        /// Message text, or `-` to read from stdin.
        message: String,
        /// Wait for the run to settle (exit 1 on failure, 2 when waiting for an answer).
        #[arg(long = "wait")]
        wait: bool,
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// Show recent messages in a thread.
    Show {
        /// Thread id.
        thread: String,
        /// Number of recent messages to display.
        #[arg(long = "messages", default_value_t = 10)]
        messages: usize,
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
}

#[laravel::console::command]
impl ThreadCommand {
    async fn handle(self, _console: &mut Console) -> laravel::Result<u8> {
        let state_dir = self.state.resolve().map_err(laravel::Error::msg)?;
        let command = match self.action {
            ThreadAction::List { project, json } => thread::ThreadCommand::List { project, json },
            ThreadAction::Start {
                project,
                message,
                title,
                provider,
                model,
                worktree,
                branch,
                wait,
                json,
            } => thread::ThreadCommand::Start {
                project,
                message,
                title,
                provider,
                model,
                worktree,
                branch,
                wait,
                json,
            },
            ThreadAction::Send {
                thread: thread_id,
                message,
                wait,
                json,
            } => thread::ThreadCommand::Send {
                thread: thread_id,
                message,
                wait,
                json,
            },
            ThreadAction::Show {
                thread: thread_id,
                messages,
                json,
            } => thread::ThreadCommand::Show {
                thread: thread_id,
                messages,
                json,
            },
        };

        let code = tokio::task::spawn_blocking(move || thread::run(&state_dir, command))
            .await
            .map_err(|e| laravel::Error::msg(e.to_string()))?;

        Ok(u8::try_from(code).unwrap_or(1))
    }
}
