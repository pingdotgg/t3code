//! `conn-server project add <path> [--title <t>]`: registers a workspace project.

use std::{
    io::{Read, Write},
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    time::Duration,
};

use laravel::console::{Console, clap};
use serde_json::{Value, json};

use crate::{
    auth::SessionRequest,
    console::{GlobalStateDirArgs, open_auth},
    home,
};

/// Manage registered projects.
#[derive(Debug, clap::Parser)]
#[command(name = "project")]
pub struct ProjectCommand {
    #[command(flatten)]
    pub state: GlobalStateDirArgs,
    #[command(subcommand)]
    pub action: ProjectAction,
}

#[derive(Debug, clap::Subcommand)]
pub enum ProjectAction {
    /// Register a workspace folder in `projects.json` and notify a running server.
    Add {
        /// Path to the project folder.
        path: PathBuf,
        /// Optional display title for the project.
        #[arg(long = "title")]
        title: Option<String>,
    },
}

fn add_to_running_server(
    state_dir: &Path,
    origin: &str,
    project_id: &str,
    title: &str,
    root: &str,
) -> Result<(), String> {
    let auth = open_auth(state_dir)?;
    let session = auth
        .issue_session(SessionRequest {
            scopes: vec!["orchestration:read".into(), "orchestration:operate".into()],
            label: Some("t3 project cli".into()),
            subject: None,
            ttl_ms: 5 * 60_000,
        })
        .map_err(|e| e.to_string())?;
    let body = json!({
        "type": "project.create",
        "commandId": conn_support::uuid_v4(),
        "projectId": project_id,
        "title": title,
        "workspaceRoot": root,
    });
    let result = http_post(origin, "/api/projects/mutate", &session.token, &body);
    let _ = auth.revoke_session(None, &session.principal.session_id);
    match result? {
        (200..=299, _) => Ok(()),
        (status, body) => Err(format!("HTTP {status} {}", body.trim())),
    }
}

fn http_post(
    origin: &str,
    path: &str,
    bearer: &str,
    body: &Value,
) -> Result<(u16, String), String> {
    let authority = origin
        .strip_prefix("http://")
        .ok_or_else(|| format!("unsupported origin {origin}"))?;
    let addr = authority
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or("no address")?;
    let mut stream =
        TcpStream::connect_timeout(&addr, Duration::from_secs(3)).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| e.to_string())?;
    let body = body.to_string();
    let request = format!(
        "POST {path} HTTP/1.1\r\nhost: {authority}\r\nauthorization: Bearer {bearer}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|e| e.to_string())?;
    let status = response
        .get(9..12)
        .and_then(|s| s.parse().ok())
        .ok_or("malformed response")?;
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_owned())
        .unwrap_or_default();
    Ok((status, body))
}

#[laravel::console::command]
impl ProjectCommand {
    async fn handle(self, console: &mut Console) -> laravel::Result<()> {
        let state_dir = self.state.resolve().map_err(laravel::Error::msg)?;
        match self.action {
            ProjectAction::Add { path, title } => {
                let (message, warning) = tokio::task::spawn_blocking(move || {
                    let root = std::fs::canonicalize(&path)
                        .map_err(|e| format!("{}: {e}", path.display()))?;
                    if !root.is_dir() {
                        return Err(format!("{} is not a folder", root.display()));
                    }
                    let title = title
                        .map(|t| t.trim().to_owned())
                        .filter(|t| !t.is_empty())
                        .or_else(|| root.file_name().map(|n| n.to_string_lossy().into_owned()))
                        .unwrap_or_else(|| "project".into());
                    home::add_project(&state_dir, &root, &title).map_err(|e| e.to_string())?;
                    let root_text = root.to_string_lossy().into_owned();
                    let project_id = conn_engine::SqliteEngine::project_id_for(&root_text);
                    let mut warning = None;
                    if let Some(runtime) = home::read_runtime_state(&state_dir)
                        && let Err(reason) = add_to_running_server(
                            &state_dir,
                            &runtime.origin,
                            &project_id,
                            &title,
                            &root_text,
                        )
                    {
                        warning = Some(format!(
                            "The running server did not add it now ({reason}); it loads the project at its next start."
                        ));
                    }
                    Ok::<_, String>((
                        format!("Added project {project_id} ({title}) at {root_text}."),
                        warning,
                    ))
                })
                .await
                .map_err(|e| laravel::Error::msg(e.to_string()))?
                .map_err(laravel::Error::msg)?;

                if let Some(warning) = warning {
                    console.warn(warning);
                }
                console.line(message);
                Ok(())
            }
        }
    }
}
