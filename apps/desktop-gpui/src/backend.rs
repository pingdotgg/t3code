//! Starts the local T3 server the way the Electron desktop does, then gets a
//! bearer token for it. Mirrors `apps/desktop/src/backend/DesktopBackendManager.ts`.

use std::fmt::Write as _;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context as _, Result, anyhow, bail};
use hmac::{Hmac, Mac as _};
use serde::Deserialize;
use serde_json::json;
use tokio::io::AsyncWriteExt as _;
use tokio::process::{Child, Command};
use tokio::sync::watch;

const FIRST_PORT: u16 = 3773;
const READY_TIMEOUT: Duration = Duration::from_secs(180);
/// How long a stopping server gets to exit after SIGTERM before it is killed.
pub const STOP_TIMEOUT: Duration = Duration::from_secs(2);
/// `SERVER_EXIT_CODE_STATE_DIR_OWNED` in `packages/contracts/src/desktopBootstrap.ts`.
const EXIT_STATE_DIR_OWNED: i32 = 78;
/// `DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS` in `packages/shared/src/desktopBootstrapToken.ts`.
const BOOTSTRAP_TOKEN_WINDOW_MS: u128 = 12 * 60 * 60 * 1000;
/// `DESKTOP_BACKEND_ENV_NAMES` in `apps/desktop/src/backend/DesktopBackendConfiguration.ts`,
/// plus `T3CODE_HOME`, which the bootstrap's `t3Home` already carries.
const UNSET_SERVER_ENV: [&str; 10] = [
    "T3CODE_PORT",
    "T3CODE_MODE",
    "T3CODE_NO_BROWSER",
    "T3CODE_HOST",
    "T3CODE_DESKTOP_WS_URL",
    "T3CODE_DESKTOP_LAN_HOST",
    "T3CODE_DESKTOP_HTTPS_ENDPOINTS",
    "T3CODE_TAILSCALE_SERVE",
    "T3CODE_TAILSCALE_SERVE_PORT",
    "T3CODE_HOME",
];

/// Where to reach a server, and how to authenticate.
#[derive(Clone)]
pub struct Endpoint {
    /// `http://host:port`, no trailing slash.
    pub http_base: String,
    pub bearer_token: String,
    /// The local server's `desktopBootstrapSecret`. `None` for `T3_SERVER_TOKEN`, which cannot be renewed.
    bootstrap_secret: Option<String>,
}

impl Endpoint {
    /// A saved environment's address and bearer session, which cannot be renewed.
    pub fn bearer(http_base: &str, bearer_token: String) -> Self {
        Self { http_base: http_base.trim_end_matches('/').to_owned(), bearer_token, bootstrap_secret: None }
    }

    pub fn ws_url(&self) -> String {
        let rest = self.http_base.strip_prefix("http").unwrap_or(&self.http_base);
        format!("ws{rest}/ws")
    }

    pub fn renewable(&self) -> bool {
        self.bootstrap_secret.is_some()
    }

    /// Exchanges the current window's bootstrap token for a new session, like
    /// `DesktopLocalEnvironmentAuth`. Each exchange revokes the previous desktop session,
    /// so call it only after the server rejected ours.
    pub async fn renew(mut self) -> Result<Self> {
        let secret = self.bootstrap_secret.as_deref().context("this server token cannot be renewed")?;
        self.bearer_token = exchange_token(&self.http_base, &bootstrap_token(secret, now_ms())).await?;
        Ok(self)
    }
}

/// A start failure that starting again cannot fix, such as another server owning the T3 home.
#[derive(Debug)]
pub struct Unrecoverable(pub String);

impl std::fmt::Display for Unrecoverable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Unrecoverable {}

/// A server this process started. Dropping it kills the server; [`LocalServer::stop`] lets it
/// exit first.
pub struct LocalServer {
    child: Child,
    #[cfg(windows)]
    _job: Option<win32job::Job>,
    _running: Running,
}

/// The servers this process runs, and whether the app is quitting, which stops them all.
struct Servers {
    quitting: watch::Sender<bool>,
    running: watch::Sender<usize>,
}

static SERVERS: LazyLock<Servers> =
    LazyLock::new(|| Servers { quitting: watch::Sender::new(false), running: watch::Sender::new(0) });

/// Counts a [`LocalServer`] in [`Servers::running`] while it lives.
struct Running;

impl Running {
    fn new() -> Self {
        SERVERS.running.send_modify(|count| *count += 1);
        Self
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        SERVERS.running.send_modify(|count| *count -= 1);
    }
}

/// Whether the app is quitting (see [`stop_local_servers`]).
pub fn quitting_now() -> bool {
    *SERVERS.quitting.borrow()
}

/// Resolves once the app quits (see [`stop_local_servers`]).
async fn quitting() {
    let _ = SERVERS.quitting.subscribe().wait_for(|quitting| *quitting).await;
}

/// Stops every server this process started and resolves once all have exited, as Electron's
/// backend manager does before the app quits. Works on any executor.
pub fn stop_local_servers() -> impl Future<Output = ()> + 'static {
    SERVERS.quitting.send_replace(true);
    let mut running = SERVERS.running.subscribe();
    async move {
        let _ = running.wait_for(|count| *count == 0).await;
    }
}

impl LocalServer {
    fn new(child: Child) -> Self {
        Self {
            #[cfg(windows)]
            _job: contain(&child),
            child,
            _running: Running::new(),
        }
    }

    /// SIGTERM, then a kill if the server is still running after [`STOP_TIMEOUT`]. Windows has
    /// no SIGTERM, so it kills right away there, as Node's `ChildProcess.kill` does.
    async fn stop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.child.id().and_then(|id| i32::try_from(id).ok()) {
            let _ = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), nix::sys::signal::Signal::SIGTERM);
            if tokio::time::timeout(STOP_TIMEOUT, self.child.wait()).await.is_ok() {
                return;
            }
            log::warn!("the local server did not stop within {STOP_TIMEOUT:?}; killing it");
        }
        let _ = self.child.kill().await;
    }

    /// Runs until the server exits, with why, or until the app quits and it has stopped.
    pub async fn run(self) -> Option<String> {
        // Owns the whole server: dropping the Windows job early would kill it.
        let mut server = self;
        tokio::select! {
            status = server.child.wait() => {
                return Some(match status {
                    Ok(status) => format!("The local server stopped ({status})."),
                    Err(error) => format!("Lost track of the local server: {error}"),
                });
            }
            () = quitting() => {}
        }
        server.stop().await;
        None
    }
}

pub struct LaunchConfig {
    pub node: PathBuf,
    /// The entry script for a script server (Node). `None` when `node` is a self-contained
    /// server binary, like the Rust `t3code` server.
    pub server_entry: Option<PathBuf>,
    pub home: PathBuf,
    /// The server's cwd, which is also the default provider cwd.
    pub cwd: PathBuf,
}

impl LaunchConfig {
    /// `T3_SERVER_BIN` selects a native server binary; otherwise a server binary installed next
    /// to this executable is used; otherwise `T3_NODE_BIN`, `T3_SERVER_ENTRY` and `T3CODE_HOME`
    /// override the Node defaults.
    pub fn from_env() -> Result<Self> {
        let home = crate::settings::t3_home().context("no home directory; set T3CODE_HOME")?;
        if let Some(bin) = std::env::var_os("T3_SERVER_BIN") {
            return Ok(Self { node: PathBuf::from(bin), server_entry: None, home, cwd: user_home()? });
        }
        if let Some(bin) = bundled_server_binary() {
            return Ok(Self { node: bin, server_entry: None, home, cwd: user_home()? });
        }
        let node = std::env::var_os("T3_NODE_BIN").map_or_else(|| "node".into(), PathBuf::from);
        // Electron runs the server in the user's home when packaged and in the repo root
        // from source. The in-repo server entry is our source run.
        let (server_entry, cwd) = match std::env::var_os("T3_SERVER_ENTRY") {
            Some(path) => (PathBuf::from(path), user_home()?),
            None => (default_server_entry()?, repo_root()),
        };
        Ok(Self { node, server_entry: Some(server_entry), home, cwd })
    }
}

/// A self-contained server installed beside this executable (`t3code-server`, or `t3code`).
fn bundled_server_binary() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let names: &[&str] =
        if cfg!(windows) { &["t3code-server.exe", "t3code.exe"] } else { &["t3code-server", "t3code"] };
    names.iter().map(|name| dir.join(name)).find(|path| path.is_file())
}

fn repo_root() -> PathBuf {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    crate_dir.ancestors().nth(2).unwrap_or(crate_dir).to_path_buf()
}

/// The server sources next to this crate: built bundle first, then the TS entry.
fn default_server_entry() -> Result<PathBuf> {
    let server = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../server");
    [server.join("dist/bin.mjs"), server.join("src/bin.ts")]
        .into_iter()
        .find(|path| path.exists())
        .ok_or_else(|| anyhow!("no server entry under {}; set T3_SERVER_ENTRY", server.display()))
}

fn user_home() -> Result<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("no home directory; set T3CODE_HOME"))
}

/// Uses `T3_SERVER_URL` + `T3_SERVER_TOKEN` when set, otherwise starts a local server.
pub async fn resolve_endpoint() -> Result<(Endpoint, Option<LocalServer>)> {
    if let (Ok(url), Ok(token)) = (std::env::var("T3_SERVER_URL"), std::env::var("T3_SERVER_TOKEN")) {
        let endpoint =
            Endpoint { http_base: url.trim_end_matches('/').to_owned(), bearer_token: token, bootstrap_secret: None };
        wait_ready(&endpoint.http_base, None).await?;
        return Ok((endpoint, None));
    }
    let (endpoint, server) = launch(LaunchConfig::from_env()?).await?;
    Ok((endpoint, Some(server)))
}

pub async fn launch(config: LaunchConfig) -> Result<(Endpoint, LocalServer)> {
    std::fs::create_dir_all(&config.home).with_context(|| format!("create {}", config.home.display()))?;
    let port = pick_port()?;
    // Kept in memory for the app's lifetime, like Electron's, to mint later tokens.
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|error| anyhow!("random bootstrap secret: {error}"))?;
    let secret = hex(&secret);

    // From Finder or a desktop launcher the app has a bare PATH; the server gets the login shell's.
    let shell = crate::desktop::shell_env::probe().await;
    // Bootstrap goes over stdin (fd 0): Rust cannot hand fd 3 to a child on Windows.
    let mut command = Command::new(&config.node);
    command.envs(shell.vars.iter().map(|(name, value)| (name, value)));
    if let Some(entry) = &config.server_entry {
        command.arg(entry);
    }
    command
        .args(["--bootstrap-fd", "0"])
        .current_dir(&config.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    for key in UNSET_SERVER_ENV {
        command.env_remove(key);
    }
    // Like Electron, the server learns where the `t3` launcher is so agents can run it.
    match crate::desktop::cli::Target::from_config(&config).map(|target| crate::desktop::cli::write_launcher(&target)) {
        Some(Ok(launcher)) => {
            command.env("T3CODE_CLI_PATH", launcher);
        }
        Some(Err(error)) => log::warn!("could not install t3 launcher: {error:#}"),
        None => log::warn!("no t3 launcher: could not find {} or the server entry", config.node.display()),
    }
    let started = match &config.server_entry {
        Some(entry) => format!("{} {}", config.node.display(), entry.display()),
        None => config.node.display().to_string(),
    };
    let mut server = LocalServer::new(command.spawn().with_context(|| format!("start {started}"))?);

    // Network access and Tailscale Serve, as `DesktopServerExposure` starts the server; the
    // client still talks to it over loopback.
    let desktop = crate::desktop::settings::DesktopSettings::load();
    let (exposure, tailscale_serve_enabled, tailscale_serve_port) =
        crate::desktop::exposure::for_launch(&desktop, port);
    let bootstrap = json!({
        "mode": "desktop",
        "noBrowser": true,
        "port": port,
        "t3Home": config.home,
        "host": exposure.bind_host,
        "desktopBootstrapToken": bootstrap_token(&secret, now_ms()),
        "desktopBootstrapSecret": secret,
        "tailscaleServeEnabled": tailscale_serve_enabled,
        "tailscaleServePort": tailscale_serve_port,
        "shellEnvironmentPrepared": shell.prepared,
    });
    let mut stdin = server.child.stdin.take().context("server stdin")?;
    stdin.write_all(format!("{bootstrap}\n").as_bytes()).await?;
    stdin.flush().await?;
    drop(stdin);

    let http_base = format!("http://127.0.0.1:{port}");
    tokio::select! {
        ready = wait_ready(&http_base, Some(READY_TIMEOUT)) => ready?,
        status = server.child.wait() => {
            let code = status.ok().and_then(|s| s.code());
            if code == Some(EXIT_STATE_DIR_OWNED) {
                let owned = format!("Another T3 server already owns {}.", config.home.display());
                return Err(Unrecoverable(owned).into());
            }
            bail!("server exited before it was ready (code {code:?})");
        }
        () = quitting() => {
            server.stop().await;
            bail!("the app quit before the server was ready");
        }
    }
    let endpoint = Endpoint { http_base, bearer_token: String::new(), bootstrap_secret: Some(secret) };
    Ok((endpoint.renew().await?, server))
}

/// First port from 3773 that is free on loopback and the wildcard address,
/// matching `apps/desktop/src/app/DesktopApp.ts`.
fn pick_port() -> Result<u16> {
    (FIRST_PORT..FIRST_PORT + 200)
        .find(|port| {
            TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, *port)).is_ok()
                && TcpListener::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, *port)).is_ok()
        })
        .ok_or_else(|| anyhow!("no free port from {FIRST_PORT}"))
}

#[derive(Deserialize)]
struct EnvironmentDescriptor {
    #[serde(rename = "orchestrationProtocolVersion")]
    orchestration_protocol_version: Option<u32>,
}

/// The one client for T3 servers' HTTP routes (descriptor, token exchange, pairing); callers
/// set each request's timeout. Use it on the tokio runtime.
pub(crate) fn http_client() -> &'static reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(reqwest::Client::new);
    &CLIENT
}

async fn wait_ready(http_base: &str, timeout: Option<Duration>) -> Result<()> {
    let url = format!("{http_base}/.well-known/t3/environment");
    let deadline = tokio::time::Instant::now() + timeout.unwrap_or(Duration::from_secs(15));
    loop {
        if let Ok(response) = http_client().get(&url).timeout(Duration::from_secs(1)).send().await
            && response.status().is_success()
        {
            let descriptor: EnvironmentDescriptor = response.json().await.context("environment descriptor")?;
            let version = descriptor.orchestration_protocol_version.unwrap_or(1);
            if version != 2 {
                bail!("server speaks orchestration protocol {version}; this client needs 2");
            }
            return Ok(());
        }
        if tokio::time::Instant::now() > deadline {
            bail!("server at {http_base} did not become ready");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[derive(Deserialize)]
struct AccessToken {
    access_token: String,
}

/// `currentDesktopBootstrapToken` in `packages/shared/src/desktopBootstrapToken.ts`.
fn bootstrap_token(secret: &str, now_ms: u128) -> String {
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC takes any key length");
    mac.update(format!("t3-desktop-bootstrap:{}", now_ms / BOOTSTRAP_TOKEN_WINDOW_MS).as_bytes());
    hex(&mac.finalize().into_bytes())
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

/// A desktop-bootstrap exchange revokes the previous desktop session; see [`Endpoint::renew`].
async fn exchange_token(http_base: &str, bootstrap_token: &str) -> Result<String> {
    let os = if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    let form = [
        ("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"),
        ("subject_token", bootstrap_token),
        ("subject_token_type", "urn:t3:params:oauth:token-type:environment-bootstrap"),
        ("requested_token_type", "urn:ietf:params:oauth:token-type:access_token"),
        ("client_label", "T3 Code Desktop (GPUI)"),
        ("client_device_type", "desktop"),
        ("client_os", os),
    ];
    let response = http_client()
        .post(format!("{http_base}/oauth/token"))
        .form(&form)
        .send()
        .await
        .context("token exchange request")?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        bail!("token exchange failed ({status}): {body}");
    }
    Ok(response.json::<AccessToken>().await.context("token exchange response")?.access_token)
}

/// The server does not watch its parent on Windows; a kill-on-close job ends it with us.
#[cfg(windows)]
pub(crate) fn contain(child: &Child) -> Option<win32job::Job> {
    let handle = child.raw_handle()?;
    let mut limits = win32job::ExtendedLimitInfo::new();
    limits.limit_kill_on_job_close();
    let job = win32job::Job::create_with_limit_info(&limits).ok()?;
    job.assign_process(handle as isize).ok()?;
    Some(job)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_tokens_match_the_desktop_derivation() {
        // Vectors from `currentDesktopBootstrapToken` in packages/shared.
        let secret = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
        assert_eq!(bootstrap_token(secret, 0), "02cec917dd14501e25f311143f0e9bdcb635cb4788eb26ea82cd06c86506b00d");
        assert_eq!(
            bootstrap_token(secret, 1_700_000_000_000),
            "4eeff29552aba28ac67d872d536b45c1f020041f0cfafce12d76de5993566dea"
        );
        let window_start = 1_793_836_800_000;
        let expected = "37c4b749c141c4d1bec2fe51ec7a8199cde18b4b62dbaaa7e4abb9ea35fe608a";
        assert_eq!(bootstrap_token(secret, window_start), expected);
        assert_eq!(bootstrap_token(secret, window_start + BOOTSTRAP_TOKEN_WINDOW_MS - 1), expected);
        assert_ne!(bootstrap_token(secret, window_start + BOOTSTRAP_TOKEN_WINDOW_MS), expected);
    }
}
