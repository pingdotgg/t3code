//! Out-of-process IPC client for `conn-database-helper`.
//!
//! Spawns `conn-database-helper` lazily on first request using [`conn_process::OwnedChild`],
//! resolves external/Vault credentials in-process before forwarding requests over stdio, and
//! shuts the helper down cleanly on drop.

use std::fmt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use conn_process::OwnedChild;
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::protocol::{HelperRequest, HelperResponse};
use crate::types::{
    DatabaseCredentialResolver, DatabaseExecutor, DatabaseRequest, DatabaseResponse, RunFuture,
    VAULT_UNSUPPORTED,
};

const HELPER_BINARY_NAME: &str = "conn-database-helper";

struct HelperProcess {
    _child: OwnedChild,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

struct Inner {
    binary: Option<PathBuf>,
    resolver: Option<Arc<dyn DatabaseCredentialResolver>>,
    next_id: AtomicU64,
    process: Mutex<Option<HelperProcess>>,
}

/// Lazily spawns `conn-database-helper` over stdio and forwards [`DatabaseRequest`]s to it.
///
/// Cloning shares the same underlying helper process. Dropping the last clone kills and reaps
/// the helper via [`conn_process::OwnedChild`].
#[derive(Clone)]
pub struct DatabaseHelperClient {
    inner: Arc<Inner>,
}

impl fmt::Debug for DatabaseHelperClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DatabaseHelperClient")
            .field("binary", &self.inner.binary)
            .field("has_resolver", &self.inner.resolver.is_some())
            .finish_non_exhaustive()
    }
}

impl Default for DatabaseHelperClient {
    fn default() -> Self {
        Self::new()
    }
}

impl DatabaseHelperClient {
    /// Creates a client that discovers `conn-database-helper` automatically and has no external
    /// credential resolver.
    #[must_use]
    pub fn new() -> Self {
        Self::build(None, None)
    }

    /// Creates a client that discovers `conn-database-helper` automatically and resolves
    /// `vault_item_id` connections through `resolver` before sending them to the helper.
    #[must_use]
    pub fn with_resolver(resolver: Arc<dyn DatabaseCredentialResolver>) -> Self {
        Self::build(None, Some(resolver))
    }

    /// Creates a client pinned to a specific `conn-database-helper` executable path.
    #[must_use]
    pub fn with_binary(binary: impl Into<PathBuf>) -> Self {
        Self::build(Some(binary.into()), None)
    }

    /// Creates a client pinned to a specific `conn-database-helper` executable path with an
    /// external credential resolver.
    #[must_use]
    pub fn with_binary_and_resolver(
        binary: impl Into<PathBuf>,
        resolver: Arc<dyn DatabaseCredentialResolver>,
    ) -> Self {
        Self::build(Some(binary.into()), Some(resolver))
    }

    fn build(
        binary: Option<PathBuf>,
        resolver: Option<Arc<dyn DatabaseCredentialResolver>>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                binary,
                resolver,
                next_id: AtomicU64::new(1),
                process: Mutex::new(None),
            }),
        }
    }

    /// Runs one request through `conn-database-helper`. Failures come back in
    /// [`DatabaseResponse::error`].
    pub async fn run(&self, request: &DatabaseRequest) -> DatabaseResponse {
        let resolved_request = match self.resolve_request(request).await {
            Ok(req) => req,
            Err(message) => {
                return DatabaseResponse {
                    error: Some(message),
                    ..DatabaseResponse::default()
                };
            }
        };

        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = match serde_json::to_string(&HelperRequest {
            id,
            request: resolved_request,
        }) {
            Ok(json) => json,
            Err(err) => {
                return DatabaseResponse {
                    error: Some(format!("Failed to serialize database request: {err}")),
                    ..DatabaseResponse::default()
                };
            }
        };

        let mut guard = self.inner.process.lock().await;
        if guard.is_none() {
            match self.spawn_helper() {
                Ok(proc) => *guard = Some(proc),
                Err(message) => {
                    return DatabaseResponse {
                        error: Some(message),
                        ..DatabaseResponse::default()
                    };
                }
            }
        }

        let Some(proc) = guard.as_mut() else {
            return DatabaseResponse {
                error: Some("Database helper process unavailable.".to_owned()),
                ..DatabaseResponse::default()
            };
        };

        match send_and_receive(proc, id, &payload).await {
            Ok(response) => response,
            Err(message) => {
                // Drop the broken helper so the next request spawns a fresh one.
                *guard = None;
                DatabaseResponse {
                    error: Some(message),
                    ..DatabaseResponse::default()
                }
            }
        }
    }

    async fn resolve_request(&self, request: &DatabaseRequest) -> Result<DatabaseRequest, String> {
        let Some(item_id) = request.connection.vault_item_id.as_deref() else {
            return Ok(request.clone());
        };
        let Some(resolver) = &self.inner.resolver else {
            return Err(VAULT_UNSUPPORTED.to_owned());
        };
        let resolved = resolver.resolve(item_id, request.allow_unlock).await?;
        let mut next = request.clone();
        next.connection = resolved.connection;
        next.connection.vault_item_id = None;
        next.tls = resolved.tls;
        Ok(next)
    }

    fn spawn_helper(&self) -> Result<HelperProcess, String> {
        let binary = self
            .inner
            .binary
            .clone()
            .unwrap_or_else(discover_helper_binary);
        let mut command = Command::new(&binary);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = command.spawn().map_err(|err| {
            format!(
                "Failed to launch database helper ({}): {err}",
                binary.display()
            )
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Database helper stdin was not piped.".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Database helper stdout was not piped.".to_owned())?;

        Ok(HelperProcess {
            _child: OwnedChild::new(child),
            stdin,
            stdout: BufReader::new(stdout),
        })
    }
}

impl DatabaseExecutor for DatabaseHelperClient {
    fn run<'a>(&'a self, request: &'a DatabaseRequest) -> RunFuture<'a> {
        Box::pin(async move { DatabaseHelperClient::run(self, request).await })
    }
}

async fn send_and_receive(
    proc: &mut HelperProcess,
    expected_id: u64,
    payload: &str,
) -> Result<DatabaseResponse, String> {
    proc.stdin
        .write_all(payload.as_bytes())
        .await
        .map_err(|err| format!("Failed to write to database helper: {err}"))?;
    proc.stdin
        .write_all(b"\n")
        .await
        .map_err(|err| format!("Failed to write newline to database helper: {err}"))?;
    proc.stdin
        .flush()
        .await
        .map_err(|err| format!("Failed to flush database helper stdin: {err}"))?;

    let mut line = String::new();
    let bytes = proc
        .stdout
        .read_line(&mut line)
        .await
        .map_err(|err| format!("Failed to read from database helper: {err}"))?;
    if bytes == 0 {
        return Err("Database helper exited unexpectedly.".to_owned());
    }

    let reply: HelperResponse = serde_json::from_str(line.trim())
        .map_err(|err| format!("Invalid response from database helper: {err}"))?;
    if reply.id != expected_id {
        return Err(format!(
            "Database helper response id mismatch (expected {expected_id}, got {}).",
            reply.id
        ));
    }
    Ok(reply.response)
}

/// Locates `conn-database-helper`:
/// 1. Next to `current_exe()` (bundled `Contents/MacOS/conn-database-helper` or cargo `target/`).
/// 2. Workspace `target/{debug,release}/conn-database-helper` walking up from `current_exe()` or
///    `current_dir()` (for `dx serve` / dev runs).
/// 3. Bare `conn-database-helper` on `PATH`.
fn discover_helper_binary() -> PathBuf {
    let exe_name = format!("{HELPER_BINARY_NAME}{}", std::env::consts::EXE_SUFFIX);

    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(&exe_name);
        if sibling.is_file() {
            return sibling;
        }
        for ancestor in dir.ancestors().take(6) {
            for profile in ["debug", "release"] {
                let candidate = ancestor.join("target").join(profile).join(&exe_name);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(4) {
            for profile in ["debug", "release"] {
                let candidate = ancestor.join("target").join(profile).join(&exe_name);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }

    PathBuf::from(exe_name)
}
