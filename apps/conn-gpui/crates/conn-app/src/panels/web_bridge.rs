//! Authenticated loopback HTTP bridge for web-hosted panels in `conn-app`.
//!
//! Lazily started on `127.0.0.1:0` only when a web panel actually mounts. Every non-`OPTIONS`
//! request requires a per-session 256-bit hex bearer token (`Authorization: Bearer <token>`).
//! CORS headers allow `http://localhost:*` and `http://127.0.0.1:*` so Vite HMR and standalone
//! browser tabs can talk to the bridge seamlessly while blocking arbitrary web origins.

use std::fmt;
use std::fs::File;
use std::io::{self, Read as _};
use std::net::{Ipv4Addr, TcpListener as StdTcpListener};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// Cap on the request head (request line + headers).
const MAX_HEAD_BYTES: usize = 64 * 1024;
/// Cap on a `POST /api/send` JSON body (accommodates large request payloads).
const MAX_BODY_BYTES: usize = 25 * 1024 * 1024;
/// Timeout for reading headers or body bytes from a local panel client.
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Loopback HTTP bridge bound to `127.0.0.1:0`. Dropping it signals clean shutdown.
pub(crate) struct WebBridge {
    port: u16,
    token: String,
    shutdown: Option<watch::Sender<bool>>,
}

impl fmt::Debug for WebBridge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebBridge")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

impl WebBridge {
    /// Binds an ephemeral loopback port and spawns the bridge accept loop on [`crate::live::RT`].
    pub(crate) fn start() -> io::Result<Self> {
        let token = random_token_hex()?;
        let std_listener = StdTcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = std_listener.local_addr()?.port();
        std_listener.set_nonblocking(true)?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let listener = {
            let _guard = crate::live::RT.enter();
            TcpListener::from_std(std_listener)?
        };
        let shared_token: Arc<str> = Arc::from(token.as_str());

        crate::live::RT.spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let expected = Arc::clone(&shared_token);
                                tokio::spawn(handle_connection(stream, expected));
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(25)).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            port,
            token,
            shutdown: Some(shutdown_tx),
        })
    }

    /// Base URL of this bridge (`http://127.0.0.1:<port>`).
    #[must_use]
    pub(crate) fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Per-session 32-byte hex bearer token (64 hex chars).
    #[must_use]
    pub(crate) fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for WebBridge {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(true);
        }
    }
}

/// 32 random bytes from the OS CSPRNG (`/dev/urandom`), formatted as 64 lowercase hex characters.
fn random_token_hex() -> io::Result<String> {
    let mut bytes = [0_u8; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Returns `true` only for `http://localhost[:port]`, `http://127.0.0.1[:port]`, or `http://[::1][:port]`.
fn is_allowed_origin(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("http://") else {
        return false;
    };
    let host_port = if let Some(after_v6) = rest.strip_prefix("[::1]") {
        after_v6
    } else if let Some(after_local) = rest.strip_prefix("localhost") {
        after_local
    } else if let Some(after_ip) = rest.strip_prefix("127.0.0.1") {
        after_ip
    } else {
        return false;
    };
    if host_port.is_empty() {
        return true;
    }
    let Some(port_str) = host_port.strip_prefix(':') else {
        return false;
    };
    !port_str.is_empty()
        && port_str.bytes().all(|b| b.is_ascii_digit())
        && port_str.parse::<u16>().is_ok()
}

fn cors_headers(origin: Option<&str>) -> String {
    match origin {
        Some(orig) if is_allowed_origin(orig) => format!(
            "Access-Control-Allow-Origin: {orig}\r\n\
             Vary: Origin\r\n\
             Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
             Access-Control-Allow-Headers: Authorization, Content-Type\r\n\
             Access-Control-Max-Age: 600\r\n"
        ),
        _ => String::new(),
    }
}

fn build_http_response(
    status_code: u16,
    reason: &str,
    content_type: Option<&str>,
    cors: &str,
    body: &[u8],
) -> Vec<u8> {
    let ct_line = match content_type {
        Some(ct) => format!("Content-Type: {ct}\r\n"),
        None => String::new(),
    };
    let head = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
         {ct_line}\
         {cors}\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

fn json_error_body(message: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({ "error": message }))
        .unwrap_or_else(|_| b"{\"error\":\"internal error\"}".to_vec())
}

struct ParsedHead {
    method: String,
    path: String,
    origin: Option<String>,
    authorization: Option<String>,
    content_length: usize,
    body_prefix: Vec<u8>,
}

async fn read_request_head(stream: &mut TcpStream) -> Option<ParsedHead> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0_u8; 2048];
    let split_pos = loop {
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..read]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return None;
        }
    };

    let head_str = std::str::from_utf8(&buf[..split_pos]).ok()?;
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?;
    let path = target.split('?').next().unwrap_or(target).to_owned();

    let mut origin = None;
    let mut authorization = None;
    let mut content_length = 0_usize;

    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let lower = name.trim().to_ascii_lowercase();
        let trimmed = value.trim();
        match lower.as_str() {
            "origin" => origin = Some(trimmed.to_owned()),
            "authorization" => authorization = Some(trimmed.to_owned()),
            "content-length" => {
                content_length = trimmed.parse::<usize>().ok()?;
            }
            _ => {}
        }
    }

    let body_prefix = buf[split_pos + 4..].to_vec();
    Some(ParsedHead {
        method,
        path,
        origin,
        authorization,
        content_length,
        body_prefix,
    })
}

async fn read_exact_body(
    stream: &mut TcpStream,
    prefix: Vec<u8>,
    content_length: usize,
) -> Option<Vec<u8>> {
    if content_length > MAX_BODY_BYTES {
        return None;
    }
    let mut body = prefix;
    if body.len() >= content_length {
        body.truncate(content_length);
        return Some(body);
    }
    body.reserve(content_length - body.len());
    let mut chunk = [0_u8; 8192];
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk[..to_read]))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some(body)
}

async fn handle_connection(mut stream: TcpStream, expected_token: Arc<str>) {
    let Some(head) = read_request_head(&mut stream).await else {
        return;
    };

    let origin_ref = head.origin.as_deref();
    let cors = cors_headers(origin_ref);

    // CORS preflight does not include Authorization.
    if head.method == "OPTIONS" {
        let response = if let Some(orig) = origin_ref
            && !is_allowed_origin(orig)
        {
            build_http_response(
                403,
                "Forbidden",
                Some("application/json; charset=utf-8"),
                "",
                &json_error_body("Origin not allowed"),
            )
        } else {
            build_http_response(204, "No Content", None, &cors, &[])
        };
        let _ = stream.write_all(&response).await;
        let _ = stream.shutdown().await;
        return;
    }

    // Authenticate bearer token on every non-OPTIONS endpoint.
    let authorized = head
        .authorization
        .as_deref()
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|provided| constant_time_eq(provided.as_bytes(), expected_token.as_bytes()));

    if !authorized {
        let response = build_http_response(
            401,
            "Unauthorized",
            Some("application/json; charset=utf-8"),
            &cors,
            &json_error_body("Unauthorized"),
        );
        let _ = stream.write_all(&response).await;
        let _ = stream.shutdown().await;
        return;
    }

    let response = match (head.method.as_str(), head.path.as_str()) {
        ("GET", "/health") => {
            let body = serde_json::to_vec(&serde_json::json!({
                "ok": true,
                "panel": "api",
            }))
            .unwrap_or_else(|_| b"{\"ok\":true}".to_vec());
            build_http_response(
                200,
                "OK",
                Some("application/json; charset=utf-8"),
                &cors,
                &body,
            )
        }
        ("POST", "/api/send") => {
            if head.content_length > MAX_BODY_BYTES {
                build_http_response(
                    413,
                    "Payload Too Large",
                    Some("application/json; charset=utf-8"),
                    &cors,
                    &json_error_body("Request payload too large"),
                )
            } else {
                match read_exact_body(&mut stream, head.body_prefix, head.content_length).await {
                    None => build_http_response(
                        400,
                        "Bad Request",
                        Some("application/json; charset=utf-8"),
                        &cors,
                        &json_error_body("Incomplete request body"),
                    ),
                    Some(raw_body) => {
                        match serde_json::from_slice::<conn_api_client::ApiRequest>(&raw_body) {
                            Err(err) => build_http_response(
                                400,
                                "Bad Request",
                                Some("application/json; charset=utf-8"),
                                &cors,
                                &json_error_body(&format!("Invalid request payload: {err}")),
                            ),
                            Ok(api_request) => {
                                let api_response = conn_api_client::send(&api_request).await;
                                let body = serde_json::to_vec(&api_response).unwrap_or_else(|_| {
                                    json_error_body("Failed to serialize response")
                                });
                                build_http_response(
                                    200,
                                    "OK",
                                    Some("application/json; charset=utf-8"),
                                    &cors,
                                    &body,
                                )
                            }
                        }
                    }
                }
            }
        }
        _ => build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            &cors,
            &json_error_body("Not found"),
        ),
    };

    let _ = stream.write_all(&response).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_origin_matches_only_local_loopback_hosts() {
        assert!(
            is_allowed_origin("http://localhost:5181"),
            "localhost with port is allowed"
        );
        assert!(
            is_allowed_origin("http://127.0.0.1:5181"),
            "127.0.0.1 with port is allowed"
        );
        assert!(
            is_allowed_origin("http://localhost"),
            "bare localhost is allowed"
        );
        assert!(
            is_allowed_origin("http://[::1]:5181"),
            "IPv6 loopback is allowed"
        );
        assert!(
            !is_allowed_origin("http://localhost.evil.com:5181"),
            "lookalike host is rejected"
        );
        assert!(
            !is_allowed_origin("https://example.com"),
            "remote https origin is rejected"
        );
        assert!(
            !is_allowed_origin("http://127.0.0.1:99999"),
            "out-of-range port is rejected"
        );
    }

    #[test]
    fn web_bridge_auth_and_local_http_execution() {
        let Ok(bridge) = WebBridge::start() else {
            panic!("web bridge should bind loopback");
        };
        assert_eq!(
            bridge.token().len(),
            64,
            "32 random bytes encode as 64 hex chars"
        );

        let result: Result<(), String> = crate::live::RT.block_on(async {
            let client = reqwest::Client::new();
            let health_url = format!("{}/health", bridge.url());
            let send_url = format!("{}/api/send", bridge.url());

            // 1. Missing bearer token -> 401
            let unauth = client
                .get(&health_url)
                .send()
                .await
                .map_err(|e| format!("unauth health failed: {e}"))?;
            assert_eq!(
                unauth.status().as_u16(),
                401,
                "missing bearer token must return 401"
            );

            // 2. Wrong bearer token -> 401
            let wrong = client
                .post(&send_url)
                .header("Authorization", "Bearer deadbeef")
                .header("Origin", "http://localhost:5181")
                .json(&serde_json::json!({
                    "method": "GET",
                    "url": "http://127.0.0.1:1/",
                    "headers": [],
                    "body": null
                }))
                .send()
                .await
                .map_err(|e| format!("wrong-token request failed: {e}"))?;
            assert_eq!(
                wrong.status().as_u16(),
                401,
                "wrong bearer token must return 401"
            );
            assert_eq!(
                wrong
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some("http://localhost:5181"),
                "allowed origin receives CORS header even on 401"
            );

            // 3. Valid bearer token on /health -> 200
            let health = client
                .get(&health_url)
                .header("Authorization", format!("Bearer {}", bridge.token()))
                .send()
                .await
                .map_err(|e| format!("auth health failed: {e}"))?;
            assert_eq!(
                health.status().as_u16(),
                200,
                "valid bearer token on /health returns 200"
            );

            // 4. Spin up a local echo target server and execute a real POST /api/send through conn-api-client
            let target_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .map_err(|e| format!("target bind failed: {e}"))?;
            let target_port = target_listener
                .local_addr()
                .map_err(|e| format!("target addr failed: {e}"))?
                .port();

            let target_task = tokio::spawn(async move {
                if let Ok((mut sock, _)) = target_listener.accept().await {
                    let mut req_buf = [0_u8; 4096];
                    let _ = sock.read(&mut req_buf).await;
                    let payload = r#"{"greeting":"hello from local target"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\n\
                         Content-Type: application/json\r\n\
                         X-Spike-Echo: ok\r\n\
                         Content-Length: {}\r\n\
                         Connection: close\r\n\r\n{payload}",
                        payload.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
            });

            let send_res = client
                .post(&send_url)
                .header("Authorization", format!("Bearer {}", bridge.token()))
                .header("Origin", "http://localhost:5181")
                .json(&serde_json::json!({
                    "method": "GET",
                    "url": format!("http://127.0.0.1:{target_port}/ping"),
                    "headers": [{ "name": "Accept", "value": "application/json" }],
                    "body": null
                }))
                .send()
                .await
                .map_err(|e| format!("bridge /api/send failed: {e}"))?;

            assert_eq!(
                send_res.status().as_u16(),
                200,
                "valid token on /api/send returns 200"
            );
            let parsed: conn_api_client::ApiResponse = send_res
                .json()
                .await
                .map_err(|e| format!("decode ApiResponse failed: {e}"))?;
            assert_eq!(parsed.error, None, "no transport error");
            assert_eq!(parsed.status, 200, "target HTTP 200 propagated");
            assert_eq!(
                parsed.body, r#"{"greeting":"hello from local target"}"#,
                "target response body matches"
            );
            assert_eq!(
                parsed.header("x-spike-echo"),
                Some("ok"),
                "target response headers preserved"
            );

            let _ = target_task.await;
            Ok(())
        });

        assert!(result.is_ok(), "bridge test failed: {result:?}");
    }
}
