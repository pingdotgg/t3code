//! One explicit desktop selection, owned by a mounted Orbit Panel WebBridge.
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::oneshot,
    time::{Instant, sleep_until, timeout},
};
use tokio_tungstenite::{
    Connector, connect_async_tls_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use uuid::Uuid;

const ENDPOINT: &str = "wss://panel-dev.orbit-panel.test:5173/__conn/nodes-v1";
const LEASE: Duration = Duration::from_secs(8);
const PAIRING: Duration = Duration::from_secs(120);

#[derive(Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    #[default]
    Detached,
    AwaitingBrowser,
    Connecting,
    Offered,
    Ready,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    state: Phase,
    selection_id: Option<Uuid>,
    browser: Option<Uuid>,
    desktop: Option<Uuid>,
    reason: Option<&'static str>,
    receipt: Option<Value>,
}

#[derive(Default)]
struct State {
    gesture: Option<Instant>,
    selection_deadline: Option<Instant>,
    status: Status,
    stop: Option<oneshot::Sender<()>>,
}

impl State {
    fn detach(&mut self, reason: &'static str) {
        self.gesture = None;
        self.selection_deadline = None;
        self.stop.take();
        self.status = Status {
            reason: Some(reason),
            ..Status::default()
        };
    }

    fn expire_selection(&mut self) {
        if self.status.state == Phase::AwaitingBrowser
            && self
                .selection_deadline
                .is_some_and(|deadline| Instant::now() >= deadline)
        {
            self.detach("Selection expired");
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Relay(Arc<Mutex<State>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    project_id: u64,
    instance_id: u64,
    browser_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pair {
    selection_id: Uuid,
    browser_id: Uuid,
}

type Rejection = (u16, &'static str);
type ReadFuture = Pin<Box<dyn Future<Output = (Value, Value)> + Send>>;

impl Relay {
    pub(super) fn user_input(&self) {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .gesture = Some(Instant::now());
    }

    pub(super) fn status(&self) -> Status {
        let mut state = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        state.expire_selection();
        state.status.clone()
    }

    pub(super) fn revoke(&self, reason: &'static str) {
        let mut state = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        state.detach(reason);
    }

    pub(super) fn command(
        &self,
        path: &str,
        body: &[u8],
        origin: &str,
    ) -> Result<Status, Rejection> {
        let mut state = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        state.expire_selection();
        match path {
            "/api/desktop-nodes/detach" => {
                if serde_json::from_slice::<Value>(body).ok() != Some(json!({})) {
                    return Err((400, "Expected an empty object"));
                }
                state.detach("Detached");
            }
            "/api/desktop-nodes/select" => {
                let input: Selection =
                    serde_json::from_slice(body).map_err(|_| (400, "Invalid target selection"))?;
                if !state
                    .gesture
                    .take()
                    .is_some_and(|t| t.elapsed() < Duration::from_secs(5))
                {
                    return Err((403, "Select a target in the Orbit Panel"));
                }
                state.stop.take();
                state.selection_deadline = None;
                state.status = Status::default();
                if (input.project_id, input.instance_id) != (89, 4197) {
                    return Err((400, "Unsupported target"));
                }
                let selection = Uuid::new_v4();
                state.selection_deadline = Some(Instant::now() + PAIRING);
                state.status = Status {
                    state: Phase::AwaitingBrowser,
                    selection_id: Some(selection),
                    ..Status::default()
                };
                if let Some(browser) = input.browser_id {
                    self.start(&mut state, selection, browser, origin);
                }
            }
            "/api/desktop-nodes/pair" => {
                let pair: Pair =
                    serde_json::from_slice(body).map_err(|_| (400, "Invalid browser pairing"))?;
                if state.status.state != Phase::AwaitingBrowser
                    || state.status.selection_id != Some(pair.selection_id)
                {
                    return Err((409, "Selection expired or already paired"));
                }
                self.start(&mut state, pair.selection_id, pair.browser_id, origin);
            }
            _ => return Err((404, "Unknown Nodes relay control")),
        }
        Ok(state.status.clone())
    }

    fn start(&self, state: &mut State, selection: Uuid, browser: Uuid, origin: &str) {
        let (stop, cancelled) = oneshot::channel();
        state.stop = Some(stop);
        state.selection_deadline = None;
        state.status.state = Phase::Connecting;
        state.status.browser = Some(browser);
        let relay = self.clone();
        let origin = origin.to_owned();
        tokio::spawn(async move {
            let reason = session(&relay, selection, browser, &origin, cancelled)
                .await
                .err()
                .unwrap_or("Detached");
            relay.update(selection, |s| {
                *s = Status {
                    reason: Some(reason),
                    ..Status::default()
                }
            });
        });
    }

    fn update(&self, id: Uuid, f: impl FnOnce(&mut Status)) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        if state.status.selection_id != Some(id) {
            return false;
        }
        f(&mut state.status);
        true
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Incoming {
    Hello { id: Uuid },
    Ready {},
    Read { id: Uuid },
    Ping {},
}

async fn session(
    relay: &Relay,
    selection: Uuid,
    browser: Uuid,
    origin: &str,
    mut stop: oneshot::Receiver<()>,
) -> Result<(), &'static str> {
    let mut request = ENDPOINT
        .into_client_request()
        .map_err(|_| "Invalid relay endpoint")?;
    // The broker binds its desktop role to this actual, ephemeral native WebBridge origin.
    request.headers_mut().insert(
        "Origin",
        origin.parse().map_err(|_| "Invalid bridge origin")?,
    );
    let tls = conn_desktop::orbit::gateway::platform_tls_config()
        .map_err(|_| "Desktop TLS unavailable")?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(512))
        .max_frame_size(Some(512));
    let connect = connect_async_tls_with_config(
        request,
        Some(config),
        false,
        Some(Connector::Rustls(Arc::new(tls))),
    );
    let (socket, _) = tokio::select! {
        biased;
        _ = &mut stop => return Ok(()),
        result = timeout(Duration::from_secs(15), connect) => result.map_err(|_| "Connection timed out")?.map_err(|_| "Desktop connection failed")?,
    };
    run_session(relay, selection, browser, stop, socket, |id| {
        Box::pin(read_nodes(id))
    })
    .await
}

async fn run_session<S>(
    relay: &Relay,
    selection: Uuid,
    browser: Uuid,
    mut stop: oneshot::Receiver<()>,
    mut socket: tokio_tungstenite::WebSocketStream<S>,
    mut reader: impl FnMut(Uuid) -> ReadFuture,
) -> Result<(), &'static str>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut phase = Phase::Connecting;
    let mut deadline = Instant::now() + PAIRING;
    let mut read: Option<ReadFuture> = None;
    loop {
        let outgoing = tokio::select! {
            biased;
            _ = &mut stop => {
                let _ = timeout(Duration::from_secs(1),socket.send(Message::text(r#"{"type":"detach"}"#))).await;
                return Ok(());
            }
            _ = sleep_until(deadline) => return Err("Session expired"),
            frame = socket.next() => {
                if Instant::now() >= deadline { return Err("Session expired"); }
                let text = match frame {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(Some(frame)))) => return Err(match u16::from(frame.code) {
                        4003 => "Wrong session", 4004 => "Unknown browser", 4008 => "Heartbeat expired",
                        4009 => "Browser already paired", 4010 => "Pairing timed out", _ => "Browser disconnected",
                    }),
                    _ => return Err("Browser disconnected"),
                };
                match serde_json::from_str::<Incoming>(&text).map_err(|_| "Invalid relay message")? {
                    Incoming::Hello {id} if phase == Phase::Connecting => {
                        phase = Phase::Offered;
                        if !relay.update(selection, |s| { s.state = Phase::Offered; s.desktop = Some(id); }) { return Ok(()); }
                        Some(json!({"type":"offer","browser":browser}))
                    }
                    Incoming::Ready {} if phase == Phase::Offered => {
                        phase = Phase::Ready;
                        deadline = Instant::now()+LEASE;
                        if !relay.update(selection, |s| s.state = Phase::Ready) {return Ok(());}
                        None
                    }
                    Incoming::Ping {} if phase == Phase::Ready => {
                        deadline = Instant::now()+LEASE;
                        Some(json!({"type":"pong"}))
                    }
                    Incoming::Read {id} if phase == Phase::Ready && read.is_none() => {
                        if !relay.update(selection, |s| s.receipt = None) {return Ok(());}
                        read = Some(reader(id)); None
                    }
                    _ => return Err("Invalid relay sequence"),
                }
            }
            Some((reply, receipt)) = async {
                match read.as_mut() {
                    Some(future) => Some(future.await),
                    None => None,
                }
            }, if read.is_some() => {
                if Instant::now() >= deadline { return Err("Session expired"); }
                if !relay.update(selection, |s| s.receipt = Some(receipt)) { return Ok(()); }
                read = None;
                Some(reply)
            }
        };
        if let Some(msg) = outgoing {
            tokio::select! {
                biased;
                _ = &mut stop => return Ok(()),
                result = tokio::time::timeout_at(deadline, socket.send(Message::text(msg.to_string()))) =>
                    result.map_err(|_| "Session expired")?.map_err(|_| "Browser disconnected")?,
            }
        }
    }
}

#[derive(Serialize)]
struct Row {
    name: String,
    state: String,
}

fn display_rows(body: &str) -> Option<Vec<Row>> {
    let value: Value = serde_json::from_str(body).ok()?;
    let rows = value.get("data")?.as_array()?;
    if rows.len() > 2048 {
        return None;
    }
    rows.iter()
        .map(|node| {
            let name = node["name"].as_str()?;
            let state = node["agent"]["state"]
                .as_str()
                .or_else(|| node["status"].as_str())?;
            if [name, state]
                .iter()
                .any(|v| v.is_empty() || v.encode_utf16().count() > 256)
            {
                return None;
            }
            Some(Row {
                name: name.to_owned(),
                state: state.to_owned(),
            })
        })
        .collect()
}

async fn read_nodes(id: Uuid) -> (Value, Value) {
    let request = conn_api_client::ApiRequest {
        method: "GET".into(),
        url: "https://gateway.orbit/api/v1/nodes".into(),
        headers: vec![conn_api_client::ApiHeader::new(
            "Accept",
            "application/json",
        )],
        body: None,
        timeout_ms: Some(15_000),
    };
    let result = conn_api_client::send_without_redirects(&request).await;
    if result.status == 200
        && result.error.is_none()
        && !result.truncated
        && let Some(rows) = display_rows(&result.body)
        && let Ok(payload) = serde_json::to_vec(&(id, &rows))
    {
        let digest = format!("{:x}", Sha256::digest(payload));
        return (
            json!({"type":"result","id":id,"rows":rows}),
            json!({"id":id,"count":rows.len(),"digest":digest}),
        );
    }
    let code = if matches!(result.status, 401 | 403) {
        "denied"
    } else {
        "read_failed"
    };
    (
        json!({"type":"error","id":id,"code":code}),
        json!({"id":id,"code":code}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestSocket = tokio_tungstenite::WebSocketStream<tokio::io::DuplexStream>;

    async fn test_session(
        reader: impl FnMut(Uuid) -> ReadFuture + Send + 'static,
    ) -> (
        Relay,
        TestSocket,
        tokio::task::JoinHandle<Result<(), &'static str>>,
    ) {
        use tokio_tungstenite::{WebSocketStream, tungstenite::protocol::Role};
        let (client, server) = tokio::io::duplex(4096);
        let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
        let relay = Relay::default();
        let selection = Uuid::new_v4();
        let browser = Uuid::new_v4();
        let (stop, cancelled) = oneshot::channel();
        {
            let mut state = relay.0.lock().unwrap();
            state.status = Status {
                state: Phase::Connecting,
                selection_id: Some(selection),
                browser: Some(browser),
                ..Status::default()
            };
            state.stop = Some(stop);
        }
        let task_relay = relay.clone();
        let task = tokio::spawn(async move {
            run_session(&task_relay, selection, browser, cancelled, client, reader).await
        });
        (relay, server, task)
    }

    async fn receive(socket: &mut TestSocket) -> Value {
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap()
    }

    async fn ready(relay: &Relay, socket: &mut TestSocket) {
        let desktop = Uuid::new_v4();
        socket
            .send(Message::text(
                json!({"type":"hello", "id":desktop}).to_string(),
            ))
            .await
            .unwrap();
        assert_eq!(
            receive(socket).await,
            json!({"type":"offer", "browser":relay.status().browser})
        );
        assert!(relay.status().state == Phase::Offered);
        assert_eq!(relay.status().desktop, Some(desktop));
        socket
            .send(Message::text(r#"{"type":"ready"}"#))
            .await
            .unwrap();
        socket
            .send(Message::text(r#"{"type":"ping"}"#))
            .await
            .unwrap();
        assert_eq!(receive(socket).await, json!({"type":"pong"}));
        assert!(relay.status().state == Phase::Ready);
    }

    #[tokio::test(start_paused = true)]
    async fn session_handshake_read_receipt_and_detach() {
        let (relay, mut socket, task) = test_session(|id| {
            Box::pin(async move {
                (
                    json!({"type":"result", "id":id, "rows":[]}),
                    json!({"id":id,"count":0}),
                )
            })
        })
        .await;
        ready(&relay, &mut socket).await;
        let id = Uuid::new_v4();
        socket
            .send(Message::text(json!({"type":"read", "id":id}).to_string()))
            .await
            .unwrap();
        assert_eq!(
            receive(&mut socket).await,
            json!({"type":"result", "id":id, "rows":[]})
        );
        assert_eq!(relay.status().receipt, Some(json!({"id":id, "count":0})));
        relay
            .command("/api/desktop-nodes/detach", b"{}", "http://127.0.0.1:12345")
            .unwrap();
        assert_eq!(receive(&mut socket).await, json!({"type":"detach"}));
        assert_eq!(task.await.unwrap(), Ok(()));
        assert!(relay.status().state == Phase::Detached);
        assert!(relay.status().receipt.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn session_revocation_cancels_an_in_flight_read() {
        let (started, mut reads) = tokio::sync::mpsc::unbounded_channel();
        let (relay, mut socket, task) = test_session(move |id| {
            let started = started.clone();
            Box::pin(async move {
                started.send(id).unwrap();
                std::future::pending().await
            })
        })
        .await;
        ready(&relay, &mut socket).await;
        let id = Uuid::new_v4();
        socket
            .send(Message::text(json!({"type":"read", "id":id}).to_string()))
            .await
            .unwrap();
        assert_eq!(reads.recv().await, Some(id));
        relay.revoke("Panel closed");
        assert_eq!(receive(&mut socket).await, json!({"type":"detach"}));
        assert_eq!(task.await.unwrap(), Ok(()));
        assert!(relay.status().receipt.is_none());
        assert_eq!(relay.status().reason, Some("Panel closed"));
    }

    #[tokio::test(start_paused = true)]
    async fn session_rejects_reads_before_ready_and_expires_without_heartbeat() {
        for offered in [false, true] {
            let (relay, mut socket, task) = test_session(|_| panic!("read before pairing")).await;
            if offered {
                socket
                    .send(Message::text(
                        json!({"type":"hello", "id":Uuid::new_v4()}).to_string(),
                    ))
                    .await
                    .unwrap();
                assert_eq!(receive(&mut socket).await["type"], "offer");
            }
            socket
                .send(Message::text(
                    json!({"type":"read", "id":Uuid::new_v4()}).to_string(),
                ))
                .await
                .unwrap();
            assert_eq!(task.await.unwrap(), Err("Invalid relay sequence"));
            assert!(relay.status().receipt.is_none());
        }
        let (relay, mut socket, task) = test_session(|_| panic!("unexpected read")).await;
        ready(&relay, &mut socket).await;
        tokio::time::advance(LEASE).await;
        assert_eq!(task.await.unwrap(), Err("Session expired"));
    }

    #[test]
    fn nodes_relay_selection_consumes_input_and_revocation_invalidates_pending_pair() {
        let relay = Relay::default();
        let select = "/api/desktop-nodes/select";
        let target = br#"{"projectId":89,"instanceId":4197}"#;
        let origin = "http://127.0.0.1:12345";
        assert_eq!(relay.command(select, target, origin).err().unwrap().0, 403);
        relay.user_input();
        let first = relay.command(select, target, origin).unwrap();
        assert!(first.state == Phase::AwaitingBrowser);
        assert_eq!(relay.command(select, target, origin).err().unwrap().0, 403);
        relay.user_input();
        let second = relay.command(select, target, origin).unwrap();
        assert_ne!(first.selection_id, second.selection_id);
        let pair = |selection| {
            serde_json::to_vec(&json!({"selectionId":selection,"browserId":Uuid::new_v4()}))
                .unwrap()
        };
        let stale = relay.command("/api/desktop-nodes/pair", &pair(first.selection_id), origin);
        assert_eq!(stale.err().unwrap().0, 409);
        relay.revoke("Panel context changed");
        assert!(!relay.update(second.selection_id.unwrap(), |s| s.state = Phase::Ready));
        assert_eq!(
            relay
                .command(
                    "/api/desktop-nodes/pair",
                    &pair(second.selection_id),
                    origin
                )
                .err()
                .unwrap()
                .0,
            409
        );
        assert!(relay.status().state == Phase::Detached);
        for bad in [
            br#"{"projectId":89,"instanceId":4198}"#.as_slice(),
            br#"{"projectId":89,"instanceId":4197,"url":"https://other.invalid"}"#.as_slice(),
        ] {
            relay.user_input();
            assert_eq!(relay.command(select, bad, origin).err().unwrap().0, 400);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn awaiting_browser_expires_in_status_and_pair() {
        for check_status_first in [true, false] {
            let relay = Relay::default();
            relay.user_input();
            let selected = relay
                .command(
                    "/api/desktop-nodes/select",
                    br#"{"projectId":89,"instanceId":4197}"#,
                    "http://127.0.0.1:12345",
                )
                .unwrap();
            tokio::time::advance(PAIRING - Duration::from_millis(1)).await;
            assert!(relay.status().state == Phase::AwaitingBrowser);
            tokio::time::advance(Duration::from_millis(1)).await;
            if check_status_first {
                assert!(relay.status().state == Phase::Detached);
            }
            let pair = serde_json::to_vec(&json!({
                "selectionId": selected.selection_id, "browserId": Uuid::new_v4()
            }))
            .unwrap();
            assert_eq!(
                relay
                    .command("/api/desktop-nodes/pair", &pair, "http://127.0.0.1:12345")
                    .err(),
                Some((409, "Selection expired or already paired"))
            );
            let expired = relay.status();
            assert!(expired.state == Phase::Detached);
            assert_eq!(expired.reason, Some("Selection expired"));
            assert!(expired.selection_id.is_none());
            assert!(!relay.update(selected.selection_id.unwrap(), |s| s.state = Phase::Ready));
        }
    }

    #[test]
    fn display_rows_enforces_row_and_utf16_field_bounds() {
        let row = json!({"name":"node", "agent":{"state":"active"}});
        assert_eq!(
            display_rows(&json!({"data": vec![row.clone(); 2048]}).to_string())
                .unwrap()
                .len(),
            2048
        );
        assert!(display_rows(&json!({"data": vec![row; 2049]}).to_string()).is_none());
        for field in ["name", "status"] {
            for (value, valid) in [
                ("a".repeat(256), true),
                ("a".repeat(257), false),
                ("😀".repeat(128), true),
                ("😀".repeat(129), false),
                (String::new(), false),
            ] {
                let mut row = json!({"name":"node", "status":"active"});
                row[field] = json!(value);
                assert_eq!(
                    display_rows(&json!({"data":[row]}).to_string()).is_some(),
                    valid
                );
            }
        }
        for invalid in [
            "null",
            "{broken",
            r#"{"data":{}}"#,
            r#"{"data":[null]}"#,
            r#"{"data":[{"name":"node","agent":{"state":""},"status":"active"}]}"#,
        ] {
            assert!(display_rows(invalid).is_none());
        }
    }

    #[test]
    fn nodes_relay_projects_only_the_ordered_display_fields() {
        let rows = display_rows(r#"{"data":[{"name":"b","agent":{"state":"active"},"unrelated":42},{"name":"a","status":"offline"}]}"#).unwrap();
        assert_eq!(
            serde_json::to_string(&rows).unwrap(),
            r#"[{"name":"b","state":"active"},{"name":"a","state":"offline"}]"#
        );
        assert!(display_rows(r#"{"data":[{"name":"missing state"}]}"#).is_none());
        assert!(display_rows(r#"{"data":[]}"#).unwrap().is_empty());
    }
}
