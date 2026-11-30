//! The app's connection state machine, one per environment scope. It owns the current attempt
//! (its target, its connection and its status), decides which events still count, when a failure
//! re-pairs through Orbit, what Retry repeats, where a link belongs, and which thread is open.
//! Swift renders [`FfiSessionState`] and calls the actions.

use std::fmt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::Value;

use crate::OfflineReader;
use crate::core::{ConnCore, CoreListener};
use crate::orbit::{
    FfiOrbitConnectFailure, FfiOrbitConnectOutcome, FfiOrbitSession, OrbitCore,
    orbit_connect_failure,
};
use crate::types::{
    FfiConnectionStatus, FfiCredential, FfiError, FfiOrbitErrorReason, FfiSavedSession,
    FfiShellSnapshot, FfiThreadSnapshot,
};

/// The cache directory's record of which server (identity) its contents belong to.
const IDENTITY_FILE: &str = "identity";

/// How long a link keeps trying a woken Instance: 12 tries, 5 s apart.
const LINK_TRIES: u32 = 12;
const LINK_RETRY_DELAY: Duration = Duration::from_secs(5);

/// The headline of a rejected sign-in: a definitive outcome, shown even while connecting.
const AUTH_REJECTED: &str = "The server rejected this iPhone's sign-in.";
const IDENTITY_CHANGED: &str =
    "This server's identity changed. Reconnect manually to replace its saved connection.";

/// What an attempt connects to; Retry repeats it.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum FfiSessionTarget {
    /// The primary `agent`-role Node, found through Orbit.
    PrimaryAgent,
    /// One Orbit environment (a linked scope).
    Environment { environment_id: String, wake: bool },
    /// A server paired by URL.
    Manual { server_url: String },
}

/// Where a thread link opens.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiLinkRoute {
    /// In this session: the link's environment is this session's known identity.
    Here,
    /// In the link environment's own scope.
    Elsewhere,
}

/// What the app shows.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum FfiSessionPhase {
    /// No attempt: the pairing form, with the last manual failure if any.
    Idle {
        message: Option<String>,
    },
    /// Finding the server; no connection yet.
    Connecting {
        target: FfiSessionTarget,
    },
    /// A connection exists: the workspace, with its status.
    Live {
        status: FfiConnectionStatus,
    },
    /// The attempt ended. `retry` is what Try again repeats.
    Failed {
        message: String,
        detail: Option<String>,
        retry: FfiSessionTarget,
    },
    Suspended,
}

/// The device's copy of a saved server, drawn before its connection exists.
#[derive(Clone, Debug, Default, PartialEq, Eq, uniffi::Record)]
pub struct FfiLaunchView {
    pub shell: Option<FfiShellSnapshot>,
    pub thread: Option<FfiThreadSnapshot>,
}

/// The one observable state. `revision` grows with every change, so an older state that
/// arrives late can be dropped.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct FfiSessionState {
    pub revision: u64,
    /// The current attempt; snapshots carry it.
    pub connection_id: u64,
    pub phase: FfiSessionPhase,
    pub server_url: Option<String>,
    /// The connected server's Conn environment id, once known.
    pub environment_id: Option<String>,
    /// The connection's offline thread cache is open; read it with [`ConnSession::offline_reader`].
    pub offline_ready: bool,
    pub shows_offline: bool,
    /// This session has had a working connection since launch (or since the user last chose to
    /// connect manually). The app then keeps the workspace up through reconnects and re-pairs.
    pub has_connected: bool,
    /// Grows when this scope connects to a different server than before (an Orbit primary
    /// switch, say): the previous environment's threads are gone.
    pub identity_epoch: u64,
    /// Diagnostics for the app's log; nothing renders them. Connection tries that failed since
    /// the last handshake, start retries used, and whether the grace window is open.
    pub failed_tries: u32,
    pub start_retries: u32,
    pub in_grace: bool,
}

/// Implemented in Swift. Every method is called with no internal locks held.
#[uniffi::export(with_foreign)]
pub trait SessionListener: Send + Sync {
    fn on_state(&self, state: FfiSessionState);
    /// Store this session (or clear it with `None`) exactly as given.
    fn on_save(&self, session: Option<FfiSavedSession>);
    fn on_shell_changed(&self, connection_id: u64);
    fn on_thread(&self, connection_id: u64, snapshot: FfiThreadSnapshot);
    fn on_error(&self, message: String);
    fn on_providers_changed(&self);
    /// The thread's stream reported `thread.deleted` on this connection.
    fn on_thread_deleted(&self, connection_id: u64, thread_id: String);
}

// ---------------------------------------------------------------------------
// The state machine (no I/O)
// ---------------------------------------------------------------------------

/// What the machine needs to know about a live connection.
pub(crate) trait SessionCore: Clone {
    fn auth_rejected(&self) -> bool;
    fn reused_bearer(&self) -> bool;
    fn identity_changed(&self) -> bool;
}

impl SessionCore for Arc<ConnCore> {
    fn auth_rejected(&self) -> bool {
        ConnCore::auth_rejected(self)
    }
    fn reused_bearer(&self) -> bool {
        ConnCore::reused_bearer(self)
    }
    fn identity_changed(&self) -> bool {
        ConnCore::identity_changed(self)
    }
}

/// Side effects the runner carries out for the machine.
#[derive(Debug)]
pub(crate) enum Effect<C> {
    Start {
        id: u64,
        target: FfiSessionTarget,
        saved: Option<FfiSavedSession>,
        credential: Option<FfiCredential>,
    },
    Disconnect(C),
    Reconnect(C),
    Save(Option<FfiSavedSession>),
    FetchEnvironment {
        id: u64,
        server_url: String,
    },
    /// Open the offline thread cache of the server identified by `identity`.
    PrepareOffline {
        id: u64,
        core: C,
        identity: String,
    },
    /// Delete the offline thread cache: the user paired anew or signed out.
    WipeCache,
    OpenThread {
        core: C,
        thread_id: String,
    },
    /// From now on, the connection sends its bearer only to this environment.
    ExpectEnvironment {
        core: C,
        environment_id: String,
    },
    CloseThread {
        core: C,
        thread_id: String,
    },
    /// After `after`, start attempt `id` again if it is still the current one.
    RetryStart {
        id: u64,
        after: Duration,
    },
    /// After `after`, end grace window `id` if it is still the current one.
    EndGrace {
        id: u64,
        after: Duration,
    },
}

/// A fresh first connection (launch, restore, foreground, retry) may show no offline state for
/// this long, or until it first connects. WireGuard and the network can stay down for several
/// seconds on a cold start, longer than the retries below.
const GRACE_WINDOW: Duration = Duration::from_secs(10);

/// Failed tries in a row before a reconnect counts as offline. Backoff waits 250, 500, then
/// 1000 ms, so three failures span about 1.75 s: long enough for a waking network to come up.
const OFFLINE_AFTER_FAILED_TRIES: u32 = 3;

/// A start that fails for a reason that may pass is tried again this many times, 500 ms, 1 s
/// and 2 s apart, before the attempt fails. The network is often still waking at launch.
const START_RETRIES: u32 = 3;
const START_RETRY_DELAY: Duration = Duration::from_millis(500);

struct Attempt<C> {
    id: u64,
    target: FfiSessionTarget,
    core: Option<C>,
    status: FfiConnectionStatus,
    /// A `Failed` status that arrived before the connection was handed over.
    early_failure: Option<String>,
    /// The connection completed a handshake at least once.
    connected_once: bool,
    /// Connection tries that failed since the last handshake, fresh try or foreground.
    failed_tries: u32,
    /// Starts that failed transiently and were scheduled again, since this attempt began.
    start_retries: u32,
    /// A rejected bearer may re-pair through Orbit. False for a re-pair attempt until it
    /// connects, so a fresh pairing that is rejected too can't loop.
    may_recover: bool,
    /// Which server this is (Orbit server id, or a manual server's environment id). The offline
    /// cache opens only once it is known, and belongs to it.
    identity: Option<String>,
    offline_ready: bool,
}

pub(crate) struct Machine<C> {
    /// The app went to the background since the connection was last nudged, so its socket may
    /// have died: the next foreground reconnects. A launch's first foreground leaves a healthy
    /// connection alone.
    backgrounded: bool,
    revision: u64,
    next_id: u64,
    attempt: Option<Attempt<C>>,
    /// The phase while there is no attempt: `Idle` or `Failed`.
    rest: FfiSessionPhase,
    saved: Option<FfiSavedSession>,
    server_url: Option<String>,
    environment_id: Option<String>,
    /// The thread the user has open in this scope (one at a time, as the app shows it). It is
    /// subscribed on every connection this session attaches.
    open_thread: Option<String>,
    has_connected: bool,
    /// The server identity this scope last connected to, and how often it changed.
    last_identity: Option<String>,
    identity_epoch: u64,
    /// The open grace window, by its own id (not an attempt id: start retries replace those).
    /// While it is open, transient trouble does not show as offline.
    grace: Option<u64>,
    next_grace: u64,
    /// `rest` is a `Failed` or `Idle` that may pass (the network was down), not a definitive
    /// outcome such as a rejection, an identity change or a manual target's error.
    rest_transient: bool,
}

impl<C> fmt::Debug for Machine<C> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Machine")
            .field("revision", &self.revision)
            .field("attempt", &self.attempt.as_ref().map(|a| a.id))
            .finish_non_exhaustive()
    }
}

type Effects<C> = Vec<Effect<C>>;

impl<C: SessionCore> Machine<C> {
    pub(crate) fn new() -> Self {
        Self {
            revision: 0,
            next_id: 1,
            attempt: None,
            rest: FfiSessionPhase::Idle { message: None },
            saved: None,
            server_url: None,
            environment_id: None,
            open_thread: None,
            has_connected: false,
            backgrounded: false,
            last_identity: None,
            identity_epoch: 0,
            grace: None,
            next_grace: 1,
            rest_transient: false,
        }
    }

    /// The offline pill. Connecting never shows it; trouble that may pass waits for three failed
    /// tries and for the grace window to close.
    fn shows_offline(&self, phase: &FfiSessionPhase) -> bool {
        // Connecting is never offline. While the launch or foreground grace window is open, the
        // tunnel, discovery and the first tries may all still fail or find nothing; only a failure
        // that outlasts the window is a connection error (Nick asked: no pill while connecting).
        // A changed server identity or a rejected sign-in won't pass by waiting: those show at once.
        if self.grace.is_some() {
            return matches!(
                phase,
                FfiSessionPhase::Failed { message, .. }
                    if message == IDENTITY_CHANGED || message == AUTH_REJECTED
            );
        }
        match phase {
            FfiSessionPhase::Suspended
            | FfiSessionPhase::Live {
                status: FfiConnectionStatus::Failed { .. },
            } => true,
            FfiSessionPhase::Failed { .. } | FfiSessionPhase::Idle { message: Some(_) } => true,
            // A drop, or a reconnect still in its first tries, is connecting, not offline.
            FfiSessionPhase::Live {
                status: FfiConnectionStatus::Reconnecting { .. },
            } => self
                .attempt
                .as_ref()
                .is_some_and(|a| a.failed_tries >= OFFLINE_AFTER_FAILED_TRIES),
            _ => false,
        }
    }

    /// Opens a fresh grace window, replacing any open one.
    fn begin_grace(&mut self, fx: &mut Effects<C>) {
        let id = self.next_grace;
        self.next_grace += 1;
        self.grace = Some(id);
        fx.push(Effect::EndGrace {
            id,
            after: GRACE_WINDOW,
        });
    }

    fn is_grace(&self, id: u64) -> bool {
        self.grace == Some(id)
    }

    /// The grace window is over. A stale `id` does nothing.
    pub(crate) fn end_grace(&mut self, id: u64) -> Effects<C> {
        if self.is_grace(id) {
            self.grace = None;
            self.bump();
        }
        Vec::new()
    }

    pub(crate) fn state(&self) -> FfiSessionState {
        let phase = match &self.attempt {
            None => self.rest.clone(),
            Some(a) if a.core.is_none() => FfiSessionPhase::Connecting {
                target: a.target.clone(),
            },
            Some(a) => FfiSessionPhase::Live {
                status: a.status.clone(),
            },
        };
        FfiSessionState {
            revision: self.revision,
            connection_id: self.attempt.as_ref().map_or(0, |a| a.id),
            shows_offline: self.shows_offline(&phase),
            phase,
            server_url: self.server_url.clone(),
            environment_id: self.environment_id.clone(),
            offline_ready: self.attempt.as_ref().is_some_and(|a| a.offline_ready),
            has_connected: self.has_connected,
            identity_epoch: self.identity_epoch,
            failed_tries: self.attempt.as_ref().map_or(0, |a| a.failed_tries),
            start_retries: self.attempt.as_ref().map_or(0, |a| a.start_retries),
            in_grace: self.grace.is_some(),
        }
    }

    fn is_current(&self, id: u64) -> bool {
        self.attempt.as_ref().is_some_and(|a| a.id == id)
    }

    fn core(&self) -> Option<C> {
        self.attempt.as_ref().and_then(|a| a.core.clone())
    }

    /// Ends the current attempt, if any.
    fn cancel(&mut self, fx: &mut Effects<C>) {
        if let Some(core) = self.attempt.take().and_then(|a| a.core) {
            fx.push(Effect::Disconnect(core));
        }
        self.server_url = None;
        self.environment_id = None;
    }

    fn begin(
        &mut self,
        target: FfiSessionTarget,
        credential: Option<FfiCredential>,
        may_recover: Recover,
    ) -> Effects<C> {
        let mut fx = Vec::new();
        self.cancel(&mut fx);
        let id = self.next_id;
        self.next_id += 1;
        // A manual server reconnects with its saved bearer.
        let credential = credential.or_else(|| match &target {
            FfiSessionTarget::Manual { server_url } => self
                .saved
                .as_ref()
                .filter(|s| s.orbit_server_id.is_none() && s.server_url == *server_url)
                .map(|s| FfiCredential::Bearer {
                    token: s.bearer.clone(),
                }),
            _ => None,
        });
        if let FfiSessionTarget::Manual { server_url } = &target {
            self.server_url = Some(server_url.clone());
        }
        self.attempt = Some(Attempt {
            id,
            target: target.clone(),
            core: None,
            status: FfiConnectionStatus::Connecting,
            early_failure: None,
            connected_once: false,
            failed_tries: 0,
            start_retries: 0,
            may_recover: may_recover == Recover::Allowed,
            identity: None,
            offline_ready: false,
        });
        fx.push(Effect::Start {
            id,
            target,
            saved: self.saved.clone(),
            credential,
        });
        fx
    }

    /// The server identity this session already knows: its attempt's, the environment it
    /// targets (or failed to reach), or its saved session's.
    fn known_identity(&self) -> Option<String> {
        let attempt = self.attempt.as_ref();
        attempt
            .and_then(|a| a.identity.clone())
            .or_else(|| match attempt.map(|a| &a.target) {
                Some(FfiSessionTarget::Environment { environment_id, .. }) => {
                    Some(environment_id.clone())
                }
                _ => None,
            })
            .or_else(|| self.environment_id.clone())
            .or_else(|| match &self.rest {
                // A failed environment scope is still that environment.
                FfiSessionPhase::Failed {
                    retry: FfiSessionTarget::Environment { environment_id, .. },
                    ..
                } => Some(environment_id.clone()),
                _ => None,
            })
            .or_else(|| {
                self.saved
                    .as_ref()
                    .and_then(|s| s.environment_id.clone().or(s.orbit_server_id.clone()))
            })
    }

    // -- user actions -------------------------------------------------------

    /// At launch: a manual session reconnects; anything else goes through Orbit.
    pub(crate) fn launch(&mut self, saved: Option<FfiSavedSession>) -> Effects<C> {
        self.saved = saved.clone();
        let mut fx = match saved {
            Some(s) if s.orbit_server_id.is_none() => self.begin(
                FfiSessionTarget::Manual {
                    server_url: s.server_url,
                },
                None,
                Recover::Allowed,
            ),
            _ => self.begin(FfiSessionTarget::PrimaryAgent, None, Recover::Allowed),
        };
        self.begin_grace(&mut fx);
        fx
    }

    /// A linked environment's session at launch: its saved environment or manual server.
    pub(crate) fn restore(&mut self, saved: Option<FfiSavedSession>) -> Effects<C> {
        self.saved = saved.clone();
        let mut fx = match saved {
            Some(FfiSavedSession {
                orbit_server_id: Some(environment_id),
                ..
            }) => self.follow_environment(environment_id),
            Some(s) => self.begin(
                FfiSessionTarget::Manual {
                    server_url: s.server_url,
                },
                None,
                Recover::Allowed,
            ),
            None => return Vec::new(),
        };
        self.begin_grace(&mut fx);
        fx
    }

    pub(crate) fn connect_primary_agent(&mut self) -> Effects<C> {
        self.begin(FfiSessionTarget::PrimaryAgent, None, Recover::Allowed)
    }

    /// A linked scope opened for an Orbit environment.
    pub(crate) fn connect_environment(&mut self, environment_id: String) -> Effects<C> {
        self.begin(
            FfiSessionTarget::Environment {
                environment_id,
                wake: true,
            },
            None,
            Recover::Allowed,
        )
    }

    fn follow_environment(&mut self, environment_id: String) -> Effects<C> {
        self.begin(
            FfiSessionTarget::Environment {
                environment_id,
                wake: false,
            },
            None,
            Recover::Allowed,
        )
    }

    pub(crate) fn pair_manual(&mut self, server_url: String, pairing_code: String) -> Effects<C> {
        self.identity_epoch += 1;
        self.open_thread = None;
        self.has_connected = false;
        self.saved = None;
        let mut fx = vec![Effect::Save(None), Effect::WipeCache];
        fx.extend(self.begin(
            FfiSessionTarget::Manual { server_url },
            Some(FfiCredential::PairingCode { code: pairing_code }),
            Recover::Allowed,
        ));
        fx
    }

    /// Discovery has no live target for this scope. Keep its identity, credential and open thread.
    fn suspend(&mut self) -> Effects<C> {
        self.rest = FfiSessionPhase::Suspended;
        self.attempt
            .take()
            .and_then(|a| a.core)
            .map(Effect::Disconnect)
            .into_iter()
            .collect()
    }

    /// "Connect manually": stop any attempt and show the pairing form.
    pub(crate) fn connect_manually(&mut self) -> Effects<C> {
        let mut fx = Vec::new();
        self.cancel(&mut fx);
        self.has_connected = false;
        self.last_identity = None;
        self.rest = FfiSessionPhase::Idle { message: None };
        fx
    }

    pub(crate) fn sign_out(&mut self) -> Effects<C> {
        self.identity_epoch += 1;
        let mut fx = self.connect_manually();
        self.saved = None;
        self.open_thread = None;
        fx.push(Effect::Save(None));
        fx.push(Effect::WipeCache);
        fx
    }

    /// Try again: repeat a failed attempt's target, or nudge a live connection.
    pub(crate) fn retry(&mut self) -> Effects<C> {
        let mut fx = match &mut self.attempt {
            Some(a) => {
                // The nudge is a fresh try: connecting again until it fails too.
                a.failed_tries = 0;
                a.start_retries = 0;
                a.core.clone().map(Effect::Reconnect).into_iter().collect()
            }
            None => match self.rest.clone() {
                FfiSessionPhase::Failed { retry, .. } => self.begin(retry, None, Recover::Allowed),
                _ => return Vec::new(),
            },
        };
        // A fresh first connection: the network may still be waking.
        self.begin_grace(&mut fx);
        fx
    }

    /// The app came back to the foreground. A connection that is up or coming up, and has not
    /// been through the background since, is left alone: nudging it would tear down a working
    /// socket and every stream on it (a cold launch's first `.active` did exactly that).
    pub(crate) fn foreground(&mut self) -> Effects<C> {
        let live = self.attempt.as_ref().is_some_and(|a| {
            matches!(
                a.status,
                FfiConnectionStatus::Connected | FfiConnectionStatus::Connecting
            )
        });
        if live && !std::mem::take(&mut self.backgrounded) {
            return Vec::new();
        }
        self.backgrounded = false;
        self.retry()
    }

    /// The app went to the background: the next foreground may find the socket dead.
    pub(crate) fn background(&mut self) -> Effects<C> {
        self.backgrounded = true;
        Vec::new()
    }

    /// Where a link opens. Only a link for this session's already known identity stays here;
    /// any other opens in its environment's own scope. A link never changes this session.
    pub(crate) fn route_link(&self, environment_id: &str) -> FfiLinkRoute {
        if self.known_identity().as_deref() == Some(environment_id) {
            FfiLinkRoute::Here
        } else {
            FfiLinkRoute::Elsewhere
        }
    }

    /// A link arrived. Like [`Self::route_link`]; a link for this session while its last attempt
    /// failed tries again.
    pub(crate) fn open_link(&mut self, environment_id: &str) -> (FfiLinkRoute, Effects<C>) {
        let route = self.route_link(environment_id);
        let fx = if route == FfiLinkRoute::Here && self.attempt.is_none() {
            self.retry()
        } else {
            Vec::new()
        };
        (route, fx)
    }

    /// The user opened a thread. Like the app, a scope shows one thread at a time, so another
    /// open thread is closed. It is subscribed now if connected, and on every later connection.
    pub(crate) fn open_thread(&mut self, thread_id: String) -> Effects<C> {
        let mut fx = Vec::new();
        let previous = self.open_thread.replace(thread_id.clone());
        if let Some(core) = self.core() {
            if let Some(previous) = previous.filter(|p| *p != thread_id) {
                fx.push(Effect::CloseThread {
                    core: core.clone(),
                    thread_id: previous,
                });
            }
            fx.push(Effect::OpenThread { core, thread_id });
        }
        fx
    }

    /// The user left a thread: unsubscribe it.
    pub(crate) fn close_thread(&mut self, thread_id: String) -> Effects<C> {
        if self.open_thread.as_deref() == Some(thread_id.as_str()) {
            self.open_thread = None;
        }
        self.core()
            .map(|core| Effect::CloseThread { core, thread_id })
            .into_iter()
            .collect()
    }

    // -- events -------------------------------------------------------------

    /// The attempt's connection exists. `environment_id` is the Orbit server id for Orbit
    /// targets; a manual server's comes from its saved session, then from the server.
    pub(crate) fn attached(
        &mut self,
        id: u64,
        core: C,
        server_url: String,
        environment_id: Option<String>,
    ) -> Effects<C> {
        if !self.is_current(id) {
            return vec![Effect::Disconnect(core)];
        }
        let saved_identity = self
            .saved
            .as_ref()
            .filter(|s| s.server_url == server_url)
            .and_then(|s| s.environment_id.clone());
        let Some(attempt) = self.attempt.as_mut() else {
            return Vec::new();
        };
        attempt.core = Some(core.clone());
        if let Some(message) = attempt.early_failure.take() {
            return self.failed(id, message);
        }
        let manual = environment_id.is_none();
        self.server_url = Some(server_url.clone());
        // Identify first: another server than before drops the open thread.
        let mut fx = self.identified(id, environment_id.or(saved_identity));
        fx.extend(
            self.open_thread
                .clone()
                .map(|thread_id| Effect::OpenThread {
                    core: core.clone(),
                    thread_id,
                }),
        );
        if manual {
            fx.push(Effect::FetchEnvironment { id, server_url });
        }
        fx
    }

    /// The attempt could not produce a connection, for a reason that may pass: the network is
    /// waking, the Gateway didn't answer. An Orbit target stays connecting and starts again after
    /// a pause, a few times; then it fails like [`Self::start_failed`].
    pub(crate) fn start_failed_transient(
        &mut self,
        id: u64,
        message: String,
        detail: Option<String>,
    ) -> Effects<C> {
        match self.start_again_later(id) {
            Some(fx) => fx,
            None => self.fail_start(id, message, detail, true),
        }
    }

    /// Takes the attempt back to connecting under a new id, so nothing a dropped connection or
    /// an older timer reports counts. `None` for a manual target or when the tries are used up.
    fn start_again_later(&mut self, id: u64) -> Option<Effects<C>> {
        let next_id = self.next_id;
        let attempt = self.attempt.as_mut().filter(|a| a.id == id)?;
        if matches!(attempt.target, FfiSessionTarget::Manual { .. })
            || attempt.start_retries >= START_RETRIES
        {
            return None;
        }
        let after = START_RETRY_DELAY * 2u32.pow(attempt.start_retries);
        attempt.start_retries += 1;
        attempt.id = next_id;
        attempt.status = FfiConnectionStatus::Connecting;
        attempt.early_failure = None;
        attempt.failed_tries = 0;
        attempt.offline_ready = false;
        let mut fx: Effects<C> = attempt
            .core
            .take()
            .map(Effect::Disconnect)
            .into_iter()
            .collect();
        self.next_id += 1;
        fx.push(Effect::RetryStart { id: next_id, after });
        Some(fx)
    }

    /// The pause before a start retry is over.
    pub(crate) fn restart(&mut self, id: u64) -> Effects<C> {
        let Some(attempt) = self
            .attempt
            .as_ref()
            .filter(|a| a.id == id && a.core.is_none())
        else {
            return Vec::new();
        };
        vec![Effect::Start {
            id,
            target: attempt.target.clone(),
            saved: self.saved.clone(),
            credential: None,
        }]
    }

    /// The attempt could not produce a connection, for good.
    pub(crate) fn start_failed(
        &mut self,
        id: u64,
        message: String,
        detail: Option<String>,
    ) -> Effects<C> {
        self.fail_start(id, message, detail, false)
    }

    /// Ends the attempt as failed. `transient`: the cause may pass, so an open grace window
    /// still hides the offline state. A manual target's error is never transient.
    fn fail_start(
        &mut self,
        id: u64,
        message: String,
        detail: Option<String>,
        transient: bool,
    ) -> Effects<C> {
        if !self.is_current(id) {
            return Vec::new();
        }
        let mut fx = Vec::new();
        let target = self.attempt.as_ref().map(|a| a.target.clone());
        self.rest_transient = transient && !matches!(target, Some(FfiSessionTarget::Manual { .. }));
        self.cancel(&mut fx);
        self.rest = match target {
            Some(FfiSessionTarget::Manual { .. }) | None => FfiSessionPhase::Idle {
                message: Some(detail.unwrap_or(message)),
            },
            Some(retry) => FfiSessionPhase::Failed {
                message,
                detail,
                retry,
            },
        };
        fx
    }

    pub(crate) fn status(&mut self, id: u64, status: FfiConnectionStatus) -> Effects<C> {
        if !self.is_current(id) {
            return Vec::new();
        }
        let Some(attempt) = self.attempt.as_mut() else {
            return Vec::new();
        };
        if let FfiConnectionStatus::Failed { message } = status {
            if attempt.core.is_none() {
                attempt.early_failure = Some(message);
                return Vec::new();
            }
            return self.failed(id, message);
        }
        match status {
            FfiConnectionStatus::Connected | FfiConnectionStatus::Connecting => {
                attempt.failed_tries = 0;
            }
            // Straight from Connected it is a drop; otherwise the try before it failed.
            FfiConnectionStatus::Reconnecting { .. }
                if attempt.status != FfiConnectionStatus::Connected =>
            {
                attempt.failed_tries = attempt.failed_tries.saturating_add(1);
            }
            _ => {}
        }
        if status == FfiConnectionStatus::Connected {
            attempt.connected_once = true;
            attempt.start_retries = 0;
            attempt.may_recover = true;
            self.has_connected = true;
            // The first connection worked: from here on, the tries rule decides.
            self.grace = None;
        }
        attempt.status = status;
        Vec::new()
    }

    /// The live connection ended for good.
    fn failed(&mut self, id: u64, message: String) -> Effects<C> {
        let Some(attempt) = self.attempt.as_ref() else {
            return Vec::new();
        };
        let target = attempt.target.clone();
        if attempt
            .core
            .as_ref()
            .is_some_and(SessionCore::identity_changed)
        {
            return self.identity_changed(message);
        }
        let rejected = attempt
            .core
            .as_ref()
            .is_some_and(SessionCore::auth_rejected);
        let reused = attempt
            .core
            .as_ref()
            .is_some_and(SessionCore::reused_bearer);
        let orbit = !matches!(target, FfiSessionTarget::Manual { .. });
        let never_connected = !attempt.connected_once;
        let recover = attempt.may_recover && (attempt.connected_once || reused);
        if orbit && rejected && recover {
            // The bearer is dead: forget it and pair again through Orbit, once.
            self.saved = None;
            let mut fx = vec![Effect::Save(None)];
            fx.extend(self.begin(target, None, Recover::AfterConnecting));
            return fx;
        }
        // The first connection of an attempt may fail for a reason that passes (a pairing the
        // server wasn't ready for). A rejection or a changed identity never does.
        if !rejected
            && never_connected
            && let Some(fx) = self.start_again_later(id)
        {
            return fx;
        }
        let headline = if rejected {
            AUTH_REJECTED
        } else {
            "The connection to the server failed."
        };
        let (message, detail) = if orbit {
            (headline.to_owned(), Some(message))
        } else {
            (message, None)
        };
        self.fail_start(id, message, detail, orbit && !rejected)
    }

    pub(crate) fn bearer(&mut self, id: u64, mut session: FfiSavedSession) -> Effects<C> {
        if !self.is_current(id) {
            return Vec::new();
        }
        if session.environment_id.is_none() {
            session.environment_id = self.attempt.as_ref().and_then(|a| a.identity.clone());
        }
        self.saved = Some(session.clone());
        vec![Effect::Save(Some(session))]
    }

    /// A manual server named its environment (`None`: it couldn't be asked).
    pub(crate) fn environment(&mut self, id: u64, environment_id: Option<String>) -> Effects<C> {
        if !self.is_current(id) {
            return Vec::new();
        }
        let Some(env) = environment_id else {
            return Vec::new();
        };
        match self.attempt.as_ref().and_then(|a| a.identity.clone()) {
            Some(known) if known == env => Vec::new(),
            Some(_) => self.identity_changed(format!("It now reports environment {env}.")),
            None => {
                let mut fx = self.identified(id, Some(env.clone()));
                if let Some(core) = self.core() {
                    // Reconnects of this pairing now go only to this environment.
                    fx.push(Effect::ExpectEnvironment {
                        core,
                        environment_id: env.clone(),
                    });
                }
                if let Some(saved) = self.saved.as_mut().filter(|s| s.environment_id.is_none()) {
                    saved.environment_id = Some(env);
                    fx.push(Effect::Save(Some(saved.clone())));
                }
                fx
            }
        }
    }

    /// Another server answers at this URL. Keep the saved identity and its cache; only a re-pair
    /// the user starts may replace them.
    fn identity_changed(&mut self, detail: String) -> Effects<C> {
        let mut fx = Vec::new();
        let target = self.attempt.as_ref().map(|a| a.target.clone());
        self.cancel(&mut fx);
        self.rest_transient = false;
        if let Some(retry) = target {
            self.rest = FfiSessionPhase::Failed {
                message: IDENTITY_CHANGED.to_owned(),
                detail: Some(detail),
                retry,
            };
        }
        fx
    }

    /// The attempt's server is now known: open its cache.
    fn identified(&mut self, id: u64, identity: Option<String>) -> Effects<C> {
        let Some(identity) = identity else {
            return Vec::new();
        };
        let Some(attempt) = self.attempt.as_mut().filter(|a| a.id == id) else {
            return Vec::new();
        };
        attempt.identity = Some(identity.clone());
        let core = attempt.core.clone();
        self.environment_id = Some(identity.clone());
        let mut fx = Vec::new();
        if self
            .last_identity
            .as_ref()
            .is_some_and(|last| *last != identity)
        {
            // Another server than this scope had: its threads and workspace don't carry over.
            self.has_connected = false;
            self.identity_epoch += 1;
            if let (Some(thread_id), Some(core)) = (self.open_thread.take(), core.clone()) {
                fx.push(Effect::CloseThread { core, thread_id });
            }
        }
        self.last_identity = Some(identity.clone());
        fx.extend(core.map(|core| Effect::PrepareOffline { id, core, identity }));
        fx
    }

    pub(crate) fn offline_ready(&mut self, id: u64) -> Effects<C> {
        if let Some(attempt) = self.attempt.as_mut().filter(|a| a.id == id) {
            attempt.offline_ready = true;
        }
        Vec::new()
    }

    fn bump(&mut self) {
        self.revision += 1;
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Recover {
    Allowed,
    AfterConnecting,
}

// ---------------------------------------------------------------------------
// The runner: ConnSession
// ---------------------------------------------------------------------------

#[derive(Debug, uniffi::Record)]
pub struct FfiLinkedDiscovery {
    pub targets: Vec<crate::orbit::FfiOrbitEnvironment>,
    pub unresolved_endpoints: Vec<String>,
    pub unresolved_server_ids: Vec<String>,
}

/// UniFFI handle to the app's connection: one state machine plus the Orbit client it uses.
#[derive(uniffi::Object)]
pub struct ConnSession {
    orbit: Arc<OrbitCore>,
    listener: Arc<dyn SessionListener>,
    machine: Mutex<Machine<Arc<ConnCore>>>,
    /// Where this session keeps its offline thread cache, if anywhere.
    cache_dir: Option<PathBuf>,
    /// The current attempt's offline reader.
    offline: Mutex<Option<(u64, Arc<OfflineReader>)>>,
    this: Weak<ConnSession>,
}

impl fmt::Debug for ConnSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnSession").finish_non_exhaustive()
    }
}

impl ConnSession {
    pub(crate) fn with_orbit(
        orbit: Arc<OrbitCore>,
        cache_dir: Option<PathBuf>,
        listener: Arc<dyn SessionListener>,
    ) -> Arc<Self> {
        Arc::new_cyclic(|this| Self {
            orbit,
            listener,
            machine: Mutex::new(Machine::new()),
            cache_dir,
            offline: Mutex::new(None),
            this: this.clone(),
        })
    }

    /// Hands an attempt's new connection to the machine, in the app's current phase.
    fn attach_core(
        &self,
        id: u64,
        core: Arc<ConnCore>,
        server_url: String,
        environment_id: Option<String>,
    ) {
        conn_client::perf::mark("session.attached");
        self.step(|m| m.attached(id, core, server_url, environment_id));
    }

    /// Runs one machine step, carries out its effects, then publishes the new state.
    fn step(&self, f: impl FnOnce(&mut Machine<Arc<ConnCore>>) -> Effects<Arc<ConnCore>>) {
        let (fx, state) = {
            let mut machine = self.machine.lock().unwrap_or_else(|e| e.into_inner());
            let fx = f(&mut machine);
            machine.bump();
            (fx, machine.state())
        };
        for effect in fx {
            self.apply(effect);
        }
        self.listener.on_state(state);
    }

    fn is_current(&self, id: u64) -> bool {
        self.machine
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_current(id)
    }

    fn is_grace(&self, id: u64) -> bool {
        self.machine
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_grace(id)
    }

    fn apply(&self, effect: Effect<Arc<ConnCore>>) {
        match effect {
            Effect::Disconnect(core) => core.disconnect(),
            Effect::Reconnect(core) => core.reconnect(),
            Effect::Save(session) => self.listener.on_save(session),
            Effect::Start {
                id,
                target,
                saved,
                credential,
            } => {
                let Some(this) = self.this.upgrade() else {
                    return;
                };
                conn_client::perf::mark("session.start");
                self.orbit.handle().spawn(async move {
                    conn_client::perf::mark("session.attempt_runs");
                    this.run_attempt(id, target, saved, credential).await;
                });
            }
            Effect::FetchEnvironment { id, server_url } => {
                let Some(this) = self.this.upgrade() else {
                    return;
                };
                self.orbit.handle().spawn(async move {
                    let env = fetch_environment_id(&server_url).await;
                    this.step(|m| m.environment(id, env));
                });
            }
            Effect::PrepareOffline { id, core, identity } => {
                core.name_environment(identity.clone());
                let (Some(this), Some(dir)) = (self.this.upgrade(), self.cache_dir.clone()) else {
                    return;
                };
                let Some(dir) = self.claim_cache(id, &dir, &identity) else {
                    return;
                };
                self.orbit.handle().spawn(async move {
                    this.open_offline(id, &core, dir, identity).await;
                });
            }
            Effect::RetryStart { id, after } => {
                let Some(this) = self.this.upgrade() else {
                    return;
                };
                self.orbit.handle().spawn(async move {
                    tokio::time::sleep(after).await;
                    // A newer attempt, a cancel or a manual connect replaced this one meanwhile.
                    if this.is_current(id) {
                        this.step(|m| m.restart(id));
                    }
                });
            }
            Effect::EndGrace { id, after } => {
                let Some(this) = self.this.upgrade() else {
                    return;
                };
                self.orbit.handle().spawn(async move {
                    tokio::time::sleep(after).await;
                    // A later window or the first connection ended this one already.
                    if this.is_grace(id) {
                        this.step(|m| m.end_grace(id));
                    }
                });
            }
            Effect::OpenThread { core, thread_id } => core.open_thread(thread_id),
            Effect::CloseThread { core, thread_id } => core.close_thread(thread_id),
            Effect::ExpectEnvironment {
                core,
                environment_id,
            } => core.expect_environment(environment_id),
            Effect::WipeCache => {
                self.offline
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                if let Some(dir) = &self.cache_dir {
                    let _ = std::fs::remove_dir_all(dir);
                }
            }
        }
    }

    /// Makes the cache directory this attempt's server's, emptying it when it held another
    /// server's. Runs under the machine lock, so only the current attempt writes it.
    fn claim_cache(&self, id: u64, dir: &std::path::Path, identity: &str) -> Option<PathBuf> {
        let machine = self.machine.lock().unwrap_or_else(|e| e.into_inner());
        if !machine.is_current(id) {
            return None;
        }
        claim_cache_dir(dir, identity).ok()
    }

    async fn open_offline(&self, id: u64, core: &ConnCore, dir: PathBuf, identity: String) {
        conn_client::perf::mark("offline.open_start");
        let opened = core
            .prepare_offline(dir.to_string_lossy().into_owned(), identity)
            .await;
        conn_client::perf::mark("offline.open_done");
        match opened {
            Ok(reader) if self.is_current(id) => {
                *self.offline.lock().unwrap_or_else(|e| e.into_inner()) = Some((id, reader));
                self.step(|m| m.offline_ready(id));
            }
            Ok(_) => {}
            Err(err) => {
                if self.is_current(id) {
                    self.listener.on_error(err.to_string());
                }
            }
        }
    }

    fn listener_for(&self, id: u64) -> Arc<dyn CoreListener> {
        Arc::new(AttemptListener {
            session: self.this.clone(),
            id,
        })
    }

    async fn run_attempt(
        self: Arc<Self>,
        id: u64,
        target: FfiSessionTarget,
        saved: Option<FfiSavedSession>,
        credential: Option<FfiCredential>,
    ) {
        let listener = self.listener_for(id);
        match target {
            FfiSessionTarget::PrimaryAgent => {
                // Only a session saved for an Orbit environment can be reused here.
                let saved = saved.and_then(|s| {
                    s.orbit_server_id.map(|server_id| FfiOrbitSession {
                        server_id,
                        server_url: s.server_url,
                        bearer: s.bearer,
                    })
                });
                match self.orbit.connect_primary_agent(saved, listener).await {
                    FfiOrbitConnectOutcome::Connected {
                        core,
                        server_id,
                        server_url,
                        ..
                    } => self.attach_core(id, core, server_url, Some(server_id)),
                    FfiOrbitConnectOutcome::Failed {
                        reason: FfiOrbitConnectFailure::GatewayUnreachable,
                        message,
                        detail,
                    } => {
                        self.step(|m| m.start_failed_transient(id, message, detail));
                    }
                    FfiOrbitConnectOutcome::Failed {
                        message, detail, ..
                    } => self.step(|m| m.start_failed(id, message, detail)),
                }
            }
            FfiSessionTarget::Environment {
                environment_id,
                wake,
            } => {
                // A bearer saved for this environment is reused (and re-paired if refused).
                let cached = saved
                    .filter(|s| s.orbit_server_id.as_deref() == Some(environment_id.as_str()))
                    .map(|s| s.bearer);
                if wake {
                    self.run_link(id, environment_id, cached, listener).await;
                } else {
                    match self
                        .orbit
                        .connect_environment(environment_id.clone(), cached, listener)
                        .await
                    {
                        Ok(core) => {
                            let url = core.server_url();
                            self.attach_core(id, core, url, Some(environment_id));
                        }
                        Err(err) => {
                            let message = err.to_string();
                            self.step(|m| {
                                if is_transient(&err) {
                                    m.start_failed_transient(id, message, None)
                                } else {
                                    m.start_failed(id, message, None)
                                }
                            });
                        }
                    }
                }
            }
            FfiSessionTarget::Manual { server_url } => {
                let Some(credential) = credential else {
                    self.step(|m| {
                        m.start_failed(id, "Paste a pairing URL to connect.".to_owned(), None)
                    });
                    return;
                };
                // A saved bearer goes only to the environment it was saved for.
                let expected = match &credential {
                    FfiCredential::Bearer { .. } => saved
                        .filter(|s| s.orbit_server_id.is_none() && s.server_url == server_url)
                        .and_then(|s| s.environment_id),
                    FfiCredential::PairingCode { .. } => None,
                };
                match ConnCore::start_checked(server_url, credential, listener, None, expected) {
                    Ok(core) => {
                        let url = core.server_url();
                        self.attach_core(id, core, url, None);
                    }
                    Err(err) => self.step(|m| m.start_failed(id, err.to_string(), None)),
                }
            }
        }
    }

    /// Finds the link's environment in the fleet, wakes it if it sleeps, then connects.
    async fn run_link(
        &self,
        id: u64,
        environment_id: String,
        mut cached: Option<String>,
        listener: Arc<dyn CoreListener>,
    ) {
        let fail = |err: &FfiError| match orbit_connect_failure(
            err,
            FfiOrbitConnectFailure::PairingRefused,
        ) {
            FfiOrbitConnectOutcome::Failed {
                message, detail, ..
            } => (message, detail),
            FfiOrbitConnectOutcome::Connected { core, .. } => {
                core.disconnect();
                (String::new(), None)
            }
        };
        let fleet = match self.orbit.fleet().await {
            Ok(fleet) => fleet,
            Err(err) => {
                let (message, detail) = fail(&err);
                self.step(|m| {
                    if is_transient(&err) {
                        m.start_failed_transient(id, message, detail)
                    } else {
                        m.start_failed(id, message, detail)
                    }
                });
                return;
            }
        };
        let Some(target) = fleet.into_iter().find(|t| t.server_id == environment_id) else {
            self.step(|m| {
                m.start_failed(
                    id,
                    "Orbit doesn't list the environment of that thread.".to_owned(),
                    None,
                )
            });
            return;
        };
        if let Some(instance_id) = target.instance_id
            && target.power_state == Some(crate::orbit::FfiOrbitPowerState::Stopped)
            && let Err(err) = self.orbit.wake_instance(instance_id).await
        {
            let (message, detail) = fail(&err);
            self.step(|m| {
                if is_transient(&err) {
                    m.start_failed_transient(id, message, detail)
                } else {
                    m.start_failed(id, message, detail)
                }
            });
            return;
        }
        let mut last = None;
        for _ in 0..LINK_TRIES {
            if !self.is_current(id) {
                return;
            }
            match self
                .orbit
                .connect_environment(environment_id.clone(), cached.take(), Arc::clone(&listener))
                .await
            {
                Ok(core) => {
                    let url = core.server_url();
                    let env = environment_id.clone();
                    self.attach_core(id, core, url, Some(env));
                    return;
                }
                Err(err) => {
                    last = Some(err);
                    // A woken Instance takes a little while to serve.
                    tokio::time::sleep(LINK_RETRY_DELAY).await;
                }
            }
        }
        if let Some(err) = last {
            let (_, detail) = fail(&err);
            self.step(|m| {
                m.start_failed(
                    id,
                    "Couldn't open that thread through Orbit.".to_owned(),
                    detail,
                )
            });
        }
    }
}

#[uniffi::export]
impl ConnSession {
    /// Creates the session over an Orbit Gateway client (`gateway_url`, or the default).
    ///
    /// # Errors
    ///
    /// Returns the [`FfiError`] of [`OrbitCore::new`].
    #[uniffi::constructor]
    pub fn new(
        gateway_url: Option<String>,
        cache_directory: Option<String>,
        listener: Arc<dyn SessionListener>,
    ) -> Result<Arc<Self>, FfiError> {
        Ok(Self::with_orbit(
            OrbitCore::new(gateway_url)?,
            cache_directory.map(PathBuf::from),
            listener,
        ))
    }

    /// The app's main session at launch: a saved manual server, else the primary agent.
    pub fn launch(&self, saved: Option<FfiSavedSession>) {
        conn_client::perf::mark("session.launch");
        self.step(|m| m.launch(saved));
    }

    /// What the device holds for the saved server `identity`, drawn at launch while its
    /// connection is still being found: the thread list and the thread `thread_id`. Neither is
    /// current; the connection's own snapshots replace them.
    pub async fn launch_view(&self, identity: String, thread_id: Option<String>) -> FfiLaunchView {
        let Some(dir) = self.cache_dir.clone() else {
            return FfiLaunchView::default();
        };
        self.orbit
            .handle()
            .spawn(async move {
                // Another server's leftovers are not this one's threads.
                if std::fs::read_to_string(dir.join(IDENTITY_FILE)).ok()? != identity {
                    return None;
                }
                let path = cache_files(&dir).ok()?.join(crate::core::LOCAL_DATABASE);
                let peek = conn_cache::peek(&path, &identity, thread_id.as_deref()).await;
                let catalog = conn_state::providers::ModelCatalog::default();
                let thread = peek.thread.map(|thread| {
                    let meta = peek
                        .shell
                        .as_ref()
                        .and_then(|shell| shell.find_thread(&thread.thread_id))
                        .map(crate::types::ThreadSnapshotMeta::from_shell);
                    crate::types::build_thread_snapshot(&thread, meta.as_ref(), &catalog)
                });
                Some(FfiLaunchView {
                    shell: peek.shell.as_ref().map(crate::types::build_shell_snapshot),
                    thread,
                })
            })
            .await
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    /// A linked environment's session at launch: its saved Orbit environment or manual server.
    pub fn restore(&self, saved: Option<FfiSavedSession>) {
        conn_client::perf::mark("session.restore");
        self.step(|m| m.restore(saved));
    }

    /// The current connection's offline thread cache, once open.
    #[must_use]
    pub fn offline_reader(&self) -> Option<Arc<OfflineReader>> {
        let slot = self.offline.lock().unwrap_or_else(|e| e.into_inner());
        slot.as_ref()
            .filter(|(id, _)| self.is_current(*id))
            .map(|(_, reader)| Arc::clone(reader))
    }

    pub fn follow_environment(&self, environment_id: String, saved: Option<FfiSavedSession>) {
        self.step(|m| {
            m.saved = saved.filter(|s| s.orbit_server_id.as_deref() == Some(&environment_id));
            m.follow_environment(environment_id)
        });
    }

    pub async fn linked_nodes(
        &self,
        primary_id: String,
        saved: Vec<String>,
        disabled: Vec<String>,
    ) -> Result<FfiLinkedDiscovery, FfiError> {
        use conn_orbit::linked::{LinkedPlanInput, plan_linked_environments};
        use std::collections::HashSet;
        self.orbit.me().await?;
        let client = self.orbit.fleet_client();
        self.orbit
            .spawn_on_rt(async move {
                let fleet = client.list_fleet(None).await.map_err(FfiError::from)?;
                if fleet.find_by_server_id(&primary_id).is_none() {
                    return Err(FfiError::Connection {
                        message: "The connected server is not registered in this Orbit fleet."
                            .into(),
                    });
                }
                let targets: Vec<_> = fleet.nodes.into_iter().chain(fleet.instances).collect();
                let saved = saved.into_iter().collect();
                let disabled = disabled.into_iter().collect();
                let plan = plan_linked_environments(&LinkedPlanInput {
                    targets: &targets,
                    primary_id: Some(&primary_id),
                    saved: &saved,
                    held: &HashSet::new(),
                    disabled: &disabled,
                    instance_opt_in: &HashSet::new(),
                    demand: None,
                    pair_attempted_at_ms: &Default::default(),
                    now_ms: 0,
                });
                let wanted: HashSet<_> = plan.connect.into_iter().chain(plan.pair).collect();
                let mut endpoints = std::collections::BTreeMap::<String, Vec<_>>::new();
                for target in &targets {
                    let url = url::Url::parse(&target.url)
                        .map(|u| u.to_string())
                        .unwrap_or_else(|_| target.url.clone());
                    endpoints
                        .entry(url.trim_end_matches('/').to_owned())
                        .or_default()
                        .push(target);
                }
                // A saved, registered sleeping instance still owns its offline inventory.
                let mut linked: Vec<_> = targets
                    .iter()
                    .filter(|t| {
                        !t.is_awake()
                            && t.server_id != primary_id
                            && t.status == conn_orbit::fleet::OrbitTargetStatus::Registered
                            && saved.contains(&t.server_id)
                            && !disabled.contains(&t.server_id)
                    })
                    .map(|t| crate::orbit::map_orbit_environment(t, false))
                    .collect();
                let mut unresolved_endpoints = Vec::new();
                let mut unresolved_server_ids = Vec::new();
                let mut included = HashSet::new();
                for (url, registrations) in endpoints {
                    if !registrations.iter().any(|t| wanted.contains(&t.server_id)) {
                        continue;
                    }
                    // Several Orbit registrations can point at one socket after a host reinstall.
                    let target = if registrations.len() == 1 {
                        registrations.first().copied()
                    } else {
                        let actual = fetch_environment_id(&url).await;
                        registrations
                            .iter()
                            .copied()
                            .find(|t| Some(t.server_id.as_str()) == actual.as_deref())
                    };
                    match target {
                        Some(t)
                            if wanted.contains(&t.server_id)
                                && included.insert(t.server_id.clone()) =>
                        {
                            linked.push(crate::orbit::map_orbit_environment(t, false))
                        }
                        None => {
                            unresolved_endpoints.push(url);
                            unresolved_server_ids.extend(
                                registrations
                                    .iter()
                                    .filter(|t| wanted.contains(&t.server_id))
                                    .map(|t| t.server_id.clone()),
                            );
                        }
                        _ => {}
                    }
                }
                Ok(FfiLinkedDiscovery {
                    targets: linked,
                    unresolved_endpoints,
                    unresolved_server_ids,
                })
            })
            .await
    }

    pub fn connect_primary_agent(&self) {
        self.step(Machine::connect_primary_agent);
    }

    pub fn pair_manual(&self, server_url: String, pairing_code: String) {
        self.step(|m| m.pair_manual(server_url, pairing_code));
    }

    pub fn connect_manually(&self) {
        self.step(Machine::connect_manually);
    }

    pub fn sign_out(&self) {
        self.step(Machine::sign_out);
    }

    pub fn retry(&self) {
        self.step(Machine::retry);
    }

    pub fn suspend(&self) {
        self.step(Machine::suspend);
    }

    pub fn foreground(&self) {
        self.step(Machine::foreground);
    }

    /// The app went to the background: save the thread list now, for the next launch.
    pub fn background(&self) {
        self.step(Machine::background);
        if let Some(core) = self.core() {
            core.save_shell();
        }
    }

    /// Where a link for `environment_id` opens: here only when it is this session's already
    /// known server (trying again if its last attempt failed); otherwise in that environment's
    /// own scope.
    pub fn open_link(&self, environment_id: String) -> FfiLinkRoute {
        let mut route = FfiLinkRoute::Elsewhere;
        self.step(|m| {
            let (r, fx) = m.open_link(&environment_id);
            route = r;
            fx
        });
        route
    }

    /// A linked scope's session connects to its Orbit environment.
    pub fn connect_environment(&self, environment_id: String) {
        self.step(|m| m.connect_environment(environment_id));
    }

    /// The user opened this thread (closing the scope's other one); it stays subscribed across
    /// this session's connections.
    pub fn open_thread(&self, thread_id: String) {
        self.step(|m| m.open_thread(thread_id));
    }

    /// The user left this thread: unsubscribe it.
    pub fn close_thread(&self, thread_id: String) {
        self.step(|m| m.close_thread(thread_id));
    }

    /// Read at presentation time: a callback queued before a socket retry carries no stale rows.
    #[must_use]
    pub fn published_shell(&self, connection_id: u64) -> Option<FfiShellSnapshot> {
        let machine = self.machine.lock().ok()?;
        let attempt = machine.attempt.as_ref().filter(|a| a.id == connection_id)?;
        attempt.core.as_ref()?.published_shell()
    }

    /// The live connection, for thread and command calls.
    #[must_use]
    pub fn core(&self) -> Option<Arc<ConnCore>> {
        self.machine
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .attempt
            .as_ref()
            .and_then(|a| a.core.clone())
    }

    #[must_use]
    pub fn state(&self) -> FfiSessionState {
        self.machine
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .state()
    }
}

/// Feeds one attempt's connection events into the session; events of an older attempt are
/// dropped there.
struct AttemptListener {
    session: Weak<ConnSession>,
    id: u64,
}

impl AttemptListener {
    fn current(&self) -> Option<Arc<ConnSession>> {
        self.session.upgrade().filter(|s| s.is_current(self.id))
    }
}

impl CoreListener for AttemptListener {
    fn on_status(&self, status: FfiConnectionStatus) {
        if let Some(session) = self.session.upgrade() {
            session.step(|m| m.status(self.id, status));
        }
    }

    fn on_bearer_issued(&self, session: FfiSavedSession) {
        if let Some(s) = self.session.upgrade() {
            s.step(|m| m.bearer(self.id, session));
        }
    }

    fn on_shell(&self, _: FfiShellSnapshot) {
        if let Some(s) = self.current() {
            s.listener.on_shell_changed(self.id);
        }
    }

    fn on_thread(&self, snapshot: FfiThreadSnapshot) {
        if let Some(s) = self.current() {
            s.listener.on_thread(self.id, snapshot);
        }
    }

    fn on_error(&self, message: String) {
        if let Some(s) = self.current() {
            s.listener.on_error(message);
        }
    }

    fn on_providers_changed(&self) {
        if let Some(s) = self.current() {
            s.listener.on_providers_changed();
        }
    }

    fn on_thread_deleted(&self, thread_id: String) {
        if let Some(s) = self.current() {
            s.listener.on_thread_deleted(self.id, thread_id);
        }
    }
}

/// A start error that may pass with time: no route yet, a timeout, a proxy that answers nonsense
/// while a host wakes. Everything else (auth, a missing environment, a bad URL) will not.
fn is_transient(err: &FfiError) -> bool {
    matches!(
        err,
        FfiError::Connection { .. }
            | FfiError::Orbit {
                reason: FfiOrbitErrorReason::Unreachable | FfiOrbitErrorReason::InvalidResponse,
                ..
            }
    )
}

/// Empties `dir` unless it already belongs to `identity`, then marks it as `identity`'s.
fn claim_cache_dir(dir: &std::path::Path, identity: &str) -> std::io::Result<PathBuf> {
    let marker = dir.join(IDENTITY_FILE);
    if std::fs::read_to_string(&marker).ok().as_deref() == Some(identity) {
        return cache_files(dir);
    }
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    std::fs::create_dir_all(dir)?;
    let files = tempfile::Builder::new()
        .prefix("pairing-")
        .tempdir_in(dir)?
        .keep();
    std::fs::write(
        dir.join("generation"),
        files
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(std::io::ErrorKind::InvalidData)?,
    )?;
    std::fs::write(marker, identity)?;
    Ok(files)
}

fn cache_files(dir: &std::path::Path) -> std::io::Result<PathBuf> {
    match std::fs::read_to_string(dir.join("generation")) {
        Ok(name)
            if name.strip_prefix("pairing-").is_some_and(|id| {
                !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
            }) =>
        {
            Ok(dir.join(name))
        }
        Ok(_) => Err(std::io::ErrorKind::InvalidData.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(dir.to_owned()),
        Err(error) => Err(error),
    }
}

/// Reads a server's Conn environment id (`/.well-known/t3/environment`).
pub(crate) async fn fetch_environment_id(server_url: &str) -> Option<String> {
    let url = url::Url::parse(server_url)
        .ok()?
        .join(".well-known/t3/environment")
        .ok()?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let body: Value = client.get(url).send().await.ok()?.json().await.ok()?;
    body.get("environmentId")?.as_str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use std::sync::Condvar;

    use conn_orbit::gateway::GatewayResponse;
    use serde_json::json;

    use super::*;
    use crate::orbit::tests::{MockGateway, spawn_mock_conn_server, spawn_rejecting_server};

    const AUTH: &str = "The server rejected this device's sign-in.";

    #[tokio::test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "test uses assert! for diffs while propagating setup errors with ?"
    )]
    async fn image_cache_reset_isolates_pairings_with_the_same_environment()
    -> Result<(), Box<dyn std::error::Error>> {
        let parent = tempfile::tempdir()?;
        let root = parent.path().join("cache");
        let original = claim_cache_dir(&root, "env")?;
        let config = conn_client::ServerConfig {
            http_base_url: url::Url::parse("http://127.0.0.1:9")?,
            credential: conn_client::Credential::Bearer("test".into()),
        };
        let connection =
            conn_client::Connection::start(config, &tokio::runtime::Handle::current()).0;
        let open = |dir: PathBuf| {
            let connection = connection.clone();
            async move {
                conn_cache::Engine::open(
                    &dir.join("local.sqlite3"),
                    "env",
                    connection,
                    conn_cache::Settings::default(),
                )
                .await
            }
        };
        open(original.clone())
            .await?
            .images()
            .save("thread", "version", b"old")
            .await?;
        assert_eq!(claim_cache_dir(&root, "env")?, original);
        std::fs::remove_dir_all(&root)?;
        let replacement = claim_cache_dir(&root, "env")?;
        assert_ne!(original, replacement);
        let fresh = open(replacement).await?;
        assert!(fresh.images().get("thread", "version").await?.is_none());
        Ok(())
    }

    #[derive(Clone, Debug, Default)]
    struct FakeCore {
        rejected: bool,
        reused: bool,
        mismatch: bool,
    }

    impl SessionCore for FakeCore {
        fn auth_rejected(&self) -> bool {
            self.rejected
        }
        fn reused_bearer(&self) -> bool {
            self.reused
        }
        fn identity_changed(&self) -> bool {
            self.mismatch
        }
    }

    fn rejected() -> FakeCore {
        FakeCore {
            rejected: true,
            ..FakeCore::default()
        }
    }

    fn failed(message: &str) -> FfiConnectionStatus {
        FfiConnectionStatus::Failed {
            message: message.to_owned(),
        }
    }

    fn starts(fx: &[Effect<FakeCore>]) -> Vec<(u64, FfiSessionTarget)> {
        fx.iter()
            .filter_map(|e| match e {
                Effect::Start { id, target, .. } => Some((*id, target.clone())),
                _ => None,
            })
            .collect()
    }

    fn link() -> FfiSessionTarget {
        FfiSessionTarget::Environment {
            environment_id: "inst-7".to_owned(),
            wake: true,
        }
    }

    fn opens(fx: &[Effect<FakeCore>]) -> Vec<String> {
        fx.iter()
            .filter_map(|e| match e {
                Effect::OpenThread { thread_id, .. } => Some(thread_id.clone()),
                _ => None,
            })
            .collect()
    }

    fn closes(fx: &[Effect<FakeCore>]) -> Vec<String> {
        fx.iter()
            .filter_map(|e| match e {
                Effect::CloseThread { thread_id, .. } => Some(thread_id.clone()),
                _ => None,
            })
            .collect()
    }

    fn saved(url: &str, orbit: Option<&str>, env: Option<&str>) -> FfiSavedSession {
        FfiSavedSession {
            server_url: url.to_owned(),
            bearer: "bearer".to_owned(),
            orbit_server_id: orbit.map(str::to_owned),
            environment_id: env.map(str::to_owned),
        }
    }

    #[test]
    fn a_rejection_before_the_connection_is_handed_over_still_ends_the_attempt() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        assert!(
            m.status(1, failed(AUTH)).is_empty(),
            "nothing to do before the handover"
        );
        let fx = m.attached(
            1,
            rejected(),
            "http://agent/".to_owned(),
            Some("node-agent".to_owned()),
        );
        assert!(
            starts(&fx).is_empty(),
            "a fresh pairing that is rejected doesn't re-pair"
        );
        assert!(
            matches!(
                m.state().phase,
                FfiSessionPhase::Failed {
                    retry: FfiSessionTarget::PrimaryAgent,
                    ..
                }
            ),
            "the handover doesn't turn the failure back into connecting: {:?}",
            m.state().phase
        );

        // The same early rejection of a reused bearer re-pairs at once.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.status(1, failed(AUTH));
        let reused = FakeCore {
            rejected: true,
            reused: true,
            ..FakeCore::default()
        };
        let fx = m.attached(1, reused, "http://agent/".to_owned(), None);
        assert_eq!(
            starts(&fx),
            vec![(2, FfiSessionTarget::PrimaryAgent)],
            "a rejected reused bearer re-pairs through Orbit"
        );
    }

    #[test]
    fn a_manual_pair_supersedes_a_pending_environment_which_never_saves() {
        let mut m = Machine::<FakeCore>::new();
        assert_eq!(
            starts(&m.connect_environment("inst-7".to_owned())),
            vec![(1, link())],
            "the linked environment starts an attempt"
        );
        let fx = m.pair_manual("http://mac:3773".to_owned(), "code".to_owned());
        assert_eq!(
            starts(&fx).len(),
            1,
            "the manual pair starts its own attempt"
        );
        let fx = m.attached(
            1,
            rejected(),
            "http://inst/".to_owned(),
            Some("inst-7".to_owned()),
        );
        assert!(
            matches!(fx.as_slice(), [Effect::Disconnect(_)]),
            "the late connection is closed, not taken over"
        );
        assert!(
            m.bearer(1, saved("http://inst/", Some("inst-7"), Some("inst-7")))
                .is_empty(),
            "the late attempt never saves a bearer"
        );
        assert!(
            m.status(1, FfiConnectionStatus::Connected).is_empty(),
            "nor changes the status"
        );
        assert_eq!(
            m.state().connection_id,
            2,
            "the manual attempt stays current"
        );
    }

    #[test]
    fn retry_after_a_failed_environment_repeats_it_and_reopens_the_thread() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_environment("inst-7".to_owned());
        let _ = m.open_thread("thread-1".to_owned());
        let _ = m.start_failed(1, "Couldn't reach it.".to_owned(), None);
        assert!(
            matches!(&m.state().phase, FfiSessionPhase::Failed { retry, .. } if *retry == link()),
            "the failure keeps the environment as its retry target"
        );
        assert_eq!(
            starts(&m.retry()),
            vec![(2, link())],
            "Try again opens the same Instance"
        );
        let fx = m.attached(
            2,
            rejected(),
            "http://inst/".to_owned(),
            Some("inst-7".to_owned()),
        );
        assert_eq!(
            opens(&fx),
            vec!["thread-1"],
            "the thread is subscribed once connected"
        );
    }

    #[test]
    fn connection_progress_is_not_an_offline_state() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(Some(saved("http://node/", None, Some("node"))));
        assert!(!m.state().shows_offline);
        let _ = m.attached(1, FakeCore::default(), "http://node/".into(), None);
        assert!(!m.state().shows_offline);
        let reconnecting = |attempt| FfiConnectionStatus::Reconnecting { attempt };
        // Cold launch: the first try fails while the network wakes, the second connects.
        let _ = m.status(1, FfiConnectionStatus::Connecting);
        let _ = m.status(1, reconnecting(1));
        assert!(
            !m.state().shows_offline,
            "one failed try is still connecting"
        );
        let _ = m.status(1, FfiConnectionStatus::Connected);
        assert!(!m.state().shows_offline);
        // A drop (back from the background, say) reconnects without showing offline.
        let _ = m.status(1, reconnecting(1));
        assert!(!m.state().shows_offline, "a drop is not offline");
        let _ = m.status(1, reconnecting(2));
        assert!(
            !m.state().shows_offline,
            "one failed retry is still connecting"
        );
        let _ = m.status(1, reconnecting(3));
        assert!(
            !m.state().shows_offline,
            "two failed retries are still connecting"
        );
        let _ = m.status(1, reconnecting(4));
        assert!(
            m.state().shows_offline,
            "three failed retries confirm offline"
        );
        // Foreground nudges a fresh try: connecting again until it fails three more times and
        // its grace window has closed.
        let (window, _) = grace_window(&m.foreground()).expect("foreground opens a window");
        assert!(!m.state().shows_offline, "a foreground retry is connecting");
        let _ = m.status(1, reconnecting(1));
        let _ = m.status(1, reconnecting(2));
        assert!(!m.state().shows_offline);
        let _ = m.status(1, reconnecting(3));
        assert!(
            !m.state().shows_offline,
            "the window hides three failed tries"
        );
        let _ = m.end_grace(window);
        assert!(m.state().shows_offline);
        let _ = m.status(1, FfiConnectionStatus::Connected);
        assert!(!m.state().shows_offline);
        let _ = m.status(1, failed("Lost connection"));
        assert!(m.state().shows_offline);
    }

    /// The `(id, delay)` of the grace window `fx` opens, if it opens one.
    fn grace_window(fx: &[Effect<FakeCore>]) -> Option<(u64, Duration)> {
        fx.iter().find_map(|e| match e {
            Effect::EndGrace { id, after } => Some((*id, *after)),
            _ => None,
        })
    }

    fn reconnecting(attempt: u32) -> FfiConnectionStatus {
        FfiConnectionStatus::Reconnecting { attempt }
    }

    #[test]
    fn a_cold_launch_shows_offline_only_after_the_grace_window_ends() {
        let mut m = Machine::<FakeCore>::new();
        let fx = m.launch(Some(saved("http://node/", None, Some("node"))));
        let (window, after) = grace_window(&fx).expect("a launch opens a window");
        assert_eq!(after, GRACE_WINDOW);
        let _ = m.attached(1, FakeCore::default(), "http://node/".into(), None);
        for attempt in 1..=OFFLINE_AFTER_FAILED_TRIES {
            let _ = m.status(1, reconnecting(attempt));
            assert!(
                !m.state().shows_offline,
                "failed try {attempt} at a cold launch is still the first connection"
            );
        }
        let revision = m.state().revision;
        let _ = m.end_grace(window);
        assert!(m.state().revision > revision, "the UI re-reads the state");
        assert!(
            m.state().shows_offline,
            "three failed tries confirm offline once the window is over"
        );
    }

    #[test]
    fn a_window_that_ends_before_three_failed_tries_still_waits_for_them() {
        let mut m = Machine::<FakeCore>::new();
        let (window, _) = grace_window(&m.launch(None)).expect("window");
        let _ = m.attached(1, FakeCore::default(), "http://agent/".into(), None);
        let _ = m.status(1, reconnecting(1));
        let _ = m.status(1, reconnecting(2));
        let _ = m.end_grace(window);
        assert!(!m.state().shows_offline, "two failed tries are connecting");
        let _ = m.status(1, reconnecting(3));
        assert!(m.state().shows_offline);
    }

    #[test]
    fn a_start_that_exhausts_its_retries_inside_the_window_shows_offline_after_it_ends() {
        let mut m = Machine::<FakeCore>::new();
        let (window, _) = grace_window(&m.launch(None)).expect("window");
        let mut id = 1;
        for _ in 0..START_RETRIES {
            let fx = m.start_failed_transient(id, "Can't reach the Orbit Gateway.".into(), None);
            id = retry_start(&fx).expect("retry").0;
        }
        let fx = m.start_failed_transient(id, "Can't reach the Orbit Gateway.".into(), None);
        assert!(retry_start(&fx).is_none(), "the tries are used up");
        assert!(matches!(m.state().phase, FfiSessionPhase::Failed { .. }));
        assert!(
            !m.state().shows_offline,
            "the network may still be waking: the window holds the pill back"
        );
        let _ = m.end_grace(window);
        assert!(m.state().shows_offline);
    }

    #[test]
    fn restore_and_foreground_start_a_new_window() {
        let mut m = Machine::<FakeCore>::new();
        assert!(
            grace_window(&m.restore(None)).is_none(),
            "nothing to connect, nothing to wait for"
        );
        let fx = m.restore(Some(saved("http://inst/", Some("inst-7"), Some("inst-7"))));
        let (restored, _) = grace_window(&fx).expect("a restore opens a window");

        let (first, _) = grace_window(&m.launch(None)).expect("window");
        let _ = m.attached(2, FakeCore::default(), "http://agent/".into(), None);
        let _ = m.status(2, FfiConnectionStatus::Connected);
        for attempt in 1..=OFFLINE_AFTER_FAILED_TRIES + 1 {
            let _ = m.status(2, reconnecting(attempt));
        }
        assert!(m.state().shows_offline, "the window ended at Connected");

        let (second, after) = grace_window(&m.foreground()).expect("foreground opens a window");
        assert_eq!(after, GRACE_WINDOW);
        assert!(second != first && second != restored, "a window of its own");
        assert!(!m.state().shows_offline);
        for attempt in 1..=OFFLINE_AFTER_FAILED_TRIES {
            let _ = m.status(2, reconnecting(attempt));
        }
        assert!(!m.state().shows_offline, "the new window holds");
        let _ = m.end_grace(second);
        assert!(m.state().shows_offline);
    }

    /// A launch's first foreground leaves a working connection alone; one after the background
    /// reconnects, since the socket may have died meanwhile.
    #[test]
    fn foreground_reconnects_only_after_the_background() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let _ = m.attached(1, FakeCore::default(), "http://agent/".into(), None);
        let _ = m.status(1, FfiConnectionStatus::Connected);
        let reconnects = |fx: &Effects<FakeCore>| {
            fx.iter()
                .filter(|e| matches!(e, Effect::Reconnect(_)))
                .count()
        };
        assert_eq!(
            reconnects(&m.foreground()),
            0,
            "a cold launch keeps its connection"
        );
        let _ = m.background();
        assert_eq!(
            reconnects(&m.foreground()),
            1,
            "back from the background: reconnect"
        );
        assert_eq!(reconnects(&m.foreground()), 0, "once");
    }

    #[test]
    fn connecting_ends_the_window_and_a_later_drop_follows_the_tries_rule() {
        let mut m = Machine::<FakeCore>::new();
        let (window, _) = grace_window(&m.launch(None)).expect("window");
        let _ = m.attached(1, FakeCore::default(), "http://agent/".into(), None);
        let _ = m.status(1, reconnecting(1));
        let _ = m.status(1, FfiConnectionStatus::Connected);
        let revision = m.state().revision;
        assert!(
            m.end_grace(window).is_empty() && m.state().revision == revision,
            "Connected already ended it: the timer finds nothing to do"
        );
        // The network drops: the first try after a drop is the drop itself.
        for attempt in 1..=OFFLINE_AFTER_FAILED_TRIES {
            let fx = m.status(1, reconnecting(attempt));
            assert!(grace_window(&fx).is_none(), "a drop opens no new window");
            assert!(
                !m.state().shows_offline,
                "try {attempt} is still connecting"
            );
        }
        let _ = m.status(1, reconnecting(OFFLINE_AFTER_FAILED_TRIES + 1));
        assert!(
            m.state().shows_offline,
            "three failed tries confirm offline"
        );
    }

    #[test]
    fn only_identity_and_sign_in_outcomes_show_inside_the_window() {
        // An identity change.
        let mut m = Machine::<FakeCore>::new();
        let fx = m.launch(None);
        assert!(grace_window(&fx).is_some());
        let changed = FakeCore {
            mismatch: true,
            ..FakeCore::default()
        };
        let _ = m.status(1, failed("Another server answers"));
        let _ = m.attached(1, changed, "http://agent/".into(), Some("a".into()));
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Failed { message, .. } if message == IDENTITY_CHANGED
        ));
        assert!(m.state().shows_offline, "identity change");

        // A rejected sign-in.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let _ = m.status(1, failed(AUTH));
        let _ = m.attached(1, rejected(), "http://agent/".into(), Some("a".into()));
        assert!(m.state().shows_offline, "auth rejected");

        // A rejection after the connection was handed over.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let _ = m.attached(1, rejected(), "http://agent/".into(), Some("a".into()));
        let _ = m.status(1, failed(AUTH));
        assert!(m.state().shows_offline, "auth rejected after the handover");

        // A definitive start error, such as a machine Orbit doesn't list.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.restore(Some(saved("http://inst/", Some("inst-7"), Some("inst-7"))));
        let _ = m.start_failed(
            1,
            "Orbit doesn't list the environment of that thread.".into(),
            None,
        );
        assert!(
            !m.state().shows_offline,
            "not listed yet may be discovery catching up at launch: wait for the window"
        );

        // A manual target's error, even one that would be transient for Orbit.
        let mut m = Machine::<FakeCore>::new();
        let fx = m.launch(Some(saved("http://mac:3773/", None, Some("env-a"))));
        assert!(grace_window(&fx).is_some());
        let _ = m.start_failed_transient(1, "Couldn't reach it.".into(), None);
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Idle { message: Some(_) }
        ));
        assert!(
            !m.state().shows_offline,
            "an unreachable target at launch may be the tunnel coming up: wait for the window"
        );
    }

    #[test]
    fn a_stale_end_grace_does_nothing() {
        let mut m = Machine::<FakeCore>::new();
        let (first, _) = grace_window(&m.launch(None)).expect("window");
        let _ = m.attached(1, FakeCore::default(), "http://agent/".into(), None);
        for attempt in 1..=OFFLINE_AFTER_FAILED_TRIES {
            let _ = m.status(1, reconnecting(attempt));
        }
        let (second, _) = grace_window(&m.foreground()).expect("window");
        assert_ne!(first, second);
        let revision = m.state().revision;
        assert!(m.end_grace(first).is_empty(), "the older window's timer");
        assert!(m.end_grace(second + 100).is_empty(), "an unknown id");
        assert_eq!(m.state().revision, revision, "nothing changed");
        for attempt in 1..=OFFLINE_AFTER_FAILED_TRIES {
            let _ = m.status(1, reconnecting(attempt));
        }
        assert!(!m.state().shows_offline, "the current window still holds");
        let _ = m.end_grace(second);
        assert!(m.state().shows_offline);
        let revision = m.state().revision;
        let _ = m.end_grace(second);
        assert_eq!(m.state().revision, revision, "a window ends once");
    }

    #[test]
    fn suspending_inside_a_window_waits_for_the_window() {
        let mut m = Machine::<FakeCore>::new();
        let (window, _) = grace_window(&m.launch(None)).expect("window");
        let fx = m.suspend();
        assert!(grace_window(&fx).is_none(), "suspend opens no window");
        assert!(matches!(m.state().phase, FfiSessionPhase::Suspended));
        assert!(
            !m.state().shows_offline,
            "discovery may find nothing while the app starts"
        );
        let _ = m.end_grace(window);
        assert!(
            m.state().shows_offline,
            "still suspended once the window ends"
        );
    }

    /// The `(id, delay)` of the start retry in `fx`, if it holds one.
    fn retry_start(fx: &[Effect<FakeCore>]) -> Option<(u64, Duration)> {
        fx.iter().find_map(|e| match e {
            Effect::RetryStart { id, after } => Some((*id, *after)),
            _ => None,
        })
    }

    #[test]
    fn a_cold_launch_whose_discovery_fails_twice_then_connects_never_shows_offline() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let mut id = 1;
        for expected in [500, 1000] {
            let fx = m.start_failed_transient(id, "Can't reach the Orbit Gateway.".into(), None);
            let (next, after) = retry_start(&fx).expect("a transient failure schedules a retry");
            assert_eq!(after, Duration::from_millis(expected));
            assert!(!m.state().shows_offline, "waiting to retry is connecting");
            assert!(
                matches!(m.state().phase, FfiSessionPhase::Connecting { .. }),
                "{:?}",
                m.state().phase
            );
            assert_eq!(m.state().connection_id, next);
            assert_eq!(
                starts(&m.restart(next)),
                vec![(next, FfiSessionTarget::PrimaryAgent)],
                "the timer starts the attempt again"
            );
            assert!(!m.state().shows_offline);
            id = next;
        }
        let _ = m.attached(id, FakeCore::default(), "http://agent/".into(), None);
        let _ = m.status(id, FfiConnectionStatus::Connected);
        assert!(!m.state().shows_offline);
        assert!(m.state().has_connected);
    }

    #[test]
    fn three_start_failures_in_a_row_are_retried_and_the_fourth_shows_offline() {
        let mut m = Machine::<FakeCore>::new();
        let (window, _) = grace_window(&m.launch(None)).expect("window");
        let mut id = 1;
        let mut delays = Vec::new();
        for _ in 0..START_RETRIES {
            let fx = m.start_failed_transient(id, "Can't reach the Orbit Gateway.".into(), None);
            let (next, after) = retry_start(&fx).expect("retry");
            delays.push(after);
            assert!(!m.state().shows_offline);
            id = next;
        }
        assert_eq!(
            delays,
            [500, 1000, 2000].map(Duration::from_millis),
            "the pause doubles"
        );
        let fx = m.start_failed_transient(id, "Can't reach the Orbit Gateway.".into(), None);
        assert!(retry_start(&fx).is_none(), "the tries are used up");
        // The launch window is still open; a later test covers what it hides.
        let _ = m.end_grace(window);
        assert!(m.state().shows_offline);
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Failed {
                retry: FfiSessionTarget::PrimaryAgent,
                ..
            }
        ));
        // Try again starts over with a full set of retries.
        assert_eq!(
            starts(&m.retry()),
            vec![(id + 1, FfiSessionTarget::PrimaryAgent)]
        );
        let fx = m.start_failed_transient(id + 1, "Can't reach the Orbit Gateway.".into(), None);
        assert_eq!(
            retry_start(&fx).map(|(_, after)| after),
            Some(START_RETRY_DELAY)
        );
        assert!(!m.state().shows_offline);
    }

    #[test]
    fn a_definitive_failure_shows_at_once_without_retries() {
        // An identity change after the handover, before any connection.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_environment("inst-7".to_owned());
        let changed = FakeCore {
            mismatch: true,
            ..FakeCore::default()
        };
        let _ = m.status(1, failed("Another server answers"));
        let fx = m.attached(
            1,
            changed,
            "http://inst/".to_owned(),
            Some("inst-7".to_owned()),
        );
        assert!(retry_start(&fx).is_none());
        assert!(m.state().shows_offline);
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Failed { message, .. } if message == IDENTITY_CHANGED
        ));

        // A rejected sign-in.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.status(1, failed(AUTH));
        let fx = m.attached(1, rejected(), "http://agent/".into(), Some("a".into()));
        assert!(retry_start(&fx).is_none());
        assert!(m.state().shows_offline);

        // A definitive start error (the executor calls `start_failed`).
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let fx = m.start_failed(1, "Orbit couldn't pair this iPhone.".into(), None);
        assert!(fx.is_empty());
        assert!(m.state().shows_offline);

        // A manual target never retries on its own, even for a transient failure.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(Some(saved("http://mac:3773/", None, Some("env-a"))));
        let fx = m.start_failed_transient(1, "Couldn't reach it.".into(), None);
        assert!(retry_start(&fx).is_none());
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Idle { message: Some(_) }
        ));
    }

    #[test]
    fn a_first_connection_failure_that_is_not_a_rejection_is_retried() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.status(1, failed("The server closed the pairing."));
        let fx = m.attached(
            1,
            FakeCore::default(),
            "http://agent/".into(),
            Some("a".into()),
        );
        let (next, after) = retry_start(&fx).expect("retry");
        assert_eq!(after, START_RETRY_DELAY);
        assert!(fx.iter().any(|e| matches!(e, Effect::Disconnect(_))));
        assert!(!m.state().shows_offline);
        assert_eq!(m.state().connection_id, next);
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Connecting { .. }
        ));

        // A connection that worked once and then ended for good is not a start failure.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.attached(
            1,
            FakeCore::default(),
            "http://agent/".into(),
            Some("a".into()),
        );
        let _ = m.status(1, FfiConnectionStatus::Connected);
        let fx = m.status(1, failed("Lost connection"));
        assert!(retry_start(&fx).is_none());
        assert!(m.state().shows_offline);
    }

    #[test]
    fn a_retry_timer_for_a_replaced_or_cancelled_attempt_does_nothing() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let fx = m.start_failed_transient(1, "Can't reach the Orbit Gateway.".into(), None);
        let (pending, _) = retry_start(&fx).expect("retry");

        // The user connects manually while the timer runs.
        let _ = m.connect_manually();
        let revision = m.state().revision;
        assert!(m.restart(pending).is_empty(), "cancelled");
        assert!(!m.is_current(pending));
        assert_eq!(m.state().revision, revision);

        // A foreground starts a new attempt while an older timer is pending.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let fx = m.start_failed_transient(1, "Can't reach the Orbit Gateway.".into(), None);
        let (pending, _) = retry_start(&fx).expect("retry");
        let _ = m.pair_manual("http://mac:3773".into(), "code".into());
        assert!(m.restart(pending).is_empty(), "replaced");
        assert!(matches!(
            m.state().phase,
            FfiSessionPhase::Connecting {
                target: FfiSessionTarget::Manual { .. }
            }
        ));

        // A late failure of a start the retry replaced is dropped too.
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let fx = m.start_failed_transient(1, "Can't reach the Orbit Gateway.".into(), None);
        assert!(retry_start(&fx).is_some());
        assert!(
            m.start_failed_transient(1, "late".into(), None).is_empty(),
            "id 1 is no longer current"
        );
    }

    #[test]
    fn a_successful_connect_resets_the_start_retries() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(None);
        let mut id = 1;
        for _ in 0..START_RETRIES {
            let fx = m.start_failed_transient(id, "x".into(), None);
            id = retry_start(&fx).expect("retry").0;
        }
        let _ = m.attached(
            id,
            FakeCore::default(),
            "http://agent/".into(),
            Some("a".into()),
        );
        let _ = m.status(id, FfiConnectionStatus::Connected);
        // A later start failure of the same attempt has the full set of retries again.
        let fx = m.start_failed_transient(id, "x".into(), None);
        assert_eq!(retry_start(&fx).map(|(_, a)| a), Some(START_RETRY_DELAY));
    }

    #[test]
    fn a_saved_primary_discovers_other_registered_nodes_and_refuses_an_unknown_primary() {
        use conn_orbit::gateway::GatewayResponse;
        let gateway = MockGateway::new(|req| {
            let data = match req.path.as_str() {
                "/me" => json!({"id":1,"name":"phone","wireguard_ip":"10.0.0.2"}),
                "/environments" => {
                    let ids = [
                        "primary", "desktop", "sleeping", "unsaved", "disabled", "expired",
                        "cleanup",
                    ];
                    json!(ids.map(|id| {
                        let sleeping = !matches!(id, "primary" | "desktop");
                        json!({
                            "environment_id": id, "label": id, "url": format!("http://{id}/"),
                            "status": if id == "expired" { "session_expired" } else { "registered" },
                            "instance_id": sleeping.then_some(19), "power_state": "stopped",
                            "cleanup_pending": id == "cleanup",
                        })
                    }))
                }
                other => panic!("Unexpected discovery request: {other}"),
            };
            Ok(GatewayResponse {
                status: 200,
                body: json!({"data":data}).to_string(),
            })
        });
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).unwrap(),
            None,
            Arc::new(Recorder::default()),
        );
        let discover = |id: &str| {
            futures::executor::block_on(
                session.linked_nodes(
                    id.to_owned(),
                    [
                        "desktop", "sleeping", "disabled", "expired", "cleanup", "removed",
                    ]
                    .map(String::from)
                    .to_vec(),
                    vec!["disabled".into()],
                ),
            )
        };
        let targets = discover("primary").unwrap().targets;
        assert_eq!(
            targets
                .iter()
                .map(|t| (t.server_id.as_str(), t.is_awake))
                .collect::<std::collections::BTreeSet<_>>(),
            std::collections::BTreeSet::from([("desktop", true), ("sleeping", false)])
        );
        assert!(discover("other").is_err());
    }

    #[test]
    fn duplicate_registrations_create_only_the_scope_named_by_the_descriptor() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let (url, saw_bearer) = runtime.block_on(server_named("current"));
        let gateway = MockGateway::new(move |req| {
            let data = match req.path.as_str() {
                "/me" => json!({"id":1,"name":"phone","wireguard_ip":"10.0.0.2"}),
                "/environments" => {
                    json!(["primary", "stale", "current", "ambiguous-a", "ambiguous-b"].map(|id| {
                    let endpoint = match id {
                        "primary" => "http://primary/",
                        "current" => &url,
                        "stale" => url.trim_end_matches('/'),
                        _ => "http://127.0.0.1:0/",
                    };
                    json!({"environment_id":id,"label":id,"url":endpoint,"status":"registered"})
                }))
                }
                other => panic!("Discovery must not mint pairings: {other}"),
            };
            Ok(GatewayResponse {
                status: 200,
                body: json!({"data":data}).to_string(),
            })
        });
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).unwrap(),
            None,
            Arc::new(Recorder::default()),
        );
        let plan = futures::executor::block_on(session.linked_nodes(
            "primary".into(),
            vec!["stale".into(), "removed".into(), "ambiguous-a".into()],
            vec![],
        ))
        .unwrap();
        assert_eq!(
            plan.targets
                .iter()
                .map(|t| t.server_id.as_str())
                .collect::<Vec<_>>(),
            ["current"]
        );
        assert_eq!(plan.unresolved_endpoints, ["http://127.0.0.1:0"]);
        assert_eq!(plan.unresolved_server_ids, ["ambiguous-a", "ambiguous-b"]);
        assert!(!saw_bearer.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn a_suspended_environment_stops_its_driver_and_reopens_its_cached_thread_on_wake() {
        let mut machine = Machine::<FakeCore>::new();
        let credential = saved("http://inst/", Some("inst-7"), Some("inst-7"));
        let _ = machine.restore(Some(credential.clone()));
        let _ = machine.attached(
            1,
            FakeCore::default(),
            "http://inst/".into(),
            Some("inst-7".into()),
        );
        let _ = machine.status(1, FfiConnectionStatus::Reconnecting { attempt: 1 });
        assert!(matches!(
            machine.suspend().as_slice(),
            [Effect::Disconnect(_)]
        ));
        assert_eq!(machine.state().environment_id.as_deref(), Some("inst-7"));
        assert_eq!(machine.saved, Some(credential));
        assert_eq!(machine.route_link("inst-7"), FfiLinkRoute::Here);
        assert!(machine.foreground().is_empty());
        assert!(machine.open_thread("cached".into()).is_empty());
        assert!(machine.status(1, failed("late failure")).is_empty());
        assert!(matches!(machine.state().phase, FfiSessionPhase::Suspended));
        assert!(machine.suspend().is_empty());
        assert_eq!(starts(&machine.follow_environment("inst-7".into()))[0].0, 2);
        assert_eq!(
            opens(&machine.attached(
                2,
                FakeCore::default(),
                "http://inst/".into(),
                Some("inst-7".into())
            )),
            ["cached"]
        );
    }

    #[test]
    fn a_linked_environment_restores_its_own_target() {
        let mut m = Machine::<FakeCore>::new();
        assert_eq!(
            starts(&m.restore(Some(saved("http://inst/", Some("inst-7"), Some("inst-7"))))),
            vec![(
                1,
                FfiSessionTarget::Environment {
                    environment_id: "inst-7".to_owned(),
                    wake: false
                }
            )],
            "a linked environment reconnects to itself, not the primary agent"
        );
    }

    #[test]
    fn a_link_for_b_while_a_connects_and_fails_leaves_a_alone() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(Some(saved("http://agent/", Some("node-a"), Some("node-a"))));
        assert_eq!(
            m.route_link("env-b"),
            FfiLinkRoute::Elsewhere,
            "B opens in its own scope while A is still connecting"
        );
        assert_eq!(
            m.route_link("node-a"),
            FfiLinkRoute::Here,
            "A's own link stays"
        );
        let fx = m.start_failed(1, "Gateway down".to_owned(), None);
        assert!(starts(&fx).is_empty(), "A's failure doesn't turn into B");
        assert!(
            !fx.iter()
                .any(|e| matches!(e, Effect::Save(_) | Effect::WipeCache)),
            "A's bearer and cache are untouched"
        );
        assert!(
            matches!(
                m.state().phase,
                FfiSessionPhase::Failed {
                    retry: FfiSessionTarget::PrimaryAgent,
                    ..
                }
            ),
            "A fails as itself"
        );

        // B's scope has its own session.
        let mut b = Machine::<FakeCore>::new();
        assert_eq!(
            starts(&b.connect_environment("env-b".to_owned())),
            vec![(
                1,
                FfiSessionTarget::Environment {
                    environment_id: "env-b".to_owned(),
                    wake: true
                }
            )],
            "B connects in its own scope"
        );
        assert_eq!(
            b.route_link("env-b"),
            FfiLinkRoute::Here,
            "and keeps B's links"
        );
    }

    #[test]
    fn links_still_open_for_a_legacy_session_without_an_environment_id() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(Some(saved("http://agent/", Some("node-a"), None)));
        assert_eq!(
            m.route_link("node-a"),
            FfiLinkRoute::Here,
            "an Orbit session is known by its server id"
        );
        let mut manual = Machine::<FakeCore>::new();
        let _ = manual.launch(Some(saved("http://mac:3773/", None, None)));
        assert_eq!(
            manual.route_link("env-x"),
            FfiLinkRoute::Elsewhere,
            "an unknown manual server sends links to their own scope, which opens them"
        );
    }

    #[test]
    fn closing_the_visible_thread_leaves_nothing_subscribed() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_environment("inst-7".to_owned());
        let _ = m.attached(
            1,
            rejected(),
            "http://inst/".to_owned(),
            Some("inst-7".to_owned()),
        );
        assert_eq!(
            opens(&m.open_thread("t1".to_owned())),
            vec!["t1"],
            "t1 opens"
        );
        let fx = m.open_thread("t2".to_owned());
        assert_eq!(
            closes(&fx),
            vec!["t1"],
            "a second link's thread replaces the first"
        );
        assert_eq!(opens(&fx), vec!["t2"], "and is subscribed");
        assert_eq!(
            closes(&m.close_thread("t2".to_owned())),
            vec!["t2"],
            "closing unsubscribes it"
        );

        // A later connection subscribes nothing.
        let _ = m.status(1, failed("lost"));
        let _ = m.retry();
        let fx = m.attached(
            2,
            rejected(),
            "http://inst/".to_owned(),
            Some("inst-7".to_owned()),
        );
        assert!(opens(&fx).is_empty(), "no thread is left subscribed");
    }

    #[test]
    fn manual_pairing_drops_the_previous_thread_and_accepts_a_new_one() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(Some(saved("http://mac:3773/", None, Some("env-a"))));
        let _ = m.open_thread("t1".to_owned());
        let fx = m.attached(1, rejected(), "http://mac:3773/".to_owned(), None);
        assert_eq!(opens(&fx), vec!["t1"], "the open thread is subscribed");
        let _ = m.pair_manual("http://mac:3773/".to_owned(), "code".to_owned());
        let fx = m.attached(2, rejected(), "http://mac:3773/".to_owned(), None);
        assert!(opens(&fx).is_empty(), "a fresh pairing must not reopen t1");
        assert_eq!(opens(&m.open_thread("t2".to_owned())), vec!["t2"]);
        assert_eq!(
            m.state().connection_id,
            2,
            "snapshots now come from the new connection"
        );
        assert_eq!(
            closes(&m.close_thread("t2".to_owned())),
            vec!["t2"],
            "closing it unsubscribes it there"
        );
    }

    #[test]
    fn a_changed_identity_fails_without_touching_the_saved_identity_or_cache() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.launch(Some(saved("http://mac:3773/", None, Some("env-a"))));
        let fx = m.attached(1, rejected(), "http://mac:3773/".to_owned(), None);
        assert!(
            fx.iter().any(|e| matches!(
                e,
                Effect::PrepareOffline { identity, .. } if identity == "env-a"
            )),
            "A's cache opens"
        );

        // B now answers at A's URL.
        let fx = m.environment(1, Some("env-b".to_owned()));
        assert!(
            !fx.iter().any(|e| matches!(
                e,
                Effect::Save(_) | Effect::WipeCache | Effect::PrepareOffline { .. }
            )),
            "nothing is saved, emptied or opened for B: {fx:?}"
        );
        assert!(
            matches!(
                &m.state().phase,
                FfiSessionPhase::Failed { message, retry: FfiSessionTarget::Manual { .. }, .. }
                    if message == IDENTITY_CHANGED
            ),
            "the attempt fails with the reason, and Try again stays manual"
        );

        // A is back: Try again reconnects with the saved bearer and A's cache.
        let fx = m.retry();
        assert!(
            fx.iter().any(|e| matches!(
                e,
                Effect::Start {
                    credential: Some(FfiCredential::Bearer { .. }),
                    ..
                }
            )),
            "Try again reuses the saved bearer"
        );
        let fx = m.attached(2, rejected(), "http://mac:3773/".to_owned(), None);
        assert!(
            fx.iter().any(|e| matches!(
                e,
                Effect::PrepareOffline { identity, .. } if identity == "env-a"
            )),
            "A's cache is A's again, never emptied"
        );
        assert!(
            m.environment(2, Some("env-a".to_owned())).is_empty(),
            "A matches its saved identity"
        );
    }

    #[test]
    fn a_link_to_a_sleeping_environment_subscribes_its_thread_once_connected() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_environment("inst-7".to_owned());
        assert!(
            opens(&m.open_thread("thread-1".to_owned())).is_empty(),
            "nothing to subscribe while the Instance wakes"
        );
        let fx = m.attached(
            1,
            rejected(),
            "http://inst/".to_owned(),
            Some("inst-7".to_owned()),
        );
        assert_eq!(
            opens(&fx),
            vec!["thread-1"],
            "subscribed as soon as it connects"
        );
    }

    #[test]
    fn a_bearer_revoked_after_success_re_pairs_exactly_once() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.attached(
            1,
            rejected(),
            "http://agent/".to_owned(),
            Some("node-agent".to_owned()),
        );
        let _ = m.status(1, FfiConnectionStatus::Connected);

        // The bearer is revoked: the reconnect handshake gets 401.
        let fx = m.status(1, failed(AUTH));
        assert!(
            fx.iter().any(|e| matches!(e, Effect::Save(None))),
            "the dead bearer is forgotten"
        );
        assert!(
            fx.iter().any(|e| matches!(
                e,
                Effect::Start {
                    id: 2,
                    saved: None,
                    ..
                }
            )),
            "it pairs again through Orbit without the dead bearer"
        );

        // The fresh pairing is rejected too, before it ever connects: no second re-pair.
        let _ = m.attached(
            2,
            rejected(),
            "http://agent/".to_owned(),
            Some("node-agent".to_owned()),
        );
        assert!(
            starts(&m.status(2, failed(AUTH))).is_empty(),
            "no mint-then-reject loop"
        );
        assert!(
            matches!(m.state().phase, FfiSessionPhase::Failed { .. }),
            "it ends as failed, with Try again"
        );
    }

    #[derive(Default)]
    struct Recorder {
        states: Mutex<Vec<FfiSessionState>>,
        shell_connection: Mutex<u64>,
        deleted: Mutex<Vec<(u64, String)>>,
        saves: Mutex<Vec<Option<FfiSavedSession>>>,
        notify: Condvar,
    }

    impl Recorder {
        fn wait_for(&self, pred: impl Fn(&FfiSessionState) -> bool) -> bool {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut guard = self.states.lock().expect("states");
            loop {
                if guard.iter().any(&pred) {
                    return true;
                }
                let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
                    return false;
                };
                guard = self.notify.wait_timeout(guard, rem).expect("wait").0;
            }
        }
    }

    impl SessionListener for Recorder {
        fn on_state(&self, state: FfiSessionState) {
            self.states.lock().expect("states").push(state);
            self.notify.notify_all();
        }
        fn on_save(&self, session: Option<FfiSavedSession>) {
            self.saves.lock().expect("saves").push(session);
        }
        fn on_shell_changed(&self, id: u64) {
            *self.shell_connection.lock().unwrap() = id;
            self.notify.notify_all();
        }
        fn on_thread(&self, _connection_id: u64, _snapshot: FfiThreadSnapshot) {}
        fn on_error(&self, _message: String) {}
        fn on_providers_changed(&self) {}
        fn on_thread_deleted(&self, connection_id: u64, thread_id: String) {
            self.deleted
                .lock()
                .expect("deleted")
                .push((connection_id, thread_id));
        }
    }

    #[test]
    #[ignore = "requires an authorized Orbit gateway and CONN_TEST_DESKTOP_ENV"]
    fn live_saved_primary_and_distinct_desktop_shell() {
        let desktop_id = std::env::var("CONN_TEST_DESKTOP_ENV").unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let start = |scope: &str| {
            let recorder = Arc::new(Recorder::default());
            let session = ConnSession::new(
                None,
                Some(tmp.path().join(scope).display().to_string()),
                recorder.clone(),
            )
            .unwrap();
            (session, recorder)
        };
        fn read(
            session: &ConnSession,
            rec: &Recorder,
            more_than: Option<usize>,
        ) -> FfiShellSnapshot {
            assert!(rec.wait_for(|state| matches!(state.phase, FfiSessionPhase::Live { .. })));
            let (id, result) = rec
                .notify
                .wait_timeout_while(
                    rec.shell_connection.lock().unwrap(),
                    Duration::from_secs(90),
                    |id| {
                        session
                            .published_shell(*id)
                            .is_none_or(|s| more_than.is_some_and(|n| s.threads.len() <= n))
                    },
                )
                .unwrap();
            assert!(!result.timed_out(), "expected published shell");
            session.published_shell(*id).unwrap()
        }
        let (primary, events) = start("primary");
        primary.launch(None);
        let shell = read(&primary, &events, None);
        let credential = events
            .saves
            .lock()
            .unwrap()
            .iter()
            .flatten()
            .last()
            .cloned()
            .expect("primary credential");
        let primary_id = credential.environment_id.clone().unwrap();
        assert_ne!(primary_id, desktop_id);
        eprintln!(
            "primary {primary_id}: {} projects, {} loaded threads",
            shell.projects.len(),
            shell.threads.len()
        );
        drop(primary);
        let (restored, events) = start("primary");
        restored.launch(Some(credential.clone()));
        read(&restored, &events, None);
        let targets =
            futures::executor::block_on(restored.linked_nodes(primary_id, vec![], vec![])).unwrap();
        assert!(targets.targets.iter().any(|t| t.server_id == desktop_id));
        assert!(targets.unresolved_endpoints.is_empty());
        eprintln!(
            "discovered {} distinct linked servers",
            targets.targets.len()
        );
        let (desktop, child) = start("desktop");
        desktop.follow_environment(desktop_id.clone(), None);
        let shell = read(&desktop, &child, None);
        let child_credential = child
            .saves
            .lock()
            .unwrap()
            .iter()
            .flatten()
            .last()
            .cloned()
            .unwrap();
        assert!(child_credential.bearer != credential.bearer);
        assert_eq!(
            child_credential.environment_id.as_deref(),
            Some(desktop_id.as_str())
        );
        let active = shell.threads.iter().filter(|t| !t.settled).count();
        assert!(active > 0);
        eprintln!(
            "desktop {desktop_id}: {} projects, {active} active, {} loaded settled, {} older",
            shell.projects.len(),
            shell.threads.iter().filter(|t| t.settled).count(),
            shell.older_settled_count
        );
        if shell.older_settled_count > 0 {
            futures::executor::block_on(desktop.core().unwrap().load_older_settled()).unwrap();
            read(&desktop, &child, Some(shell.threads.len()));
        }
        drop(desktop);
        let (resumed, events) = start("desktop");
        resumed.follow_environment(desktop_id, Some(child_credential));
        assert!(
            read(&resumed, &events, None)
                .threads
                .iter()
                .any(|t| !t.settled)
        );
    }

    #[test]
    fn a_delete_from_a_superseded_attempt_clears_nothing() {
        let gateway = MockGateway::new(|_| {
            Err(conn_orbit::gateway::GatewayError::Network(
                "offline".to_owned(),
            ))
        });
        let recorder = Arc::new(Recorder::default());
        let cache = tempfile::tempdir().expect("cache dir");
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).expect("orbit"),
            Some(cache.path().join("thread-cache")),
            recorder.clone(),
        );
        session.pair_manual("http://127.0.0.1:9".to_owned(), "old".to_owned());
        let old = session.state().connection_id;
        session.pair_manual("http://127.0.0.1:9".to_owned(), "new".to_owned());
        let new = session.state().connection_id;
        assert_ne!(old, new, "the second pair is a new attempt");

        let listener_of = |id| AttemptListener {
            session: Arc::downgrade(&session),
            id,
        };
        listener_of(old).on_thread_deleted("thread-1".to_owned());
        assert!(
            recorder.deleted.lock().expect("deleted").is_empty(),
            "a late delete from the old connection clears no draft"
        );
        listener_of(new).on_thread_deleted("thread-1".to_owned());
        assert_eq!(
            *recorder.deleted.lock().expect("deleted"),
            vec![(new, "thread-1".to_owned())],
            "the current connection's delete reaches its store, with its id"
        );
    }

    #[test]
    fn a_session_whose_server_refuses_ends_failed_not_connecting() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("test tokio rt");
        let gw_url = rt.block_on(spawn_rejecting_server());
        let gateway = MockGateway::new(move |req| {
            let body = match req.path.as_str() {
                "/me" => json!({"data":{"id":1,"name":"phone","wireguard_ip":"10.0.0.2"}}),
                "/environments" => json!({ "data": [{
                    "environment_id": "node-agent",
                    "label": "agent",
                    "url": gw_url,
                    "status": "registered",
                    "cleanup_pending": false,
                    "instance_id": null,
                    "roles": ["agent"]
                }]}),
                _ => json!({ "data": {
                    "pairing_url": format!("{gw_url}/pair#token=code"),
                    "pairing": { "environment_id": "node-agent" }
                }}),
            };
            Ok(GatewayResponse {
                status: 200,
                body: body.to_string(),
            })
        });
        let recorder = Arc::new(Recorder::default());
        let cache = tempfile::tempdir().expect("cache dir");
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).expect("orbit"),
            Some(cache.path().join("thread-cache")),
            recorder.clone(),
        );
        session.connect_primary_agent();
        assert!(
            recorder.wait_for(|s| matches!(s.phase, FfiSessionPhase::Failed { .. })),
            "a refused pairing ends as failed"
        );
        let last = session.state();
        assert!(
            matches!(
                last.phase,
                FfiSessionPhase::Failed {
                    retry: FfiSessionTarget::PrimaryAgent,
                    ..
                }
            ),
            "and stays failed, with Try again: {last:?}"
        );
        assert!(session.core().is_none(), "no connection is left behind");
    }

    #[test]
    fn a_superseded_environment_lookup_writes_nothing() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.pair_manual("http://a:3773".to_owned(), "code-a".to_owned());
        let fx = m.attached(1, rejected(), "http://a:3773/".to_owned(), None);
        assert!(
            fx.iter()
                .any(|e| matches!(e, Effect::FetchEnvironment { id: 1, .. })),
            "a manual server is asked for its environment"
        );
        assert!(
            !fx.iter()
                .any(|e| matches!(e, Effect::PrepareOffline { .. })),
            "no cache before the server's identity is known"
        );
        let _ = m.pair_manual("http://b:3773".to_owned(), "code-b".to_owned());
        assert!(
            m.environment(1, Some("env-a".to_owned())).is_empty(),
            "A's late answer opens, saves and writes nothing"
        );
        assert_eq!(m.state().environment_id, None, "B's environment isn't A's");
    }

    #[test]
    fn a_new_node_at_the_same_url_starts_with_an_empty_cache() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("test tokio rt");
        let (gw_url, server) = rt.block_on(spawn_mock_conn_server(
            "node-new",
            "good",
            "code",
            "fresh",
            "/srv/workspace",
        ));
        let gateway = MockGateway::new(move |req| {
            let body = match req.path.as_str() {
                "/me" => json!({"data":{"id":1,"name":"phone","wireguard_ip":"10.0.0.2"}}),
                "/environments" => json!({ "data": [{
                    "environment_id": "node-new",
                    "label": "agent",
                    "url": gw_url,
                    "status": "registered",
                    "cleanup_pending": false,
                    "instance_id": null,
                    "roles": ["agent"]
                }]}),
                _ => json!({ "data": {
                    "pairing_url": format!("{gw_url}/pair#token=code"),
                    "pairing": { "environment_id": "node-new" }
                }}),
            };
            Ok(GatewayResponse {
                status: 200,
                body: body.to_string(),
            })
        });
        // The old Node at this URL left its cache behind.
        let cache = tempfile::tempdir().expect("cache dir");
        let dir = cache.path().join("thread-cache");
        std::fs::create_dir_all(&dir).expect("dir");
        std::fs::write(dir.join(IDENTITY_FILE), "node-old").expect("marker");
        std::fs::write(dir.join("shell.json"), "old node's inbox").expect("old shell");

        let recorder = Arc::new(Recorder::default());
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).expect("orbit"),
            Some(dir.clone()),
            recorder.clone(),
        );
        session.connect_primary_agent();
        assert!(
            recorder.wait_for(|s| s.offline_ready),
            "the new Node's cache opens"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join(IDENTITY_FILE))
                .expect("marker")
                .as_str(),
            "node-new",
            "the cache now belongs to the new Node"
        );
        let files = cache_files(&dir).expect("cache generation");
        assert!(
            !files.join("shell.json").exists(),
            "the old Node's inbox is gone"
        );
        assert!(
            files.join("conn-local-v1.sqlite3").is_file(),
            "the new Node's thread database is open"
        );
        if let Some(core) = session.core() {
            core.disconnect();
        }
        server.abort();
    }

    /// Answers its environment descriptor with `env` and anything else with 401; records whether
    /// any request carried an `Authorization` header.
    async fn server_named(env: &'static str) -> (String, Arc<std::sync::atomic::AtomicBool>) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let saw_bearer = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&saw_bearer);
        tokio::spawn(async move {
            while let Ok((mut tcp, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = tcp.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                if head.contains("\r\nauthorization:") {
                    seen.store(true, Ordering::SeqCst);
                }
                let reply = if head.starts_with("get /.well-known/t3/environment") {
                    let body = format!(r#"{{"environmentId":"{env}"}}"#);
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else {
                    "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_owned()
                };
                let _ = tcp.write_all(reply.as_bytes()).await;
            }
        });
        (format!("http://{addr}/"), saw_bearer)
    }

    #[test]
    fn a_saved_manual_bearer_never_reaches_another_environment() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("test tokio rt");
        let (url, saw_bearer) = rt.block_on(server_named("env-b"));
        let gateway = MockGateway::new(|_| {
            Err(conn_orbit::gateway::GatewayError::Network(
                "unused".to_owned(),
            ))
        });
        let recorder = Arc::new(Recorder::default());
        let cache = tempfile::tempdir().expect("cache dir");
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).expect("orbit"),
            Some(cache.path().join("thread-cache")),
            recorder.clone(),
        );
        // A's saved session, but B answers at A's address.
        session.launch(Some(saved(&url, None, Some("env-a"))));
        assert!(
            recorder.wait_for(|s| matches!(
                &s.phase,
                FfiSessionPhase::Failed { message, .. } if message == IDENTITY_CHANGED
            )),
            "the attempt fails as an identity change"
        );
        assert!(
            !saw_bearer.load(std::sync::atomic::Ordering::SeqCst),
            "B never received an Authorization header"
        );
        assert!(
            recorder.saves.lock().expect("saves").is_empty(),
            "A's saved session is left as it is"
        );
    }

    #[test]
    fn a_re_pair_after_connecting_keeps_the_workspace_and_the_open_thread() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.attached(
            1,
            rejected(),
            "http://agent/".to_owned(),
            Some("node-a".to_owned()),
        );
        let _ = m.status(1, FfiConnectionStatus::Connected);
        let _ = m.open_thread("t1".to_owned());
        assert!(
            m.state().has_connected,
            "the scope has connected this launch"
        );

        // The bearer is revoked: the session re-pairs on its own.
        let fx = m.status(1, failed(AUTH));
        assert_eq!(starts(&fx).len(), 1, "a re-pair starts");
        let state = m.state();
        assert!(
            matches!(state.phase, FfiSessionPhase::Connecting { .. }),
            "connecting again"
        );
        assert!(
            state.has_connected,
            "the workspace stays up: the scope connected before"
        );
        let fx = m.attached(
            2,
            rejected(),
            "http://agent/".to_owned(),
            Some("node-a".to_owned()),
        );
        assert_eq!(
            opens(&fx),
            vec!["t1"],
            "the visible thread is subscribed again"
        );

        // Choosing to connect manually starts the scope over.
        let _ = m.connect_manually();
        assert!(!m.state().has_connected, "the pairing screen shows again");
    }

    #[test]
    fn a_second_link_to_a_failed_environment_tries_again() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_environment("inst-7".to_owned());
        let _ = m.start_failed(1, "Couldn't reach it.".to_owned(), None);
        let (route, fx) = m.open_link("inst-7");
        assert_eq!(route, FfiLinkRoute::Here, "the link belongs to this scope");
        assert_eq!(
            starts(&fx),
            vec![(2, link())],
            "and starts a new attempt for it"
        );
        let (_, fx) = m.open_link("inst-7");
        assert!(
            starts(&fx).is_empty(),
            "an attempt in progress is left alone"
        );
    }

    /// A server that is environment A (descriptor, pairing exchange, WebSocket) until `now_b` is
    /// set; then B answers at the same address and A's socket closes. Records whether any request
    /// after the switch carried an `Authorization` header.
    async fn server_taken_over() -> (
        String,
        Arc<std::sync::atomic::AtomicBool>,
        Arc<std::sync::atomic::AtomicBool>,
    ) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let now_b = Arc::new(AtomicBool::new(false));
        let bearer_to_b = Arc::new(AtomicBool::new(false));
        let (switched, leaked) = (Arc::clone(&now_b), Arc::clone(&bearer_to_b));
        tokio::spawn(async move {
            while let Ok((mut tcp, _)) = listener.accept().await {
                let (switched, leaked) = (Arc::clone(&switched), Arc::clone(&leaked));
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = tcp.peek(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                    let b = switched.load(Ordering::SeqCst);
                    if b && head.contains("\r\nauthorization:") {
                        leaked.store(true, Ordering::SeqCst);
                    }
                    if head.starts_with("get /ws") && !b {
                        let Ok(_ws) = tokio_tungstenite::accept_async(tcp).await else {
                            return;
                        };
                        // A's socket stays open until B takes over the address.
                        while !switched.load(Ordering::SeqCst) {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                        }
                        return;
                    }
                    let _ = tcp.read(&mut buf).await;
                    let (status, body) = if head.starts_with("get /.well-known/t3/environment") {
                        let env = if b { "env-b" } else { "env-a" };
                        ("200 OK", format!(r#"{{"environmentId":"{env}"}}"#))
                    } else if head.starts_with("post /oauth/token") {
                        ("200 OK", r#"{"access_token":"paired-bearer"}"#.to_owned())
                    } else {
                        ("401 Unauthorized", String::new())
                    };
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = tcp.write_all(reply.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}/"), now_b, bearer_to_b)
    }

    #[test]
    fn a_new_pairing_sends_reconnects_only_to_the_environment_it_learned() {
        use std::sync::atomic::Ordering;
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("test tokio rt");
        let (url, now_b, bearer_to_b) = rt.block_on(server_taken_over());
        let gateway = MockGateway::new(|_| {
            Err(conn_orbit::gateway::GatewayError::Network(
                "unused".to_owned(),
            ))
        });
        let recorder = Arc::new(Recorder::default());
        let cache = tempfile::tempdir().expect("cache dir");
        let session = ConnSession::with_orbit(
            OrbitCore::with_transport(gateway).expect("orbit"),
            Some(cache.path().join("thread-cache")),
            recorder.clone(),
        );
        // A fresh pairing: no expected environment yet.
        session.pair_manual(url, "code".to_owned());
        assert!(
            recorder.wait_for(|s| {
                s.environment_id.as_deref() == Some("env-a")
                    && matches!(
                        s.phase,
                        FfiSessionPhase::Live {
                            status: FfiConnectionStatus::Connected
                        }
                    )
            }),
            "the pairing connects and the session learns A"
        );

        // B takes over the address; A's socket drops and the driver reconnects.
        now_b.store(true, Ordering::SeqCst);
        assert!(
            recorder.wait_for(|s| matches!(
                &s.phase,
                FfiSessionPhase::Failed { message, .. } if message == IDENTITY_CHANGED
            )),
            "the reconnect finds B and stops"
        );
        assert!(
            !bearer_to_b.load(Ordering::SeqCst),
            "B never received an Authorization header"
        );
    }

    #[test]
    fn a_switch_to_another_server_drops_the_old_thread_and_workspace() {
        let mut m = Machine::<FakeCore>::new();
        let _ = m.connect_primary_agent();
        let _ = m.attached(
            1,
            rejected(),
            "http://agent-a/".to_owned(),
            Some("node-a".to_owned()),
        );
        let _ = m.status(1, FfiConnectionStatus::Connected);
        let _ = m.open_thread("t1".to_owned());
        assert!(m.state().has_connected, "A connected");

        // A re-pair resolves to another primary Node.
        let _ = m.status(1, failed(AUTH));
        let fx = m.attached(
            2,
            rejected(),
            "http://agent-b/".to_owned(),
            Some("node-b".to_owned()),
        );
        assert!(opens(&fx).is_empty(), "A's thread is not subscribed on B");
        assert_eq!(m.open_thread, None, "the open thread is cleared");
        let state = m.state();
        assert!(
            !state.has_connected,
            "the connecting screen shows until B connects"
        );
        assert_eq!(state.identity_epoch, 1, "the app sees the switch");

        // The same Node again changes nothing.
        let _ = m.status(2, FfiConnectionStatus::Connected);
        let _ = m.open_thread("t2".to_owned());
        let _ = m.status(2, failed(AUTH));
        let fx = m.attached(
            3,
            rejected(),
            "http://agent-b/".to_owned(),
            Some("node-b".to_owned()),
        );
        assert_eq!(opens(&fx), vec!["t2"], "same server: the thread stays");
        assert!(m.state().has_connected, "and so does the workspace");
    }
}
