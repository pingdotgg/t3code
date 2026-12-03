#[cfg(target_os = "ios")]
mod bonjour;
mod bridge;
mod frame;
mod proxy;
mod streams;
#[cfg(test)]
mod tests;

use behaviour::{Behaviour, BehaviourEvent};
use futures::StreamExt;
use libp2p::{
    Multiaddr, PeerId, Swarm, SwarmBuilder, dcutr, identify, mdns, multiaddr::Protocol, noise,
    relay, swarm::SwarmEvent, yamux,
};
use serde::Deserialize;
use std::{io, net::Ipv4Addr, time::Duration};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
    time::timeout,
};
use uuid::Uuid;

const OPEN_QUEUE_CAPACITY: usize = 64;
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub peer_id: String,
    pub direct: Vec<String>,
    pub relays: Vec<String>,
    pub discovery_base_url: Option<String>,
}

fn target_address(address: &str, target: PeerId, circuit: bool) -> Result<Multiaddr, Error> {
    let addr: Multiaddr = address.parse()?;
    if addr.iter().any(|p| p == Protocol::P2pCircuit) {
        return Err("nested circuits are not supported".into());
    }
    if circuit {
        if !matches!(addr.iter().last(), Some(Protocol::P2p(id)) if id != target) {
            return Err("relay address must identify the relay".into());
        }
        Ok(addr.with(Protocol::P2pCircuit).with(Protocol::P2p(target)))
    } else {
        addr.with_p2p(target)
            .map_err(|_| "direct address identifies another peer".into())
    }
}

// The derive generates event forwarding for mDNS's dummy handler, whose events are Infallible.
#[allow(unreachable_code)]
mod behaviour {
    use super::{dcutr, identify, mdns, relay, streams};
    use libp2p::swarm::{NetworkBehaviour, behaviour::toggle::Toggle};

    #[derive(NetworkBehaviour)]
    pub(super) struct Behaviour {
        pub(super) mdns: Toggle<mdns::tokio::Behaviour>,
        pub(super) relay: relay::client::Behaviour,
        pub(super) identify: identify::Behaviour,
        pub(super) dcutr: dcutr::Behaviour,
        pub(super) streams: streams::Streams,
    }
}

async fn dial(
    swarm: &mut Swarm<Behaviour>,
    peer: PeerId,
    addresses: Vec<Multiaddr>,
) -> Result<(), Error> {
    use libp2p::swarm::dial_opts::{DialOpts, PeerCondition};
    let options = DialOpts::peer_id(peer).condition(PeerCondition::Always);
    let options = if addresses.is_empty() {
        options.build()
    } else {
        options.addresses(addresses).build()
    };
    let attempt = options.connection_id();
    swarm.dial(options)?;
    loop {
        match swarm.select_next_some().await {
            SwarmEvent::ConnectionEstablished { peer_id, .. } if peer_id == peer => return Ok(()),
            SwarmEvent::OutgoingConnectionError {
                connection_id,
                error,
                ..
            } if connection_id == attempt => return Err(error.into()),
            _ => {}
        }
    }
}

async fn connect(
    swarm: &mut Swarm<Behaviour>,
    peer: PeerId,
    addresses: &[Multiaddr],
    lan: bool,
) -> Result<(), Error> {
    if swarm.is_connected(&peer) {
        return Ok(());
    }
    let mut last: Error = "no reachable tunnel address".into();
    let (circuit, direct): (Vec<_>, Vec<_>) = addresses
        .iter()
        .cloned()
        .partition(|address| address.iter().any(|p| p == Protocol::P2pCircuit));
    for (candidates, deadline) in [(direct, Duration::from_secs(2)), (circuit, DIAL_TIMEOUT)] {
        if candidates.is_empty() {
            continue;
        }
        match timeout(deadline, dial(swarm, peer, candidates)).await {
            Ok(Ok(())) => return Ok(()),
            Ok(Err(e)) => last = e,
            Err(e) => last = e.into(),
        }
    }
    if !lan {
        return Err(last);
    }
    #[cfg(target_os = "ios")]
    {
        let discovered = bonjour::addresses(peer).await?;
        return timeout(DIAL_TIMEOUT, dial(swarm, peer, discovered)).await?;
    }
    #[cfg(not(target_os = "ios"))]
    {
        #[cfg(target_os = "android")]
        let _multicast_lock = bridge::android::MulticastLock::acquire()?;
        timeout(Duration::from_secs(15), async {
            while !swarm
                .behaviour()
                .mdns
                .as_ref()
                .is_some_and(|mdns| mdns.discovered_nodes().any(|id| id == &peer))
            {
                swarm.select_next_some().await;
            }
            dial(swarm, peer, Vec::new()).await
        })
        .await??;
        Ok(())
    }
}

pub struct Tunnel {
    pub base_url: String,
    peer: PeerId,
    addresses: watch::Sender<Vec<Multiaddr>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Debug)]
struct OpenedStream {
    stream: libp2p::Stream,
    relayed: bool,
}

type Open = oneshot::Sender<io::Result<OpenedStream>>;

async fn dial_batch(
    requests: &mut mpsc::Receiver<Open>,
    first: Open,
    connect: impl Future<Output = Result<(), Error>>,
) -> (Vec<Open>, Result<(), Error>) {
    let mut waiting = vec![first];
    tokio::pin!(connect);
    let result = loop {
        waiting.retain(|reply| !reply.is_closed());
        tokio::select! {
            result = &mut connect => break result,
            Some(reply) = requests.recv(), if waiting.len() < OPEN_QUEUE_CAPACITY => {
                waiting.push(reply);
            }
        }
    };
    // Include requests already queued when the dial finished, including a synchronous failure.
    for _ in 0..requests.len() {
        if let Ok(reply) = requests.try_recv() {
            waiting.push(reply);
        }
    }
    waiting.retain(|reply| !reply.is_closed());
    (waiting, result)
}

fn dial_addresses(endpoint: &Endpoint, peer: PeerId) -> Vec<Multiaddr> {
    let mut addresses = Vec::new();
    for (list, circuit) in [(&endpoint.direct, false), (&endpoint.relays, true)] {
        for raw in list.iter().take(16) {
            if let Ok(address) = target_address(raw, peer, circuit) {
                addresses.push(address);
            }
        }
    }
    addresses
}

pub async fn open(endpoint: Endpoint) -> Result<Tunnel, Error> {
    let peer: PeerId = endpoint.peer_id.parse()?;
    let addresses = dial_addresses(&endpoint, peer);
    let lan_only = endpoint.discovery_base_url.is_some();
    let discover_lan = lan_only || endpoint.relays.is_empty();
    let mut swarm = SwarmBuilder::with_new_identity()
        .with_tokio()
        .with_tcp(
            Default::default(),
            noise::Config::new,
            yamux::Config::default,
        )?
        .with_dns()?
        .with_websocket(noise::Config::new, yamux::Config::default)
        .await?
        .with_relay_client(noise::Config::new, yamux::Config::default)?
        .with_behaviour(move |key, relay| -> Result<_, Error> {
            Ok(Behaviour {
                mdns: if discover_lan && !cfg!(target_os = "ios") {
                    Some(mdns::tokio::Behaviour::new(
                        mdns::Config {
                            query_interval: Duration::from_secs(10),
                            ..Default::default()
                        },
                        key.public().to_peer_id(),
                    )?)
                } else {
                    None
                }
                .into(),
                relay,
                streams: streams::Streams::default(),
                identify: identify::Behaviour::new(identify::Config::new(
                    "/cove/1".into(),
                    key.public(),
                )),
                dcutr: dcutr::Behaviour::new(key.public().to_peer_id()),
            })
        })?
        .with_swarm_config(|config| config.with_idle_connection_timeout(Duration::from_secs(90)))
        .build();
    if !lan_only {
        swarm.listen_on("/ip4/0.0.0.0/tcp/0".parse()?)?;
    }
    connect(&mut swarm, peer, &addresses, discover_lan).await?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let authority = listener.local_addr()?.to_string();
    let prefix = format!("/.cove-tunnel/{}", Uuid::new_v4().simple());
    let base_url = format!("http://{authority}{prefix}/");
    let (hints, latest) = watch::channel(addresses);
    let task = tokio::spawn(async move {
        let mut discovered = Vec::new();
        let mut jobs = JoinSet::new();
        let (tx, mut rx) = mpsc::channel::<Open>(OPEN_QUEUE_CAPACITY);
        let (_lifetime, lifetime) = watch::channel(());
        loop {
            tokio::select! {
                Some(_) = jobs.join_next(), if !jobs.is_empty() => {}
                accepted = listener.accept(), if jobs.len() < 256 => {
                    let Ok((socket, _)) = accepted else { break; };
                    jobs.spawn(proxy::serve(socket, tx.clone(), authority.clone(), prefix.clone(), lifetime.clone()));
                }
                Some(reply) = rx.recv() => {
                    if reply.is_closed() { continue; }
                    if swarm.is_connected(&peer) {
                        swarm.behaviour_mut().streams.open(peer, reply);
                        continue;
                    }
                    let mut addresses = latest.borrow().clone();
                    addresses.extend(discovered.iter().cloned());
                    let (waiting, result) = dial_batch(
                        &mut rx, reply, connect(&mut swarm, peer, &addresses, discover_lan),
                    ).await;
                    match result {
                        Ok(()) => {
                            for reply in waiting {
                                swarm.behaviour_mut().streams.open(peer, reply);
                            }
                        }
                        Err(error) => {
                            let message = error.to_string();
                            for reply in waiting {
                                let _ = reply.send(Err(io::Error::other(message.clone())));
                            }
                        }
                    }
                }
                event = swarm.select_next_some() => {
                    match event {
                        SwarmEvent::Behaviour(BehaviourEvent::Identify(identify::Event::Received { peer_id, info, .. })) if peer_id == peer => {
                            for addr in info.listen_addrs.into_iter().take(16) {
                                if let Ok(addr) = target_address(&addr.to_string(), peer, false)
                                    && discovered.len() < 16 && !discovered.contains(&addr) { discovered.insert(0, addr); }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    });
    Ok(Tunnel {
        base_url,
        peer,
        addresses: hints,
        task,
    })
}
