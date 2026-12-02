//! Builds and runs the whole server: engine, providers, auth, router. `main.rs` parses the
//! command line (`cli.rs`); test binaries call [`serve`] with their own providers.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use conn_engine::{Engine, EngineConfig, ProjectConfig, SqliteEngine};
use conn_provider::Provider;

use crate::{
    AppState,
    auth::{self, DesktopBootstrap},
    cli::{self, Command, ServeArgs},
    environment::Environment,
    home::{self, OwnershipError, RuntimeState},
    host::{EngineHooks, Host},
    method_table,
    methods::{Deps, vcs::VcsShared},
    router,
};

/// Grok's `providerInstances.grok` settings as the settings store reads `<state_dir>/settings.json`
/// (legacy provider map and history included), so a Grok task due at start does not meet a
/// disabled instance before the first status refresh. Reads the file with `std::fs`: call it
/// before the runtime starts. A file that does not decode gives Grok's default (off); the
/// settings store logs it.
pub fn stored_grok_settings(state_dir: &std::path::Path) -> conn_provider_acp::GrokSettings {
    let stored = crate::settings::effective(&state_dir.join("settings.json"));
    conn_provider_acp::GrokSettings::from_instance(
        stored.get("providerInstances").and_then(|p| p.get("grok")),
    )
}

#[derive(Debug)]
pub struct ServeOptions {
    pub listen: SocketAddr,
    pub state_dir: PathBuf,
    /// Canonical folders with an optional title. The server's `cwd` is its own.
    pub projects: Vec<(PathBuf, Option<String>)>,
    pub label: Option<String>,
    pub cwd: PathBuf,
    /// Started by Conn desktop with its bootstrap credential.
    pub desktop: Option<DesktopBootstrap>,
    /// The provider-specific default, an explicit idle timeout, or disabled idle cleanup.
    pub session_idle: conn_engine::IdleTimeout,
    /// `--sdk-host`. Read by `main` when it builds the Claude provider.
    pub sdk_host: Option<PathBuf>,
    /// `--managed-provision`: serve managed callers on a second ingress
    /// (`crate::managed`).
    pub managed_provision: Option<PathBuf>,
    /// `--scratch-dir`: the No project's folder. `None`: `<state-dir>/scratch`.
    pub scratch_dir: Option<PathBuf>,
    /// The bundled model manifest (`crate::model_manifest`); `main` gives it to the providers.
    pub model_manifest: conn_provider::LiveManifest,
    /// Providers report entry changes here; the config streams listen.
    pub status_notifier: conn_provider::StatusNotifier,
    /// Conn MCP tool results `/mcp` records for ACP agents that drop them; `main` gives the
    /// same store to the ACP providers.
    pub mcp_tool_results: conn_provider::McpToolResults,
}

impl ServeOptions {
    /// Reads the `serve` command line, including a desktop bootstrap envelope. Exits on any
    /// other command, after running it.
    pub fn from_args() -> Self {
        Self::from_args_with(|| {})
    }

    /// [`Self::from_args`], calling `on_serve` once the command is `serve`, before the
    /// bootstrap envelope is read (it can wait up to a second).
    pub fn from_args_with(on_serve: impl FnOnce()) -> Self {
        let raw: Vec<String> = std::env::args().skip(1).collect();
        match cli::parse(raw.clone()) {
            Ok(Command::Serve(args)) => {
                on_serve();
                Self::from_serve_args(args, &raw)
            }
            Ok(other) => std::process::exit(cli::run(other)),
            Err(message) => {
                eprintln!("{message}\n\n{}", cli::USAGE);
                std::process::exit(2);
            }
        }
    }

    pub fn from_serve_args(mut args: ServeArgs, raw: &[String]) -> Self {
        let mut desktop = None;
        if let Some(fd) = args.bootstrap_fd
            && let Some(envelope) = cli::read_bootstrap(fd)
        {
            let (explicit_listen, explicit_home) = cli::explicit_listen_and_home(raw);
            args.apply_bootstrap(&envelope, explicit_listen, explicit_home);
            if let Some(token) = envelope.desktop_bootstrap_token.clone() {
                let ip = args.listen.ip();
                desktop = Some(DesktopBootstrap::new(
                    token,
                    envelope.desktop_bootstrap_secret.clone(),
                    !ip.is_loopback(),
                ));
            }
        }
        if args.desktop {
            // Desktop mode offers no folder of its own (`autoBootstrapProjectFromCwd` is web only).
            let cwd = args.cwd.clone();
            args.projects
                .retain(|(root, title)| !(root == &cwd && title.is_none()));
        }
        Self {
            listen: args.listen,
            state_dir: args.state_dir,
            projects: args.projects,
            label: args.label,
            cwd: args.cwd,
            desktop,
            session_idle: args.session_idle,
            sdk_host: args.sdk_host,
            managed_provision: args.managed_provision,
            scratch_dir: args.scratch_dir,
            model_manifest: crate::model_manifest::live(),
            status_notifier: conn_provider::StatusNotifier::default(),
            mcp_tool_results: conn_provider::McpToolResults::default(),
        }
    }
}

/// The caller reads the login environment first (`conn_support::login_env::hydrate`), before
/// it detects `providers`.
///
/// Runs until SIGTERM or SIGINT, then stops cleanly: no new connections, open sockets close,
/// and the runtime drops every task, which kills provider children (`kill_on_drop`).
/// T3's migration log messages (`packages/shared/src/databaseMigrationLog.ts`). The desktop's
/// readiness check keeps waiting while the last one in the output is not the finished one.
const T3_MIGRATIONS_STARTED: &str = "Running database migrations";
const T3_MIGRATION_PROGRESS: &str = "Upgrading database";
const T3_MIGRATIONS_FINISHED: &str = "Migrations ran successfully";

/// `CONN_SERVER_INERT=1`: a rehearsal copy of a state folder. The server imports, recovers and
/// answers as usual, but no agent can run: it has no providers, the scheduled-task timer is
/// off, it has no peer links, refuses pull request actions, and neither follows tasks in
/// linked environments nor sweeps pull request watches.
/// Runs it imported or recovers fail on the copy instead of doing the original's work twice.
pub fn inert() -> bool {
    std::env::var_os("CONN_SERVER_INERT").is_some_and(|v| v == "1")
}

pub async fn serve(options: ServeOptions, providers: Vec<Arc<dyn Provider>>) {
    serve_with_instances(options, providers, None).await;
}

/// [`serve`] with Claude and Codex instances built from `providerInstances`: at start from the
/// stored settings (as Orbit writes them before the first boot), and again on every change.
/// `providers` are the fixed ones (Grok), listed after them.
pub async fn serve_with_instances(
    options: ServeOptions,
    providers: Vec<Arc<dyn Provider>>,
    instances: Option<Arc<crate::instances::Instances>>,
) {
    let ServeOptions {
        listen,
        state_dir,
        mut projects,
        label,
        cwd,
        desktop,
        session_idle,
        sdk_host: _,
        managed_provision,
        scratch_dir,
        model_manifest: _,
        status_notifier,
        mcp_tool_results,
    } = options;
    // SIGHUP asks for a reload (`reload.rs`). Its default action stops the process, so the
    // handler goes in before any startup work an Orbit finalize could overlap.
    let hangup = or_exit(crate::reload::hangup(), "cannot handle SIGHUP");
    // A managed target never starts on partial input.
    let provision = match managed_provision {
        Some(path) => Some(or_exit(
            or_exit(
                tokio::task::spawn_blocking(move || crate::managed::Provision::load(&path)).await,
                "cannot read the managed provisioning",
            ),
            "managed provisioning refused",
        )),
        None => None,
    };
    let inert = inert();
    let (providers, instances) = if inert {
        eprintln!(
            "conn-server: inert (CONN_SERVER_INERT=1): no providers, no timers, no agent runs"
        );
        (Vec::new(), None)
    } else {
        (providers, instances)
    };
    let _ownership = match home::acquire_ownership(&state_dir) {
        Ok(lock) => lock,
        Err(OwnershipError::Owned) => {
            eprintln!(
                "conn-server: another server is running on {}",
                state_dir.display()
            );
            std::process::exit(home::EXIT_STATE_DIR_OWNED);
        }
        Err(OwnershipError::Io(error)) => {
            eprintln!("conn-server: cannot use {}: {error}", state_dir.display());
            std::process::exit(1);
        }
    };
    for (root, title) in home::read_projects(&state_dir) {
        if !projects.iter().any(|(r, _)| *r == root) {
            projects.push((root, Some(title)));
        }
    }
    let projects: Vec<ProjectConfig> = projects
        .iter()
        .map(|(root, title)| ProjectConfig {
            title: title.clone().unwrap_or_else(|| {
                root.file_name()
                    .map_or_else(|| "project".into(), |n| n.to_string_lossy().into_owned())
            }),
            workspace_root: root.to_string_lossy().into_owned(),
        })
        .collect();
    let restart = crate::restart::Restart::detect(desktop.is_some()).await;
    // A state folder the T3 server used: its sessions, pairing links, peer links and
    // scheduled tasks, once, before the stores that read them open (`t3_carry.rs`).
    let carry_dir = state_dir.clone();
    match tokio::task::spawn_blocking(move || crate::t3_carry::carry_t3_state(&carry_dir)).await {
        Ok(Ok(Some(report))) => eprintln!("conn-server: {}", report.summary()),
        Ok(Ok(None)) => {}
        Ok(Err(error)) => or_exit(Err(error), "cannot carry over the T3 server's state"),
        Err(error) => or_exit(Err(error), "cannot carry over the T3 server's state"),
    }
    // Boot `app.sqlite` before `Environment::load_with_app` so `AuthStore` shares the same
    // `AppHandle` and registers itself into the Laravel container.
    let laravel_app = or_exit(
        crate::laravel_app::AppHandle::boot(&state_dir).await,
        "cannot boot the Laravel application",
    );
    let load_environment = {
        let state_dir = state_dir.clone();
        let laravel_app = laravel_app.clone();
        tokio::task::spawn_blocking(move || {
            Environment::load_with_app(&state_dir, label, cwd, restart, laravel_app)
        })
    };
    let environment = or_exit(
        or_exit(
            load_environment.await,
            "cannot start the environment loader",
        ),
        "cannot load the state directory",
    );
    let mut environment = environment;
    if let Some(dir) = &scratch_dir {
        environment.scratch_dir.clone_from(dir);
    }
    let environment = Arc::new(environment);
    // The label and Orbit Instance facts follow the file, the hostname and SIGHUP.
    crate::reload::start(environment.clone(), hangup);
    let restart = environment.restart.clone();
    let auth = environment.auth.clone();
    if inert {
        // The original's clients hold these sessions: they must not reach the copy.
        let auth = auth.clone();
        match tokio::task::spawn_blocking(move || auth.drop_t3_sessions()).await {
            Ok(Ok(n)) => eprintln!("conn-server: inert: dropped {n} sessions carried from T3"),
            _ => or_exit(Err("cannot drop the carried sessions"), "inert copy"),
        }
    }
    let providers = conn_provider::ProviderSet::from(providers);
    if let Some(instances) = &instances {
        instances
            .reconcile(&providers, &environment.settings.raw())
            .await;
    }
    let provider_names = providers
        .snapshot()
        .iter()
        .map(|p| p.instance_id().as_str().to_owned())
        .collect::<Vec<_>>()
        .join(", ");
    let is_desktop = desktop.is_some();
    if let Some(desktop) = desktop {
        auth.set_desktop_bootstrap(desktop);
    }

    let files = Some(Arc::new(or_exit(
        conn_files::Files::open(&state_dir),
        "cannot open the files store",
    )));
    let vcs = VcsShared::default();
    let terminals = crate::methods::terminal::manager(Some(&environment));
    let host = Arc::new(Host::new(
        environment.clone(),
        files.clone(),
        vcs.clone(),
        terminals.clone(),
    ));

    // A state folder the T3 server used: its threads and projects, once (`t3_import.rs`).
    // It takes minutes on a large T3 home and the server listens only after it, as the T3
    // server listens only after its migrations. The lines carry T3's migration messages
    // (`databaseMigrationLog.ts`): a desktop that waits for readiness reads them in the output
    // and keeps waiting instead of reporting a failed start.
    let import_dir = state_dir.clone();
    let imported = tokio::task::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let mut announced = false;
        let result = conn_engine::import_t3_state_with_progress(&import_dir, &mut |p| {
            if !announced {
                announced = true;
                eprintln!(
                    "conn-server: {} to import the T3 server's threads (once; a large T3 home \
                     takes minutes, and the server answers when it is done)",
                    T3_MIGRATIONS_STARTED
                );
            }
            let threads = p
                .threads
                .map(|(done, all)| format!(", {done} of {all} threads"))
                .unwrap_or_default();
            eprintln!(
                "conn-server: {}: T3 import step {} of {} ({}{threads}), {} s",
                T3_MIGRATION_PROGRESS,
                p.step,
                p.steps,
                p.name,
                started.elapsed().as_secs()
            );
        });
        if announced && result.as_ref().is_ok_and(Option::is_some) {
            eprintln!(
                "conn-server: {} (T3 import done in {} s)",
                T3_MIGRATIONS_FINISHED,
                started.elapsed().as_secs()
            );
        }
        result
    })
    .await;
    if matches!(imported, Ok(Ok(_))) {
        crate::t3_carry::finish_carry(&state_dir);
        let auth = auth.clone();
        if let Ok(Err(error)) =
            tokio::task::spawn_blocking(move || auth.finalize_legacy_import()).await
        {
            eprintln!("conn-server: cannot finalize legacy auth import: {error}");
        }
    }
    match imported {
        Ok(Ok(Some(report))) => eprintln!("conn-server: {}", report.summary()),
        Ok(Ok(None)) => {}
        Ok(Err(error)) => or_exit(Err(error), "cannot import the T3 server's state"),
        Err(error) => or_exit(Err(error), "cannot import the T3 server's state"),
    }
    // Bound before the engine opens: every `/mcp` credential carries this address. Clients
    // wait in the backlog until the router serves, below.
    let listener = match tokio::net::TcpListener::bind(listen).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("conn-server: cannot listen on {listen}: {error}");
            std::process::exit(1);
        }
    };
    let addr = or_exit(listener.local_addr(), "cannot read the listening address");
    let mut config = EngineConfig::new(state_dir.join("engine.sqlite"));
    config.projects = projects;
    config.scratch = scratch_dir;
    config.provider_set = Some(providers.clone());
    config.idle_session = session_idle;
    config.host = Some(host.clone());
    config.turn_observer = Some(host.clone());
    // A native host tells the Orbit Gateway of each new thread (`thread_push.rs`); a container
    // server and an inert copy do not.
    config.thread_push = !inert && provision.is_none();
    config.checkpoints = !inert;
    config.recover_runs = !inert;
    config.restart_policy = crate::settings::restart_policy(&environment.settings.raw());
    // Attention events for iOS push: off unless asked for, and only where a sender exists
    // (`attention.rs`). A container server sends through its managed Gateway client.
    let attention = !inert && crate::attention::enabled_by_env();
    let native_attention = if attention && provision.is_none() {
        let sender = crate::attention::native_sender();
        if sender.is_none() {
            eprintln!(
                "conn-server: {} is set, but a native server has no attention sender yet; \
                 attention events stay off",
                crate::attention::ENABLE_VAR
            );
        }
        sender
    } else {
        None
    };
    config.attention = attention && (provision.is_some() || native_attention.is_some());
    // The host's services (scheduled tasks, devices, `/mcp`) start below; a replayed effect
    // must find them, so the worker starts after them.
    config.hold_effects = true;
    let text_generators = Arc::new(crate::text_generation::TextGenerators::for_environment(
        environment.clone(),
    ));
    config.title_generator = Some(Arc::new(
        crate::text_generation::title::Titles::new(text_generators.clone())
            .with_providers(providers.clone(), Some(state_dir.join("attachments"))),
    ));
    // Opening reads, migrates and recovers the store: on the blocking pool, not this thread.
    let sqlite_engine = Arc::new(or_exit(
        SqliteEngine::start(config).await,
        "cannot open the engine",
    ));
    let engine: Arc<dyn Engine> = sqlite_engine.clone();
    let features = or_exit(
        feature_services(
            &state_dir,
            &laravel_app,
            &environment,
            &engine,
            inert,
            mcp_tool_results,
        )
        .await,
        "cannot start feature services",
    );
    let mut deps = Deps {
        features,
        engine: Some(engine.clone()),
        providers,
        instances,
        environment: Some(environment.clone()),
        files,
        vcs,
        terminals: Some(terminals.clone()),
        workspace_locks: sqlite_engine.workspace_locks(),
        text_generators: Some(text_generators),
        oauth: Some(Arc::new(crate::oauth::McpOAuth::new(
            &state_dir.join("secrets"),
        ))),
        // An inert copy holds the original's peer links: it must not use them.
        peers: (!inert).then(|| crate::peers::PeerLinks::new(environment.clone(), engine.clone())),
        provider_status: crate::methods::provider::ProviderStatus::with_notifier(status_notifier),
        laravel_app: Some(laravel_app.clone()),
        ..Deps::default()
    };
    deps.mcp = crate::routes::mcp::service(&deps, addr);
    // An inert rehearsal copy compacts and removes nothing: its threads belong to the original.
    let idle_compaction = (!inert).then(|| {
        crate::idle_compaction::IdleCompaction::new(sqlite_engine.clone(), environment.clone())
    });
    let worktree_cleanup = (!inert).then(|| {
        crate::worktree_cleanup::WorktreeCleanup::new(
            sqlite_engine.clone(),
            environment.clone(),
            terminals.clone(),
            crate::methods::pull_requests::merge_lookup(&deps),
        )
    });
    start_effects(
        &host,
        &sqlite_engine,
        EngineHooks {
            mcp: deps.mcp.clone(),
            features: deps.features.clone(),
            idle_compaction,
            worktree_cleanup: worktree_cleanup.clone(),
        },
    );
    // After the MCP service, which settled threads' cleanup uses: the first sweep may settle.
    // An inert rehearsal copy settles nothing.
    let settlement = (!inert).then(|| {
        crate::settlement::start(
            sqlite_engine.clone(),
            environment.clone(),
            host.settlement_wake.clone(),
        )
    });
    let state = AppState {
        table: Arc::new(method_table(&deps)),
        auth: auth.clone(),
        descriptor: environment.subscribe_descriptor(),
        engine: Some(engine.clone()),
        deps,
    };
    laravel_app.attach_state(state.clone());

    // Orbit's task turns read `model-manifest.json` once the server says it is ready.
    if !crate::model_manifest::write(&state_dir).await {
        eprintln!(
            "conn-server: could not write {}",
            crate::model_manifest::FILE_NAME
        );
    }
    crate::routes::preview_tunnel::serving_on(addr.port());
    let runtime = RuntimeState::new(&addr.ip().to_string(), addr.port(), conn_support::uuid_v4());
    // The write and its fsync run on a blocking thread, as all file work here does.
    let published = {
        let (runtime, state_dir) = (runtime.clone(), state_dir.clone());
        tokio::task::spawn_blocking(move || runtime.publish(&state_dir)).await
    };
    match published {
        Ok(Ok(())) => {}
        Ok(Err(error)) => eprintln!("conn-server: could not write server-runtime.json: {error}"),
        Err(error) => eprintln!("conn-server: could not write server-runtime.json: {error}"),
    }
    println!("conn-server listening on http://{addr}");
    println!(
        "environment: {} ({})",
        environment.environment_id(),
        state_dir.display()
    );
    println!("methods: {}", state.table.coverage());
    println!("providers: {provider_names}");
    // Probes spawn provider CLIs; T3 starts them once the server is ready, too.
    // An inert copy starts none of these: each can start a turn or act on another host.
    if !inert {
        crate::methods::provider::start_status_refresh(&state.deps);
        // Tasks in linked environments: their followers, again after a restart.
        if let Some(mcp) = &state.deps.mcp {
            mcp.start_remote_tasks();
        }
        // Pull request watches: a sweep every two minutes, as T3's `PullRequestWatchReactor`.
        crate::methods::pull_requests::start_watches(&state.deps);
        // Peer links made with dated sessions: upgraded to until-revoked at start and daily.
        if let Some(peers) = &state.deps.peers {
            peers.start_upkeep();
        }
    }
    // Worktree cleanup: at start, hourly, and on rule changes and deletions, as T3's
    // `StorageCleanup`.
    let worktree_cleanup = worktree_cleanup.map(|cleanup| cleanup.start());
    // `spawn` starts nothing when the engine has attention events off.
    let managed_server = match provision {
        Some(provision) => {
            Some(start_managed(provision, &environment, &state, sqlite_engine.clone()).await)
        }
        None => {
            crate::thread_push::spawn(
                sqlite_engine.clone(),
                Arc::new(crate::thread_push::HttpSender::new(state_dir.clone())),
                crate::thread_push::registered_by(environment.auth.clone()),
                environment.environment_id().to_owned(),
            );
            if let Some(sender) = native_attention {
                crate::attention::spawn(
                    sqlite_engine.clone(),
                    sender,
                    environment.environment_id().to_owned(),
                );
            }
            None
        }
    };
    if !is_desktop && managed_server.is_none() {
        // One code, valid 24 hours, spent by the first device that pairs. A managed target
        // shows none: its native ingress is the restricted fixture path.
        let auth_for_pairing = auth.clone();
        match tokio::task::spawn_blocking(move || {
            auth_for_pairing.issue_pairing_code(None, auth::STARTUP_PAIRING_CODE_TTL_MS)
        })
        .await
        {
            Ok(Ok(pairing)) => {
                println!("pairingUrl: {}/pair#token={}", runtime.origin, pairing.code)
            }
            Ok(Err(error)) => eprintln!("conn-server: could not issue a pairing code: {error}"),
            Err(error) => eprintln!("conn-server: could not issue a pairing code: {error}"),
        }
    }

    let mcp = state.deps.mcp.clone();
    let app = router(state).into_make_service_with_connect_info::<SocketAddr>();
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let listener = axum::serve::ListenerExt::tap_io(listener, |stream| {
        crate::session::keep_alive(stream);
    });
    let server = axum::serve(listener, app).with_graceful_shutdown(async move {
        let _ = stop_rx.wait_for(|stop| *stop).await;
    });
    let mut server = std::pin::pin!(server.into_future());
    tokio::select! {
        result = &mut server => {
            if let Err(error) = result {
                eprintln!("conn-server: {error}");
            }
        }
        signal = async {
            tokio::select! {signal=shutdown_signal(is_desktop)=>signal, ()=restart.wait()=>"restart requested"}
        } => {
            eprintln!("conn-server: {signal}, stopping");
            // Mark shutdown before draining: provider exits must leave runs for restart recovery.
            engine.begin_shutdown();
            if let Some(mcp) = &mcp {
                mcp.begin_stopping_remote_tasks();
            }
            let _ = stop_tx.send(true);
            // Open WebSockets keep the graceful stop waiting; give them a moment, no more.
            let _ = tokio::time::timeout(Duration::from_secs(2), &mut server).await;
        }
    }
    stop_in_order(StopParts {
        managed_server,
        settlement,
        worktree_cleanup,
        host: &host,
        terminals: &terminals,
        mcp: mcp.as_deref(),
        engine: engine.as_ref(),
        laravel_app: &laravel_app,
    })
    .await;
    let _ = tokio::task::spawn_blocking(move || runtime.clear(&state_dir)).await;
    if restart.requested() {
        // A failure exit also restarts units with Restart=on-failure.
        std::process::exit(1);
    }
}

struct StopParts<'a> {
    managed_server: Option<tokio::task::JoinHandle<()>>,
    settlement: Option<tokio::task::JoinHandle<()>>,
    worktree_cleanup: Option<crate::worktree_cleanup::Running>,
    host: &'a Host,
    terminals: &'a conn_terminal::TerminalManager,
    mcp: Option<&'a conn_mcp::McpService>,
    engine: &'a dyn Engine,
    laravel_app: &'a crate::laravel_app::AppHandle,
}

/// Stops a running server's parts, one after the other. The order is the point: each step
/// says why it sits where it does, and a new part's stop gets its own line at the place its
/// needs give it. On a signal the caller has already marked the shutdown on the engine and
/// told the listener to stop.
async fn stop_in_order(parts: StopParts<'_>) {
    let StopParts {
        managed_server,
        settlement,
        worktree_cleanup,
        host,
        terminals,
        mcp,
        engine,
        laravel_app,
    } = parts;
    if let Some(managed) = managed_server {
        managed.abort();
    }
    // Settlement and compaction stop before the engine does, so neither dispatches into it.
    if let Some(settlement) = settlement {
        settlement.abort();
        let _ = settlement.await;
    }
    let hooks = host.hooks();
    if let Some(idle) = hooks.and_then(|h| h.idle_compaction.as_ref()) {
        idle.shutdown().await;
    }
    // No removal starts once the server stops; one under way ends before terminals and
    // sessions drain.
    if let Some(cleanup) = worktree_cleanup {
        cleanup.stop().await;
    }
    // Shells and provider processes end with their whole process groups, so nothing they
    // started outlives the server.
    terminals.shutdown().await;
    // Remote task followers stop before the engine closes, so none settles a task or wakes a
    // parent during shutdown. Unbounded: a follower stops at its next await, and a write the
    // engine already took must commit before the engine closes.
    if let Some(mcp) = mcp {
        mcp.stop_remote_tasks().await;
    }
    let features = hooks.map(|h| &h.features);
    // Cancel scheduler timer/outcome waits and drain completion writes already under way
    // before closing the engine and app.sqlite pool.
    if let Some(scheduled) = features.and_then(|f| f.scheduled_tasks.as_ref()) {
        scheduled.stop().await;
    }
    engine.shutdown().await;
    // The feature services with something to stop, after the engine's sessions that used them.
    if let Some(preview) = features.and_then(|f| f.preview.as_ref()) {
        preview.shutdown().await;
    }
    // Device hubs and agent daemons stop, here and on SSH hosts, as T3's finalizers do;
    // bounded, so an unreachable host cannot hold the stop.
    if let Some(devices) = features.and_then(|f| f.devices.as_ref()) {
        let _ = tokio::time::timeout(Duration::from_secs(10), devices.stop_all()).await;
    }
    // Close the embedded Laravel app's `app.sqlite` pool last, after the listener, engine,
    // and feature tasks that may read or write Laravel models have drained.
    laravel_app.shutdown().await;
}

/// Builds the feature services, in the order they need each other: the secret requests
/// before the scheduled tasks, which ask through them. Called once, after the engine opens:
/// the secret requests, the scheduled tasks and the annotations are built on it. `Deps`, the
/// engine host and `/mcp` hold the one result. An inert copy's scheduled tasks start no timer.
async fn feature_services(
    state_dir: &Path,
    laravel_app: &crate::laravel_app::AppHandle,
    environment: &Arc<Environment>,
    engine: &Arc<dyn Engine>,
    inert: bool,
    tool_results: conn_provider::McpToolResults,
) -> Result<crate::feature_ports::ServerFeatures, String> {
    let secrets = crate::services::secrets::SecretRequests::new(
        laravel_app.clone(),
        state_dir,
        engine.clone(),
        Arc::new(crate::services::clock::SystemClock),
    );
    let scheduled_tasks =
        crate::services::scheduled::ScheduledTasks::start(crate::services::scheduled::Config {
            app: laravel_app.clone(),
            state_dir: state_dir.to_owned(),
            clock: Arc::new(crate::services::clock::SystemClock),
            zone: jiff::tz::TimeZone::system(),
            runner: Arc::new(crate::services::scheduled::EngineRunner::new(
                engine.clone(),
            )),
            secret_requests: Some(secrets.clone()),
            start_timer: !inert,
        })
        .await?;
    // Every field by name: a new service fails to compile until it has its line here.
    Ok(crate::feature_ports::ServerFeatures {
        preview: Some(conn_preview::tabs::Preview::new(state_dir.to_owned())),
        panels: Some(crate::services::panels::PanelBroker::default()),
        secrets: Some(secrets),
        test_logins: Some(crate::services::test_logins::TestLogins::new(
            laravel_app.clone(),
            state_dir,
        )),
        scheduled_tasks: Some(scheduled_tasks),
        annotations: Some(crate::services::annotations::Annotations::new(
            laravel_app.clone(),
            state_dir,
            Arc::new(crate::services::clock::SystemClock),
            Arc::new(crate::services::annotations::EngineProjects(engine.clone())),
        )),
        devices: Some(crate::methods::devices::start(environment.clone())),
        tool_results: Some(tool_results),
    })
}

/// Gives the host its services built on the engine, then starts the effects the engine held,
/// the ones its recovery replays too: no effect finds a service missing. A resumed session
/// keeps the `/mcp` credential it opens with, so `hooks.mcp` must already answer on the address
/// this server listens on.
pub(crate) fn start_effects(host: &Host, engine: &SqliteEngine, hooks: EngineHooks) {
    if host.attach(hooks).is_err() {
        eprintln!("conn-server: the engine host's services were already attached");
    }
    engine.start_effects();
}

/// Binds the managed ingress and starts its authority, probe, lease, ACK and notice tasks.
/// Exits when the provisioning names another environment than this state directory's.
async fn start_managed(
    provision: crate::managed::Provision,
    environment: &Environment,
    state: &crate::AppState,
    engine: Arc<SqliteEngine>,
) -> tokio::task::JoinHandle<()> {
    use crate::managed::{self, gateway::Gateway};
    if provision.environment_id != environment.environment_id() {
        eprintln!("conn-server: managed provisioning names another environment");
        std::process::exit(1);
    }
    let gateway: Arc<dyn Gateway> = Arc::new(or_exit(
        managed::gateway::HttpsGateway::new(&provision),
        "managed gateway",
    ));
    let tls = or_exit(managed::gateway::lab_tls(&provision.ca_pem), "managed CA");
    let shared = managed::Shared::new(provision.environment_id.clone(), provision.generation);
    shared.spawn(gateway.clone());
    crate::attention::spawn(
        engine,
        Arc::new(crate::attention::ManagedSender::new(gateway.clone())),
        provision.environment_id.clone(),
    );
    tokio::spawn(managed::notices::run(
        shared.clone(),
        gateway.clone(),
        tls,
        provision.generation,
        provision.credential.clone(),
    ));
    let listener = match tokio::net::TcpListener::bind(provision.listen).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!(
                "conn-server: cannot listen on {} (managed): {error}",
                provision.listen
            );
            std::process::exit(1);
        }
    };
    if let Ok(addr) = listener.local_addr() {
        crate::routes::preview_tunnel::serving_on(addr.port());
        println!("managed ingress on http://{addr}");
    }
    let ingress = managed::ingress::Managed::new(shared, gateway, provision.preview_tabs);
    let app = managed::ingress::router(state.clone(), ingress);
    tokio::spawn(async move {
        if let Err(error) = managed::conn::serve(listener, app).await {
            eprintln!("conn-server: managed ingress: {error}");
        }
    })
}

/// A start-up step that failed: print why and exit with status 1 instead of a panic.
pub fn or_exit<T, E: std::fmt::Display>(result: Result<T, E>, what: &str) -> T {
    match result {
        Ok(value) => value,
        Err(error) => {
            eprintln!("conn-server: {what}: {error}");
            std::process::exit(1);
        }
    }
}

/// Resolves on SIGTERM (systemd, Conn desktop) or SIGINT (a terminal), or, for a desktop
/// backend, when the desktop that started it is gone (`launcherWatch.ts`).
async fn shutdown_signal(watch_parent: bool) -> &'static str {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = or_exit(signal(SignalKind::terminate()), "cannot handle SIGTERM");
        let mut int = or_exit(signal(SignalKind::interrupt()), "cannot handle SIGINT");
        let parent = std::os::unix::process::parent_id();
        let parent_gone = async move {
            if !watch_parent {
                return std::future::pending().await;
            }
            let mut tick = crate::http::check_every(Duration::from_secs(2));
            loop {
                tick.tick().await;
                if std::os::unix::process::parent_id() != parent {
                    return;
                }
            }
        };
        tokio::select! {
            _ = term.recv() => "SIGTERM",
            _ = int.recv() => "SIGINT",
            _ = parent_gone => "the desktop that started this server exited",
        }
    }
    #[cfg(not(unix))]
    {
        let _ = watch_parent;
        let _ = tokio::signal::ctrl_c().await;
        "Ctrl-C"
    }
}

#[cfg(test)]
mod stored_grok_settings_tests {
    use super::stored_grok_settings;

    /// Finding 6: Grok starts with the stored settings, not the default (off).
    #[test]
    fn grok_starts_with_the_stored_settings() {
        let dir = std::env::temp_dir().join(format!(
            "conn-serve-grok-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        assert!(!stored_grok_settings(&dir).enabled, "no file: off");
        std::fs::write(
            dir.join("settings.json"),
            r#"{"providerInstances":{"grok":{"driver":"grok","enabled":true,
                "config":{"binaryPath":"/opt/grok"}}}}"#,
        )
        .expect("settings");
        let settings = stored_grok_settings(&dir);
        // T3's legacy map turns Grok on too, before the settings store migrates the file.
        std::fs::write(
            dir.join("settings.json"),
            r#"{"providers":{"grok":{"enabled":true,"binaryPath":"/opt/legacy-grok"}}}"#,
        )
        .expect("settings");
        let legacy = stored_grok_settings(&dir);
        std::fs::write(dir.join("settings.json"), "{not json").expect("settings");
        let broken = stored_grok_settings(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(settings.enabled);
        assert_eq!(settings.binary_path, "/opt/grok");
        assert!(legacy.enabled, "a legacy enable: on");
        assert_eq!(legacy.binary_path, "/opt/legacy-grok");
        assert!(!broken.enabled, "a broken file: off");
    }
}
