//! The preview host against a fake server: which tabs register, and when they stop.

use std::sync::atomic::AtomicUsize;
use std::time::Instant;

use conn_client::preview::{ApiFuture, DesktopRequests};
use conn_contract::{
    DesktopTabConnection, PreviewAdjustInput, PreviewAutomationStreamEvent,
    PreviewAutomationStreamEventConnected, PreviewAutomationStreamEventRequest, PreviewListResult,
    PreviewNavStatusIdle, PreviewOpenInputRuntime, PreviewResizeInput, PreviewSessionSnapshot,
};

use super::*;

fn snapshot(thread: &str, tab: &str, host: Option<&str>) -> PreviewSessionSnapshot {
    PreviewSessionSnapshot {
        thread_id: thread.to_owned(),
        tab_id: tab.to_owned(),
        nav_status: PreviewNavStatus::Idle(PreviewNavStatusIdle { tag: lit::Idle }),
        can_go_back: false,
        can_go_forward: false,
        viewport: Some(PreviewViewportSetting::Fill(PreviewViewportSettingFill {
            tag: lit::Fill,
        })),
        color_scheme: None,
        zoom_factor: None,
        profile_id: None,
        runtime: Some(PreviewOpenInputRuntime::Desktop),
        host: host.map(str::to_owned),
        hosted_here: None,
        headless: None,
        automation_owner: None,
        reveal: None,
        reveal_request: None,
        updated_at: "2026-11-25T00:00:00Z".to_owned(),
    }
}

struct Stream {
    rx: mpsc::UnboundedReceiver<PreviewAutomationStreamEvent>,
    live: Arc<AtomicBool>,
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.live.store(false, Ordering::SeqCst);
    }
}

impl DesktopRequests for Stream {
    fn next(
        &mut self,
    ) -> Pin<Box<dyn Future<Output = Option<PreviewAutomationStreamEvent>> + Send + '_>> {
        Box::pin(self.rx.recv())
    }
}

/// A server that records what a host does to it.
#[derive(Default)]
pub(crate) struct FakeServer {
    opened: AtomicUsize,
    /// `(thread, server tab)` of each registration, in order.
    registered: Mutex<Vec<(String, String)>>,
    /// The environment each registration's binding named, in order.
    environments: Mutex<Vec<String>>,
    closed: Mutex<Vec<String>>,
    reports: Mutex<Vec<PreviewReportStatusInput>>,
    responses: Mutex<Vec<PreviewAutomationResponse>>,
    orphans: Mutex<Vec<PreviewSessionSnapshot>>,
    /// Open request streams: connection id, its sender, whether it still lives.
    streams: Mutex<
        Vec<(
            String,
            mpsc::UnboundedSender<PreviewAutomationStreamEvent>,
            Arc<AtomicBool>,
        )>,
    >,
}

impl FakeServer {
    pub(crate) fn live_streams(&self) -> usize {
        self.streams
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, _, live)| live.load(Ordering::SeqCst))
            .count()
    }
    pub(crate) fn registrations(&self) -> Vec<(String, String)> {
        self.registered.lock().unwrap().clone()
    }
    pub(crate) fn closed(&self) -> Vec<String> {
        self.closed.lock().unwrap().clone()
    }
}

fn done<T: Send + 'static>(value: T) -> ApiFuture<T> {
    Box::pin(std::future::ready(Ok(value)))
}

impl PreviewApi for FakeServer {
    fn open(&self, input: PreviewOpenInput) -> ApiFuture<PreviewSessionSnapshot> {
        let number = self.opened.fetch_add(1, Ordering::SeqCst) + 1;
        done(snapshot(
            &input.thread_id,
            &format!("server-tab-{number}"),
            None,
        ))
    }
    fn close(&self, input: PreviewCloseInput) -> ApiFuture<()> {
        self.closed
            .lock()
            .unwrap()
            .push(input.tab_id.unwrap_or_default());
        done(())
    }
    fn report_status(&self, input: PreviewReportStatusInput) -> ApiFuture<()> {
        self.reports.lock().unwrap().push(input);
        done(())
    }
    fn list(&self, thread_id: String) -> ApiFuture<PreviewListResult> {
        let sessions = self
            .orphans
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.thread_id == thread_id)
            .cloned()
            .collect();
        done(PreviewListResult {
            sessions,
            server_epoch: "epoch".to_owned(),
            revision: 0,
        })
    }
    fn register(&self, binding: DesktopTabBinding) -> ApiFuture<DesktopTabConnection> {
        self.environments
            .lock()
            .unwrap()
            .push(binding.environment_id.clone());
        let mut registered = self.registered.lock().unwrap();
        registered.push((binding.thread_id, binding.tab_id));
        done(DesktopTabConnection {
            connection_id: format!("connection-{}", registered.len()),
        })
    }
    fn requests(&self, connection_id: &str) -> Box<dyn DesktopRequests> {
        let (tx, rx) = mpsc::unbounded_channel();
        let _ = tx.send(PreviewAutomationStreamEvent::Connected(
            PreviewAutomationStreamEventConnected {
                r#type: lit::Connected,
                connection_id: connection_id.to_owned(),
            },
        ));
        let live = Arc::new(AtomicBool::new(true));
        self.streams
            .lock()
            .unwrap()
            .push((connection_id.to_owned(), tx, live.clone()));
        Box::new(Stream { rx, live })
    }
    fn respond(&self, response: PreviewAutomationResponse) -> ApiFuture<()> {
        self.responses.lock().unwrap().push(response);
        done(())
    }
    fn resize(&self, input: PreviewResizeInput) -> ApiFuture<PreviewSessionSnapshot> {
        done(snapshot(&input.thread_id, &input.tab_id, None))
    }
    fn adjust(&self, input: PreviewAdjustInput) -> ApiFuture<PreviewSessionSnapshot> {
        done(snapshot(&input.thread_id, &input.tab_id, None))
    }
}

struct Fixture {
    host: PreviewHost,
    server: Arc<FakeServer>,
    ui: mpsc::UnboundedReceiver<UiRequest>,
}

impl Fixture {
    fn new() -> Self {
        let (tx, ui) = mpsc::unbounded_channel();
        Self {
            host: PreviewHost::new(tokio::runtime::Handle::current(), "Test Mac".to_owned(), tx),
            server: Arc::default(),
            ui,
        }
    }

    fn env(&self, connected: bool) -> EnvConnection {
        EnvConnection {
            environment: "env".to_owned(),
            api: self.server.clone(),
            connection: None,
            connected,
        }
    }

    fn tab(thread: &str, id: BrowserTabId, url: &str) -> DesiredTab {
        DesiredTab {
            owner: PanelOwner::new("env", thread),
            id,
            url: url.to_owned(),
            title: String::new(),
            policy: PagePolicy::default(),
        }
    }

    /// Add-on `addon`'s panel in `thread`, at `url`, as the app lists it.
    fn panel(thread: &str, addon: &str, url: &str, scripts: bool) -> DesiredTab {
        let owner = PanelOwner::new("env", thread);
        DesiredTab {
            id: panel_tab_id(&owner, addon),
            owner,
            url: url.to_owned(),
            title: "Orbit (panel)".to_owned(),
            policy: PagePolicy {
                scripts,
                origin: Some("https://orbit-panel.test".to_owned()),
                name: "the Orbit (panel) tab".to_owned(),
                private_params: crate::panels::web_panel::bridge_url_params(),
            },
        }
    }

    /// Sends an agent request for the first registration's tab and waits for its answer.
    async fn ask(
        &self,
        operation: PreviewAutomationOperation,
        input: Value,
    ) -> PreviewAutomationResponse {
        let (tx, connection, record) = {
            let streams = self.server.streams.lock().unwrap();
            let registered = self.server.registrations();
            (
                streams[0].1.clone(),
                streams[0].0.clone(),
                registered[0].clone(),
            )
        };
        let before = self.server.responses.lock().unwrap().len();
        tx.send(PreviewAutomationStreamEvent::Request(
            PreviewAutomationStreamEventRequest {
                r#type: lit::Request,
                connection_id: connection,
                request: PreviewAutomationRequest {
                    request_id: format!("preview-{before}"),
                    thread_id: record.0,
                    tab_id: Some(record.1),
                    tab_id_explicit: None,
                    agent_session_id: None,
                    operation,
                    input,
                    timeout_ms: 1000,
                },
            },
        ))
        .unwrap();
        eventually("the answer", || {
            self.server.responses.lock().unwrap().len() > before
        })
        .await;
        self.server.responses.lock().unwrap()[before].clone()
    }
}

/// Polls until `condition` holds; the host works on the Tokio runtime.
async fn eventually(what: &str, condition: impl Fn() -> bool) {
    let began = Instant::now();
    while !condition() {
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_tab_gets_a_record_and_registers() {
    let mut fx = Fixture::new();
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the registration", || !fx.server.registrations().is_empty()).await;
    assert_eq!(
        fx.server.registrations(),
        [("thread-a".to_owned(), "server-tab-1".to_owned())],
        "a blank tab registers under the record the server opened for it"
    );
    assert_eq!(fx.server.opened.load(Ordering::SeqCst), 1);
    assert_eq!(
        fx.host.hosted_for_test(),
        [(1, Some("server-tab-1".to_owned()))]
    );

    // The same tabs again change nothing.
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(fx.server.opened.load(Ordering::SeqCst), 1);
    assert_eq!(fx.server.registrations().len(), 1);
}

/// A linked environment's thread hosts its tabs through that environment's own connection, under
/// that environment's id, beside the primary's: an agent on a linked server reaches the tab.
#[tokio::test(flavor = "multi_thread")]
async fn each_environment_registers_its_threads_tabs_on_its_own_connection() {
    let fx = Fixture::new();
    let mut host = fx.host;
    let primary = fx.server;
    let linked = Arc::new(FakeServer::default());
    let envs = vec![
        EnvConnection {
            environment: "env".to_owned(),
            api: primary.clone(),
            connection: None,
            connected: true,
        },
        EnvConnection {
            environment: "linked-env".to_owned(),
            api: linked.clone(),
            connection: None,
            connected: true,
        },
    ];
    let linked_tab = DesiredTab {
        owner: PanelOwner::new("linked-env", "linked-thread"),
        id: 2,
        url: String::new(),
        title: String::new(),
        policy: PagePolicy::default(),
    };
    host.sync(
        envs.clone(),
        vec![Fixture::tab("thread-a", 1, ""), linked_tab.clone()],
    );
    eventually("both registrations", || {
        primary.registrations().len() == 1 && linked.registrations().len() == 1
    })
    .await;
    assert_eq!(primary.registrations()[0].0, "thread-a");
    assert_eq!(*primary.environments.lock().unwrap(), ["env"]);
    assert_eq!(linked.registrations()[0].0, "linked-thread");
    assert_eq!(*linked.environments.lock().unwrap(), ["linked-env"]);
    assert_eq!(linked.live_streams(), 1);
    // A record names its tab only on its own environment: both servers number from 1.
    assert_eq!(host.browser_tab_of("linked-env", "server-tab-1"), Some(2));
    assert_eq!(host.browser_tab_of("env", "server-tab-1"), Some(1));
    assert_eq!(host.browser_tab_of("linked-env", "server-tab-2"), None);

    // The linked environment drops: its tab stops, the primary's stays registered.
    host.sync(
        envs[..1].to_vec(),
        vec![Fixture::tab("thread-a", 1, ""), linked_tab],
    );
    eventually("the linked stream to end", || linked.live_streams() == 0).await;
    assert_eq!(primary.live_streams(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_tab_releases_its_registration_and_record() {
    let mut fx = Fixture::new();
    fx.host.sync(
        vec![fx.env(true)],
        vec![
            Fixture::tab("thread-a", 1, ""),
            Fixture::tab("thread-a", 2, ""),
        ],
    );
    eventually("both registrations", || {
        fx.server.registrations().len() == 2
    })
    .await;
    eventually("both streams", || fx.server.live_streams() == 2).await;
    // Which tab opened first is up to the runtime: read each tab's record.
    let records = fx.host.hosted_for_test();
    let record_of = |id: BrowserTabId| {
        records
            .iter()
            .find(|(tab, _)| *tab == id)
            .and_then(|(_, record)| record.clone())
            .expect("a record")
    };

    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 2, "")]);
    eventually("the close", || fx.server.closed().len() == 1).await;
    assert_eq!(fx.server.closed(), [record_of(1)]);
    eventually("the stream to end", || fx.server.live_streams() == 1).await;
    assert_eq!(fx.host.hosted_for_test(), [(2, Some(record_of(2)))]);
}

/// A thread's open web panel is a desktop tab of its own, under an id no Browser tab can take,
/// titled as a panel; closing the panel releases it like a Browser tab.
#[tokio::test(flavor = "multi_thread")]
async fn a_web_panel_registers_under_its_own_id_and_releases_on_close() {
    let owner = PanelOwner::new("env", "thread-a");
    let id = panel_tab_id(&owner, "orbit");
    assert!(is_panel_tab(id) && !is_panel_tab(1) && !is_panel_tab(u64::from(u32::MAX)));
    assert_eq!(id, panel_tab_id(&owner, "orbit"), "the id is stable");
    assert_ne!(id, panel_tab_id(&owner, "radar"));
    assert_ne!(
        id,
        panel_tab_id(&PanelOwner::new("env", "thread-b"), "orbit")
    );

    let mut fx = Fixture::new();
    let panel = Fixture::panel("thread-a", "orbit", "https://orbit-panel.test/", false);
    fx.host.sync(
        vec![fx.env(true)],
        vec![Fixture::tab("thread-a", 1, ""), panel.clone()],
    );
    eventually("both registrations", || {
        fx.server.registrations().len() == 2
    })
    .await;
    let record = fx
        .host
        .hosted_for_test()
        .into_iter()
        .find_map(|(tab, record)| (tab == id).then_some(record).flatten())
        .expect("the panel's record");
    // An agent's `panel_open` of a desktop tab never opens a panel as a Browser tab.
    assert_eq!(fx.host.browser_tab_of("env", &record), None);

    fx.host.report_status();
    eventually("the panel's report", || {
        fx.server
            .reports
            .lock()
            .unwrap()
            .iter()
            .any(|report| report.tab_id == record)
    })
    .await;
    let reports = fx.server.reports.lock().unwrap().clone();
    let report = reports
        .iter()
        .find(|report| report.tab_id == record)
        .expect("a report");
    let PreviewNavStatus::Success(status) = &report.nav_status else {
        panic!("{:?}", report.nav_status);
    };
    assert_eq!(status.title, "Orbit (panel)");
    assert_eq!(status.url, "https://orbit-panel.test/");

    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the panel's close", || fx.server.closed().len() == 1).await;
    assert_eq!(fx.server.closed(), [record]);
    eventually("its stream to end", || fx.server.live_streams() == 1).await;
}

/// A panel whose bridge grants a capability refuses agent scripts, and no panel navigates off its
/// origin. Both answer at once, without making the panel's page.
#[tokio::test(flavor = "multi_thread")]
async fn a_gateway_panel_refuses_scripts_and_off_origin_navigation() {
    let mut fx = Fixture::new();
    fx.host.sync(
        vec![fx.env(true)],
        vec![Fixture::panel(
            "thread-a",
            "orbit",
            "https://orbit-panel.test/",
            false,
        )],
    );
    eventually("the registration", || fx.server.live_streams() == 1).await;
    let reason = |response: &PreviewAutomationResponse| {
        assert!(!response.ok, "{response:?}");
        response
            .error
            .as_ref()
            .and_then(|error| error.detail.clone().flatten())
            .and_then(|detail| detail["reason"].as_str().map(str::to_owned))
            .unwrap_or_default()
    };

    let evaluate = fx
        .ask(
            PreviewAutomationOperation::Evaluate,
            json!({"expression": "document.cookie"}),
        )
        .await;
    assert!(
        reason(&evaluate).contains("Scripts are not allowed"),
        "{evaluate:?}"
    );
    let away = fx
        .ask(
            PreviewAutomationOperation::Navigate,
            json!({"url": "https://example.com/"}),
        )
        .await;
    assert!(reason(&away).contains("Navigation is limited to https://orbit-panel.test"));
    assert!(fx.ui.try_recv().is_err(), "a refusal makes no page");

    // A snapshot passes the gate and asks the window for the panel's page.
    let _ = fx
        .ask(PreviewAutomationOperation::Snapshot, json!({}))
        .await;
    let id = panel_tab_id(&PanelOwner::new("env", "thread-a"), "orbit");
    assert!(matches!(fx.ui.try_recv(), Ok(UiRequest::Materialize(tab)) if tab == id));
}

/// The reason a refused answer gives the agent.
fn refusal_reason(response: &PreviewAutomationResponse) -> String {
    assert!(!response.ok, "{response:?}");
    response
        .error
        .as_ref()
        .and_then(|error| error.detail.clone().flatten())
        .and_then(|detail| detail["reason"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// One panel page serves every thread that holds the panel. While it shows thread B, thread A's
/// agent is refused everything, a status read included, and no page is made for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_panel_refuses_agents_of_a_thread_it_is_not_showing() {
    let mut fx = Fixture::new();
    let panel = Fixture::panel("thread-a", "orbit", "https://orbit-panel.test/", true);
    let mine = panel.id;
    let theirs = panel_tab_id(&PanelOwner::new("env", "thread-b"), "orbit");
    fx.host.sync(vec![fx.env(true)], vec![panel]);
    eventually("the registration", || fx.server.live_streams() == 1).await;
    let (serving, gate) = watch::channel(Some(theirs));
    fx.host
        .handles()
        .get_or_create(mine)
        .set_panel_gate(Some(gate));

    for operation in [
        PreviewAutomationOperation::Snapshot,
        PreviewAutomationOperation::Status,
        PreviewAutomationOperation::Click,
    ] {
        let answer = fx.ask(operation, json!({})).await;
        assert_eq!(
            refusal_reason(&answer),
            PANEL_ON_ANOTHER_THREAD,
            "{operation:?}"
        );
    }
    assert!(fx.ui.try_recv().is_err(), "a refusal makes no page");

    // Once the user opens thread A, its agent gets the page.
    serving.send_replace(Some(mine));
    let _ = fx
        .ask(PreviewAutomationOperation::Snapshot, json!({}))
        .await;
    assert!(matches!(fx.ui.try_recv(), Ok(UiRequest::Materialize(tab)) if tab == mine));
}

/// A loopback panel's address carries its bridge credentials; no answer does.
#[tokio::test(flavor = "multi_thread")]
async fn a_panels_answers_never_carry_its_bridge_credentials() {
    let mut fx = Fixture::new();
    let mut panel = Fixture::panel(
        "thread-a",
        "api-addon",
        "http://127.0.0.1:5000/panels/api-addon/dist/index.html?bridge=http%3A%2F%2F127.0.0.1%3A5000&token=secret&view=history",
        false,
    );
    panel.policy.origin = Some("http://127.0.0.1:5000".to_owned());
    fx.host.sync(vec![fx.env(true)], vec![panel]);
    eventually("the registration", || fx.server.live_streams() == 1).await;

    let status = fx.ask(PreviewAutomationOperation::Status, json!({})).await;
    let result = status.result.clone().flatten().expect("a status");
    assert_eq!(
        result["url"],
        "http://127.0.0.1:5000/panels/api-addon/dist/index.html?view=history"
    );
    let text = serde_json::to_string(&status).unwrap();
    assert!(
        !text.contains("secret") && !text.contains("bridge="),
        "{text}"
    );
}

/// The gate holds for the whole operation: a thread switch mid-run drops the run.
#[tokio::test]
async fn a_panel_operation_runs_only_while_the_page_shows_its_thread() {
    let (mine, theirs) = (PANEL_TAB_BIT | 1, PANEL_TAB_BIT | 2);
    assert_eq!(
        while_serving(None, mine, async { 1 }).await,
        None,
        "no page yet"
    );
    let (serving, gate) = watch::channel(Some(theirs));
    assert_eq!(
        while_serving(Some(gate.clone()), mine, async { 1 }).await,
        None
    );
    serving.send_replace(Some(mine));
    assert_eq!(
        while_serving(Some(gate.clone()), mine, async { 1 }).await,
        Some(1)
    );

    // The user switches threads while the run waits on the page.
    let (release, page) = tokio::sync::oneshot::channel::<()>();
    let run = tokio::spawn(while_serving(Some(gate.clone()), mine, async move {
        let _ = page.await;
        1
    }));
    tokio::task::yield_now().await;
    serving.send_replace(Some(theirs));
    assert_eq!(run.await.unwrap(), None);
    drop(release);

    // The panel goes away mid-run.
    serving.send_replace(Some(mine));
    let run = tokio::spawn(while_serving(
        Some(gate),
        mine,
        std::future::pending::<i32>(),
    ));
    tokio::task::yield_now().await;
    drop(serving);
    assert_eq!(run.await.unwrap(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn tabs_of_every_thread_stay_registered_when_the_shown_thread_changes() {
    let mut fx = Fixture::new();
    // Thread A shows with one tab, then thread B shows with another; A's tab parks.
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("A's registration", || fx.server.registrations().len() == 1).await;
    fx.host.sync(
        vec![fx.env(true)],
        vec![
            Fixture::tab("thread-a", 1, ""),
            Fixture::tab("thread-b", 2, ""),
        ],
    );
    eventually("B's registration", || fx.server.registrations().len() == 2).await;
    assert_eq!(
        fx.server.registrations(),
        [
            ("thread-a".to_owned(), "server-tab-1".to_owned()),
            ("thread-b".to_owned(), "server-tab-2".to_owned()),
        ]
    );
    assert!(fx.server.closed().is_empty(), "a parked tab stays open");
    assert_eq!(fx.server.live_streams(), 2, "and registered");

    // Thread B's panel goes (a deleted thread): only its tab leaves.
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("B's close", || fx.server.closed() == ["server-tab-2"]).await;
    assert_eq!(fx.host.hosted_for_test().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_draft_that_becomes_a_thread_moves_its_tab_to_the_thread() {
    let mut fx = Fixture::new();
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the registration", || fx.server.registrations().len() == 1).await;
    // Same tab id, another owner: the record belongs to the thread it was opened for.
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-z", 1, "")]);
    eventually("the move", || fx.server.registrations().len() == 2).await;
    assert_eq!(fx.server.registrations()[1].0, "thread-z");
    assert_eq!(fx.server.closed(), ["server-tab-1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_opens_while_disconnected_and_registration_follows_each_reconnect() {
    let mut fx = Fixture::new();
    fx.host
        .sync(vec![fx.env(false)], vec![Fixture::tab("thread-a", 1, "")]);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        fx.server.opened.load(Ordering::SeqCst),
        0,
        "no record while offline"
    );

    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the first registration", || {
        fx.server.registrations().len() == 1
    })
    .await;

    // The connection drops and returns: the same record registers again, as a new connection.
    fx.host
        .sync(vec![fx.env(false)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the stream to end", || fx.server.live_streams() == 0).await;
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the second registration", || {
        fx.server.registrations().len() == 2
    })
    .await;
    let registrations = fx.server.registrations();
    assert_eq!(
        registrations[0], registrations[1],
        "the same tab registers again"
    );
    assert_eq!(
        fx.server.opened.load(Ordering::SeqCst),
        1,
        "the record is kept"
    );
    assert!(fx.server.closed().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_connection_to_the_server_keeps_each_tabs_record() {
    let mut fx = Fixture::new();
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the first registration", || {
        fx.server.registrations().len() == 1
    })
    .await;

    // A restarted client connection is another `api` for the same environment.
    let second = Arc::new(FakeServer::default());
    let renewed = EnvConnection {
        environment: "env".to_owned(),
        api: second.clone(),
        connection: None,
        connected: true,
    };
    fx.host
        .sync(vec![renewed], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the registration on the new link", || {
        second.registrations().len() == 1
    })
    .await;
    assert_eq!(
        second.registrations()[0],
        ("thread-a".to_owned(), "server-tab-1".to_owned()),
        "the tab registers under the record it already has"
    );
    assert_eq!(second.opened.load(Ordering::SeqCst), 0);
    assert!(fx.server.closed().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_orphaned_record_is_adopted_instead_of_opening_another() {
    let mut fx = Fixture::new();
    fx.server
        .orphans
        .lock()
        .unwrap()
        .push(snapshot("thread-a", "old-tab", None));
    // A record another desktop hosts is not an orphan.
    fx.server.orphans.lock().unwrap().push(snapshot(
        "thread-a",
        "hosted-elsewhere",
        Some("Other Mac"),
    ));
    fx.host.sync(
        vec![fx.env(true)],
        vec![
            Fixture::tab("thread-a", 1, ""),
            Fixture::tab("thread-a", 2, ""),
        ],
    );
    eventually("both registrations", || {
        fx.server.registrations().len() == 2
    })
    .await;
    let mut tabs: Vec<String> = fx
        .server
        .registrations()
        .into_iter()
        .map(|(_, t)| t)
        .collect();
    tabs.sort();
    assert_eq!(
        tabs,
        ["old-tab", "server-tab-1"],
        "one tab adopts, the other opens"
    );
    assert_eq!(fx.server.opened.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn navigation_is_reported_once_per_change() {
    let mut fx = Fixture::new();
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 1, "")]);
    eventually("the registration", || fx.server.registrations().len() == 1).await;
    let handle = fx.host.handles().get_or_create(1);

    // A blank page reports nothing, as T3's `buildReportInput` does.
    fx.host.report_status();
    assert!(fx.server.reports.lock().unwrap().is_empty());

    let facts = |loading, title: &str| PageFacts {
        url: "http://localhost:3000/".to_owned(),
        title: title.to_owned(),
        loading,
        can_go_back: true,
        can_go_forward: false,
        load_error: None,
    };
    handle.set_facts(facts(true, ""));
    fx.host.report_status();
    fx.host.report_status();
    handle.set_facts(facts(false, "Home"));
    fx.host.report_status();
    eventually("both reports", || {
        fx.server.reports.lock().unwrap().len() == 2
    })
    .await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    let reports = fx.server.reports.lock().unwrap().clone();
    assert_eq!(reports.len(), 2, "a repeated state is not reported again");
    assert!(matches!(
        reports[0].nav_status,
        PreviewNavStatus::Loading(_)
    ));
    assert!(matches!(
        reports[1].nav_status,
        PreviewNavStatus::Success(_)
    ));
    assert_eq!(reports[1].tab_id, "server-tab-1");
    assert_eq!(reports[1].thread_id, "thread-a");
    assert!(reports[1].can_go_back && !reports[1].can_go_forward);

    // A load failure reports each time.
    handle.set_facts(PageFacts {
        load_error: Some((-105, "ERR_NAME_NOT_RESOLVED".to_owned())),
        ..facts(false, "")
    });
    fx.host.report_status();
    eventually("the failure report", || {
        fx.server.reports.lock().unwrap().len() == 3
    })
    .await;
    assert!(matches!(
        fx.server.reports.lock().unwrap()[2].nav_status,
        PreviewNavStatus::LoadFailed(_)
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_status_request_for_a_tab_without_a_page_answers_from_what_the_tab_holds() {
    let mut fx = Fixture::new();
    fx.host.sync(
        vec![fx.env(true)],
        vec![Fixture::tab("thread-a", 1, "http://localhost:3000/docs")],
    );
    eventually("the registration", || fx.server.registrations().len() == 1).await;
    let tx = fx.server.streams.lock().unwrap()[0].1.clone();
    tx.send(PreviewAutomationStreamEvent::Request(
        PreviewAutomationStreamEventRequest {
            r#type: lit::Request,
            connection_id: "connection-1".to_owned(),
            request: PreviewAutomationRequest {
                request_id: "preview-0".to_owned(),
                thread_id: "thread-a".to_owned(),
                tab_id: Some("server-tab-1".to_owned()),
                tab_id_explicit: None,
                agent_session_id: None,
                operation: PreviewAutomationOperation::Status,
                input: json!({}),
                timeout_ms: 1000,
            },
        },
    ))
    .unwrap();
    eventually("the answer", || {
        !fx.server.responses.lock().unwrap().is_empty()
    })
    .await;
    let response = fx.server.responses.lock().unwrap()[0].clone();
    assert!(response.ok, "{:?}", response.error);
    let result = response.result.flatten().expect("a result");
    assert_eq!(result["tabId"], "server-tab-1");
    assert_eq!(result["url"], "http://localhost:3000/docs");
    assert_eq!(result["tabs"][0]["host"], "Test Mac");
    assert_eq!(result["tabs"][0]["runtime"], "desktop");
    assert!(
        fx.ui.try_recv().is_err(),
        "a status read does not make a page for the tab"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_for_a_tab_without_a_page_asks_the_window_to_make_it() {
    let mut fx = Fixture::new();
    fx.host
        .sync(vec![fx.env(true)], vec![Fixture::tab("thread-a", 7, "")]);
    eventually("the registration", || fx.server.registrations().len() == 1).await;
    let tx = fx.server.streams.lock().unwrap()[0].1.clone();
    tx.send(PreviewAutomationStreamEvent::Request(
        PreviewAutomationStreamEventRequest {
            r#type: lit::Request,
            connection_id: "connection-1".to_owned(),
            request: PreviewAutomationRequest {
                request_id: "preview-1".to_owned(),
                thread_id: "thread-a".to_owned(),
                tab_id: Some("server-tab-1".to_owned()),
                tab_id_explicit: None,
                agent_session_id: None,
                operation: PreviewAutomationOperation::Evaluate,
                input: json!({"expression": "1+1"}),
                timeout_ms: 1000,
            },
        },
    ))
    .unwrap();
    let began = Instant::now();
    let request = loop {
        if let Ok(request) = fx.ui.try_recv() {
            break request;
        }
        assert!(began.elapsed() < Duration::from_secs(5), "no page request");
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    assert!(matches!(request, UiRequest::Materialize(7)));
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_everything_closes_every_record() {
    let mut fx = Fixture::new();
    fx.host.sync(
        vec![fx.env(true)],
        vec![
            Fixture::tab("thread-a", 1, ""),
            Fixture::tab("thread-b", 2, ""),
        ],
    );
    eventually("both registrations", || {
        fx.server.registrations().len() == 2
    })
    .await;
    let server = fx.server.clone();
    let mut host = fx.host;
    // `close_all` blocks for the server, so it runs off the runtime's thread.
    tokio::task::spawn_blocking(move || host.close_all())
        .await
        .unwrap();
    let mut closed = server.closed();
    closed.sort();
    assert_eq!(closed, ["server-tab-1", "server-tab-2"]);
}

#[test]
fn nav_status_follows_t3s_report_rules() {
    let facts = |url: &str, loading: bool| PageFacts {
        url: url.to_owned(),
        loading,
        ..PageFacts::default()
    };
    assert!(nav_status(&facts("", false)).is_none());
    assert!(nav_status(&facts("about:blank", false)).is_none());
    assert_eq!(nav_status(&facts("http://a/", true)).unwrap().0, "Loading");
    assert_eq!(nav_status(&facts("http://a/", false)).unwrap().0, "Success");
}
