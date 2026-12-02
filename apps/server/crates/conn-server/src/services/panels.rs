//! Panel requests fan out to connected desktops; the first success answers the agent.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use conn_contract::{
    AgentPanelRequest, AgentPanelResponse,
    source::{DesktopPanelRequest, DesktopPanelResponse, FilesAction},
};
use conn_engine::BoxFuture;
use conn_mcp::{PanelPortError, PanelsPort};
use tokio::sync::{mpsc, oneshot};

/// Limits open desktop streams, queued requests per desktop, and simultaneous tool waits.
const MAX_DESKTOPS: usize = 16;
const MAX_PENDING: usize = 64;
const QUEUE_CAPACITY: usize = 16;

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct PanelError {
    pub reason: &'static str,
    pub message: String,
}

#[derive(Debug)]
struct Pending {
    remaining: usize,
    answer: oneshot::Sender<DesktopPanelResponse>,
    connection: Option<u64>,
}

#[derive(Debug)]
struct Subscriber {
    connection: u64,
    files_thread: Option<String>,
    files_only: bool,
    /// The desktop advertised that it hosts agent browser tabs (`hostsAgentTabs`).
    hosts_agent_tabs: bool,
    tx: mpsc::Sender<DesktopPanelRequest>,
}

#[derive(Debug, Default)]
struct State {
    subscribers: Vec<Subscriber>,
    pending: HashMap<String, Pending>,
}

#[derive(Clone, Debug, Default)]
pub struct PanelBroker {
    inner: Arc<Mutex<State>>,
}

struct Waiting {
    broker: PanelBroker,
    id: String,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.broker.state().pending.remove(&self.id);
    }
}

impl PanelBroker {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner.lock().expect("panel broker lock poisoned")
    }

    pub fn subscribe(&self) -> Result<mpsc::Receiver<DesktopPanelRequest>, PanelError> {
        self.subscribe_for(0, None, false)
    }

    pub fn subscribe_for(
        &self,
        connection: u64,
        files_thread: Option<String>,
        files_only: bool,
    ) -> Result<mpsc::Receiver<DesktopPanelRequest>, PanelError> {
        self.subscribe_with(connection, files_thread, files_only, false)
    }

    /// A desktop that hosts agent browser tabs (the GPUI host) and says so.
    pub fn subscribe_tab_host(&self) -> Result<mpsc::Receiver<DesktopPanelRequest>, PanelError> {
        self.subscribe_with(0, None, false, true)
    }

    pub fn subscribe_with(
        &self,
        connection: u64,
        files_thread: Option<String>,
        files_only: bool,
        hosts_agent_tabs: bool,
    ) -> Result<mpsc::Receiver<DesktopPanelRequest>, PanelError> {
        let mut state = self.state();
        state.subscribers.retain(|tx| !tx.tx.is_closed());
        if state.subscribers.len() >= MAX_DESKTOPS {
            return Err(PanelError {
                reason: "rejected",
                message: "Too many Conn desktops are connected.".into(),
            });
        }
        let (tx, rx) = mpsc::channel(QUEUE_CAPACITY);
        state.subscribers.push(Subscriber {
            tx,
            connection,
            files_thread,
            files_only,
            hosts_agent_tabs,
        });
        Ok(rx)
    }

    pub fn has_desktop(&self) -> bool {
        self.state()
            .subscribers
            .iter()
            .any(|s| !s.files_only && !s.tx.is_closed())
    }

    /// Whether a connected desktop advertised that it hosts agent browser tabs.
    pub fn has_tab_host(&self) -> bool {
        self.state()
            .subscribers
            .iter()
            .any(|s| !s.files_only && s.hosts_agent_tabs && !s.tx.is_closed())
    }

    /// Like [`Self::show`], but only desktops that host agent browser tabs get the request. Any
    /// other desktop (the Electron app) is left alone: it would open an empty panel and never
    /// register a tab.
    pub async fn show_to_tab_hosts(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> Result<AgentPanelResponse, PanelError> {
        self.show_inner(request, None, true, timeout)
            .await
            .map(|answer| answer.panel)
    }

    pub fn respond(&self, response: AgentPanelResponse) {
        self.respond_from(
            0,
            DesktopPanelResponse {
                panel: response,
                selection: None,
            },
        );
    }

    pub fn respond_from(&self, connection: u64, response: DesktopPanelResponse) {
        let mut state = self.state();
        let Some(entry) = state.pending.get_mut(&response.panel.request_id) else {
            return;
        };
        if entry.connection.is_some_and(|id| id != connection) {
            return;
        }
        entry.remaining = entry.remaining.saturating_sub(1);
        if (response.panel.ok || entry.remaining == 0)
            && let Some(entry) = state.pending.remove(&response.panel.request_id)
        {
            let _ = entry.answer.send(response);
        }
    }

    pub async fn show(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> Result<AgentPanelResponse, PanelError> {
        self.show_action(request, None, timeout)
            .await
            .map(|answer| answer.panel)
    }

    pub async fn show_action(
        &self,
        request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        timeout: Duration,
    ) -> Result<DesktopPanelResponse, PanelError> {
        self.show_inner(request, files_action, false, timeout).await
    }

    async fn show_inner(
        &self,
        mut request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        tab_hosts_only: bool,
        timeout: Duration,
    ) -> Result<DesktopPanelResponse, PanelError> {
        let (answer, guard) = {
            let mut state = self.state();
            state.subscribers.retain(|tx| !tx.tx.is_closed());
            if state.subscribers.is_empty()
                || (files_action.is_none()
                    && state
                        .subscribers
                        .iter()
                        .all(|s| s.files_only || (tab_hosts_only && !s.hosts_agent_tabs)))
            {
                return Err(PanelError {
                    reason: "no_desktop",
                    message: "No Conn desktop app is connected to this server, so nothing can show the panel. Ask the user to open Conn on their Mac.".into(),
                });
            }
            if state.pending.len() >= MAX_PENDING {
                return Err(PanelError {
                    reason: "rejected",
                    message: "Too many panel requests are waiting for Conn.".into(),
                });
            }
            request.request_id = conn_support::uuid_v4();
            let (tx, rx) = oneshot::channel();
            let mut remaining = 0;
            let targets: Vec<_> = state
                .subscribers
                .iter()
                .filter(|s| {
                    if files_action.is_some() {
                        s.files_thread.as_deref() == Some(&request.thread_id)
                    } else {
                        !s.files_only && (!tab_hosts_only || s.hosts_agent_tabs)
                    }
                })
                .collect();
            if files_action.is_some() && targets.len() != 1 {
                return Err(PanelError {
                    reason: "rejected",
                    message: if targets.is_empty() {
                        "Open this thread in Conn GPUI to use Files."
                    } else {
                        "This thread is open in multiple windows. Keep it open in one to use Files."
                    }
                    .into(),
                });
            }
            let connection = files_action
                .as_ref()
                .and_then(|_| targets.first().map(|s| s.connection));
            let envelope = DesktopPanelRequest {
                panel: request.clone(),
                files_action,
            };
            for subscriber in targets {
                if subscriber.tx.try_send(envelope.clone()).is_ok() {
                    remaining += 1;
                }
            }
            if remaining == 0 {
                return Err(PanelError {
                    reason: "rejected",
                    message: "Conn could not receive the panel request.".into(),
                });
            }
            state.pending.insert(
                request.request_id.clone(),
                Pending {
                    remaining,
                    connection,
                    answer: tx,
                },
            );
            (
                rx,
                Waiting {
                    broker: self.clone(),
                    id: request.request_id.clone(),
                },
            )
        };
        let panel = conn_contract::to_json(&request.panel);
        let panel = panel.as_str().unwrap_or("requested");
        let result = tokio::time::timeout(timeout, answer).await;
        drop(guard);
        match result {
            Ok(Ok(mut response)) if response.panel.ok => {
                response
                    .panel
                    .device_name
                    .get_or_insert_with(|| "Conn desktop".into());
                Ok(response)
            }
            Ok(Ok(response)) => Err(PanelError {
                reason: "rejected",
                message: response
                    .panel
                    .error
                    .unwrap_or_else(|| format!("Conn could not show the {panel} panel.")),
            }),
            _ => Err(PanelError {
                reason: "timeout",
                message: format!(
                    "No Conn desktop showed the {panel} panel within {} s.",
                    timeout.as_secs_f64()
                ),
            }),
        }
    }
}

impl PanelsPort for PanelBroker {
    fn has_desktop(&self) -> bool {
        PanelBroker::has_desktop(self)
    }

    fn has_tab_host(&self) -> bool {
        PanelBroker::has_tab_host(self)
    }

    fn show(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>> {
        Box::pin(async move {
            PanelBroker::show(self, request, timeout)
                .await
                .map_err(|e| PanelPortError {
                    reason: e.reason,
                    message: e.message,
                })
        })
    }

    fn show_to_tab_hosts(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>> {
        Box::pin(async move {
            PanelBroker::show_to_tab_hosts(self, request, timeout)
                .await
                .map_err(|e| PanelPortError {
                    reason: e.reason,
                    message: e.message,
                })
        })
    }

    fn show_action(
        &self,
        request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<DesktopPanelResponse, PanelPortError>> {
        Box::pin(async move {
            PanelBroker::show_action(self, request, files_action, timeout)
                .await
                .map_err(|e| PanelPortError {
                    reason: e.reason,
                    message: e.message,
                })
        })
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use conn_contract::{AgentPanelRequest, from_json};
    use conn_mcp::PanelsPort;
    use serde_json::json;

    use super::{MAX_DESKTOPS, MAX_PENDING, PanelBroker};

    fn request() -> AgentPanelRequest {
        from_json(json!({"requestId":"pending", "threadId":"t", "panel":"mcp", "focusWindow":true}))
            .expect("panel request fixture")
    }

    #[tokio::test(flavor = "current_thread")]
    async fn no_desktop_and_dropped_subscriptions_fail_clearly() {
        let broker = PanelBroker::default();
        assert_eq!(
            broker
                .show(request(), Duration::from_secs(15))
                .await
                .expect_err("no desktop should fail")
                .reason,
            "no_desktop",
            "missing desktop must return no_desktop"
        );
        let _linked = broker
            .subscribe_for(1, Some("t".into()), true)
            .expect("files-only subscribe");
        assert!(
            !broker.has_desktop(),
            "files-only subscription does not count as desktop"
        );
        let rx = broker.subscribe().expect("desktop subscribe");
        assert!(broker.has_desktop(), "desktop subscription counts");
        drop(rx);
        assert!(
            !broker.has_desktop(),
            "dropped desktop subscription clears availability"
        );
        assert_eq!(
            broker
                .show(request(), Duration::from_secs(15))
                .await
                .expect_err("dropped desktop should fail")
                .reason,
            "no_desktop",
            "dropped desktop must return no_desktop"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn only_desktops_that_host_tabs_get_a_tab_host_request() {
        let broker = PanelBroker::default();
        let mut electron = broker.subscribe().expect("electron subscribe");
        assert!(
            broker.has_desktop() && !broker.has_tab_host(),
            "plain desktop is not a tab host"
        );
        assert_eq!(
            broker
                .show_to_tab_hosts(request(), Duration::from_secs(1))
                .await
                .expect_err("no tab host should fail")
                .reason,
            "no_desktop",
            "tab host request without tab host must return no_desktop"
        );
        assert!(electron.try_recv().is_err(), "the Electron app was asked");
        let _files = broker
            .subscribe_with(1, Some("t".into()), true, true)
            .expect("files-only subscribe");
        assert!(
            !broker.has_tab_host(),
            "files-only subscription cannot host tabs"
        );
        let mut gpui = broker.subscribe_tab_host().expect("gpui subscribe");
        assert!(broker.has_tab_host(), "gpui subscription hosts tabs");
        let (answer, ()) = tokio::join!(
            PanelsPort::show_to_tab_hosts(&broker, request(), Duration::from_secs(2)),
            async {
                let shown = gpui.recv().await.expect("gpui receives request");
                broker.respond(
                    from_json(json!({"requestId":shown.request_id,"ok":true,"deviceName":"GPUI"}))
                        .expect("panel response"),
                );
            }
        );
        assert_eq!(
            answer.expect("gpui answer").device_name,
            Some("GPUI".into()),
            "tab host response must return GPUI device name"
        );
        assert!(electron.try_recv().is_err(), "the Electron app was asked");
        let (shown, ()) = tokio::join!(broker.show(request(), Duration::from_secs(2)), async {
            let first = electron.recv().await.expect("electron receives request");
            let second = gpui.recv().await.expect("gpui receives request");
            assert_eq!(first, second, "ordinary request fans out identically");
            broker.respond(
                from_json(json!({"requestId":first.request_id,"ok":true})).expect("ok response"),
            );
        });
        assert!(shown.expect("ordinary show").ok, "ordinary show succeeds");
        drop(gpui);
        assert!(
            !broker.has_tab_host(),
            "dropping gpui clears tab host availability"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn fans_out_and_waits_past_a_refusal_for_the_first_success() {
        let broker = PanelBroker::default();
        let mut old = broker.subscribe().expect("first subscribe");
        let mut mac = broker.subscribe().expect("second subscribe");
        let (result, ()) = tokio::join!(broker.show(request(), Duration::from_secs(15)), async {
            let first = old.recv().await.expect("first receives");
            let second = mac.recv().await.expect("second receives");
            assert_eq!(first, second, "both subscribers receive identical envelope");
            broker.respond(
                from_json(json!({"requestId":first.request_id, "ok":false, "error":"Old desktop"}))
                    .expect("refusal"),
            );
            broker.respond(
                from_json(json!({"requestId":second.request_id, "ok":true, "deviceName":"Mac"}))
                    .expect("success"),
            );
        });
        assert_eq!(
            result.expect("first success wins").device_name,
            Some("Mac".into()),
            "second subscriber success should win after first refusal"
        );
        assert!(
            broker.state().pending.is_empty(),
            "completed request must clear pending map"
        );
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn all_refused_timeout_and_cancel_release_pending_requests() {
        let broker = PanelBroker::default();
        let mut desktop = broker.subscribe().expect("desktop subscribe");
        let (answer, ()) = tokio::join!(broker.show(request(), Duration::from_secs(1)), async {
            let request = desktop.recv().await.expect("desktop receives");
            broker.respond(
                from_json(
                    json!({"requestId":request.request_id,"ok":false,"error":"No MCP panel."}),
                )
                .expect("refusal"),
            );
        });
        assert_eq!(
            answer.expect_err("all refused should error").message,
            "No MCP panel.",
            "refusal message must propagate"
        );
        assert_eq!(
            broker
                .show(request(), Duration::from_secs(1))
                .await
                .expect_err("unanswered request times out")
                .reason,
            "timeout",
            "unanswered request must time out"
        );
        {
            let mut waiting = Box::pin(broker.show(request(), Duration::from_secs(15)));
            tokio::select! {
                _ = &mut waiting => panic!("unexpected completion"),
                _ = desktop.recv() => {}
            }
        }
        assert!(
            broker.state().pending.is_empty(),
            "cancelled waits release pending entries"
        );
        broker.respond(
            from_json(json!({"requestId":"unknown","ok":true})).expect("unknown response"),
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn subscribers_and_queues_are_bounded() {
        let broker = PanelBroker::default();
        let subscriptions: Vec<_> = (0..MAX_DESKTOPS)
            .map(|_| broker.subscribe().expect("within limit"))
            .collect();
        assert!(
            broker.subscribe().is_err(),
            "subscriber beyond MAX_DESKTOPS must fail"
        );
        drop(subscriptions);
        assert!(
            broker.subscribe().is_ok(),
            "dropping subscribers frees slots"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn pending_waits_are_bounded_and_aborting_releases_every_slot() {
        let broker = PanelBroker::default();
        let mut desktop = broker.subscribe().expect("desktop subscribe");
        let mut waits = Vec::new();
        for _ in 0..MAX_PENDING {
            let broker = broker.clone();
            waits.push(tokio::spawn(async move {
                broker.show(request(), Duration::from_secs(15)).await
            }));
            desktop.recv().await.expect("desktop receives queued wait");
        }
        assert_eq!(
            broker
                .show(request(), Duration::from_secs(15))
                .await
                .expect_err("over MAX_PENDING must fail")
                .message,
            "Too many panel requests are waiting for Conn.",
            "error message must match contract"
        );
        for wait in waits {
            wait.abort();
            assert!(
                wait.await.expect_err("aborted task").is_cancelled(),
                "wait task must cancel cleanly"
            );
        }
        assert!(
            broker.state().pending.is_empty(),
            "aborting waits must release every pending slot"
        );
    }
}
