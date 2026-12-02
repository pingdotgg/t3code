//! The link that wakes the target on a removal. The Gateway's `POST /realtime` picks the
//! transport:
//!
//! - With a `nats_url`, Orbit NATS: NATS over a TLS WebSocket that trusts the lab Orbit CA
//!   only, as `conn-target:{environment}:{generation}` with the service credential, reading
//!   this target's `TARGET_NOTICES` consumer (`orbit_nats::client::NatsClient::revocations`).
//!   A `nats_url` that is not `wss://` is refused, and the link stays down: it never falls
//!   back to Reverb or to a plain socket.
//! - Without one, Reverb: the Pusher protocol over a TLS WebSocket with the same CA, on the
//!   private channel of the current generation, signed through the Gateway's target-only
//!   `/broadcasting/auth`.
//!
//! A notice only restricts access: it fences the named edges provisionally and asks for a
//! probe. It never renews the lease or admits anything. Managed access stays closed while this
//! link is down: a closed link fails closed, and recovery needs the link and a fresh snapshot
//! (the fail-closed reading of the contract's "closed control connection").

use std::{sync::Arc, time::Duration};

use futures_core::future::BoxFuture;
use futures_util::{SinkExt, StreamExt};
use orbit_nats::{
    client::{NatsClient, RevocationSubscription},
    events::AuthorityRevokedNotice,
    ids::EnvironmentId,
};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

use super::{
    Shared,
    authority::Notice,
    gateway::{Gateway, connect_tls},
};

/// Wait before reconnecting after the link drops.
const RECONNECT_AFTER: Duration = Duration::from_secs(1);
/// The longest wait for the handshake and the subscription.
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(5);
pub const EVENT: &str = "conn.authority.revoked";

/// Runs the link for the life of the process. `credential` is the target's service
/// credential: the NATS password. It is never logged.
pub async fn run(
    shared: Arc<Shared>,
    gateway: Arc<dyn Gateway>,
    tls: Arc<rustls::ClientConfig>,
    generation: u64,
    credential: Arc<str>,
) {
    loop {
        let result = link(&shared, &gateway, &tls, generation, &credential).await;
        shared.set_notice_link(false);
        if let Err(reason) = result {
            eprintln!("conn-server: managed notice link closed: {reason}");
        }
        tokio::time::sleep(RECONNECT_AFTER).await;
    }
}

/// Whether `channel` is a target channel of `generation`.
pub fn is_target_channel(channel: &str, generation: u64) -> bool {
    channel
        .strip_prefix("private-conn-target.")
        .and_then(|rest| rest.rsplit_once('.'))
        .is_some_and(|(target, g)| {
            !target.is_empty()
                && target.bytes().all(|b| b.is_ascii_digit())
                && g == generation.to_string()
        })
}

/// The `data` of a Pusher message: a JSON string, or JSON already.
fn data(message: &Value) -> Option<Value> {
    match message.get("data")? {
        Value::String(text) => serde_json::from_str(text).ok(),
        other => Some(other.clone()),
    }
}

/// The `nats_url` that `/realtime` names. `None` when it names none (absent or `null`): Reverb
/// then carries the notices. Only `nats_url` is read, never the legacy `relay_url`: a Gateway
/// that names only `relay_url` serves only the old `relay.*` subjects, which orbit-nats does not
/// speak, so the link stays on Reverb there. Any other value must be a `wss://` URL with a host, no user
/// info, no query and no fragment; everything else is an error, so the link stays down
/// instead of falling back. async-nats logs its server address with the query, so a token
/// there would leak.
pub fn nats_url(realtime: &Value) -> Result<Option<url::Url>, String> {
    let raw = match realtime.get("nats_url") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(raw)) => raw,
        Some(_) => return Err("nats_url is not text".into()),
    };
    let raw = raw.trim();
    let url = url::Url::parse(raw).map_err(|_| "nats_url is not a URL".to_owned())?;
    if url.scheme() != "wss" {
        return Err("nats_url must be wss".into());
    }
    if !explicit_wss_authority(raw) {
        return Err("nats_url must name its host right after wss://".into());
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("nats_url has no host".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("nats_url must not carry credentials".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("nats_url must not carry a query or fragment".into());
    }
    Ok(Some(url))
}

/// Whether `raw` starts with an explicit `wss://` authority: the prefix (any ASCII case)
/// followed by a host, not `/` or `\`, and no ASCII control character anywhere. URL parsing
/// normalizes `wss:///host`, `wss://\host` and `wss:host` to `wss://host/`, and strips tabs and
/// newlines before it reads the authority, so the parsed URL alone cannot tell them apart.
fn explicit_wss_authority(raw: &str) -> bool {
    !raw.bytes().any(|byte| byte.is_ascii_control())
        && raw
            .get(..6)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("wss://"))
        && raw
            .as_bytes()
            .get(6)
            .is_some_and(|next| *next != b'/' && *next != b'\\')
}

/// How often async-nats may reconnect on its own after a disconnect. The link drops the
/// client at the first `Disconnected`, but async-nats's connection task keeps reconnecting
/// without reading its command channel, so a dropped client cannot stop it: only this bound
/// does. Its count restarts at each successful connect. `0` would mean unlimited.
pub const NATS_MAX_RECONNECTS: usize = 1;

/// The connect options of the target's NATS client: `tls` (the lab CA) for `wss://`, the
/// target's NATS user and credential, and `lost` raised when the socket drops or the client
/// closes, so the link fails closed at once instead of waiting for the next pull to time out.
pub fn nats_connect_options(
    tls: &rustls::ClientConfig,
    user: String,
    credential: String,
    lost: watch::Sender<bool>,
) -> async_nats::ConnectOptions {
    async_nats::ConnectOptions::new()
        // async-nats uses this config for `wss://` as given: the lab CA only.
        .tls_client_config(tls.clone())
        .user_and_password(user, credential)
        // Only the URL the Gateway named: a server the broker advertises could be plain `ws://`.
        .ignore_discovered_servers()
        .connection_timeout(SUBSCRIBE_TIMEOUT)
        .max_reconnects(NATS_MAX_RECONNECTS)
        .name("conn-server")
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

/// The NATS user of this target: the Gateway binds it to the serving peer, the credential
/// and the generation.
pub fn nats_user(environment: &EnvironmentId, generation: u64) -> String {
    format!("conn-target:{environment}:{generation}")
}

/// A NATS notice as the authority reads it: the same fields as Reverb's
/// `conn.authority.revoked` data.
pub fn notice_from_nats(notice: AuthorityRevokedNotice) -> Notice {
    Notice {
        environment_id: notice.environment_id.as_str().to_owned(),
        generation: notice.generation,
        revision: notice.revision,
        edge_ids: notice.edge_ids,
    }
}

async fn link(
    shared: &Arc<Shared>,
    gateway: &Arc<dyn Gateway>,
    tls: &Arc<rustls::ClientConfig>,
    generation: u64,
    credential: &Arc<str>,
) -> Result<(), String> {
    let realtime = gateway.realtime().await.map_err(|e| e.to_string())?;
    match nats_url(&realtime)? {
        Some(url) => nats_link(shared, &url, tls, generation, credential).await,
        None => reverb_link(shared, gateway, tls, generation, &realtime).await,
    }
}

/// The notices of one NATS subscription. Tests feed [`follow`] through it without NATS.
pub trait NoticeSource: Send {
    /// The next notice; `Ok(None)` when the subscription ended.
    fn next_notice(&mut self) -> BoxFuture<'_, Result<Option<AuthorityRevokedNotice>, String>>;
}

impl NoticeSource for RevocationSubscription {
    fn next_notice(&mut self) -> BoxFuture<'_, Result<Option<AuthorityRevokedNotice>, String>> {
        Box::pin(async move {
            self.next()
                .await
                .map(|next| next.map(|(notice, _)| notice))
                .map_err(|e| e.to_string())
        })
    }
}

/// Connects to Orbit NATS and follows this target's notices until the link fails.
async fn nats_link(
    shared: &Arc<Shared>,
    url: &url::Url,
    tls: &Arc<rustls::ClientConfig>,
    generation: u64,
    credential: &Arc<str>,
) -> Result<(), String> {
    let environment: EnvironmentId = shared
        .read(|a| a.environment_id().parse())
        .map_err(|_| "the environment ID is not a NATS ID".to_owned())?;
    let (lost_tx, lost) = watch::channel(false);
    let options = nats_connect_options(
        tls,
        nats_user(&environment, generation),
        credential.to_string(),
        lost_tx,
    );
    let subscription = tokio::time::timeout(SUBSCRIBE_TIMEOUT, async {
        let client = options
            .connect(url.as_str())
            .await
            .map_err(|e| format!("NATS connect: {e}"))?;
        NatsClient::new(client)
            .revocations(&environment, generation)
            .await
            .map_err(|e| format!("NATS subscribe: {e}"))
    })
    .await
    .map_err(|_| "NATS subscribe timeout".to_owned())??;
    follow(shared, subscription, lost).await
}

/// Raises the link once the subscription is open, applies each notice, and returns when the
/// subscription fails, ends, or the connection drops. The caller lowers the link.
pub async fn follow(
    shared: &Arc<Shared>,
    mut source: impl NoticeSource,
    mut lost: watch::Receiver<bool>,
) -> Result<(), String> {
    if *lost.borrow_and_update() {
        return Err("NATS disconnected".into());
    }
    shared.set_notice_link(true);
    loop {
        tokio::select! {
            changed = lost.wait_for(|lost| *lost) => {
                // A dropped sender means the client is gone as well.
                let _ = changed;
                return Err("NATS disconnected".into());
            }
            next = source.next_notice() => match next? {
                Some(notice) => shared.notice(&notice_from_nats(notice)),
                None => return Err("NATS subscription ended".into()),
            },
        }
    }
}

async fn reverb_link(
    shared: &Arc<Shared>,
    gateway: &Arc<dyn Gateway>,
    tls: &Arc<rustls::ClientConfig>,
    generation: u64,
    realtime: &Value,
) -> Result<(), String> {
    let text = |key: &str| {
        realtime
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| format!("realtime has no {key}"))
    };
    let (url, key, channel) = (text("url")?, text("key")?, text("channel")?);
    if !is_target_channel(&channel, generation) {
        return Err("realtime named another generation's channel".into());
    }
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;
    if !matches!(parsed.scheme(), "wss" | "https") {
        return Err("realtime must be TLS".into());
    }
    let host = parsed.host_str().ok_or("realtime has no host")?.to_owned();
    let port = parsed.port_or_known_default().unwrap_or(443);
    let path = format!(
        "wss://{host}:{port}{}/app/{key}?protocol=7&client=conn-server&version=1&flash=false",
        parsed.path().trim_end_matches('/')
    );
    let request = path.into_client_request().map_err(|e| e.to_string())?;
    // One deadline for TCP, TLS and the WebSocket handshake: a peer that stalls any of them
    // cannot hold the reconnect loop.
    let (mut socket, _) = tokio::time::timeout(SUBSCRIBE_TIMEOUT, async {
        let stream = connect_tls(&host, port, tls.clone())
            .await
            .map_err(|e| e.to_string())?;
        tokio_tungstenite::client_async(request, stream)
            .await
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|_| "handshake timeout".to_owned())??;

    let next_json = |message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>| -> Result<Option<Value>, String> {
        match message {
            Some(Ok(Message::Text(text))) => Ok(serde_json::from_str(text.as_str()).ok()),
            Some(Ok(Message::Close(_))) | None => Err("closed".into()),
            Some(Ok(_)) => Ok(None),
            Some(Err(e)) => Err(e.to_string()),
        }
    };
    let subscribe = async {
        let mut activity = 30u64;
        loop {
            let Some(message) = next_json(socket.next().await)? else {
                continue;
            };
            match message.get("event").and_then(Value::as_str) {
                Some("pusher:connection_established") => {
                    let established = data(&message).ok_or("no connection data")?;
                    let socket_id = established
                        .get("socket_id")
                        .and_then(Value::as_str)
                        .ok_or("no socket id")?
                        .to_owned();
                    activity = established
                        .get("activity_timeout")
                        .and_then(Value::as_u64)
                        .unwrap_or(30)
                        .clamp(5, 120);
                    let auth = gateway
                        .broadcasting_auth(socket_id, channel.clone())
                        .await
                        .map_err(|e| e.to_string())?;
                    let auth = auth
                        .get("auth")
                        .and_then(Value::as_str)
                        .ok_or("no channel auth")?
                        .to_owned();
                    let frame = json!({
                        "event": "pusher:subscribe",
                        "data": { "channel": channel, "auth": auth },
                    });
                    socket
                        .send(Message::Text(frame.to_string().into()))
                        .await
                        .map_err(|e| e.to_string())?;
                }
                Some("pusher_internal:subscription_succeeded")
                    if message.get("channel").and_then(Value::as_str) == Some(&channel) =>
                {
                    return Ok::<u64, String>(activity);
                }
                Some("pusher:error") => return Err("reverb refused".to_owned()),
                _ => {}
            }
        }
    };
    let activity = tokio::time::timeout(SUBSCRIBE_TIMEOUT, subscribe)
        .await
        .map_err(|_| "subscribe timeout".to_owned())??;
    shared.set_notice_link(true);

    let mut ping = crate::http::check_every(Duration::from_secs(activity));
    ping.tick().await;
    let mut awaiting_pong = false;
    loop {
        tokio::select! {
            message = socket.next() => {
                let Some(message) = next_json(message)? else { continue };
                match message.get("event").and_then(Value::as_str) {
                    Some(EVENT) if message.get("channel").and_then(Value::as_str) == Some(&channel) => {
                        if let Some(notice) = data(&message).and_then(|d| serde_json::from_value::<Notice>(d).ok()) {
                            shared.notice(&notice);
                        }
                    }
                    Some("pusher:ping") => {
                        let pong = json!({"event": "pusher:pong", "data": {}});
                        socket.send(Message::Text(pong.to_string().into())).await.map_err(|e| e.to_string())?;
                    }
                    Some("pusher:pong") => awaiting_pong = false,
                    Some("pusher:error") => return Err("reverb error".into()),
                    _ => {}
                }
            }
            _ = ping.tick() => {
                if awaiting_pong {
                    return Err("reverb stopped answering".into());
                }
                awaiting_pong = true;
                let frame = json!({"event": "pusher:ping", "data": {}});
                socket.send(Message::Text(frame.to_string().into())).await.map_err(|e| e.to_string())?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    use tokio::sync::mpsc;

    use super::super::gateway::GatewayError;
    use super::*;

    const ENV: &str = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

    #[test]
    fn channels_of_the_current_generation_only() {
        assert!(is_target_channel("private-conn-target.7.3", 3));
        assert!(!is_target_channel("private-conn-target.7.2", 3));
        assert!(!is_target_channel("private-conn-target..3", 3));
        assert!(!is_target_channel("private-orbit.7.3", 3));
    }

    #[test]
    fn no_nats_url_means_reverb() {
        let reverb = json!({"url": "wss://reverb.lab", "key": "k", "channel": "c"});
        assert_eq!(nats_url(&reverb), Ok(None));
        let null = json!({"url": "wss://reverb.lab", "nats_url": null});
        assert_eq!(nats_url(&null), Ok(None));
    }

    /// An older Gateway names only the legacy `relay_url` and serves only `relay.*`, which
    /// orbit-nats does not speak: the link ignores it and stays on Reverb, whatever its value,
    /// instead of connecting and failing on NATS permissions.
    #[test]
    fn a_legacy_relay_url_only_stays_on_reverb() {
        for legacy in [
            json!("wss://10.44.0.2:4223"),
            json!("ws://10.44.0.2:4223"),
            json!(42),
        ] {
            let answer = json!({"url": "wss://reverb.lab", "key": "k", "relay_url": legacy});
            assert_eq!(nats_url(&answer), Ok(None), "{legacy}");
        }
    }

    #[test]
    fn a_nats_url_must_be_wss() {
        let url = nats_url(&json!({"nats_url": "wss://10.44.0.2:4223"}));
        assert_eq!(
            url.ok().flatten().map(|u| u.to_string()).as_deref(),
            Some("wss://10.44.0.2:4223/")
        );
        let host = nats_url(&json!({"nats_url": "wss://nats.lab"}));
        assert!(host.is_ok_and(|u| u.is_some()));
        // Present but unusable: an error, never Reverb and never a plain socket.
        for bad in [
            json!("ws://10.44.0.2:4223"),
            json!("nats://10.44.0.2:4222"),
            json!("tls://10.44.0.2:4222"),
            json!("https://10.44.0.2:4223"),
            json!(""),
            json!("   "),
            json!("wss://"),
            json!("not a url"),
            json!("wss://user:secret@10.44.0.2:4223"),
            json!("wss://user@10.44.0.2:4223"),
            // URL parsing would quietly normalize these to `wss://broker.example/`: the Gateway
            // must name an explicit authority.
            json!("wss:///broker.example"),
            json!("wss://\\broker.example"),
            json!("wss:broker.example"),
            // URL parsing strips tabs and newlines anywhere, so these too would normalize to
            // a host that is not the one the Gateway wrote.
            json!("wss://\t/broker.example"),
            json!("wss://\r\n/broker.example"),
            json!("wss://broker\t.example"),
            // async-nats logs the server address with its query: a token there would leak.
            json!("wss://nats.example.test/?token=secret-sentinel"),
            json!("wss://nats.example.test/?"),
            json!("wss://nats.example.test/#frag"),
            json!("wss://nats.example.test/#token=secret-sentinel"),
            json!(4223),
            json!({"url": "wss://10.44.0.2:4223"}),
            json!(true),
        ] {
            let answer = json!({"url": "wss://reverb.lab", "nats_url": bad.clone()});
            let refused = nats_url(&answer);
            assert!(refused.is_err(), "{bad} was accepted");
            // The reason is logged: it never repeats the URL or its token.
            assert!(
                refused.is_err_and(|reason| !reason.contains("secret-sentinel")),
                "{bad}"
            );
        }
    }

    #[test]
    fn the_nats_user_names_environment_and_generation() {
        let environment: EnvironmentId = ENV.parse().unwrap();
        assert_eq!(nats_user(&environment, 3), format!("conn-target:{ENV}:3"));
    }

    /// The NATS notice and the Reverb `conn.authority.revoked` data are the same JSON, and
    /// map to the same authority notice.
    #[test]
    fn nats_notices_map_as_reverb_notices() {
        let wire =
            json!({"environment_id": ENV, "generation": 2, "revision": 7, "edge_ids": [11, 12]});
        let nats: AuthorityRevokedNotice = serde_json::from_value(wire.clone()).unwrap();
        let reverb: Notice = serde_json::from_value(wire).unwrap();
        let mapped = notice_from_nats(nats);
        assert_eq!(mapped, reverb);
        assert_eq!(
            mapped,
            Notice {
                environment_id: ENV.into(),
                generation: 2,
                revision: 7,
                edge_ids: vec![11, 12],
            }
        );
    }

    /// A scripted subscription: each item is what one `next` returns; a closed channel waits
    /// forever, as a quiet subscription does.
    struct Script(mpsc::UnboundedReceiver<Result<Option<AuthorityRevokedNotice>, String>>);

    impl NoticeSource for Script {
        fn next_notice(&mut self) -> BoxFuture<'_, Result<Option<AuthorityRevokedNotice>, String>> {
            Box::pin(async move {
                match self.0.recv().await {
                    Some(item) => item,
                    None => std::future::pending().await,
                }
            })
        }
    }

    fn revoked(revision: u64, edges: Vec<u64>) -> AuthorityRevokedNotice {
        serde_json::from_value(json!({
            "environment_id": ENV, "generation": 1, "revision": revision, "edge_ids": edges,
        }))
        .unwrap()
    }

    fn link_up(shared: &Shared) -> bool {
        shared.read(|a| a.notice_link())
    }

    async fn until(what: &str, check: impl Fn() -> bool) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !check() {
            assert!(tokio::time::Instant::now() < deadline, "never: {what}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn follow_raises_the_link_applies_notices_and_fails_on_error() {
        let shared = Shared::new(ENV.into(), 1);
        let (items, source) = mpsc::unbounded_channel();
        let (_lost_tx, lost) = watch::channel(false);
        assert!(!link_up(&shared));
        let task = tokio::spawn({
            let shared = shared.clone();
            async move { follow(&shared, Script(source), lost).await }
        });
        until("link up", || link_up(&shared)).await;
        items.send(Ok(Some(revoked(1, vec![11])))).unwrap();
        until("edge 11 fenced", || shared.read(|a| a.is_fenced(11))).await;
        assert!(!shared.read(|a| a.is_fenced(12)));
        items.send(Err("NATS pull refused".into())).unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(3), task).await;
        assert_eq!(ended.unwrap().unwrap(), Err("NATS pull refused".to_owned()));
    }

    #[tokio::test]
    async fn follow_ends_when_the_subscription_ends() {
        let shared = Shared::new(ENV.into(), 1);
        let (items, source) = mpsc::unbounded_channel();
        let (_lost_tx, lost) = watch::channel(false);
        items.send(Ok(None)).unwrap();
        let ended = follow(&shared, Script(source), lost).await;
        assert_eq!(ended, Err("NATS subscription ended".to_owned()));
    }

    /// Opens `shared` as a probe with a snapshot does (edges 11 and 12, revision 0), and
    /// admits a handler on edge 12. Returns the handler's closed flag.
    fn open_with_handler(shared: &Shared) -> watch::Receiver<bool> {
        use super::super::authority::{AuthorityReply, SnapshotEdge};
        let now = tokio::time::Instant::now();
        let wall = conn_support::time::now_ms();
        shared.with(|a| {
            let probe = a.begin_probe("nonce-1".into(), now, wall).unwrap();
            let reply = AuthorityReply {
                nonce: probe.nonce,
                environment_id: ENV.into(),
                generation: 1,
                head_revision: 0,
                server_time: Some(conn_support::time::iso_from_ms(wall)),
                kind: "snapshot".into(),
                edges: Some(vec![
                    SnapshotEdge {
                        edge_id: 11,
                        consumer_node_id: 111,
                    },
                    SnapshotEdge {
                        edge_id: 12,
                        consumer_node_id: 112,
                    },
                ]),
                revisions: None,
                owed: vec![],
            };
            let effects = a.apply_reply(&reply, now, wall);
            assert!(a.available(now), "the snapshot opens the authority");
            let epoch = a.epoch();
            let far = now + Duration::from_secs(3600);
            let (_, closed) = a.admit(12, 0, far, epoch, None, now, wall).unwrap();
            (closed, effects)
        })
    }

    /// With the link up, an open authority and an admitted handler, a NATS notice for another
    /// environment or generation fails everything closed: the authority closes with
    /// `WrongIdentity` and the handler is closed.
    #[tokio::test]
    async fn a_foreign_nats_notice_closes_an_open_authority_and_its_handlers() {
        use super::super::authority::Loss;
        for (environment, generation) in [("another", 1), (ENV, 2)] {
            let shared = Shared::new(ENV.into(), 1);
            let (items, source) = mpsc::unbounded_channel();
            let (_lost_tx, lost) = watch::channel(false);
            let task = tokio::spawn({
                let shared = shared.clone();
                async move { follow(&shared, Script(source), lost).await }
            });
            until("link up", || link_up(&shared)).await;
            let mut closed = open_with_handler(&shared);
            assert!(!*closed.borrow());

            let foreign: AuthorityRevokedNotice = serde_json::from_value(json!({
                "environment_id": environment, "generation": generation,
                "revision": 1, "edge_ids": [11],
            }))
            .unwrap();
            items.send(Ok(Some(foreign))).unwrap();
            let handler_closed =
                tokio::time::timeout(Duration::from_secs(3), closed.wait_for(|c| *c)).await;
            assert!(
                handler_closed.is_ok(),
                "{environment}/{generation}: handler stayed open"
            );
            assert!(!shared.read(|a| a.is_open()));
            assert_eq!(
                shared.read(|a| a.last_loss),
                Some(Loss::WrongIdentity),
                "{environment}/{generation}"
            );
            task.abort();
        }
    }

    /// What the stand-in answers to a connection's first `nats.MSG.NEXT` pull. Later pulls
    /// are never answered (an idle consumer).
    #[derive(Clone)]
    enum FirstPull {
        /// A delivered message with this JSON body.
        Notice(Value),
        /// A status reply: `404`/`409` (the consumer is gone or replaced), `503` (no
        /// responders: nothing serves the consumer any more).
        Status(u16),
        Nothing,
    }

    /// How the NATS stand-in behaves.
    #[derive(Clone)]
    struct NatsScript {
        /// Serve `wss://` with the test CA's server certificate (`testdata/nats-tls`), as the
        /// Gateway's NATS server does; otherwise plain `nats://`.
        tls: bool,
        first_pull: FirstPull,
        /// Hold the first connection's first pull answer until `release` fires.
        hold_first_pull: bool,
        /// Serve connections after the first (pulls stay idle); otherwise close them at once,
        /// as a broker that is down.
        serve_later: bool,
    }

    struct StandIn {
        port: u16,
        accepts: Arc<AtomicUsize>,
        /// Closes the first connection.
        close: tokio::sync::oneshot::Sender<()>,
        release: Arc<tokio::sync::Notify>,
    }

    const NATS_CA: &[u8] = include_bytes!("testdata/nats-tls/ca.pem");
    const NATS_CERT: &[u8] = include_bytes!("testdata/nats-tls/server.pem");
    const NATS_KEY: &[u8] = include_bytes!("testdata/nats-tls/server.key.der");

    fn nats_tls_acceptor() -> tokio_rustls::TlsAcceptor {
        use rustls::pki_types::{
            CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, pem::PemObject,
        };
        let certs = CertificateDer::pem_slice_iter(NATS_CERT)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(NATS_KEY));
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .unwrap();
        tokio_rustls::TlsAcceptor::from(Arc::new(config))
    }

    /// A NATS server stand-in on loopback for the NATS protocol `orbit_nats` speaks: it
    /// answers `nats.open.*` with the consumer name, and pulls as `script` says. It counts
    /// the connections it accepted.
    async fn nats_stand_in(script: NatsScript) -> StandIn {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(tokio::sync::Notify::new());
        let (close_tx, close_rx) = tokio::sync::oneshot::channel::<()>();
        let (count, hold) = (accepts.clone(), release.clone());
        tokio::spawn(async move {
            let mut close = Some(close_rx);
            while let Ok((stream, _)) = listener.accept().await {
                let first = count.fetch_add(1, Ordering::SeqCst) == 0;
                if !first && !script.serve_later {
                    continue;
                }
                let script = script.clone();
                let close = if first { close.take() } else { None };
                let hold = (first && script.hold_first_pull).then(|| hold.clone());
                let first_pull = if first {
                    script.first_pull.clone()
                } else {
                    FirstPull::Nothing
                };
                tokio::spawn(async move {
                    if script.tls {
                        let Some(pipe) = websocket_pipe(stream).await else {
                            return;
                        };
                        serve_nats(pipe, port, first_pull, hold, close).await;
                    } else {
                        serve_nats(stream, port, first_pull, hold, close).await;
                    }
                });
            }
        });
        StandIn {
            port,
            accepts,
            close: close_tx,
            release,
        }
    }

    /// TLS with the test certificate, then a WebSocket, bridged to a byte pipe that carries
    /// the NATS protocol, as NATS's WebSocket listener does.
    async fn websocket_pipe(stream: tokio::net::TcpStream) -> Option<tokio::io::DuplexStream> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let tls = nats_tls_acceptor().accept(stream).await.ok()?;
        let socket = tokio_tungstenite::accept_async(tls).await.ok()?;
        let (mut to_client, mut from_client) = socket.split();
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let (mut pipe_read, mut pipe_write) = tokio::io::split(ours);
        tokio::spawn(async move {
            while let Some(Ok(message)) = from_client.next().await {
                let bytes = match message {
                    Message::Binary(bytes) => bytes.to_vec(),
                    Message::Text(text) => text.as_bytes().to_vec(),
                    Message::Close(_) => break,
                    _ => continue,
                };
                if pipe_write.write_all(&bytes).await.is_err() {
                    break;
                }
            }
        });
        tokio::spawn(async move {
            let mut buffer = vec![0u8; 16 * 1024];
            loop {
                match pipe_read.read(&mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = buffer[..n].to_vec();
                        if to_client.send(Message::Binary(chunk.into())).await.is_err() {
                            return;
                        }
                    }
                }
            }
            let _ = to_client.close().await;
        });
        Some(theirs)
    }

    /// The NATS protocol side of the stand-in, over any byte stream.
    async fn serve_nats<S>(
        stream: S,
        port: u16,
        first_pull: FirstPull,
        hold: Option<Arc<tokio::sync::Notify>>,
        mut close: Option<tokio::sync::oneshot::Receiver<()>>,
    ) where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let (read, mut write) = tokio::io::split(stream);
        let info = json!({
            "server_id": "FAKE", "server_name": "fake", "version": "2.15.2",
            "go": "go", "host": "127.0.0.1", "port": port, "headers": true,
            "max_payload": 1_048_576, "proto": 1, "client_id": 7,
        });
        let _ = write.write_all(format!("INFO {info}\r\n").as_bytes()).await;
        let mut lines = BufReader::new(read);
        let mut subscriptions = std::collections::HashMap::new();
        let mut pulls = 0;
        loop {
            let mut line = String::new();
            let read = tokio::select! {
                _ = async {
                    match close.as_mut() {
                        Some(close) => { let _ = close.await; }
                        None => std::future::pending().await,
                    }
                } => break,
                read = lines.read_line(&mut line) => read,
            };
            if !matches!(read, Ok(n) if n > 0) {
                break;
            }
            let parts: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
            match parts.first().map(String::as_str) {
                Some("PING") => {
                    let _ = write.write_all(b"PONG\r\n").await;
                }
                Some("SUB") if parts.len() >= 3 => {
                    subscriptions.insert(parts[1].clone(), parts[parts.len() - 1].clone());
                }
                Some("PUB") if parts.len() == 4 => {
                    let (subject, reply) = (&parts[1], &parts[2]);
                    let len: usize = parts[3].parse().unwrap();
                    let mut payload = vec![0; len + 2];
                    if lines.read_exact(&mut payload).await.is_err() {
                        break;
                    }
                    let Some(sid) = subscriptions.get(reply) else {
                        continue;
                    };
                    let message = if subject.starts_with("nats.open.") {
                        let name = subject.split('.').nth(3).unwrap_or_default();
                        let body = json!({ "name": name }).to_string();
                        Some(format!("MSG {reply} {sid} {}\r\n{body}\r\n", body.len()))
                    } else if subject.starts_with("nats.MSG.NEXT.") {
                        pulls += 1;
                        if pulls == 1
                            && let Some(hold) = &hold
                        {
                            hold.notified().await;
                        }
                        match (&first_pull, pulls) {
                            (FirstPull::Notice(notice), 1) => {
                                let body = notice.to_string();
                                Some(format!("MSG {reply} {sid} {}\r\n{body}\r\n", body.len()))
                            }
                            (FirstPull::Status(code), 1) => {
                                let header = format!("NATS/1.0 {code}\r\n\r\n");
                                let n = header.len();
                                Some(format!("HMSG {reply} {sid} {n} {n}\r\n{header}\r\n"))
                            }
                            _ => None,
                        }
                    } else {
                        None
                    };
                    if let Some(message) = message {
                        let _ = write.write_all(message.as_bytes()).await;
                    }
                }
                _ => {}
            }
        }
    }

    /// The `wss://` stand-in: `notice` answers the first pull; the first connection lives
    /// until `close` fires and later ones are closed at once.
    async fn fake_nats(
        notice: Option<Value>,
    ) -> (u16, Arc<AtomicUsize>, tokio::sync::oneshot::Sender<()>) {
        let stand_in = nats_stand_in(NatsScript {
            tls: true,
            first_pull: notice.map_or(FirstPull::Nothing, FirstPull::Notice),
            hold_first_pull: false,
            serve_later: false,
        })
        .await;
        (stand_in.port, stand_in.accepts, stand_in.close)
    }

    /// The realtime answer that names the stand-in as the NATS server.
    fn nats_realtime(port: u16) -> Value {
        json!({
            "url": "wss://127.0.0.1:1", "key": "k", "channel": "private-conn-target.7.1",
            "nats_url": format!("wss://127.0.0.1:{port}"),
        })
    }

    /// Blocking #1 of the Slice 2b review: the production `run` loop over real `wss://`, an open
    /// authority with an admitted handler, then the revocation consumer is lost (`404`, `409`,
    /// or `503` no responders). `orbit_nats` ends the subscription instead of quietly making
    /// a new consumer, so the link goes down, the handler closes, and managed access stays
    /// closed even after the link is back, until a fresh snapshot.
    #[tokio::test]
    async fn losing_the_revocation_consumer_fails_closed_until_a_fresh_snapshot() {
        use super::super::gateway::lab_tls;
        for status in [404, 409, 503] {
            let stand_in = nats_stand_in(NatsScript {
                tls: true,
                first_pull: FirstPull::Status(status),
                hold_first_pull: true,
                serve_later: true,
            })
            .await;
            let shared = Shared::new(ENV.into(), 1);
            let gateway = Arc::new(RealtimeGateway {
                realtime: nats_realtime(stand_in.port),
                auths: AtomicUsize::new(0),
            });
            let task = tokio::spawn(run(
                shared.clone(),
                gateway,
                lab_tls(NATS_CA).unwrap(),
                1,
                Arc::from("conn_ms_secret"),
            ));
            until("link up over wss", || link_up(&shared)).await;
            let mut closed = open_with_handler(&shared);
            assert!(!*closed.borrow());

            stand_in.release.notify_one();
            let handler_closed =
                tokio::time::timeout(Duration::from_secs(5), closed.wait_for(|c| *c)).await;
            assert!(handler_closed.is_ok(), "{status}: the handler stayed open");
            assert!(!link_up(&shared), "{status}: the link stayed up");
            assert!(!shared.read(|a| a.is_open()), "{status}");
            assert_eq!(
                shared.read(|a| a.last_loss),
                Some(super::super::authority::Loss::NoticeLinkClosed),
                "{status}"
            );

            // The link comes back on a new connection; access stays closed without a snapshot.
            until("link up again", || link_up(&shared)).await;
            assert!(stand_in.accepts.load(Ordering::SeqCst) >= 2, "{status}");
            let now = tokio::time::Instant::now();
            assert!(
                !shared.read(|a| a.available(now)),
                "{status}: open without a snapshot"
            );
            assert!(!shared.read(|a| a.is_open()), "{status}");
            // A fresh snapshot opens it (asserted inside), and admits again.
            let reopened = open_with_handler(&shared);
            assert!(!*reopened.borrow());
            task.abort();
        }
    }

    /// The marker of the child run of
    /// [`nats_over_wss_with_an_unusable_ssl_cert_file`].
    const SSL_CHILD: &str = "CONN_NATS_TEST_SSL_CHILD";
    const MISSING_CERTS: &str = "/nonexistent/conn-nats-test/certs";

    /// Blocking #2 of the Slice 2b review: with a supplied `rustls::ClientConfig`, async-nats
    /// never reads the system roots, so `SSL_CERT_FILE` and `SSL_CERT_DIR` that point nowhere
    /// do not break the NATS link. async-nats 0.51 loaded them anyway and failed the connect.
    /// The variables are set only in a child run of this test binary: changing the process
    /// environment would race the other tests, and `set_var` is `unsafe`.
    #[test]
    fn a_supplied_tls_config_ignores_an_unusable_ssl_cert_file() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "managed::notices::tests::nats_over_wss_with_an_unusable_ssl_cert_file",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("SSL_CERT_FILE", format!("{MISSING_CERTS}/ca.pem"))
            .env("SSL_CERT_DIR", MISSING_CERTS)
            .env(SSL_CHILD, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stdout}\n{stderr}");
        assert!(stdout.contains("1 passed"), "{stdout}\n{stderr}");
        assert!(stdout.contains("NATS over wss: edge fenced"), "{stdout}");
    }

    #[tokio::test]
    #[ignore = "the child run of a_supplied_tls_config_ignores_an_unusable_ssl_cert_file"]
    async fn nats_over_wss_with_an_unusable_ssl_cert_file() {
        use super::super::gateway::lab_tls;
        if std::env::var_os(SSL_CHILD).is_none() {
            return;
        }
        assert_eq!(
            std::env::var("SSL_CERT_FILE").ok(),
            Some(format!("{MISSING_CERTS}/ca.pem"))
        );
        assert!(!std::path::Path::new(MISSING_CERTS).exists());
        let notice =
            json!({"environment_id": ENV, "generation": 1, "revision": 1, "edge_ids": [11]});
        let stand_in = nats_stand_in(NatsScript {
            tls: true,
            first_pull: FirstPull::Notice(notice),
            hold_first_pull: false,
            serve_later: true,
        })
        .await;
        let shared = Shared::new(ENV.into(), 1);
        let gateway = Arc::new(RealtimeGateway {
            realtime: nats_realtime(stand_in.port),
            auths: AtomicUsize::new(0),
        });
        let task = tokio::spawn(run(
            shared.clone(),
            gateway,
            lab_tls(NATS_CA).unwrap(),
            1,
            Arc::from("conn_ms_secret"),
        ));
        until("edge 11 fenced over wss", || {
            shared.read(|a| a.is_fenced(11))
        })
        .await;
        assert!(link_up(&shared));
        println!("NATS over wss: edge fenced");
        task.abort();
    }

    /// The lab-CA config that trusts the stand-in's test certificate.
    fn nats_ca() -> rustls::ClientConfig {
        rustls::ClientConfig::clone(&super::super::gateway::lab_tls(NATS_CA).unwrap())
    }

    /// The real `RevocationSubscription` over a real async-nats client. Returns the
    /// subscription and the lost flag.
    async fn subscribe_through(
        port: u16,
    ) -> (
        RevocationSubscription,
        watch::Receiver<bool>,
        async_nats::Client,
    ) {
        let environment: EnvironmentId = ENV.parse().unwrap();
        let (lost_tx, lost) = watch::channel(false);
        let client = nats_connect_options(
            &nats_ca(),
            nats_user(&environment, 1),
            "conn_ms_secret".into(),
            lost_tx,
        )
        .connect(format!("wss://127.0.0.1:{port}"))
        .await
        .unwrap();
        let subscription = NatsClient::new(client.clone())
            .revocations(&environment, 1)
            .await
            .unwrap();
        (subscription, lost, client)
    }

    /// The real NATS stack end to end: a matching notice from `TARGET_NOTICES` fences its
    /// edge.
    #[tokio::test]
    async fn a_nats_notice_through_orbit_nats_fences_its_edge() {
        let notice =
            json!({"environment_id": ENV, "generation": 1, "revision": 1, "edge_ids": [11]});
        let (port, _, _close) = fake_nats(Some(notice)).await;
        let (subscription, lost, _client) = subscribe_through(port).await;
        let shared = Shared::new(ENV.into(), 1);
        let task = tokio::spawn({
            let shared = shared.clone();
            async move { follow(&shared, subscription, lost).await }
        });
        until("edge 11 fenced", || shared.read(|a| a.is_fenced(11))).await;
        assert!(link_up(&shared));
        task.abort();
    }

    /// Transport level: `RevocationSubscription` itself refuses a notice for another
    /// environment, before `Authority::notice` sees it. The link ends with that error; the
    /// open authority is not touched by the notice (no `WrongIdentity`, no fence) and is
    /// closed only by the link going down.
    #[tokio::test]
    async fn orbit_nats_refuses_a_foreign_notice_before_the_authority() {
        use super::super::authority::Loss;
        let foreign =
            json!({"environment_id": "another", "generation": 1, "revision": 1, "edge_ids": [11]});
        let (port, _, _close) = fake_nats(Some(foreign)).await;
        let (subscription, lost, _client) = subscribe_through(port).await;
        let shared = Shared::new(ENV.into(), 1);
        shared.set_notice_link(true);
        let closed = open_with_handler(&shared);
        let ended =
            tokio::time::timeout(Duration::from_secs(5), follow(&shared, subscription, lost))
                .await
                .unwrap();
        let reason = ended.unwrap_err();
        assert!(reason.contains("does not match"), "{reason}");
        assert!(!shared.read(|a| a.is_fenced(11)));
        assert!(
            shared.read(|a| a.is_open()),
            "the notice never reached the authority"
        );
        assert_eq!(shared.read(|a| a.last_loss), None);
        assert!(!*closed.borrow());
        // What `run` does next: the link goes down, and access fails closed.
        shared.set_notice_link(false);
        assert_eq!(shared.read(|a| a.last_loss), Some(Loss::NoticeLinkClosed));
        assert!(*closed.borrow());
    }

    /// How many connections a client makes after its server drops it and the client is
    /// dropped at the `Disconnected` event, as the link does.
    async fn reconnects_after_drop(
        options: async_nats::ConnectOptions,
        lost: &mut watch::Receiver<bool>,
    ) -> usize {
        let (port, accepts, close) = fake_nats(None).await;
        let client = tokio::time::timeout(
            Duration::from_secs(5),
            options.connect(format!("wss://127.0.0.1:{port}")),
        )
        .await
        .unwrap()
        .unwrap();
        let _ = close.send(());
        tokio::time::timeout(Duration::from_secs(5), lost.wait_for(|l| *l))
            .await
            .unwrap()
            .unwrap();
        drop(client);
        tokio::time::sleep(Duration::from_millis(1500)).await;
        accepts.load(Ordering::SeqCst).saturating_sub(1)
    }

    /// A NATS client dropped while disconnected stops reconnecting: async-nats's connection
    /// task does not see the drop, so only `max_reconnects` ends it. Without the bound
    /// (async-nats's default) the same scenario keeps reconnecting.
    #[tokio::test]
    async fn a_dropped_nats_client_stops_reconnecting() {
        let (lost_tx, mut lost) = watch::channel(false);
        let options = nats_connect_options(&nats_ca(), "u".into(), "p".into(), lost_tx);
        let bounded = reconnects_after_drop(options, &mut lost).await;
        assert!(
            bounded <= NATS_MAX_RECONNECTS,
            "{bounded} reconnects after the drop"
        );

        let (lost_tx, mut lost) = watch::channel(false);
        let unbounded = async_nats::ConnectOptions::new()
            .tls_client_config(nats_ca())
            .event_callback(move |event| {
                if matches!(event, async_nats::Event::Disconnected) {
                    lost_tx.send_replace(true);
                }
                std::future::ready(())
            });
        let runaway = reconnects_after_drop(unbounded, &mut lost).await;
        assert!(runaway > 3, "the default keeps reconnecting: {runaway}");
    }

    #[tokio::test]
    async fn a_dropped_connection_ends_follow_at_once() {
        let shared = Shared::new(ENV.into(), 1);
        let (_items, source) = mpsc::unbounded_channel();
        let (lost_tx, lost) = watch::channel(false);
        let task = tokio::spawn({
            let shared = shared.clone();
            async move { follow(&shared, Script(source), lost).await }
        });
        until("link up", || link_up(&shared)).await;
        // The subscription is quiet; only the disconnect event can end it.
        lost_tx.send_replace(true);
        let ended = tokio::time::timeout(Duration::from_millis(500), task).await;
        assert_eq!(ended.unwrap().unwrap(), Err("NATS disconnected".to_owned()));
    }

    #[tokio::test]
    async fn a_connection_lost_before_the_subscription_never_raises_the_link() {
        let shared = Shared::new(ENV.into(), 1);
        let (items, source) = mpsc::unbounded_channel();
        let (_lost_tx, lost) = watch::channel(true);
        items.send(Ok(Some(revoked(1, vec![11])))).unwrap();
        let ended = follow(&shared, Script(source), lost).await;
        assert_eq!(ended, Err("NATS disconnected".to_owned()));
        assert!(!link_up(&shared));
        assert!(!shared.read(|a| a.is_fenced(11)));
    }

    /// Defense in depth below `nats_url`'s own check: with a TLS config, async-nats refuses a
    /// server that does not offer TLS, so the credential never goes out in plain text.
    #[tokio::test]
    async fn the_nats_client_refuses_a_plaintext_server() {
        let stand_in = nats_stand_in(NatsScript {
            tls: false,
            first_pull: FirstPull::Nothing,
            hold_first_pull: false,
            serve_later: true,
        })
        .await;
        let (lost_tx, _lost) = watch::channel(false);
        let connected = nats_connect_options(&nats_ca(), "u".into(), "secret".into(), lost_tx)
            .connect(format!("nats://127.0.0.1:{}", stand_in.port))
            .await;
        let refused = connected.err().map(|e| e.kind());
        assert_eq!(refused, Some(async_nats::ConnectErrorKind::Tls));
    }

    /// A Gateway whose `/realtime` answers `realtime`, and that counts Reverb's channel
    /// authorizations.
    struct RealtimeGateway {
        realtime: Value,
        auths: AtomicUsize,
    }

    fn refused() -> BoxFuture<'static, Result<Value, GatewayError>> {
        Box::pin(async {
            Err(GatewayError::Refused {
                status: 404,
                code: "unused".into(),
            })
        })
    }

    impl Gateway for RealtimeGateway {
        fn authority(
            &self,
            _: String,
            _: Option<u64>,
        ) -> BoxFuture<'static, Result<Value, GatewayError>> {
            refused()
        }
        fn introspect(
            &self,
            _: String,
            _: String,
            _: String,
        ) -> BoxFuture<'static, Result<Value, GatewayError>> {
            refused()
        }
        fn ack(&self, _: Value) -> BoxFuture<'static, Result<Value, GatewayError>> {
            refused()
        }
        fn realtime(&self) -> BoxFuture<'static, Result<Value, GatewayError>> {
            let realtime = self.realtime.clone();
            Box::pin(async move { Ok(realtime) })
        }
        fn broadcasting_auth(
            &self,
            _: String,
            _: String,
        ) -> BoxFuture<'static, Result<Value, GatewayError>> {
            self.auths.fetch_add(1, Ordering::SeqCst);
            refused()
        }
        fn attention(&self, _: Value) -> BoxFuture<'static, Result<Value, GatewayError>> {
            refused()
        }
    }

    /// A loopback listener that counts connections and sends `greeting` to each (bytes that
    /// are neither TLS nor a WebSocket), then closes it.
    async fn listener(greeting: &'static [u8]) -> (std::net::SocketAddr, Arc<AtomicUsize>) {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let count = accepted.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                count.fetch_add(1, Ordering::SeqCst);
                let _ = stream.write_all(greeting).await;
                let _ = stream.shutdown().await;
            }
        });
        (address, accepted)
    }

    /// No roots: every certificate fails, as one outside the lab CA does.
    fn untrusting_tls() -> Arc<rustls::ClientConfig> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        Arc::new(
            rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(rustls::RootCertStore::empty())
                .with_no_client_auth(),
        )
    }

    struct Run {
        shared: Arc<Shared>,
        gateway: Arc<RealtimeGateway>,
        task: tokio::task::JoinHandle<()>,
        ups: Arc<Mutex<Vec<bool>>>,
    }

    impl Drop for Run {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    /// Starts [`run`] against `realtime`, and records every value the link takes.
    fn start(realtime: Value) -> Run {
        let shared = Shared::new(ENV.into(), 1);
        let gateway = Arc::new(RealtimeGateway {
            realtime,
            auths: AtomicUsize::new(0),
        });
        let ups = Arc::new(Mutex::new(Vec::new()));
        let mut changes = shared.wait_change();
        tokio::spawn({
            let (shared, ups) = (shared.clone(), ups.clone());
            async move {
                while changes.changed().await.is_ok() {
                    ups.lock().unwrap().push(shared.read(|a| a.notice_link()));
                }
            }
        });
        let task = tokio::spawn(run(
            shared.clone(),
            gateway.clone(),
            untrusting_tls(),
            1,
            Arc::from("conn_ms_secret"),
        ));
        Run {
            shared,
            gateway,
            task,
            ups,
        }
    }

    /// A `ws://` `nats_url` is refused before any connection: no NATS socket, no Reverb socket,
    /// and the link stays down.
    #[tokio::test]
    async fn a_plaintext_nats_url_fails_closed_without_falling_back() {
        let (nats, nats_hits) = listener(b"INFO {}\r\n").await;
        let (reverb, reverb_hits) = listener(b"").await;
        let run = start(json!({
            "url": format!("wss://127.0.0.1:{}", reverb.port()), "key": "k",
            "channel": "private-conn-target.7.1",
            "nats_url": format!("ws://127.0.0.1:{}", nats.port()),
        }));
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(nats_hits.load(Ordering::SeqCst), 0);
        assert_eq!(reverb_hits.load(Ordering::SeqCst), 0);
        assert_eq!(run.gateway.auths.load(Ordering::SeqCst), 0);
        assert!(!link_up(&run.shared));
        assert!(run.ups.lock().unwrap().iter().all(|up| !up));
    }

    /// A `wss://` NATS server whose TLS fails (here: not TLS at all) keeps the link down and is
    /// retried; Reverb is never tried in its place.
    #[tokio::test]
    async fn a_nats_tls_failure_fails_closed_and_retries_the_nats() {
        let (nats, nats_hits) = listener(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
        let (reverb, reverb_hits) = listener(b"").await;
        let run = start(json!({
            "url": format!("wss://127.0.0.1:{}", reverb.port()), "key": "k",
            "channel": "private-conn-target.7.1",
            "nats_url": format!("wss://127.0.0.1:{}", nats.port()),
        }));
        until("two NATS attempts", || {
            nats_hits.load(Ordering::SeqCst) >= 2
        })
        .await;
        assert_eq!(reverb_hits.load(Ordering::SeqCst), 0);
        assert_eq!(run.gateway.auths.load(Ordering::SeqCst), 0);
        assert!(!link_up(&run.shared));
        assert!(run.ups.lock().unwrap().iter().all(|up| !up));
    }

    /// Without `nats_url` the Reverb link runs as before: it connects to the Reverb URL and
    /// never to NATS.
    #[tokio::test]
    async fn without_a_nats_url_reverb_carries_the_notices() {
        let (nats, nats_hits) = listener(b"").await;
        let (reverb, reverb_hits) = listener(b"").await;
        let run = start(json!({
            "url": format!("wss://127.0.0.1:{}", reverb.port()), "key": "k",
            "channel": "private-conn-target.7.1",
        }));
        until("a Reverb attempt", || {
            reverb_hits.load(Ordering::SeqCst) >= 1
        })
        .await;
        let _ = nats;
        assert_eq!(nats_hits.load(Ordering::SeqCst), 0);
        assert!(!link_up(&run.shared));
    }
}
