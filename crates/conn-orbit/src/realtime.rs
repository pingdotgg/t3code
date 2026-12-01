//! Live Tasks updates: Orbit Relay (NATS `EVENTS` over WSS) or Orbit's Reverb (Pusher protocol
//! 7), plus a 30 s poll.
//!
//! Port of `packages/client-runtime/src/orbitGateway/tasksRealtime.ts` and
//! `realtimeSubscription.ts`. The flow:
//!
//! 1. `GET /api/v1/realtime` (root call) gives `{ url, key, relay_url? }`.
//! 2. With a `relay_url` (`wss://` only), record events come from this connection's `EVENTS`
//!    consumer (`orbit_relay::client::RelayClient::events`) over NATS on a WebSocket, with the
//!    platform TLS verifier. The Gateway knows the caller by its WireGuard peer, so no
//!    credential is sent. The Reverb socket still opens, for the private profile channel only.
//! 3. Without one, the socket opens at `{url}/app/{key}?protocol=7&client=conn&version=1`. On
//!    `pusher:connection_established`, `POST /api/v1/broadcasting/auth` signs
//!    `{ socket_id, channel_name: "private-orbit" }`; the socket then sends `pusher:subscribe`.
//! 4. Once the relay consumer opens or `pusher_internal:subscription_succeeded` arrives the
//!    follower is `Live`, and task notices become [`TasksInvalidation`]s, coalesced over 250 ms.
//!
//! `private-conn-profile.<key>` (from `GET /api/v1/conn/me`) stays on Reverb in both modes, as
//! Orbit's relay slice keeps it there.
//!
//! Notices only invalidate: the read that follows is authoritative. A full list refresh also runs
//! every 30 s, live or not, because metric-only changes emit no event. While not live, every
//! second tick tries to connect again.

use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use orbit_relay::client::{EventSubscription, RelayClient};
use orbit_relay::events::{EventEnvelope, RecordEventType, RecordId};
use serde_json::{Map, Value, json};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, connect_async_tls_with_config,
};
use url::Url;

use super::client::{OrbitTasksClient, TasksInvalidation};
use super::gateway::{GatewayMethod, GatewayRequest, GatewayTransport, platform_tls_config};

/// How often the follower reads the whole list again.
pub const ORBIT_TASKS_REFRESH: Duration = Duration::from_secs(30);
const BATCH: Duration = Duration::from_millis(250);
const HANDSHAKE: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const CHANNEL: &str = "private-orbit";
/// Relay events buffered between the subscription task and the follower: bounded, so a slow
/// follower slows the pulls instead of growing a queue.
const RELAY_BUFFER: usize = 64;
/// The first wait before the profile channel's authorization or subscription is tried again;
/// each failure doubles it, up to [`PROFILE_RETRY_MAX`].
const PROFILE_RETRY_MIN: Duration = Duration::from_secs(2);
const PROFILE_RETRY_MAX: Duration = Duration::from_secs(60);
/// How long a sent profile `pusher:subscribe` may wait for Reverb's
/// `pusher_internal:subscription_succeeded` before it counts as failed and is retried.
const PROFILE_ACK_TIMEOUT: Duration = Duration::from_secs(10);

/// The follower's clock: the poll period, the profile retry backoff and the profile
/// acknowledgement deadline. Tests shorten it.
#[derive(Debug, Clone, Copy)]
struct Timing {
    refresh: Duration,
    profile_retry_min: Duration,
    profile_retry_max: Duration,
    profile_ack_timeout: Duration,
}

impl Timing {
    const LIVE: Self = Self {
        refresh: ORBIT_TASKS_REFRESH,
        profile_retry_min: PROFILE_RETRY_MIN,
        profile_retry_max: PROFILE_RETRY_MAX,
        profile_ack_timeout: PROFILE_ACK_TIMEOUT,
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TasksLiveStatus {
    Connecting,
    Live,
    Polling,
}

/// App-wide Orbit Gateway realtime notice delivered over the shared `private-orbit` Reverb
/// WebSocket so Nodes, Instances, and profiles stay fresh in the background without polling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OrbitRealtimeEvent {
    /// A Node or Instance was created, updated, woken, stopped, deployed, or removed.
    FleetChanged,
    /// A Conn profile document changed on another device.
    ProfileChanged,
}

/// Classifies non-task `private-orbit` Reverb events into app-wide invalidations.
#[must_use]
pub fn orbit_realtime_event(event: &str) -> Option<OrbitRealtimeEvent> {
    match event {
        "node.created"
        | "node.updated"
        | "node.deleted"
        | "instance.created"
        | "instance.updated"
        | "instance.deleted"
        | "conn.environment.updated"
        | "conn.environment.registered"
        | "conn.environment.removed" => Some(OrbitRealtimeEvent::FleetChanged),
        "conn.profile.updated" | "profile.updated" => Some(OrbitRealtimeEvent::ProfileChanged),
        other if other.starts_with("deployment.") => Some(OrbitRealtimeEvent::FleetChanged),
        _ => None,
    }
}

/// A JSON object, also from a string that holds one (Pusher double-encodes `data`).
fn realtime_object(value: &Value) -> Option<Map<String, Value>> {
    match value {
        Value::String(text) => realtime_object(&serde_json::from_str(text).ok()?),
        Value::Object(map) => Some(map.clone()),
        _ => None,
    }
}

/// The invalidation a channel event asks for, if any.
pub fn orbit_task_notice(event: &str, data: &Value) -> Option<TasksInvalidation> {
    if event == "tasks.updated" {
        return Some(TasksInvalidation::List);
    }
    let payload = realtime_object(data)?;
    let id = match event {
        "agent_thread.updated" => payload.get("task_group_id"),
        "task_group.updated" | "task_group.created" => payload.get("id"),
        _ => None,
    }?;
    // `Number.isSafeInteger(id) && id > 0`.
    let id = id
        .as_i64()
        .filter(|id| *id > 0 && *id <= 9_007_199_254_740_991)?;
    Some(TasksInvalidation::Task(id))
}

/// The invalidation a relay record event asks for, if any: the same rules as the Reverb
/// event of the same name, read from the envelope's `data`. A task group's own record ID
/// stands in when its `data` has none.
pub fn relay_task_notice(event: &EventEnvelope) -> Option<TasksInvalidation> {
    let name = event.event_type.as_str();
    orbit_task_notice(name, &event.data).or_else(|| match (event.event_type, &event.id) {
        (
            RecordEventType::TaskGroupCreated | RecordEventType::TaskGroupUpdated,
            RecordId::Integer(id),
        ) => orbit_task_notice(name, &json!({ "id": id })),
        _ => None,
    })
}

/// The app-wide notice a relay record event asks for, if any.
pub fn relay_realtime_event(event: &EventEnvelope) -> Option<OrbitRealtimeEvent> {
    orbit_realtime_event(event.event_type.as_str())
}

/// The relay URL that `GET /realtime` names. `Ok(None)` when it names none (absent or
/// `null`): Reverb then carries the events. Any other value must be a `wss://` URL with a host,
/// no user info, no query and no fragment, or it is refused (`Err`): never a plain socket.
/// async-nats logs its server address with the query, so a token there would leak.
pub fn relay_endpoint(config: &Map<String, Value>) -> Result<Option<Url>, RelayUrlError> {
    let raw = match config.get("relay_url") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(raw)) => raw,
        Some(_) => return Err(RelayUrlError),
    };
    let url = Url::parse(raw.trim()).map_err(|_| RelayUrlError)?;
    if url.scheme() != "wss"
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(RelayUrlError);
    }
    Ok(Some(url))
}

/// A `relay_url` that is present but not a usable `wss://` URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("relay_url is not a wss:// URL")]
pub struct RelayUrlError;

/// The record events of one relay subscription.
pub trait RelayEvents: Send {
    /// The next event; `Ok(None)` or `Err` end the subscription.
    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<EventEnvelope>, String>>;
}

/// Opens a relay subscription at a `wss://` URL. Tests swap in a scripted one.
pub type RelayOpener =
    Arc<dyn Fn(Url) -> BoxFuture<'static, Result<Box<dyn RelayEvents>, String>> + Send + Sync>;

/// The live relay: the `EVENTS` consumer and the flag async-nats raises when the socket drops.
struct NatsEvents {
    subscription: EventSubscription,
    lost: watch::Receiver<bool>,
}

impl RelayEvents for NatsEvents {
    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<EventEnvelope>, String>> {
        Box::pin(async move {
            loop {
                tokio::select! {
                    _ = self.lost.wait_for(|lost| *lost) => return Err("relay disconnected".into()),
                    next = self.subscription.next() => match next {
                        Ok(Some((sequenced, _))) => return Ok(Some(sequenced.event)),
                        Ok(None) => return Ok(None),
                        // A record type this build does not know (Orbit adds them) or a body it
                        // cannot read: skip that one event, keep the stream.
                        Err(error) if error.is::<serde_json::Error>() => {}
                        Err(error) => return Err(error.to_string()),
                    },
                }
            }
        })
    }
}

/// How often async-nats may reconnect on its own after a disconnect. The follower drops the
/// client at the first `Disconnected`, but async-nats's connection task keeps reconnecting
/// without reading its command channel, so a dropped client cannot stop it: only this bound
/// does. Its count restarts at each successful connect. `0` would mean unlimited.
const RELAY_MAX_RECONNECTS: usize = 1;

/// The connect options of a relay client: `tls` for `wss://` (async-nats uses it as given,
/// reads no system roots, and refuses a server that does not offer TLS), on top of
/// [`relay_policy`].
fn relay_connect_options(
    tls: rustls::ClientConfig,
    lost: watch::Sender<bool>,
) -> async_nats::ConnectOptions {
    relay_policy(lost).tls_client_config(tls)
}

/// Everything but TLS: only the URL the Gateway named (a server the broker advertises could be
/// `ws://`), the reconnect bound, and `lost` raised when the socket drops or the client closes.
fn relay_policy(lost: watch::Sender<bool>) -> async_nats::ConnectOptions {
    async_nats::ConnectOptions::new()
        .ignore_discovered_servers()
        .connection_timeout(HANDSHAKE)
        .max_reconnects(RELAY_MAX_RECONNECTS)
        .name("conn")
        .event_callback(move |event| {
            if matches!(
                event,
                async_nats::Event::Disconnected | async_nats::Event::Closed
            ) {
                lost.send_replace(true);
            }
            std::future::ready(())
        })
}

/// Connects to the relay with the platform TLS verifier and opens this connection's `EVENTS`
/// consumer. The Gateway admits the caller by its WireGuard peer: no credential.
fn open_nats_relay(url: Url) -> BoxFuture<'static, Result<Box<dyn RelayEvents>, String>> {
    Box::pin(async move {
        let tls = platform_tls_config().map_err(|e| e.to_string())?;
        let (lost_tx, lost) = watch::channel(false);
        let client = relay_connect_options(tls, lost_tx)
            .connect(url.as_str())
            .await
            .map_err(|e| e.to_string())?;
        let subscription = RelayClient::new(client)
            .events()
            .await
            .map_err(|e| e.to_string())?;
        Ok(Box::new(NatsEvents { subscription, lost }) as Box<dyn RelayEvents>)
    })
}

/// What the relay task tells the follower.
#[derive(Debug)]
enum RelayItem {
    Open,
    Event(EventEnvelope),
}

/// A running relay subscription. Its own task pulls, so the follower's `select!` never drops a
/// pull half way (the consumer does not redeliver). Dropping it stops the task and the client.
struct RelayFeed {
    items: mpsc::Receiver<RelayItem>,
    task: JoinHandle<()>,
}

impl Drop for RelayFeed {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl RelayFeed {
    fn spawn(opener: &RelayOpener, url: Url) -> Self {
        let (sender, items) = mpsc::channel(RELAY_BUFFER);
        let open = opener(url);
        let task = tokio::spawn(async move {
            let Ok(Ok(mut events)) = timeout(HANDSHAKE, open).await else {
                return;
            };
            if sender.send(RelayItem::Open).await.is_err() {
                return;
            }
            while let Ok(Some(event)) = events.next_event().await {
                if sender.send(RelayItem::Event(event)).await.is_err() {
                    return;
                }
            }
        });
        Self { items, task }
    }
}

/// A running follower. Dropping it stops the connection and the poll.
#[derive(Debug)]
pub struct TasksFollower {
    status: watch::Receiver<TasksLiveStatus>,
    events: broadcast::Sender<OrbitRealtimeEvent>,
    profile_channel: watch::Sender<Option<String>>,
    task: JoinHandle<()>,
}

impl TasksFollower {
    /// The current status, and changes to it.
    pub fn status(&self) -> watch::Receiver<TasksLiveStatus> {
        self.status.clone()
    }

    /// Subscribes to app-wide Orbit Gateway notices (`FleetChanged`, `ProfileChanged`) arriving
    /// on the shared Reverb WebSocket (`private-orbit` + the bound `private-conn-profile.<key>`).
    pub fn subscribe_events(&self) -> broadcast::Receiver<OrbitRealtimeEvent> {
        self.events.subscribe()
    }

    /// Updates the private Conn profile channel (`private-conn-profile.<key>` returned by
    /// `GET /api/v1/conn/me`) so `conn.profile.updated` broadcasts arrive live without polling.
    pub fn set_profile_channel(&self, channel: Option<String>) {
        let normalized = channel
            .map(|c| c.trim().to_owned())
            .filter(|c| !c.is_empty());
        if *self.profile_channel.borrow() != normalized {
            let _ = self.profile_channel.send(normalized);
        }
    }
}

impl Drop for TasksFollower {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Starts following Orbit's Tasks (and app-wide Fleet/Profile notices) on `runtime`.
/// Keep one follower per app, shared by all views.
pub fn follow_orbit_tasks(
    runtime: &tokio::runtime::Handle,
    client: OrbitTasksClient,
) -> TasksFollower {
    follow_with_relay(runtime, client, Arc::new(open_nats_relay), Timing::LIVE)
}

/// [`follow_orbit_tasks`] with the relay connection and the clock supplied, for tests.
fn follow_with_relay(
    runtime: &tokio::runtime::Handle,
    client: OrbitTasksClient,
    relay_opener: RelayOpener,
    timing: Timing,
) -> TasksFollower {
    let (sender, status) = watch::channel(TasksLiveStatus::Connecting);
    let (events, _) = broadcast::channel(64);
    let (profile_channel_tx, profile_channel_rx) = watch::channel(None);
    let task = runtime.spawn(run(
        client,
        sender,
        events.clone(),
        profile_channel_rx,
        relay_opener,
        timing,
    ));
    TasksFollower {
        status,
        events,
        profile_channel: profile_channel_tx,
        task,
    }
}

pub(super) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// One root call; the `data` object of a 2xx answer (or the answer itself when it has none).
async fn request(
    transport: &dyn GatewayTransport,
    path: &str,
    body: Option<Value>,
) -> Option<Map<String, Value>> {
    let request = GatewayRequest {
        method: if body.is_some() {
            GatewayMethod::Post
        } else {
            GatewayMethod::Get
        },
        body: body.map(|body| body.to_string()),
        timeout: Some(REQUEST_TIMEOUT),
        ..GatewayRequest::get(path).at_root()
    };
    let response = transport.send(request).await.ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    let envelope = realtime_object(&Value::String(response.body))?;
    envelope
        .get("data")
        .and_then(realtime_object)
        .or(Some(envelope))
}

/// One `/api/v1/conn/*` call (for example `POST /api/v1/conn/broadcasting/auth` to sign a
/// `private-conn-profile.<key>` channel).
async fn conn_request(
    transport: &dyn GatewayTransport,
    path: &str,
    body: Option<Value>,
) -> Option<Map<String, Value>> {
    let request = GatewayRequest {
        method: if body.is_some() {
            GatewayMethod::Post
        } else {
            GatewayMethod::Get
        },
        body: body.map(|body| body.to_string()),
        timeout: Some(REQUEST_TIMEOUT),
        ..GatewayRequest::get(path)
    };
    let response = transport.send(request).await.ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    let envelope = realtime_object(&Value::String(response.body))?;
    envelope
        .get("data")
        .and_then(realtime_object)
        .or(Some(envelope))
}

/// The socket URL from `GET /realtime`.
pub fn realtime_socket_url(config: &Map<String, Value>) -> Option<Url> {
    let base = config.get("url")?.as_str()?;
    let key = config.get("key")?.as_str()?;
    let mut url = Url::parse(base).ok()?;
    if !matches!(url.scheme(), "ws" | "wss") {
        return None;
    }
    url.set_path(&format!("/app/{}", encode_component(key)));
    url.set_query(Some("protocol=7&client=conn&version=1"));
    Some(url)
}

/// Discovery plus the Reverb handshake, for the live check in `lib.rs`.
#[cfg(test)]
pub(super) async fn open_socket(transport: &dyn GatewayTransport) -> Option<Socket> {
    let config = request(transport, "/realtime", None).await?;
    open_reverb(&config).await
}

/// Opens the Reverb socket that `config` (`GET /realtime`) names.
async fn open_reverb(config: &Map<String, Value>) -> Option<Socket> {
    let url = realtime_socket_url(config)?;
    // Use the shared Apple/OS platform TLS verifier so `wss://` Reverb connections trust the Orbit
    // root CA on both macOS and iOS. `tokio-tungstenite` ignores the connector for plain `ws://`.
    let connector = Connector::Rustls(Arc::new(platform_tls_config().ok()?));
    let (socket, _) = timeout(
        HANDSHAKE,
        connect_async_tls_with_config(url.as_str(), None, false, Some(connector)),
    )
    .await
    .ok()?
    .ok()?;
    Some(socket)
}

async fn next_relay(relay: &mut Option<RelayFeed>) -> Option<RelayItem> {
    match relay {
        Some(relay) => relay.items.recv().await,
        None => std::future::pending().await,
    }
}

async fn next_message(socket: &mut Option<Socket>) -> Option<Result<Message, ()>> {
    match socket {
        Some(socket) => socket.next().await.map(|item| item.map_err(|_| ())),
        None => std::future::pending().await,
    }
}

async fn sleep_until_some(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

struct Follow {
    client: OrbitTasksClient,
    transport: Arc<dyn GatewayTransport>,
    status: watch::Sender<TasksLiveStatus>,
    events: broadcast::Sender<OrbitRealtimeEvent>,
    relay_opener: RelayOpener,
    timing: Timing,
    /// Whether the Gateway named a relay at the last `GET /realtime`: record events then come
    /// from `relay`, and the Reverb socket carries the profile channel only.
    relay_mode: bool,
    relay: Option<RelayFeed>,
    socket: Option<Socket>,
    socket_id: Option<String>,
    desired_profile_channel: Option<String>,
    /// The profile channel Reverb acknowledged (`pusher_internal:subscription_succeeded`).
    /// Profile notices count only on this one.
    subscribed_profile_channel: Option<String>,
    /// The profile channel a `pusher:subscribe` went out for, still waiting for its
    /// acknowledgement until `profile_ack_deadline`.
    pending_profile_channel: Option<String>,
    profile_ack_deadline: Option<Instant>,
    /// When to try the profile channel again after a failed authorization or subscription.
    profile_retry_at: Option<Instant>,
    /// The wait before the next profile retry; doubles per failure, resets on success.
    profile_backoff: Duration,
    /// Record events flow: the relay consumer is open, or `private-orbit` is subscribed.
    live: bool,
    /// The Reverb socket can carry the profile channel: `private-orbit` is subscribed, or in
    /// relay mode the connection is established.
    reverb_ready: bool,
    handshake: Option<Instant>,
    batch: Option<TasksInvalidation>,
    fleet_dirty: bool,
    profile_dirty: bool,
    batch_at: Option<Instant>,
}

impl Follow {
    fn publish(&self, status: TasksLiveStatus) {
        self.status.send_replace(status);
    }

    fn enqueue(&mut self, target: TasksInvalidation) {
        self.batch = Some(match self.batch {
            None => target,
            Some(current) if current == target => current,
            Some(_) => TasksInvalidation::List,
        });
        if self.batch_at.is_none() {
            self.batch_at = Some(Instant::now() + BATCH);
        }
    }

    fn enqueue_orbit_event(&mut self, event: OrbitRealtimeEvent) {
        match event {
            OrbitRealtimeEvent::FleetChanged => self.fleet_dirty = true,
            OrbitRealtimeEvent::ProfileChanged => self.profile_dirty = true,
        }
        if self.batch_at.is_none() {
            self.batch_at = Some(Instant::now() + BATCH);
        }
    }

    fn flush(&mut self) {
        self.batch_at = None;
        if let Some(target) = self.batch.take() {
            self.client.invalidate(target);
        }
        if std::mem::take(&mut self.fleet_dirty) {
            let _ = self.events.send(OrbitRealtimeEvent::FleetChanged);
        }
        if std::mem::take(&mut self.profile_dirty) {
            let _ = self.events.send(OrbitRealtimeEvent::ProfileChanged);
        }
    }

    /// Closes the Reverb socket and forgets its subscriptions.
    fn drop_socket(&mut self) {
        self.socket = None;
        self.socket_id = None;
        self.subscribed_profile_channel = None;
        self.pending_profile_channel = None;
        self.profile_ack_deadline = None;
        self.reverb_ready = false;
        self.handshake = None;
        // A new socket subscribes the profile channel again once it is established.
        self.profile_retry_at = None;
    }

    /// Reverb never acknowledged the profile `pusher:subscribe` while the socket stayed
    /// open: drop the attempt and try again after the backoff.
    async fn profile_ack_expired(&mut self) {
        self.profile_ack_deadline = None;
        let Some(pending) = self.pending_profile_channel.take() else {
            return;
        };
        let unsubscribe = json!({
            "event": "pusher:unsubscribe",
            "data": { "channel": pending },
        });
        self.send(unsubscribe).await;
        if self.socket.is_some() {
            self.retry_profile_later();
        }
    }

    /// The profile channel's authorization or subscription failed: try again after the
    /// backoff, which doubles up to its bound.
    fn retry_profile_later(&mut self) {
        self.profile_retry_at = Some(Instant::now() + self.profile_backoff);
        self.profile_backoff = (self.profile_backoff * 2).min(self.timing.profile_retry_max);
    }

    /// No realtime at all: poll until the next attempt.
    fn fallback(&mut self) {
        self.drop_socket();
        self.relay = None;
        self.live = false;
        self.publish(TasksLiveStatus::Polling);
    }

    /// The Reverb socket failed. In relay mode only the profile channel goes with it; the
    /// relay keeps the record events live.
    fn socket_failed(&mut self) {
        if self.relay_mode {
            self.drop_socket();
        } else {
            self.fallback();
        }
    }

    /// The relay failed or refused: record events wait for the next attempt. The Reverb
    /// socket stays for the profile channel; it never takes over `private-orbit` while the
    /// Gateway names a relay.
    fn relay_failed(&mut self) {
        self.relay = None;
        if self.relay_mode {
            self.live = false;
            self.publish(TasksLiveStatus::Polling);
        }
    }

    async fn sync_profile_subscription(&mut self) {
        if !self.reverb_ready {
            return;
        }
        let Some(socket_id) = self.socket_id.clone() else {
            return;
        };
        // The channel this socket is on or waiting for: a pending one has its own deadline.
        let current = self
            .subscribed_profile_channel
            .as_ref()
            .or(self.pending_profile_channel.as_ref());
        if current == self.desired_profile_channel.as_ref() {
            if self.pending_profile_channel.is_none() {
                self.profile_retry_at = None;
            }
            return;
        }
        self.profile_ack_deadline = None;
        let previous = self
            .subscribed_profile_channel
            .take()
            .into_iter()
            .chain(self.pending_profile_channel.take());
        for old in previous.collect::<Vec<_>>() {
            let unsubscribe = json!({
                "event": "pusher:unsubscribe",
                "data": { "channel": old },
            });
            self.send(unsubscribe).await;
        }
        if !self.reverb_ready {
            return;
        }
        let Some(next) = self.desired_profile_channel.clone() else {
            return;
        };
        let body = json!({ "socket_id": socket_id, "channel_name": next });
        let auth = conn_request(&*self.transport, "/broadcasting/auth", Some(body)).await;
        if let Some(signature) = auth
            .as_ref()
            .and_then(|a| a.get("auth"))
            .and_then(Value::as_str)
        {
            let subscribe = json!({
                "event": "pusher:subscribe",
                "data": { "channel": next, "auth": signature },
            });
            self.pending_profile_channel = Some(next);
            self.profile_ack_deadline = Some(Instant::now() + self.timing.profile_ack_timeout);
            self.send(subscribe).await;
        } else {
            // The Gateway did not sign it (unreachable, or the key is rotating): the socket
            // and the relay stay, and the profile channel is tried again.
            self.retry_profile_later();
        }
    }

    /// Whether [`Follow::connect`] has anything to open: the Reverb socket, or in relay mode a
    /// relay that is neither live nor opening. A Reverb socket that is still subscribing is
    /// left to its handshake deadline.
    fn needs_connect(&self) -> bool {
        self.socket.is_none() || (self.relay_mode && !self.live && self.relay.is_none())
    }

    /// Reads `GET /realtime` and opens what is missing: the relay (when it names one) or
    /// `private-orbit` on Reverb, and the Reverb socket.
    async fn connect(&mut self) {
        if !self.needs_connect() {
            return;
        }
        let Some(config) = request(&*self.transport, "/realtime", None).await else {
            // Discovery failed. A Reverb socket that still works stays: in relay mode it is the
            // profile channel's only path. Record events wait for the next attempt.
            if !self.live {
                self.relay = None;
                self.publish(TasksLiveStatus::Polling);
            }
            return;
        };
        let relay = relay_endpoint(&config);
        let relay_mode = relay != Ok(None);
        if relay_mode != self.relay_mode {
            // The transport for record events changed: start over on it. A Reverb socket
            // opened for the other mode subscribed other channels.
            self.relay_mode = relay_mode;
            self.relay = None;
            self.live = false;
            self.drop_socket();
        }
        match relay {
            Ok(Some(url)) => {
                if !self.live && self.relay.is_none() {
                    self.relay = Some(RelayFeed::spawn(&self.relay_opener, url));
                }
            }
            Err(RelayUrlError) => self.relay_failed(),
            Ok(None) => {}
        }
        if self.socket.is_none() {
            match open_reverb(&config).await {
                Some(socket) => {
                    self.socket = Some(socket);
                    self.socket_id = None;
                    self.subscribed_profile_channel = None;
                    self.pending_profile_channel = None;
                    self.profile_ack_deadline = None;
                    self.reverb_ready = false;
                    self.handshake = Some(Instant::now() + HANDSHAKE);
                }
                None => self.socket_failed(),
            }
        }
    }

    async fn send(&mut self, value: Value) {
        let sent = match &mut self.socket {
            Some(socket) => socket.send(Message::text(value.to_string())).await.is_ok(),
            None => return,
        };
        if !sent {
            self.socket_failed();
        }
    }

    /// The relay consumer opened, or brought a record event.
    fn handle_relay(&mut self, item: RelayItem) {
        match item {
            RelayItem::Open => {
                self.live = true;
                self.publish(TasksLiveStatus::Live);
                self.enqueue(TasksInvalidation::List);
            }
            RelayItem::Event(event) => {
                if let Some(target) = relay_task_notice(&event) {
                    self.enqueue(target);
                }
                if let Some(orbit_event) = relay_realtime_event(&event) {
                    self.enqueue_orbit_event(orbit_event);
                }
            }
        }
    }

    async fn handle(&mut self, text: &str) {
        let Some(message) = realtime_object(&Value::String(text.to_owned())) else {
            return;
        };
        let event = message
            .get("event")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let channel = message.get("channel").and_then(Value::as_str);
        let raw_data = message.get("data").cloned().unwrap_or(Value::Null);
        let data = realtime_object(&raw_data);
        match event {
            "pusher:ping" => {
                self.send(json!({ "event": "pusher:pong", "data": {} }))
                    .await
            }
            "pusher:connection_established" => {
                let Some(socket_id) = data
                    .as_ref()
                    .and_then(|d| d.get("socket_id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                else {
                    return;
                };
                self.socket_id = Some(socket_id.clone());
                if self.relay_mode {
                    // Record events come from the relay: this socket carries the profile
                    // channel only.
                    self.handshake = None;
                    self.reverb_ready = true;
                    self.sync_profile_subscription().await;
                    return;
                }
                let body = json!({ "socket_id": socket_id, "channel_name": CHANNEL });
                let auth = request(&*self.transport, "/broadcasting/auth", Some(body)).await;
                match auth
                    .as_ref()
                    .and_then(|a| a.get("auth"))
                    .and_then(Value::as_str)
                {
                    Some(signature) => {
                        let subscribe = json!({
                            "event": "pusher:subscribe",
                            "data": { "channel": CHANNEL, "auth": signature },
                        });
                        self.send(subscribe).await;
                    }
                    None => self.fallback(),
                }
            }
            "pusher_internal:subscription_succeeded"
                if !self.relay_mode && channel == Some(CHANNEL) =>
            {
                self.handshake = None;
                self.live = true;
                self.reverb_ready = true;
                self.publish(TasksLiveStatus::Live);
                self.enqueue(TasksInvalidation::List);
                self.sync_profile_subscription().await;
            }
            "pusher_internal:subscription_succeeded"
                if channel.is_some() && channel == self.pending_profile_channel.as_deref() =>
            {
                self.subscribed_profile_channel = self.pending_profile_channel.take();
                self.profile_ack_deadline = None;
                self.profile_backoff = self.timing.profile_retry_min;
                self.profile_retry_at = None;
            }
            "pusher_internal:subscription_succeeded"
                if channel.is_some() && channel == self.subscribed_profile_channel.as_deref() => {}
            "pusher:subscription_error"
                if channel.is_some()
                    && (channel == self.pending_profile_channel.as_deref()
                        || channel == self.subscribed_profile_channel.as_deref()) =>
            {
                // Profile channel key may have expired or rotated; clear it without dropping
                // `private-orbit`, and try it again after the backoff.
                self.subscribed_profile_channel = None;
                self.pending_profile_channel = None;
                self.profile_ack_deadline = None;
                self.retry_profile_later();
            }
            "pusher:error" | "pusher:subscription_error" => self.socket_failed(),
            _ if !self.relay_mode && self.live && channel == Some(CHANNEL) && !event.is_empty() => {
                if let Some(target) = orbit_task_notice(event, &raw_data) {
                    self.enqueue(target);
                }
                if let Some(orbit_event) = orbit_realtime_event(event) {
                    self.enqueue_orbit_event(orbit_event);
                }
            }
            _ if self.reverb_ready
                && channel.is_some()
                && channel == self.subscribed_profile_channel.as_deref()
                && !event.is_empty() =>
            {
                if let Some(orbit_event) = orbit_realtime_event(event) {
                    self.enqueue_orbit_event(orbit_event);
                }
            }
            _ => {}
        }
    }
}

async fn run(
    client: OrbitTasksClient,
    status: watch::Sender<TasksLiveStatus>,
    events: broadcast::Sender<OrbitRealtimeEvent>,
    mut profile_channel_rx: watch::Receiver<Option<String>>,
    relay_opener: RelayOpener,
    timing: Timing,
) {
    let transport = client.transport();
    let initial_profile_channel = profile_channel_rx.borrow().clone();
    let mut follow = Follow {
        client,
        transport,
        status,
        events,
        relay_opener,
        timing,
        relay_mode: false,
        relay: None,
        socket: None,
        socket_id: None,
        desired_profile_channel: initial_profile_channel,
        subscribed_profile_channel: None,
        pending_profile_channel: None,
        profile_ack_deadline: None,
        profile_retry_at: None,
        profile_backoff: timing.profile_retry_min,
        live: false,
        reverb_ready: false,
        handshake: None,
        batch: None,
        fleet_dirty: false,
        profile_dirty: false,
        batch_at: None,
    };
    follow.publish(TasksLiveStatus::Connecting);
    follow.connect().await;
    let mut next_tick = Instant::now() + timing.refresh;
    let mut cycles: u64 = 0;
    loop {
        tokio::select! {
            message = next_message(&mut follow.socket) => match message {
                Some(Ok(Message::Text(text))) => follow.handle(text.as_str()).await,
                Some(Ok(Message::Close(_)) | Err(())) | None => follow.socket_failed(),
                Some(Ok(_)) => {}
            },
            item = next_relay(&mut follow.relay) => match item {
                Some(item) => follow.handle_relay(item),
                None => follow.relay_failed(),
            },
            changed = profile_channel_rx.changed() => {
                if changed.is_ok() {
                    follow.desired_profile_channel = profile_channel_rx.borrow().clone();
                    // A new key starts a fresh backoff.
                    follow.profile_backoff = follow.timing.profile_retry_min;
                    follow.profile_retry_at = None;
                    follow.sync_profile_subscription().await;
                }
            }
            () = sleep_until_some(follow.profile_ack_deadline) => {
                follow.profile_ack_expired().await;
            }
            () = sleep_until_some(follow.profile_retry_at) => {
                follow.profile_retry_at = None;
                follow.sync_profile_subscription().await;
            }
            () = sleep_until_some(follow.batch_at) => follow.flush(),
            () = sleep_until_some(follow.handshake) => follow.socket_failed(),
            () = sleep_until(next_tick) => {
                follow.enqueue(TasksInvalidation::List);
                follow.flush();
                cycles += 1;
                if follow.needs_connect() && cycles.is_multiple_of(2) {
                    follow.connect().await;
                }
                next_tick += timing.refresh;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    use super::super::gateway::{GatewayError, GatewayResponse};
    use super::*;

    #[test]
    fn classifies_fleet_and_profile_reverb_events() {
        assert_eq!(
            orbit_realtime_event("node.updated"),
            Some(OrbitRealtimeEvent::FleetChanged)
        );
        assert_eq!(
            orbit_realtime_event("instance.updated"),
            Some(OrbitRealtimeEvent::FleetChanged)
        );
        assert_eq!(
            orbit_realtime_event("deployment.finished"),
            Some(OrbitRealtimeEvent::FleetChanged)
        );
        assert_eq!(
            orbit_realtime_event("conn.profile.updated"),
            Some(OrbitRealtimeEvent::ProfileChanged)
        );
        assert_eq!(orbit_realtime_event("tasks.updated"), None);
    }

    #[test]
    fn maps_only_task_notices_to_invalidations() {
        use TasksInvalidation::{List, Task};
        assert_eq!(
            orbit_task_notice("task_group.created", &json!({ "id": 1 })),
            Some(Task(1))
        );
        assert_eq!(
            orbit_task_notice("task_group.updated", &json!(json!({ "id": 2 }).to_string())),
            Some(Task(2))
        );
        assert_eq!(
            orbit_task_notice(
                "agent_thread.updated",
                &json!({ "id": 99, "task_group_id": 3, "task_id": 4 })
            ),
            Some(Task(3))
        );
        assert_eq!(
            orbit_task_notice("tasks.updated", &json!({ "enabled": false })),
            Some(List)
        );
        assert_eq!(
            orbit_task_notice("agent_thread.updated", &json!({ "task_id": 4 })),
            None
        );
        assert_eq!(orbit_task_notice("unrelated", &json!({ "id": 1 })), None);
        assert_eq!(
            orbit_task_notice("task_group.updated", &json!({ "id": "1" })),
            None
        );
    }

    #[test]
    fn builds_the_socket_url() {
        let config = realtime_object(&json!({ "url": "wss://reverb.orbit", "key": "a b" }));
        assert_eq!(
            config
                .as_ref()
                .and_then(realtime_socket_url)
                .map(|u| u.to_string())
                .as_deref(),
            Some("wss://reverb.orbit/app/a%20b?protocol=7&client=conn&version=1")
        );
        let http = realtime_object(&json!({ "url": "https://reverb.orbit", "key": "k" }));
        assert_eq!(http.as_ref().and_then(realtime_socket_url), None);
    }

    struct Reverb {
        url: String,
        seen: Mutex<Vec<GatewayRequest>>,
        relay_url: Option<Value>,
        /// `GET /realtime` answers 503 while set.
        fail_realtime: AtomicBool,
        realtime_calls: AtomicUsize,
        /// How many profile channel authorizations still answer 503.
        profile_auth_failures: AtomicUsize,
    }

    impl Reverb {
        fn new(url: String, relay_url: Option<Value>) -> Self {
            Self {
                url,
                seen: Mutex::new(Vec::new()),
                relay_url,
                fail_realtime: AtomicBool::new(false),
                realtime_calls: AtomicUsize::new(0),
                profile_auth_failures: AtomicUsize::new(0),
            }
        }

        fn profile_auths(&self) -> usize {
            self.seen
                .lock()
                .map(|seen| {
                    seen.iter()
                        .filter(|r| r.path == "/broadcasting/auth" && !r.root)
                        .count()
                })
                .unwrap_or_default()
        }
    }

    impl GatewayTransport for Reverb {
        fn send(
            &self,
            request: GatewayRequest,
        ) -> BoxFuture<'_, Result<GatewayResponse, GatewayError>> {
            let refused = if request.path == "/realtime" {
                self.realtime_calls.fetch_add(1, Ordering::SeqCst);
                self.fail_realtime.load(Ordering::SeqCst)
            } else if request.path == "/broadcasting/auth" && !request.root {
                self.profile_auth_failures
                    .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                    .is_ok()
            } else {
                false
            };
            if refused {
                if let Ok(mut seen) = self.seen.lock() {
                    seen.push(request);
                }
                return Box::pin(async {
                    Ok(GatewayResponse {
                        status: 503,
                        body: "{}".to_owned(),
                    })
                });
            }
            let body = if request.path == "/realtime" {
                let mut data = json!({ "url": self.url, "key": "test", "channel": "orbit" });
                if let Some(relay_url) = &self.relay_url {
                    data["relay_url"] = relay_url.clone();
                }
                json!({ "data": data })
            } else {
                json!({ "auth": "signed" })
            };
            if let Ok(mut seen) = self.seen.lock() {
                seen.push(request);
            }
            Box::pin(async move {
                Ok(GatewayResponse {
                    status: 200,
                    body: body.to_string(),
                })
            })
        }
    }

    fn frame(event: &str, data: Value, channel: Option<&str>) -> Message {
        let mut message = json!({ "event": event, "data": data.to_string() });
        if let Some(channel) = channel {
            message["channel"] = json!(channel);
        }
        Message::text(message.to_string())
    }

    #[tokio::test]
    async fn authenticates_the_private_channel_batches_bursts_and_disposes() {
        let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
            panic!("bind");
        };
        let Ok(address) = listener.local_addr() else {
            panic!("address");
        };
        let (subscribed_tx, subscribed_rx) = tokio::sync::oneshot::channel::<Value>();
        let server = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut socket) = accept_async(stream).await else {
                return;
            };
            let _ = socket
                .send(frame(
                    "pusher:connection_established",
                    json!({ "socket_id": "123.456" }),
                    None,
                ))
                .await;
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let value: Value = serde_json::from_str(text.as_str()).unwrap_or_default();
                if value["event"] == "pusher:subscribe" {
                    let _ = subscribed_tx.send(value);
                    break;
                }
            }
            let _ = socket
                .send(frame(
                    "pusher_internal:subscription_succeeded",
                    json!({}),
                    Some(CHANNEL),
                ))
                .await;
            for id in [7, 7, 8] {
                let _ = socket
                    .send(frame(
                        "task_group.updated",
                        json!({ "id": id }),
                        Some(CHANNEL),
                    ))
                    .await;
            }
            // Another channel's events never reach the board.
            let _ = socket
                .send(frame("tasks.updated", json!({}), Some("private-admin")))
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let transport = Arc::new(Reverb::new(format!("ws://{address}"), None));
        let client = OrbitTasksClient::new(transport.clone());
        let mut invalidations = client.subscribe();
        let follower = follow_orbit_tasks(&tokio::runtime::Handle::current(), client.clone());
        let mut status = follower.status();

        let subscribe = timeout(Duration::from_secs(5), subscribed_rx).await;
        let subscribe = subscribe.ok().and_then(Result::ok).unwrap_or_default();
        assert_eq!(subscribe["data"]["channel"], CHANNEL);
        assert_eq!(subscribe["data"]["auth"], "signed");
        let seen = transport.seen.lock().map(|s| s.clone()).unwrap_or_default();
        assert_eq!(seen.len(), 2);
        assert_eq!((seen[0].path.as_str(), seen[0].root), ("/realtime", true));
        assert_eq!(seen[1].method, GatewayMethod::Post);
        assert_eq!(
            seen[1]
                .body
                .as_deref()
                .and_then(|b| serde_json::from_str::<Value>(b).ok()),
            Some(json!({ "socket_id": "123.456", "channel_name": CHANNEL }))
        );

        let live = timeout(
            Duration::from_secs(5),
            status.wait_for(|s| *s == TasksLiveStatus::Live),
        )
        .await;
        assert!(live.is_ok_and(|r| r.is_ok()));
        // The subscription's own list refresh and the burst of notices coalesce into one read.
        let first = timeout(Duration::from_secs(2), invalidations.recv()).await;
        assert_eq!(
            first.ok().and_then(Result::ok),
            Some(TasksInvalidation::List)
        );
        let quiet = timeout(Duration::from_millis(600), invalidations.recv()).await;
        assert!(quiet.is_err(), "{quiet:?}");

        drop(follower);
        server.abort();
    }

    #[tokio::test]
    async fn falls_back_to_polling_when_realtime_is_unavailable() {
        struct Refusing;
        impl GatewayTransport for Refusing {
            fn send(
                &self,
                _: GatewayRequest,
            ) -> BoxFuture<'_, Result<GatewayResponse, GatewayError>> {
                Box::pin(async {
                    Ok(GatewayResponse {
                        status: 403,
                        body: "{}".to_owned(),
                    })
                })
            }
        }
        let client = OrbitTasksClient::new(Arc::new(Refusing));
        let follower = follow_orbit_tasks(&tokio::runtime::Handle::current(), client);
        let mut status = follower.status();
        let polling = timeout(
            Duration::from_secs(2),
            status.wait_for(|s| *s == TasksLiveStatus::Polling),
        )
        .await;
        assert!(polling.is_ok_and(|r| r.is_ok()));
    }

    #[tokio::test]
    async fn subscribes_to_private_profile_channel_and_emits_profile_changed() {
        let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
            panic!("bind");
        };
        let Ok(address) = listener.local_addr() else {
            panic!("address");
        };
        let profile_channel = "private-conn-profile.abcdef0123456789";
        let expected_channel = profile_channel.to_owned();
        let (profile_sub_tx, profile_sub_rx) = tokio::sync::oneshot::channel::<Value>();
        let server = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut socket) = accept_async(stream).await else {
                return;
            };
            let _ = socket
                .send(frame(
                    "pusher:connection_established",
                    json!({ "socket_id": "999.111" }),
                    None,
                ))
                .await;
            let mut tx = Some(profile_sub_tx);
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let value: Value = serde_json::from_str(text.as_str()).unwrap_or_default();
                if value["event"] == "pusher:subscribe" {
                    let ch = value["data"]["channel"].as_str().unwrap_or("").to_owned();
                    let _ = socket
                        .send(frame(
                            "pusher_internal:subscription_succeeded",
                            json!({}),
                            Some(ch.as_str()),
                        ))
                        .await;
                    if ch == expected_channel {
                        if let Some(sender) = tx.take() {
                            let _ = sender.send(value);
                        }
                        let _ = socket
                            .send(frame(
                                "conn.profile.updated",
                                json!({ "profile_id": 1, "version": 42 }),
                                Some(ch.as_str()),
                            ))
                            .await;
                    }
                }
            }
        });

        let transport = Arc::new(Reverb::new(format!("ws://{address}"), None));
        let client = OrbitTasksClient::new(transport.clone());
        let follower = follow_orbit_tasks(&tokio::runtime::Handle::current(), client);
        let mut events = follower.subscribe_events();
        follower.set_profile_channel(Some(profile_channel.to_owned()));

        let sub = timeout(Duration::from_secs(5), profile_sub_rx)
            .await
            .expect("profile subscribe timeout")
            .expect("profile subscribe frame");
        assert_eq!(sub["data"]["channel"], profile_channel);

        let ev = timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("profile changed timeout")
            .expect("profile changed event");
        assert_eq!(ev, OrbitRealtimeEvent::ProfileChanged);

        // Verify `/api/v1/conn/broadcasting/auth` (non-root) was used for the profile channel.
        let seen = transport.seen.lock().map(|s| s.clone()).unwrap_or_default();
        assert!(seen.iter().any(|req| {
            req.path == "/broadcasting/auth"
                && !req.root
                && req
                    .body
                    .as_deref()
                    .is_some_and(|b| b.contains(profile_channel))
        }));

        drop(follower);
        server.abort();
    }

    fn envelope(kind: &str, id: Value, data: Value) -> EventEnvelope {
        serde_json::from_value(json!({
            "type": kind, "id": id, "at": "2026-12-01T10:00:00+00:00", "data": data,
        }))
        .unwrap_or_else(|error| panic!("envelope {kind}: {error}"))
    }

    /// The relay's `EventEnvelope` (Orbit's `RecordBroadcast`) maps as the Reverb event of the
    /// same name.
    #[test]
    fn maps_relay_record_events_as_reverb_events() {
        use TasksInvalidation::{List, Task};
        let created = envelope(
            "task_group.created",
            json!(5),
            json!({ "id": 5, "status": "open" }),
        );
        assert_eq!(relay_task_notice(&created), Some(Task(5)));
        // The record ID stands in when `data` has none.
        let updated = envelope("task_group.updated", json!(6), json!({ "status": "done" }));
        assert_eq!(relay_task_notice(&updated), Some(Task(6)));
        let thread = envelope(
            "agent_thread.updated",
            json!(99),
            json!({ "id": 99, "task_group_id": 3, "task_id": 4, "state": "working" }),
        );
        assert_eq!(relay_task_notice(&thread), Some(Task(3)));
        let toggled = envelope("tasks.updated", json!(0), json!({ "enabled": true }));
        assert_eq!(relay_task_notice(&toggled), Some(List));
        let string_id = envelope("task_group.updated", json!("6"), json!({}));
        assert_eq!(relay_task_notice(&string_id), None);
        let comment = envelope(
            "task_comment.created",
            json!(1),
            json!({ "task_group_id": 3 }),
        );
        assert_eq!(relay_task_notice(&comment), None);
        for task_event in [&created, &updated, &thread, &toggled] {
            assert_eq!(relay_realtime_event(task_event), None);
        }

        for kind in [
            "node.created",
            "node.updated",
            "node.deleted",
            "instance.updated",
            "deployment.created",
            "deployment.updated",
            "conn.environment.updated",
        ] {
            let event = envelope(kind, json!(1), json!({}));
            assert_eq!(
                relay_realtime_event(&event),
                Some(OrbitRealtimeEvent::FleetChanged),
                "{kind}"
            );
            assert_eq!(relay_task_notice(&event), None, "{kind}");
        }
        let profile = envelope("conn.profile.updated", json!(1), json!({ "version": 2 }));
        assert_eq!(
            relay_realtime_event(&profile),
            Some(OrbitRealtimeEvent::ProfileChanged)
        );
        let process = envelope("process.status", json!(1), json!({}));
        assert_eq!(relay_realtime_event(&process), None);
        assert_eq!(relay_task_notice(&process), None);
    }

    /// Every record type orbit-relay knows decodes: the follower reads `type` through it.
    #[test]
    fn record_event_types_round_trip() {
        for kind in [
            RecordEventType::TaskGroupCreated,
            RecordEventType::AgentThreadUpdated,
            RecordEventType::TasksUpdated,
            RecordEventType::ConnProfileUpdated,
        ] {
            let event = envelope(kind.as_str(), json!(1), json!({}));
            assert_eq!(event.event_type, kind);
        }
        let unknown = serde_json::from_value::<EventEnvelope>(json!({
            "type": "something.new", "id": 1, "at": "", "data": {},
        }));
        assert!(
            unknown.is_err(),
            "an unknown type is a decode error the relay skips"
        );
    }

    fn config(relay_url: Value) -> Map<String, Value> {
        let mut config = json!({ "url": "wss://reverb.orbit", "key": "k" });
        config["relay_url"] = relay_url;
        realtime_object(&config).unwrap_or_default()
    }

    #[test]
    fn reads_the_relay_url() {
        let without = realtime_object(&json!({ "url": "wss://reverb.orbit", "key": "k" }))
            .unwrap_or_default();
        assert_eq!(relay_endpoint(&without), Ok(None));
        assert_eq!(relay_endpoint(&config(json!(null))), Ok(None));
        assert_eq!(
            relay_endpoint(&config(json!("wss://10.44.0.1:4223")))
                .ok()
                .flatten()
                .map(|u| u.to_string())
                .as_deref(),
            Some("wss://10.44.0.1:4223/")
        );
        for bad in [
            json!("ws://10.44.0.1:4223"),
            json!("nats://10.44.0.1:4222"),
            json!("https://10.44.0.1:4223"),
            json!(""),
            json!("wss://"),
            json!("wss://conn-client:x@10.44.0.1:4223"),
            // async-nats logs the server address with its query: a token there would leak.
            json!("wss://relay.example.test/?token=secret-sentinel"),
            json!("wss://relay.example.test/?"),
            json!("wss://relay.example.test/#frag"),
            json!("wss://relay.example.test/#token=secret-sentinel"),
            json!(4223),
            json!(["wss://10.44.0.1:4223"]),
        ] {
            assert_eq!(
                relay_endpoint(&config(bad.clone())),
                Err(RelayUrlError),
                "{bad}"
            );
        }
    }

    /// A scripted relay: the URLs it was asked to open, and the events each opened
    /// subscription yields (a closed script waits, as a quiet subscription does).
    #[derive(Clone, Default)]
    struct ScriptedRelay {
        opened: Arc<Mutex<Vec<String>>>,
        feeds: Arc<Mutex<Vec<mpsc::UnboundedReceiver<Result<Option<EventEnvelope>, String>>>>>,
        refuse: bool,
    }

    struct Scripted(mpsc::UnboundedReceiver<Result<Option<EventEnvelope>, String>>);

    impl RelayEvents for Scripted {
        fn next_event(&mut self) -> BoxFuture<'_, Result<Option<EventEnvelope>, String>> {
            Box::pin(async move {
                match self.0.recv().await {
                    Some(item) => item,
                    None => std::future::pending().await,
                }
            })
        }
    }

    impl ScriptedRelay {
        /// Queues one subscription; returns its event sender.
        fn feed(&self) -> mpsc::UnboundedSender<Result<Option<EventEnvelope>, String>> {
            let (sender, receiver) = mpsc::unbounded_channel();
            if let Ok(mut feeds) = self.feeds.lock() {
                feeds.push(receiver);
            }
            sender
        }

        fn opener(&self) -> RelayOpener {
            let relay = self.clone();
            Arc::new(move |url: Url| {
                let relay = relay.clone();
                Box::pin(async move {
                    if let Ok(mut opened) = relay.opened.lock() {
                        opened.push(url.to_string());
                    }
                    if relay.refuse {
                        return Err("refused".to_owned());
                    }
                    let feed = relay
                        .feeds
                        .lock()
                        .ok()
                        .and_then(|mut f| (!f.is_empty()).then(|| f.remove(0)));
                    match feed {
                        Some(feed) => Ok(Box::new(Scripted(feed)) as Box<dyn RelayEvents>),
                        None => Err("no scripted subscription".to_owned()),
                    }
                })
            })
        }

        fn opened(&self) -> Vec<String> {
            self.opened.lock().map(|o| o.clone()).unwrap_or_default()
        }
    }

    /// What a test can do to the Reverb stand-in: push `(event, channel)` frames to every
    /// open socket, and count the sockets it accepted.
    struct ReverbControl {
        push: broadcast::Sender<(String, String)>,
        accepts: Arc<AtomicUsize>,
    }

    /// A Reverb stand-in that records every frame it receives, answers each subscribe with
    /// success, and sends `conn.profile.updated` on a subscribed profile channel.
    async fn reverb_server() -> (
        std::net::SocketAddr,
        mpsc::UnboundedReceiver<Value>,
        ReverbControl,
    ) {
        reverb_server_with(0).await
    }

    /// [`reverb_server`] that answers the first `withheld` profile channel subscribes with
    /// nothing at all: no acknowledgement, no error, the socket stays open.
    async fn reverb_server_with(
        withheld: usize,
    ) -> (
        std::net::SocketAddr,
        mpsc::UnboundedReceiver<Value>,
        ReverbControl,
    ) {
        let withheld = Arc::new(AtomicUsize::new(withheld));
        let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
            panic!("bind");
        };
        let Ok(address) = listener.local_addr() else {
            panic!("address");
        };
        let (frames_tx, frames) = mpsc::unbounded_channel();
        let (push, _) = broadcast::channel::<(String, String)>(16);
        let accepts = Arc::new(AtomicUsize::new(0));
        let control = ReverbControl {
            push: push.clone(),
            accepts: accepts.clone(),
        };
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                accepts.fetch_add(1, Ordering::SeqCst);
                let frames_tx = frames_tx.clone();
                let mut pushed = push.subscribe();
                let withheld = withheld.clone();
                tokio::spawn(async move {
                    let Ok(mut socket) = accept_async(stream).await else {
                        return;
                    };
                    let _ = socket
                        .send(frame(
                            "pusher:connection_established",
                            json!({ "socket_id": "1.2" }),
                            None,
                        ))
                        .await;
                    loop {
                        let message = tokio::select! {
                            message = socket.next() => message,
                            pushed = pushed.recv() => {
                                if let Ok((event, channel)) = pushed {
                                    let _ = socket
                                        .send(frame(&event, json!({ "version": 4 }), Some(&channel)))
                                        .await;
                                }
                                continue;
                            }
                        };
                        let Some(Ok(message)) = message else {
                            break;
                        };
                        let Message::Text(text) = message else {
                            continue;
                        };
                        let value: Value = serde_json::from_str(text.as_str()).unwrap_or_default();
                        let _ = frames_tx.send(value.clone());
                        if value["event"] != "pusher:subscribe" {
                            continue;
                        }
                        let channel = value["data"]["channel"].as_str().unwrap_or("").to_owned();
                        if channel.starts_with("private-conn-profile.")
                            && withheld
                                .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                                    n.checked_sub(1)
                                })
                                .is_ok()
                        {
                            continue;
                        }
                        let _ = socket
                            .send(frame(
                                "pusher_internal:subscription_succeeded",
                                json!({}),
                                Some(channel.as_str()),
                            ))
                            .await;
                        if channel.starts_with("private-conn-profile.") {
                            let _ = socket
                                .send(frame(
                                    "conn.profile.updated",
                                    json!({ "version": 3 }),
                                    Some(channel.as_str()),
                                ))
                                .await;
                        }
                    }
                });
            }
        });
        (address, frames, control)
    }

    fn relay_transport(address: std::net::SocketAddr, relay_url: Value) -> Arc<Reverb> {
        Arc::new(Reverb::new(format!("ws://{address}"), Some(relay_url)))
    }

    async fn wait_status(follower: &TasksFollower, wanted: TasksLiveStatus) {
        let mut status = follower.status();
        let reached = timeout(Duration::from_secs(5), status.wait_for(|s| *s == wanted)).await;
        assert!(reached.is_ok_and(|r| r.is_ok()), "never {wanted:?}");
    }

    /// With a `relay_url`, record events come from the relay, `private-orbit` is never
    /// subscribed on Reverb, and the profile channel still is.
    #[tokio::test]
    async fn follows_events_over_the_relay_and_keeps_the_profile_channel_on_reverb() {
        let (address, mut frames, _) = reverb_server().await;
        let transport = relay_transport(address, json!("wss://10.44.0.1:4223"));
        let relay = ScriptedRelay::default();
        let events_tx = relay.feed();
        let client = OrbitTasksClient::new(transport.clone());
        let mut invalidations = client.subscribe();
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            Timing::LIVE,
        );
        let mut events = follower.subscribe_events();
        let profile_channel = "private-conn-profile.abcdef0123456789";
        follower.set_profile_channel(Some(profile_channel.to_owned()));

        wait_status(&follower, TasksLiveStatus::Live).await;
        assert_eq!(relay.opened(), vec!["wss://10.44.0.1:4223/".to_owned()]);
        // The relay's own list refresh.
        let first = timeout(Duration::from_secs(2), invalidations.recv()).await;
        assert_eq!(
            first.ok().and_then(Result::ok),
            Some(TasksInvalidation::List)
        );

        let subscribe = timeout(Duration::from_secs(5), frames.recv()).await;
        let subscribe = subscribe.ok().flatten().unwrap_or_default();
        assert_eq!(subscribe["event"], "pusher:subscribe");
        assert_eq!(subscribe["data"]["channel"], profile_channel);
        let profile = timeout(Duration::from_secs(5), events.recv()).await;
        assert_eq!(
            profile.ok().and_then(Result::ok),
            Some(OrbitRealtimeEvent::ProfileChanged)
        );

        for event in [
            envelope("task_group.updated", json!(7), json!({ "id": 7 })),
            envelope("task_group.updated", json!(7), json!({ "id": 7 })),
        ] {
            let _ = events_tx.send(Ok(Some(event)));
        }
        let task = timeout(Duration::from_secs(2), invalidations.recv()).await;
        assert_eq!(
            task.ok().and_then(Result::ok),
            Some(TasksInvalidation::Task(7))
        );
        let _ = events_tx.send(Ok(Some(envelope("node.updated", json!(1), json!({})))));
        let fleet = timeout(Duration::from_secs(2), events.recv()).await;
        assert_eq!(
            fleet.ok().and_then(Result::ok),
            Some(OrbitRealtimeEvent::FleetChanged)
        );

        // Reverb was asked for the profile channel only: no `private-orbit` auth or subscribe.
        let seen = transport.seen.lock().map(|s| s.clone()).unwrap_or_default();
        assert!(seen.iter().all(|r| {
            !r.body
                .as_deref()
                .is_some_and(|b| b.contains(CHANNEL) && !b.contains(profile_channel))
        }));
        while let Ok(frame) = frames.try_recv() {
            assert_ne!(frame["data"]["channel"], CHANNEL, "{frame}");
        }

        // The relay ends: record events wait for the next attempt; the profile channel stays.
        let _ = events_tx.send(Err("relay pull refused".to_owned()));
        wait_status(&follower, TasksLiveStatus::Polling).await;
        drop(follower);
    }

    /// A relay that refuses leaves the follower polling, and never moves record events back
    /// onto `private-orbit`.
    #[tokio::test]
    async fn a_refused_relay_polls_without_falling_back_to_private_orbit() {
        let (address, mut frames, _) = reverb_server().await;
        let transport = relay_transport(address, json!("wss://10.44.0.1:4223"));
        let relay = ScriptedRelay {
            refuse: true,
            ..ScriptedRelay::default()
        };
        let client = OrbitTasksClient::new(transport.clone());
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            Timing::LIVE,
        );
        wait_status(&follower, TasksLiveStatus::Polling).await;
        assert_eq!(relay.opened().len(), 1);
        tokio::time::sleep(Duration::from_millis(300)).await;
        while let Ok(frame) = frames.try_recv() {
            assert_ne!(frame["data"]["channel"], CHANNEL, "{frame}");
        }
        let seen = transport.seen.lock().map(|s| s.clone()).unwrap_or_default();
        assert!(seen.iter().all(|r| r.path == "/realtime"), "{seen:?}");
        drop(follower);
    }

    /// A plaintext `relay_url` is refused before any relay connection.
    #[tokio::test]
    async fn refuses_a_plaintext_relay_url() {
        let (address, _frames, _) = reverb_server().await;
        let transport = relay_transport(address, json!("ws://10.44.0.1:4223"));
        let relay = ScriptedRelay::default();
        let _events_tx = relay.feed();
        let client = OrbitTasksClient::new(transport);
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            Timing::LIVE,
        );
        wait_status(&follower, TasksLiveStatus::Polling).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(relay.opened().is_empty());
        drop(follower);
    }

    /// Without a `relay_url` the relay is never opened, and Reverb carries `private-orbit`.
    #[tokio::test]
    async fn without_a_relay_url_reverb_carries_private_orbit() {
        let (address, mut frames, _) = reverb_server().await;
        let transport = Arc::new(Reverb::new(format!("ws://{address}"), None));
        let relay = ScriptedRelay::default();
        let client = OrbitTasksClient::new(transport);
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            Timing::LIVE,
        );
        wait_status(&follower, TasksLiveStatus::Live).await;
        let subscribe = timeout(Duration::from_secs(5), frames.recv()).await;
        let subscribe = subscribe.ok().flatten().unwrap_or_default();
        assert_eq!(subscribe["data"]["channel"], CHANNEL);
        assert!(relay.opened().is_empty());
        drop(follower);
    }

    /// Short clocks, so retries happen within a test.
    const FAST: Timing = Timing {
        refresh: Duration::from_millis(100),
        profile_retry_min: Duration::from_millis(50),
        profile_retry_max: Duration::from_millis(200),
        profile_ack_timeout: Duration::from_millis(200),
    };

    async fn wait_until(what: &str, check: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !check() {
            assert!(Instant::now() < deadline, "never: {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Waits for the next `ProfileChanged`, skipping other notices.
    async fn profile_changed(events: &mut broadcast::Receiver<OrbitRealtimeEvent>) {
        let found = timeout(Duration::from_secs(5), async {
            while let Ok(event) = events.recv().await {
                if event == OrbitRealtimeEvent::ProfileChanged {
                    return true;
                }
            }
            false
        })
        .await;
        assert!(found.is_ok_and(|found| found), "no ProfileChanged");
    }

    /// The relay fails and the next `/realtime` discovery fails too: the Reverb socket that
    /// carries the profile channel stays open and keeps delivering profile changes.
    #[tokio::test]
    async fn keeps_the_profile_socket_across_a_failed_rediscovery() {
        let (address, _frames, control) = reverb_server().await;
        let transport = relay_transport(address, json!("wss://10.44.0.1:4223"));
        let relay = ScriptedRelay::default();
        let events_tx = relay.feed();
        let client = OrbitTasksClient::new(transport.clone());
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            FAST,
        );
        let mut events = follower.subscribe_events();
        let profile_channel = "private-conn-profile.abcdef0123456789";
        follower.set_profile_channel(Some(profile_channel.to_owned()));
        wait_status(&follower, TasksLiveStatus::Live).await;
        profile_changed(&mut events).await;

        transport.fail_realtime.store(true, Ordering::SeqCst);
        let discoveries = transport.realtime_calls.load(Ordering::SeqCst);
        let _ = events_tx.send(Err("relay pull refused".to_owned()));
        wait_status(&follower, TasksLiveStatus::Polling).await;
        wait_until("a failed rediscovery", || {
            transport.realtime_calls.load(Ordering::SeqCst) > discoveries
        })
        .await;
        // Let the failed discovery settle before pushing.
        tokio::time::sleep(Duration::from_millis(50)).await;

        let _ = control.push.send((
            "conn.profile.updated".to_owned(),
            profile_channel.to_owned(),
        ));
        profile_changed(&mut events).await;
        assert_eq!(
            control.accepts.load(Ordering::SeqCst),
            1,
            "one Reverb socket"
        );
        assert_eq!(*follower.status().borrow(), TasksLiveStatus::Polling);
        drop(follower);
    }

    /// The profile channel's authorization fails twice: it is tried again with backoff, while
    /// the relay and the socket stay up, and then profile changes arrive.
    #[tokio::test]
    async fn retries_the_profile_channel_after_a_transient_authorization_failure() {
        let (address, mut frames, _control) = reverb_server().await;
        let transport = relay_transport(address, json!("wss://10.44.0.1:4223"));
        transport.profile_auth_failures.store(2, Ordering::SeqCst);
        let relay = ScriptedRelay::default();
        let _events_tx = relay.feed();
        let client = OrbitTasksClient::new(transport.clone());
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            FAST,
        );
        let mut events = follower.subscribe_events();
        let profile_channel = "private-conn-profile.abcdef0123456789";
        follower.set_profile_channel(Some(profile_channel.to_owned()));
        wait_status(&follower, TasksLiveStatus::Live).await;

        let subscribe = timeout(Duration::from_secs(5), frames.recv()).await;
        let subscribe = subscribe.ok().flatten().unwrap_or_default();
        assert_eq!(subscribe["event"], "pusher:subscribe");
        assert_eq!(subscribe["data"]["channel"], profile_channel);
        profile_changed(&mut events).await;
        assert_eq!(
            transport.profile_auths(),
            3,
            "two refusals, then the signature"
        );
        assert_eq!(*follower.status().borrow(), TasksLiveStatus::Live);
        drop(follower);
    }

    /// A NATS server stand-in: the first connection completes the handshake and is closed when
    /// `close_first` fires; every later one is closed at once, as a broker that is down. It
    /// counts the connections it accepted.
    async fn fake_nats(close_first: tokio::sync::oneshot::Receiver<()>) -> (u16, Arc<AtomicUsize>) {
        let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
            panic!("bind");
        };
        let Ok(address) = listener.local_addr() else {
            panic!("address");
        };
        let port = address.port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let count = accepts.clone();
        tokio::spawn(async move {
            let mut close_first = Some(close_first);
            while let Ok((mut stream, _)) = listener.accept().await {
                if count.fetch_add(1, Ordering::SeqCst) > 0 {
                    continue;
                }
                let info = json!({
                    "server_id": "FAKE", "server_name": "fake", "version": "2.15.2",
                    "go": "go", "host": "127.0.0.1", "port": port, "headers": true,
                    "max_payload": 1_048_576, "proto": 1, "client_id": 1,
                });
                let _ = stream
                    .write_all(format!("INFO {info}\r\n").as_bytes())
                    .await;
                let mut seen = Vec::new();
                let mut buffer = [0u8; 1024];
                while !seen.windows(6).any(|w| w == b"PING\r\n") {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => seen.extend_from_slice(buffer.get(..n).unwrap_or_default()),
                    }
                }
                let _ = stream.write_all(b"PONG\r\n").await;
                if let Some(close) = close_first.take() {
                    let _ = close.await;
                }
                drop(stream);
            }
        });
        (port, accepts)
    }

    /// How many connections a client makes after its server drops it and the client is
    /// dropped at the `Disconnected` event, as the follower does.
    async fn reconnects_after_drop(
        options: async_nats::ConnectOptions,
        lost: &mut watch::Receiver<bool>,
    ) -> usize {
        let (close_tx, close_rx) = tokio::sync::oneshot::channel();
        let (port, accepts) = fake_nats(close_rx).await;
        let client = timeout(
            Duration::from_secs(5),
            options.connect(format!("nats://127.0.0.1:{port}")),
        )
        .await;
        let Ok(Ok(client)) = client else {
            panic!("the fake server handshake failed");
        };
        let _ = close_tx.send(());
        let disconnected = timeout(Duration::from_secs(5), lost.wait_for(|lost| *lost)).await;
        assert!(disconnected.is_ok(), "no Disconnected event");
        drop(client);
        tokio::time::sleep(Duration::from_millis(1500)).await;
        accepts.load(Ordering::SeqCst).saturating_sub(1)
    }

    fn no_roots() -> rustls::ClientConfig {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let Ok(builder) = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
        else {
            panic!("tls versions");
        };
        builder
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth()
    }

    /// With the platform TLS config, async-nats refuses a server that does not offer TLS.
    #[tokio::test]
    async fn the_relay_client_refuses_a_plaintext_server() {
        let (_close, close_rx) = tokio::sync::oneshot::channel();
        let (port, _) = fake_nats(close_rx).await;
        let (lost_tx, _lost) = watch::channel(false);
        let connected = relay_connect_options(no_roots(), lost_tx)
            .connect(format!("nats://127.0.0.1:{port}"))
            .await;
        assert_eq!(
            connected.err().map(|e| e.kind()),
            Some(async_nats::ConnectErrorKind::Tls)
        );
    }

    /// A relay client dropped while disconnected stops reconnecting: async-nats's connection
    /// task does not see the drop, so only `max_reconnects` ends it. Without the bound
    /// (async-nats's default) the same scenario keeps reconnecting. The stand-in speaks plain
    /// NATS, so this runs the relay policy without its TLS config.
    #[tokio::test]
    async fn a_dropped_relay_client_stops_reconnecting() {
        let (lost_tx, mut lost) = watch::channel(false);
        let bounded = reconnects_after_drop(relay_policy(lost_tx), &mut lost).await;
        assert!(
            bounded <= RELAY_MAX_RECONNECTS,
            "{bounded} reconnects after the drop"
        );

        let (lost_tx, mut lost) = watch::channel(false);
        let unbounded = async_nats::ConnectOptions::new().event_callback(move |event| {
            if matches!(event, async_nats::Event::Disconnected) {
                lost_tx.send_replace(true);
            }
            std::future::ready(())
        });
        let runaway = reconnects_after_drop(unbounded, &mut lost).await;
        assert!(runaway > 3, "the default keeps reconnecting: {runaway}");
    }

    /// Reverb never acknowledges the first profile subscribe, and the socket and the relay
    /// stay up: the acknowledgement deadline ends that attempt, the subscribe goes out again,
    /// and once acknowledged the profile change arrives.
    #[tokio::test]
    async fn retries_a_profile_subscription_that_is_never_acknowledged() {
        let (address, mut frames, control) = reverb_server_with(1).await;
        let transport = relay_transport(address, json!("wss://10.44.0.1:4223"));
        let relay = ScriptedRelay::default();
        let _events_tx = relay.feed();
        let client = OrbitTasksClient::new(transport.clone());
        let follower = follow_with_relay(
            &tokio::runtime::Handle::current(),
            client,
            relay.opener(),
            FAST,
        );
        let mut events = follower.subscribe_events();
        let profile_channel = "private-conn-profile.abcdef0123456789";
        follower.set_profile_channel(Some(profile_channel.to_owned()));
        wait_status(&follower, TasksLiveStatus::Live).await;
        profile_changed(&mut events).await;

        let mut sent = Vec::new();
        while let Ok(frame) = frames.try_recv() {
            if frame["data"]["channel"] == profile_channel {
                sent.push(frame["event"].as_str().unwrap_or_default().to_owned());
            }
        }
        assert_eq!(
            sent,
            ["pusher:subscribe", "pusher:unsubscribe", "pusher:subscribe"],
            "the unacknowledged attempt is dropped and retried"
        );
        assert_eq!(transport.profile_auths(), 2);
        assert_eq!(
            control.accepts.load(Ordering::SeqCst),
            1,
            "one Reverb socket"
        );
        assert_eq!(*follower.status().borrow(), TasksLiveStatus::Live);
        drop(follower);
    }
}
