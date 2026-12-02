//! Outbound HTTP client service backed by `laravel::http::client::Client`.
//!
//! All outbound clients disable redirect following (`Policy::none()`) so credentials and
//! pairing codes never leak across redirects, stream response bodies up to a caller-supplied
//! byte cap, honor `CONN_NETWORK_LOG` for canary/sealed test runs, and optionally enforce
//! link-local SSRF protection on both literal IPs and DNS-resolved addresses.

use std::{
    ffi::{OsStr, OsString},
    future::Future,
    io,
    net::IpAddr,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use conn_source_control::Secret;
use futures_util::StreamExt as _;
pub use laravel::http::Method;
use laravel::http::client::{self, Client, reqwest};

/// Default response body cap (8 MiB), matching `conn_source_control::http`.
pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// Default request timeout (30 seconds).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// The canary/sealed-run environment variable (`tools/canary.mjs`, `tools/cargo-runner.mjs`):
/// when set, any network request outside loopback is refused and its `host:port` is logged.
const NETWORK_LOG: &str = "CONN_NETWORK_LOG";

/// A header value: plain text, or a credential that only the wire sees.
#[derive(Clone, Debug)]
pub enum HeaderText {
    Plain(String),
    /// Sent as `<prefix><secret>`, e.g. `Bearer ` and a token.
    Secret {
        prefix: &'static str,
        secret: Secret,
    },
}

/// Whether a request may dial a link-local address (`169.254.0.0/16`, `fe80::/10`), where a
/// cloud host serves metadata and credentials.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LinkLocal {
    #[default]
    Allow,
    /// Refused in both a pre-flight IP-literal check and a DNS-pinned resolver.
    Refuse,
}

/// One outbound HTTP request.
#[derive(Clone)]
pub struct HttpRequest {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(&'static str, HeaderText)>,
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
    pub max_response_bytes: usize,
    pub link_local: LinkLocal,
    /// When true, bypasses `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` via `reqwest::ClientBuilder::no_proxy`.
    pub no_proxy: bool,
}

impl std::fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpRequest")
            .field("method", &self.method)
            .field("url", &redacted_url(&self.url))
            .field("headers_count", &self.headers.len())
            .field("body_len", &self.body.as_ref().map(Vec::len))
            .field("timeout", &self.timeout)
            .field("max_response_bytes", &self.max_response_bytes)
            .field("link_local", &self.link_local)
            .field("no_proxy", &self.no_proxy)
            .finish()
    }
}

/// Formats `raw_url` as `scheme://host[:port]/path`, stripping userinfo, query, and fragment so
/// credentials or tokens embedded in URLs never leak into debug output.
fn redacted_url(raw_url: &str) -> String {
    let Ok(parsed) = url::Url::parse(raw_url) else {
        return "<invalid-url>".to_owned();
    };
    let scheme = parsed.scheme();
    let host = parsed.host_str().unwrap_or("<no-host>");
    match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}{}", parsed.path()),
        None => format!("{scheme}://{host}{}", parsed.path()),
    }
}

impl HttpRequest {
    pub fn new(method: Method, url: impl Into<String>) -> Self {
        Self {
            method,
            url: url.into(),
            headers: Vec::new(),
            body: None,
            timeout: DEFAULT_TIMEOUT,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            link_local: LinkLocal::Allow,
            no_proxy: false,
        }
    }

    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, HeaderText::Plain(value.into())));
        self
    }

    pub fn secret_header(
        mut self,
        name: &'static str,
        prefix: &'static str,
        secret: Secret,
    ) -> Self {
        self.headers
            .push((name, HeaderText::Secret { prefix, secret }));
        self
    }

    pub fn body(mut self, body: Vec<u8>) -> Self {
        self.body = Some(body);
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn max_response_bytes(mut self, max_response_bytes: usize) -> Self {
        self.max_response_bytes = max_response_bytes;
        self
    }

    pub fn link_local(mut self, link_local: LinkLocal) -> Self {
        self.link_local = link_local;
        self
    }

    pub fn no_proxy(mut self) -> Self {
        self.no_proxy = true;
        self
    }
}

/// One outbound HTTP response, bounded to the caller's byte cap.
#[derive(Clone, Default)]
pub struct HttpResponse {
    pub status: u16,
    /// Lowercase header names, in the order the server sent them.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub truncated: bool,
}

impl std::fmt::Debug for HttpResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpResponse")
            .field("status", &self.status)
            .field("headers_count", &self.headers.len())
            .field("body_len", &self.body.len())
            .field("truncated", &self.truncated)
            .finish()
    }
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// Why an outbound HTTP request failed. Messages name the host, never headers or credentials.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum HttpError {
    #[error("Invalid request URL.")]
    InvalidUrl,
    #[error("Could not connect to {host}: {message}")]
    Connect { host: String, message: String },
    #[error("The request to {host} timed out.")]
    Timeout { host: String },
    #[error("The request to {host} failed: {message}")]
    Transport { host: String, message: String },
}

/// Runs `future` inside the active `laravel::context::Context` if one is present, or falls
/// back to a lightweight in-memory `Application` scope so callers outside `AppHandle::scope`
/// work while tests inside `app.scope(...)` still honor `laravel::http::client::fake()`.
pub async fn with_context<F, Fut, T>(f: F) -> T
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = T>,
{
    if laravel::context::Context::current().is_some() {
        f().await
    } else {
        fallback_app().scope(async || f().await).await
    }
}

fn fallback_app() -> &'static laravel::Application {
    static APP: LazyLock<laravel::Application> = LazyLock::new(|| {
        laravel::Application::configure()
            .replace_env(laravel::config::Env::default())
            .create()
    });
    &APP
}

/// Shared pooled client with `Policy::none()`, no transport retries, and OS CA trust
/// (`rustls-platform-verifier`).
pub fn default_client() -> &'static Client {
    static CLIENT: LazyLock<Client> = LazyLock::new(|| {
        ensure_crypto_provider();
        Client::new()
            .connect_timeout(Duration::ZERO)
            .configure_transport(|transport| {
                transport
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
            })
    });
    &CLIENT
}

/// Shared pooled client with `Policy::none()`, no transport retries, OS CA trust, and proxies
/// disabled (`no_proxy()`) so peer traffic over loopback/Tailscale/WireGuard cannot leak pairing
/// codes or bearer tokens to `HTTP_PROXY`/`ALL_PROXY`.
pub fn no_proxy_client() -> &'static Client {
    static CLIENT: LazyLock<Client> = LazyLock::new(|| {
        ensure_crypto_provider();
        Client::new()
            .connect_timeout(Duration::ZERO)
            .configure_transport(|transport| {
                transport
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
                    .no_proxy()
            })
    });
    &CLIENT
}

/// Shared pooled client that also refuses DNS answers in link-local ranges (`169.254.0.0/16`,
/// `fe80::/10`) and bypasses environment proxies so SSRF protection cannot be bypassed.
pub fn no_link_local_client() -> &'static Client {
    static CLIENT: LazyLock<Client> = LazyLock::new(|| {
        ensure_crypto_provider();
        Client::new()
            .connect_timeout(Duration::ZERO)
            .configure_transport(|transport| {
                transport
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
                    .no_proxy()
                    .dns_resolver(NoLinkLocalResolver)
            })
    });
    &CLIENT
}

/// Builds a `laravel::http::client::Client` that trusts only the certificates in `ca_pem`,
/// follows no redirects, disables transport retries, and bypasses proxies.
pub fn client_with_certs_only(ca_pem: &[u8], timeout: Duration) -> Result<Client, String> {
    ensure_crypto_provider();
    // Validate eagerly with rustls so malformed or empty bundles fail at construction time
    // with the exact same error text as `lab_tls`.
    let _ = crate::managed::gateway::lab_tls(ca_pem)?;
    let certs =
        reqwest::Certificate::from_pem_bundle(ca_pem).map_err(|e| format!("the CA file: {e}"))?;
    if certs.is_empty() {
        return Err("the CA file holds no certificate".into());
    }
    Ok(Client::new()
        .timeout(timeout)
        .connect_timeout(Duration::ZERO)
        .configure_transport(move |transport| {
            transport
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .no_proxy()
                .tls_certs_only(certs.clone())
        }))
}

fn ensure_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

/// Sends `request` using the appropriate pooled client (`default_client`, `no_proxy_client`, or
/// `no_link_local_client` depending on `request.link_local` and `request.no_proxy`).
pub async fn send(request: HttpRequest) -> Result<HttpResponse, HttpError> {
    let client = match (request.link_local, request.no_proxy) {
        (LinkLocal::Refuse, _) => no_link_local_client(),
        (LinkLocal::Allow, true) => no_proxy_client(),
        (LinkLocal::Allow, false) => default_client(),
    };
    send_with_client(client, request).await
}

/// Sends `request` through a specific [`Client`] (e.g. a custom-CA Gateway client).
pub async fn send_with_client(
    client: &Client,
    request: HttpRequest,
) -> Result<HttpResponse, HttpError> {
    send_with_client_logged(client, request, std::env::var_os(NETWORK_LOG)).await
}

struct ParsedTarget {
    host: String,
    port: u16,
}

fn parse_target(raw_url: &str) -> Result<ParsedTarget, HttpError> {
    let parsed = url::Url::parse(raw_url).map_err(|_| HttpError::InvalidUrl)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(HttpError::InvalidUrl);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HttpError::InvalidUrl);
    }
    let host = parsed
        .host_str()
        .map(|h| h.trim_start_matches('[').trim_end_matches(']'))
        .filter(|h| !h.is_empty())
        .ok_or(HttpError::InvalidUrl)?
        .to_owned();
    let port = parsed
        .port_or_known_default()
        .ok_or(HttpError::InvalidUrl)?;
    Ok(ParsedTarget { host, port })
}

async fn send_with_client_logged(
    client: &Client,
    request: HttpRequest,
    network_log: Option<OsString>,
) -> Result<HttpResponse, HttpError> {
    let target = parse_target(&request.url)?;

    // `hyper-util`'s `HttpConnector` skips `dns_resolver` for literal IPs, so refuse link-local
    // IP literals here before any network or canary log check.
    if request.link_local == LinkLocal::Refuse
        && target.host.parse::<IpAddr>().is_ok_and(is_link_local)
    {
        return Err(HttpError::Connect {
            host: target.host,
            message: "link-local addresses are refused".to_owned(),
        });
    }

    let mut pending = client.request(request.method, request.url);
    if !request.timeout.is_zero() {
        pending = pending.timeout(request.timeout);
    }

    let mut content_type: Option<String> = None;
    for (name, value) in request.headers {
        let rendered = match value {
            HeaderText::Plain(text) => text,
            HeaderText::Secret { prefix, secret } => format!("{prefix}{}", secret.expose()),
        };
        if request.body.is_some() && name.eq_ignore_ascii_case("content-type") {
            content_type = Some(rendered);
        } else {
            pending = pending.header(name, rendered);
        }
    }
    if let Some(body) = request.body {
        let ct = content_type
            .as_deref()
            .unwrap_or("application/octet-stream");
        pending = pending.body(body, ct);
    }

    // When `CONN_NETWORK_LOG` is set (canary / sealed cargo-runner):
    // - Loopback targets disable proxies (`no_proxy()`) so `HTTP_PROXY`/`ALL_PROXY` cannot
    //   divert a loopback request outside loopback and bypass `CONN_NETWORK_LOG`.
    // - Non-loopback targets block the real transport inside `configure_transport` rather than
    //   pre-flight: `laravel::http::client::fake()` intercepts before transport construction, so
    //   faked tests still pass while any real outbound dial is refused and recorded without
    //   hitting the wire.
    let network_blocked = Arc::new(AtomicBool::new(false));
    if network_log.is_some() {
        if is_loopback_host(&target.host) {
            pending = pending.configure_transport(|builder| builder.no_proxy());
        } else {
            let flag = Arc::clone(&network_blocked);
            pending = pending.configure_transport(move |builder| {
                flag.store(true, Ordering::Release);
                builder.user_agent("\n")
            });
        }
    }

    let host = target.host.clone();
    let timeout_host = target.host.clone();
    let max_bytes = request.max_response_bytes;
    let exchange = with_context(move || async move {
        let streamed = pending.stream().await;
        if network_blocked.load(Ordering::Acquire) {
            if let Some(log) = network_log {
                let line = format!("{}:{}\n", target.host, target.port);
                let _ = tokio::task::spawn_blocking(move || record_outside(&log, &line)).await;
            }
            return Err(HttpError::Connect {
                host: target.host,
                message: "outside network refused (CONN_NETWORK_LOG)".to_owned(),
            });
        }
        let streamed = streamed.map_err(|err| map_connect_error(err, &host))?;
        read_streamed(streamed, max_bytes, &host).await
    });

    if request.timeout.is_zero() {
        exchange.await
    } else {
        match tokio::time::timeout(request.timeout, exchange).await {
            Ok(result) => result,
            Err(_) => Err(HttpError::Timeout { host: timeout_host }),
        }
    }
}

async fn read_streamed(
    streamed: client::StreamedResponse,
    max_bytes: usize,
    host: &str,
) -> Result<HttpResponse, HttpError> {
    let status = streamed.status().as_u16();
    let headers = streamed
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_owned(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    let mut chunks = streamed.chunks();
    let mut out = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = chunks.next().await {
        let data = chunk.map_err(|err| map_transport_error(err, host))?;
        let room = max_bytes.saturating_sub(out.len());
        if data.len() > room {
            out.extend_from_slice(data.get(..room).unwrap_or_default());
            truncated = true;
            break;
        }
        out.extend_from_slice(&data);
    }
    Ok(HttpResponse {
        status,
        headers,
        body: out,
        truncated,
    })
}

fn map_connect_error(error: client::Error, host: &str) -> HttpError {
    match error {
        client::Error::Invalid(_) => HttpError::InvalidUrl,
        client::Error::Connection(conn) if conn.is_timeout() => HttpError::Timeout {
            host: host.to_owned(),
        },
        client::Error::Connection(conn) => HttpError::Connect {
            host: host.to_owned(),
            message: conn.to_string(),
        },
        other => HttpError::Transport {
            host: host.to_owned(),
            message: other.to_string(),
        },
    }
}

fn map_transport_error(error: client::Error, host: &str) -> HttpError {
    match error {
        client::Error::Connection(conn) if conn.is_timeout() => HttpError::Timeout {
            host: host.to_owned(),
        },
        other => HttpError::Transport {
            host: host.to_owned(),
            message: other.to_string(),
        },
    }
}

/// DNS resolver that resolves hostnames and strips any link-local addresses (`169.254.0.0/16`,
/// `fe80::/10`, and IPv4-mapped forms) before returning addresses to reqwest.
#[derive(Debug)]
struct NoLinkLocalResolver;

impl reqwest::dns::Resolve for NoLinkLocalResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let mut saw_link_local = false;
            let mut allowed = Vec::new();
            for addr in tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
            {
                if is_link_local(addr.ip()) {
                    saw_link_local = true;
                } else {
                    allowed.push(addr);
                }
            }
            if allowed.is_empty() {
                let error = if saw_link_local {
                    io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "link-local addresses are refused",
                    )
                } else {
                    io::Error::new(io::ErrorKind::NotFound, "the host has no address")
                };
                return Err(Box::new(error) as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: reqwest::dns::Addrs = Box::new(allowed.into_iter());
            Ok(addrs)
        })
    }
}

/// `169.254.0.0/16`, `fe80::/10`, and an IPv4-mapped IPv6 form of the first.
pub fn is_link_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map_or_else(|| v6.is_unicast_link_local(), |v4| v4.is_link_local()),
    }
}

/// `localhost`, `127.0.0.0/8`, and `::1`, by name, before any lookup.
fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    bare.eq_ignore_ascii_case("localhost")
        || bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Appends `line` to `log`; a failed write only loses the record (the call is refused anyway).
fn record_outside(log: &OsStr, line: &str) {
    use std::io::Write as _;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use tokio::{
        io::{AsyncReadExt as _, AsyncWriteExt as _},
        net::TcpListener,
    };

    use super::*;

    async fn serve_once(reply: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        base
    }

    #[test]
    fn link_local_matches_169_254_and_fe80_only() {
        for ip in [
            "169.254.169.254",
            "169.254.0.1",
            "fe80::1",
            "febf::1",
            "::ffff:169.254.1.1",
        ] {
            assert!(is_link_local(ip.parse().expect("ip")), "{ip}");
        }
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "::1",
            "fc00::1",
            "fec0::1",
            "8.8.8.8",
        ] {
            assert!(!is_link_local(ip.parse().expect("ip")), "{ip}");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn link_local_literals_are_refused_without_dialing() {
        for url in [
            "http://169.254.169.254/latest",
            "http://[fe80::1]:9/x",
            "http://[::ffff:169.254.1.1]/meta",
        ] {
            let started = std::time::Instant::now();
            let err = send(
                HttpRequest::new(Method::GET, url)
                    .timeout(Duration::from_secs(20))
                    .link_local(LinkLocal::Refuse),
            )
            .await
            .expect_err("link-local must be refused");
            assert!(
                matches!(&err, HttpError::Connect { message, .. } if message == "link-local addresses are refused"),
                "{url}: {err:?}"
            );
            assert!(started.elapsed() < Duration::from_secs(5), "no dial: {url}");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn network_log_refuses_outside_hosts_while_allowing_loopback_and_fakes() {
        let dir =
            std::env::temp_dir().join(format!("conn-http-client-log-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let log = dir.join("network.log");

        let err = send_with_client_logged(
            default_client(),
            HttpRequest::new(Method::GET, "https://example.invalid:8443/x"),
            Some(log.clone().into()),
        )
        .await
        .expect_err("outside host must be refused");
        assert!(
            matches!(&err, HttpError::Connect { host, message } if host == "example.invalid" && message.contains("CONN_NETWORK_LOG")),
            "unexpected error: {err:?}"
        );
        assert_eq!(
            std::fs::read_to_string(&log).expect("read log"),
            "example.invalid:8443\n",
            "outside host must be recorded"
        );

        // Inside a Laravel app scope, `client::fake()` intercepts before transport creation so
        // faked requests to non-loopback URLs succeed without writing to `CONN_NETWORK_LOG`.
        let app = laravel::Application::configure()
            .replace_env(laravel::config::Env::default())
            .create();
        let faked_response = app
            .scope(async || {
                let _http = client::fake()
                    .with("gateway.orbit/*", serde_json::json!({"ok": true}))
                    .prevent_stray_requests();
                send_with_client_logged(
                    default_client(),
                    HttpRequest::new(
                        Method::GET,
                        "https://gateway.orbit/api/v1/conn/environments",
                    ),
                    Some(log.clone().into()),
                )
                .await
            })
            .await
            .expect("faked request must succeed");
        assert_eq!(faked_response.status, 200, "faked status");
        assert_eq!(
            std::fs::read_to_string(&log).expect("read log after fake"),
            "example.invalid:8443\n",
            "faked request must not append to network log"
        );

        // Loopback remains reachable even when `CONN_NETWORK_LOG` is set.
        let base = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok".to_owned(),
        )
        .await;
        let ok = send_with_client_logged(
            no_link_local_client(),
            HttpRequest::new(Method::GET, format!("{base}/ok")).link_local(LinkLocal::Refuse),
            Some(log.clone().into()),
        )
        .await
        .expect("loopback must succeed");
        assert_eq!(ok.status, 200, "loopback status");
        assert_eq!(ok.text(), "ok", "loopback body");

        std::fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn redirects_are_never_followed() {
        let base = serve_once(
            "HTTP/1.1 302 Found\r\nlocation: https://evil.invalid/steal\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                .to_owned(),
        )
        .await;
        let response = send(
            HttpRequest::new(Method::GET, format!("{base}/start")).secret_header(
                "authorization",
                "Bearer ",
                Secret::new("secret"),
            ),
        )
        .await
        .expect("302 response");
        assert_eq!(response.status, 302, "must not follow redirect");
        assert_eq!(
            response.header("location"),
            Some("https://evil.invalid/steal"),
            "location header preserved"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn oversized_bodies_are_truncated_at_max_response_bytes() {
        let body = "a".repeat(2048);
        let base = serve_once(format!(
            "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        ))
        .await;
        let response =
            send(HttpRequest::new(Method::GET, format!("{base}/big")).max_response_bytes(100))
                .await
                .expect("capped response");
        assert_eq!(response.status, 200, "status ok");
        assert!(response.truncated, "body must be marked truncated");
        assert_eq!(response.body.len(), 100, "body truncated to exact cap");
    }

    #[test]
    fn client_with_certs_only_rejects_empty_or_invalid_pem() {
        assert!(
            client_with_certs_only(b"", Duration::from_secs(2)).is_err(),
            "empty CA bundle must be rejected"
        );
        assert!(
            client_with_certs_only(b"not a cert", Duration::from_secs(2)).is_err(),
            "invalid CA bundle must be rejected"
        );
    }

    async fn serve_counting(body: &'static str) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_task = Arc::clone(&hits);
        tokio::spawn(async move {
            let reply = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            while let Ok((mut socket, _)) = listener.accept().await {
                hits_task.fetch_add(1, Ordering::AcqRel);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        (base, hits)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn sealed_loopback_requests_ignore_configured_proxies() {
        let (target_base, target_hits) = serve_counting("direct-ok").await;
        let (proxy_base, proxy_hits) = serve_counting("via-proxy").await;
        let proxy = reqwest::Proxy::all(&proxy_base).expect("build proxy");
        let proxied_client = Client::new()
            .connect_timeout(Duration::ZERO)
            .configure_transport(move |transport| {
                transport
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
                    .proxy(proxy.clone())
            });

        // Unsealed request through a proxied client reaches the proxy.
        let via_proxy = send_with_client_logged(
            &proxied_client,
            HttpRequest::new(Method::GET, format!("{target_base}/unsealed")),
            None,
        )
        .await
        .expect("unsealed proxied request");
        assert_eq!(
            via_proxy.text(),
            "via-proxy",
            "unsealed proxied client must route through configured proxy"
        );
        assert_eq!(
            proxy_hits.load(Ordering::Acquire),
            1,
            "proxy should receive the unsealed request"
        );

        // Sealed loopback request (`CONN_NETWORK_LOG` active) applies `.no_proxy()` so an HTTP
        // proxy cannot divert loopback traffic outside loopback and bypass `CONN_NETWORK_LOG`.
        let dir =
            std::env::temp_dir().join(format!("conn-http-proxy-seal-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let log = dir.join("network.log");
        let sealed = send_with_client_logged(
            &proxied_client,
            HttpRequest::new(Method::GET, format!("{target_base}/sealed")),
            Some(log.into()),
        )
        .await
        .expect("sealed loopback request");
        assert_eq!(
            sealed.text(),
            "direct-ok",
            "sealed loopback request must connect directly instead of via proxy"
        );
        assert_eq!(
            proxy_hits.load(Ordering::Acquire),
            1,
            "sealed loopback request must not touch proxy"
        );
        assert_eq!(
            target_hits.load(Ordering::Acquire),
            1,
            "sealed loopback request must hit target directly"
        );
        std::fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn peer_and_sealed_loopback_clients_ignore_proxy_env_vars() {
        let (target_base, target_hits) = serve_counting("direct-ok").await;
        let (proxy_base, proxy_hits) = serve_counting("via-proxy").await;
        let exe = std::env::current_exe().expect("current test executable");

        let mut cmd = tokio::process::Command::new(exe);
        cmd.args([
            "--exact",
            "services::http_client::tests::proxy_env_child_helper",
            "--nocapture",
        ])
        .env("CONN_PROXY_ENV_CHILD", "1")
        .env("CONN_PROXY_TEST_TARGET", &target_base)
        .env("HTTP_PROXY", &proxy_base)
        .env("http_proxy", &proxy_base)
        .env("ALL_PROXY", &proxy_base)
        .env("all_proxy", &proxy_base)
        .env("NO_PROXY", "")
        .env("no_proxy", "");

        let output = cmd.output().await.expect("run proxy env child test");
        assert!(
            output.status.success(),
            "proxy env child failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            proxy_hits.load(Ordering::Acquire),
            1,
            "only the unsealed default client probe should hit HTTP_PROXY, never peer or sealed loopback requests"
        );
        assert_eq!(
            target_hits.load(Ordering::Acquire),
            2,
            "both peer no_proxy and sealed loopback requests must hit target directly"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn proxy_env_child_helper() {
        if std::env::var_os("CONN_PROXY_ENV_CHILD").is_none() {
            return;
        }
        let target_base = std::env::var("CONN_PROXY_TEST_TARGET").expect("target url");

        // Control: unsealed `default_client()` picks up `HTTP_PROXY` from the environment.
        let control = send_with_client_logged(
            default_client(),
            HttpRequest::new(Method::GET, format!("{target_base}/control")),
            None,
        )
        .await
        .expect("control request via proxy");
        assert_eq!(
            control.text(),
            "via-proxy",
            "control request proves HTTP_PROXY is active in the child environment"
        );

        // Peer traffic (`HttpRequest::no_proxy()` -> `no_proxy_client()`) must bypass HTTP_PROXY.
        let peer = send(HttpRequest::new(Method::GET, format!("{target_base}/peer")).no_proxy())
            .await
            .expect("peer no_proxy request");
        assert_eq!(
            peer.text(),
            "direct-ok",
            "peer no_proxy client must ignore HTTP_PROXY/ALL_PROXY"
        );

        // Sealed loopback (`CONN_NETWORK_LOG` set) on `default_client()` must also bypass HTTP_PROXY.
        let dir = std::env::temp_dir().join(format!(
            "conn-http-proxy-env-child-{}",
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let log = dir.join("network.log");
        let sealed = send_with_client_logged(
            default_client(),
            HttpRequest::new(Method::GET, format!("{target_base}/sealed-loopback")),
            Some(log.into()),
        )
        .await
        .expect("sealed loopback request");
        assert_eq!(
            sealed.text(),
            "direct-ok",
            "sealed loopback request must ignore HTTP_PROXY/ALL_PROXY"
        );
        std::fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn debug_redacts_headers_bodies_and_url_secrets() {
        let req = HttpRequest::new(
            Method::POST,
            "https://alice:url-pass-secret@api.example.test:8443/v1/tokens?token=query-secret#frag-secret",
        )
        .header("authorization", "Bearer plain-auth-secret")
        .secret_header("x-api-key", "Key ", Secret::new("wrapped-key-secret"))
        .body(b"request-body-secret".to_vec());

        let req_debug = format!("{req:?}");
        assert!(req_debug.contains("POST"), "{req_debug}");
        assert!(
            req_debug.contains("https://api.example.test:8443/v1/tokens"),
            "{req_debug}"
        );
        assert!(req_debug.contains("headers_count: 2"), "{req_debug}");
        assert!(req_debug.contains("body_len: Some(19)"), "{req_debug}");
        for forbidden in [
            "alice",
            "url-pass-secret",
            "query-secret",
            "frag-secret",
            "plain-auth-secret",
            "wrapped-key-secret",
            "request-body-secret",
        ] {
            assert!(
                !req_debug.contains(forbidden),
                "HttpRequest Debug leaked {forbidden:?}: {req_debug}"
            );
        }

        let resp = HttpResponse {
            status: 201,
            headers: vec![
                ("set-cookie".to_owned(), "session=cookie-secret".to_owned()),
                (
                    "authorization".to_owned(),
                    "Bearer resp-auth-secret".to_owned(),
                ),
            ],
            body: b"response-body-secret".to_vec(),
            truncated: false,
        };
        let resp_debug = format!("{resp:?}");
        assert!(resp_debug.contains("status: 201"), "{resp_debug}");
        assert!(resp_debug.contains("headers_count: 2"), "{resp_debug}");
        assert!(resp_debug.contains("body_len: 20"), "{resp_debug}");
        for forbidden in ["cookie-secret", "resp-auth-secret", "response-body-secret"] {
            assert!(
                !resp_debug.contains(forbidden),
                "HttpResponse Debug leaked {forbidden:?}: {resp_debug}"
            );
        }
    }
}
