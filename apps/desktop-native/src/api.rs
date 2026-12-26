//! Minimal client for the T3 Code server's WebSocket RPC protocol.
//!
//! The server speaks effect-RPC messages as JSON text frames on `/ws`
//! (see `packages/contracts/src/rpc.ts` and `apps/server/src/ws.ts`):
//!
//!   client -> server: {"_tag":"Request","id":N,"tag":"method","payload":{...},"headers":[]}
//!   server -> client: {"_tag":"Chunk","requestId":N,"values":[...]}        (stream items)
//!                     {"_tag":"Exit","requestId":N,"exit":{"_tag":"Success","value":...}}
//!                     {"_tag":"Exit","requestId":N,"exit":{"_tag":"Failure","cause":[...]}}
//!                     {"_tag":"Defect","defect":"..."}
//!
//! Auth is a two-step dance over HTTP first: exchange the one-time bootstrap
//! token for a browser-session cookie (`POST /api/auth/browser-session`),
//! then mint a single-use WebSocket ticket (`POST /api/auth/websocket-ticket`)
//! which is passed as the `wsTicket` query param on the upgrade request.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

const CALL_TIMEOUT: Duration = Duration::from_secs(30);

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;
type StreamMap = Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Value>>>>;

pub struct Client {
    http: reqwest::Client,
    base_url: String,
    cookie: String,
    outbound: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    streams: StreamMap,
    next_id: AtomicU64,
}

/// Connect to a running T3 Code server and authenticate with its one-time
/// bootstrap/pairing token.
pub async fn connect(base_url: &str, credential: &str) -> anyhow::Result<Client> {
    let base_url = base_url.trim_end_matches('/').to_string();
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;

    // 1. Exchange the one-time credential for a browser-session cookie.
    let res = http
        .post(format!("{base_url}/api/auth/browser-session"))
        .json(&json!({ "credential": credential }))
        .send()
        .await
        .context("browser-session request failed")?;
    let set_cookie = res
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or("").to_string())
        .collect::<Vec<_>>()
        .join("; ");
    let session: Value = res.json().await.context("browser-session response")?;
    if session.get("authenticated").and_then(Value::as_bool) != Some(true) {
        bail!("server rejected the credential: {session}");
    }
    if set_cookie.is_empty() {
        bail!("browser-session returned no cookie: {session}");
    }

    // 2. Mint a single-use WebSocket ticket.
    let res = http
        .post(format!("{base_url}/api/auth/websocket-ticket"))
        .header(reqwest::header::COOKIE, &set_cookie)
        .json(&json!({}))
        .send()
        .await
        .context("websocket-ticket request failed")?;
    let ticket_body: Value = res.json().await.context("websocket-ticket response")?;
    let ticket = ticket_body
        .get("ticket")
        .and_then(Value::as_str)
        .context("websocket-ticket response had no ticket")?
        .to_string();

    // 3. Open the RPC socket.
    let ws_url = format!(
        "{}/ws?orchestrationProtocol=2&frameParts=1&wsTicket={}",
        base_url.replace("http://", "ws://").replace("https://", "wss://"),
        urlencoding(&ticket)
    );
    let (ws, _response) = tokio_tungstenite::connect_async(&ws_url)
        .await
        .context("websocket upgrade failed")?;
    let (mut write, mut read) = ws.split();

    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<String>();
    let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
    let streams: StreamMap = Arc::new(Mutex::new(HashMap::new()));

    // Writer task.
    tokio::spawn(async move {
        while let Some(frame) = outbound_rx.recv().await {
            if write.send(Message::Text(frame.into())).await.is_err() {
                break;
            }
        }
    });

    // Reader task: route frames by _tag. Frames larger than 48 KiB arrive as
    // consecutive parts, each but the last prefixed with U+001E (see
    // packages/shared/src/socketFrameParts.ts) — join them first.
    let pending_r = Arc::clone(&pending);
    let streams_r = Arc::clone(&streams);
    tokio::spawn(async move {
        let mut pending_part = String::new();
        while let Some(msg) = read.next().await {
            let Ok(Message::Text(text)) = msg else { continue };
            let text = text.to_string();
            let whole = if let Some(stripped) = text.strip_prefix('\u{1e}') {
                pending_part.push_str(stripped);
                continue;
            } else if pending_part.is_empty() {
                text
            } else {
                pending_part.push_str(&text);
                std::mem::take(&mut pending_part)
            };
            let Ok(value) = serde_json::from_str::<Value>(&whole) else { continue };
            match value.get("_tag").and_then(Value::as_str) {
                Some("Exit") => {
                    let id = value.get("requestId").and_then(Value::as_u64).unwrap_or(0);
                    let exit = &value["exit"];
                    let result = if exit.get("_tag").and_then(Value::as_str) == Some("Success") {
                        Ok(exit.get("value").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(format!("{}", exit.get("cause").cloned().unwrap_or(Value::Null)))
                    };
                    let sender = pending_r.lock().await.remove(&id);
                    if let Some(sender) = sender {
                        let _ = sender.send(result);
                    }
                    // A stream ends when its Exit arrives.
                    streams_r.lock().await.remove(&id);
                }
                Some("Chunk") => {
                    let id = value.get("requestId").and_then(Value::as_u64).unwrap_or(0);
                    if let Some(items) = value.get("values").and_then(Value::as_array) {
                        if let Some(sender) = streams_r.lock().await.get(&id) {
                            for item in items {
                                if sender.send(item.clone()).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
                Some("Defect") => {
                    eprintln!("server defect: {value}");
                }
                _ => {
                    // Server-pushed notifications (method without id) are not needed yet.
                }
            }
        }
    });

    Ok(Client {
        http,
        base_url,
        cookie: set_cookie,
        outbound: outbound_tx,
        pending,
        streams,
        next_id: AtomicU64::new(1),
    })
}

fn urlencoding(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

impl Client {
    fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    async fn send_request(&self, id: u64, tag: &str, payload: Value) -> anyhow::Result<()> {
        let frame = json!({
            "_tag": "Request",
            "id": id,
            "tag": tag,
            "payload": payload,
            "headers": [],
        });
        self.outbound
            .send(frame.to_string())
            .context("websocket writer is gone")
    }

    /// Unary call: resolves with the `Exit` success value.
    pub async fn call(&self, tag: &str, payload: Value) -> anyhow::Result<Value> {
        let id = self.next_id();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        self.send_request(id, tag, payload).await?;
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(result)) => result.map_err(|e| anyhow::anyhow!("{tag} failed: {e}")),
            Ok(Err(_)) => bail!("{tag}: response channel dropped"),
            Err(_) => bail!("{tag}: timed out after {CALL_TIMEOUT:?}"),
        }
    }

    /// Streaming call (server sends `Chunk` frames then `Exit`): returns a
    /// receiver of individual stream items.
    pub async fn subscribe(
        &self,
        tag: &str,
        payload: Value,
    ) -> anyhow::Result<mpsc::UnboundedReceiver<Value>> {
        let id = self.next_id();
        let (tx, rx) = mpsc::unbounded_channel();
        self.streams.lock().await.insert(id, tx);
        self.send_request(id, tag, payload).await?;
        Ok(rx)
    }

    pub fn cookie(&self) -> &str {
        &self.cookie
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    // --- Convenience wrappers for the RPC methods this client uses ---

    pub async fn probe(&self) -> anyhow::Result<Value> {
        self.call("server.probe", json!({})).await
    }

    pub async fn list_project_entries(&self, cwd: &str) -> anyhow::Result<Value> {
        self.call("projects.listEntries", json!({ "cwd": cwd })).await
    }

    /// The shell snapshot's project list: subscribe to the shell stream and
    /// take the first `snapshot` item's `projects` array.
    pub async fn shell_projects(&self) -> anyhow::Result<Vec<Value>> {
        let mut rx = self.subscribe("orchestration.subscribeShell", json!({})).await?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while let Ok(Some(item)) = tokio::time::timeout_at(deadline, rx.recv()).await {
            if item.get("kind").and_then(Value::as_str) == Some("snapshot") {
                if let Some(projects) = item
                    .get("snapshot")
                    .and_then(|s| s.get("projects"))
                    .and_then(Value::as_array)
                {
                    return Ok(projects.clone());
                }
            }
        }
        bail!("subscribeShell produced no snapshot within 15s")
    }

    pub async fn search_threads(&self, query: &str, limit: u32) -> anyhow::Result<Value> {
        self.call(
            "orchestration.searchThreads",
            json!({ "query": query, "limit": limit }),
        )
        .await
    }

    pub async fn launch_thread(&self, project_id: &str, title: &str, prompt: &str) -> anyhow::Result<Value> {
        let payload = json!({
            "commandId": uuid::Uuid::new_v4().to_string(),
            "projectId": project_id,
            "title": title,
            "generateTitle": true,
            "modelSelection": { "provider": "codex", "model": "gpt-5.2" },
            "runtimeMode": "full-access",
            "interactionMode": "default",
            "workspaceStrategy": { "type": "root" },
            "initialMessage": { "text": prompt, "attachments": [] },
        });
        self.call("orchestration.launchThread", payload).await
    }

    pub async fn subscribe_thread(&self, thread_id: &str) -> anyhow::Result<mpsc::UnboundedReceiver<Value>> {
        self.subscribe(
            "orchestration.subscribeThread",
            json!({
                "threadId": thread_id,
                "requestCompletionMarker": true,
                "acceptBoundedSnapshot": true,
                "acceptDeferredWork": true,
                "acceptDeferredTurns": true,
                "acceptCompactTurnItems": true,
                "acceptDedupedBodies": true,
            }),
        )
        .await
    }

    pub async fn dispatch_message(&self, thread_id: &str, text: &str) -> anyhow::Result<Value> {
        let payload = json!({
            "type": "message.dispatch",
            "commandId": uuid::Uuid::new_v4().to_string(),
            "threadId": thread_id,
            "messageId": uuid::Uuid::new_v4().to_string(),
            "text": text,
            "attachments": [],
        });
        self.call("orchestration.dispatchCommand", payload).await
    }
}
