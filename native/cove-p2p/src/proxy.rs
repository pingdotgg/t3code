use std::{
    convert::Infallible,
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use base64::Engine as _;
use bytes::{Buf, Bytes, BytesMut};
use http_body_util::{BodyExt, Empty, Full, combinators::BoxBody};
use hyper::{
    Method, Request, Response, StatusCode, Uri,
    body::{Body as HttpBody, Frame as BodyFrame, Incoming},
    header::{self, HeaderName, HeaderValue},
    server::conn::http1,
    service::service_fn,
    upgrade,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use soketto::{
    Parsing,
    base::{Codec, Header, OpCode},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    sync::{Mutex, mpsc, oneshot, watch},
    time::timeout,
};
use tokio_util::compat::FuturesAsyncReadCompatExt;

use super::{Open, frame};

type Body = BoxBody<Bytes, io::Error>;

const WS_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Serialize)]
struct TunnelRequestHead {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    protocols: Vec<String>,
}

#[derive(Deserialize)]
struct TunnelResponseHead {
    status: u16,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    protocol: Option<String>,
}

struct ChannelBody {
    rx: mpsc::Receiver<Result<Bytes, io::Error>>,
}

impl HttpBody for ChannelBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<BodyFrame<Self::Data>, Self::Error>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(chunk))) => Poll::Ready(Some(Ok(BodyFrame::data(chunk)))),
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(err))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

fn empty(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(
        Empty::<Bytes>::new()
            .map_err(|never| match never {})
            .boxed(),
    );
    *response.status_mut() = status;
    response
}

fn text_response(status: StatusCode, body: impl Into<Bytes>) -> Response<Body> {
    let mut response = Response::new(
        Full::new(body.into())
            .map_err(|never| match never {})
            .boxed(),
    );
    *response.status_mut() = status;
    response
}

fn destination(uri: &Uri, prefix: &str) -> Option<Uri> {
    if uri.authority().is_some() || uri.scheme().is_some() {
        return None;
    }
    let path = uri.path_and_query()?.as_str().strip_prefix(prefix)?;
    if !path.starts_with('/') || path.starts_with("//") {
        return None;
    }
    path.parse().ok()
}

fn should_strip_request_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "host"
            | "cookie"
            | "connection"
            | "upgrade"
            | "transfer-encoding"
            | "content-length"
            | "forwarded"
    ) || lower.starts_with("proxy-")
        || lower.starts_with("x-forwarded-")
        || lower.starts_with("sec-websocket-")
}

fn should_strip_response_header(name: &str, omit_content_length: bool) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "set-cookie" | "connection" | "transfer-encoding" | "upgrade" | "keep-alive" | "proxy-connection"
    ) || (omit_content_length && lower == "content-length")
}

fn collect_request_headers(headers: &hyper::HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter_map(|(name, value)| {
            if should_strip_request_header(name.as_str()) {
                return None;
            }
            let text = value.to_str().ok()?;
            Some((name.as_str().to_owned(), text.to_owned()))
        })
        .collect()
}

fn websocket_protocols(headers: &hyper::HeaderMap) -> Vec<String> {
    headers
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn websocket_accept(key: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(key.trim().as_bytes());
    hasher.update(WS_GUID);
    base64::engine::general_purpose::STANDARD.encode(hasher.finalize())
}

enum LocalWsFrame {
    Text(Vec<u8>),
    Binary(Vec<u8>),
    Close(Vec<u8>),
}

async fn write_ws_frame<W: AsyncWrite + Unpin>(
    writer: &Mutex<W>,
    opcode: OpCode,
    payload: &[u8],
) -> io::Result<()> {
    let mut codec = Codec::new();
    let mut header = Header::new(opcode);
    header.set_fin(true);
    header.set_masked(false);
    header.set_payload_len(payload.len());
    let header_bytes = codec.encode_header(&header);
    let mut guard = writer.lock().await;
    guard.write_all(header_bytes).await?;
    if !payload.is_empty() {
        guard.write_all(payload).await?;
    }
    guard.flush().await
}

async fn read_ws_frame<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    reader: &mut R,
    buf: &mut BytesMut,
    writer: &Mutex<W>,
    codec: &Codec,
) -> io::Result<Option<LocalWsFrame>> {
    let mut fragment: Option<(bool, Vec<u8>)> = None;
    loop {
        let header = loop {
            match codec
                .decode_header(buf)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?
            {
                Parsing::Done { value, offset } => {
                    buf.advance(offset);
                    break value;
                }
                Parsing::NeedMore(_) => {
                    let read = reader.read_buf(buf).await?;
                    if read == 0 {
                        if buf.is_empty() && fragment.is_none() {
                            return Ok(None);
                        }
                        return Err(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "truncated WebSocket frame",
                        ));
                    }
                }
            }
        };

        let payload_len = header.payload_len();
        let mut payload = vec![0u8; payload_len];
        let buffered = buf.len().min(payload_len);
        if buffered > 0 {
            payload[..buffered].copy_from_slice(&buf[..buffered]);
            buf.advance(buffered);
        }
        if buffered < payload_len {
            reader.read_exact(&mut payload[buffered..]).await?;
        }
        Codec::apply_mask(&header, &mut payload);

        match header.opcode() {
            OpCode::Ping => {
                write_ws_frame(writer, OpCode::Pong, &payload).await?;
            }
            OpCode::Pong => {}
            OpCode::Close => {
                let close_bytes = if payload.len() >= 2 {
                    let code = u16::from_be_bytes([payload[0], payload[1]]);
                    let reason = std::str::from_utf8(&payload[2..])
                        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
                    frame::encode_close_payload(code, reason)
                } else if payload.is_empty() {
                    frame::encode_close_payload(1000, "")
                } else {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Invalid WebSocket close frame",
                    ));
                };
                return Ok(Some(LocalWsFrame::Close(close_bytes)));
            }
            OpCode::Text | OpCode::Binary => {
                if fragment.is_some() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Unexpected frame during WebSocket fragment",
                    ));
                }
                let is_binary = header.opcode() == OpCode::Binary;
                if header.is_fin() {
                    return Ok(Some(if is_binary {
                        LocalWsFrame::Binary(payload)
                    } else {
                        LocalWsFrame::Text(payload)
                    }));
                }
                fragment = Some((is_binary, payload));
            }
            OpCode::Continue => {
                let Some((_, acc)) = fragment.as_mut() else {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Unexpected continuation WebSocket frame",
                    ));
                };
                if acc.len().saturating_add(payload.len()) > frame::MAX_WEBSOCKET_PAYLOAD {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "WebSocket message exceeded maximum payload size",
                    ));
                }
                acc.extend_from_slice(&payload);
                if header.is_fin() {
                    let (is_binary, complete) = fragment.take().expect("fragment checked above");
                    return Ok(Some(if is_binary {
                        LocalWsFrame::Binary(complete)
                    } else {
                        LocalWsFrame::Text(complete)
                    }));
                }
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Unsupported WebSocket opcode",
                ));
            }
        }
    }
}

async fn pump_websocket<T>(
    upgraded: upgrade::Upgraded,
    mut tunnel_read: impl AsyncRead + Unpin + Send + 'static,
    mut tunnel_write: impl AsyncWrite + Unpin + Send + 'static,
    mut lifetime: watch::Receiver<()>,
) -> io::Result<()>
where
    T: ?Sized,
{
    let (mut ws_read, ws_write_raw) = tokio::io::split(TokioIo::new(upgraded));
    let ws_write = Arc::new(Mutex::new(ws_write_raw));

    let (client_close_tx, mut client_close_rx) = oneshot::channel::<Vec<u8>>();
    let ws_write_for_reader = Arc::clone(&ws_write);
    let mut local_to_tunnel = tokio::spawn(async move {
        let mut buf = BytesMut::with_capacity(4096);
        let mut codec = Codec::new();
        codec.set_max_data_size(frame::MAX_WEBSOCKET_PAYLOAD);
        loop {
            match read_ws_frame(&mut ws_read, &mut buf, &ws_write_for_reader, &codec).await? {
                Some(LocalWsFrame::Text(data)) => {
                    if data.len() > frame::MAX_WEBSOCKET_PAYLOAD {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "WebSocket text payload exceeded limit",
                        ));
                    }
                    frame::write_frame(&mut tunnel_write, frame::FRAME_TEXT, &data).await?;
                }
                Some(LocalWsFrame::Binary(data)) => {
                    if data.len() > frame::MAX_WEBSOCKET_PAYLOAD {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "WebSocket binary payload exceeded limit",
                        ));
                    }
                    frame::write_frame(&mut tunnel_write, frame::FRAME_DATA, &data).await?;
                }
                Some(LocalWsFrame::Close(payload)) => {
                    frame::write_frame(&mut tunnel_write, frame::FRAME_CLOSE, &payload).await?;
                    let _ = client_close_tx.send(payload);
                    return Ok::<bool, io::Error>(true);
                }
                None => return Ok(false),
            }
        }
    });

    let ws_write_for_tunnel = Arc::clone(&ws_write);
    let mut tunnel_to_local = tokio::spawn(async move {
        loop {
            let msg = frame::read_frame(&mut tunnel_read).await?;
            match msg.kind {
                frame::FRAME_TEXT => {
                    write_ws_frame(&ws_write_for_tunnel, OpCode::Text, &msg.data).await?;
                }
                frame::FRAME_DATA => {
                    write_ws_frame(&ws_write_for_tunnel, OpCode::Binary, &msg.data).await?;
                }
                frame::FRAME_CLOSE => {
                    let (code, reason) = frame::decode_close_payload(&msg.data)?;
                    let payload = frame::encode_close_payload(code, &reason);
                    write_ws_frame(&ws_write_for_tunnel, OpCode::Close, &payload).await?;
                    let _ = ws_write_for_tunnel.lock().await.shutdown().await;
                    return Ok::<(), io::Error>(());
                }
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Invalid socket frame",
                    ));
                }
            }
        }
    });

    tokio::select! {
        _ = lifetime.changed() => {
            local_to_tunnel.abort();
            tunnel_to_local.abort();
        }
        res = &mut local_to_tunnel => {
            if matches!(res, Ok(Ok(true))) {
                // Wait briefly for the remote peer's Close echo so custom codes round-trip cleanly.
                let echoed = tokio::select! {
                    res = timeout(Duration::from_secs(2), &mut tunnel_to_local) => res.is_ok(),
                    _ = lifetime.changed() => false,
                };
                tunnel_to_local.abort();
                if !echoed && let Ok(fallback) = client_close_rx.try_recv() {
                    let _ = write_ws_frame(&ws_write, OpCode::Close, &fallback).await;
                    let _ = ws_write.lock().await.shutdown().await;
                }
            } else {
                tunnel_to_local.abort();
            }
        }
        _ = &mut tunnel_to_local => {
            local_to_tunnel.abort();
        }
    }
    Ok(())
}

fn is_supported_http_method(method: &Method) -> bool {
    matches!(
        *method,
        Method::GET
            | Method::HEAD
            | Method::POST
            | Method::PUT
            | Method::PATCH
            | Method::DELETE
            | Method::OPTIONS
    )
}

async fn forward_io<S>(
    mut request: Request<Incoming>,
    stream: S,
    relayed: bool,
    mut lifetime: watch::Receiver<()>,
) -> Result<Response<Body>, io::Error>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let path = request
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_owned())
        .unwrap_or_else(|| "/".to_owned());
    let headers = collect_request_headers(request.headers());
    let (mut tunnel_read, mut tunnel_write) = tokio::io::split(stream);

    let upgrade_requested = request
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|h| h.as_bytes().eq_ignore_ascii_case(b"websocket"));

    if upgrade_requested {
        let Some(ws_key) = request
            .headers()
            .get("sec-websocket-key")
            .and_then(|value| value.to_str().ok())
            .map(ToOwned::to_owned)
        else {
            return Ok(empty(StatusCode::BAD_REQUEST));
        };
        let protocols = websocket_protocols(request.headers());
        let rpc = request.uri().path() == "/ws";
        let downstream = upgrade::on(&mut request);

        frame::write_json(
            &mut tunnel_write,
            &TunnelRequestHead {
                method: "WS".to_owned(),
                path,
                headers,
                protocols,
            },
        )
        .await?;

        let reply: TunnelResponseHead = tokio::select! {
            res = frame::read_json(&mut tunnel_read) => res?,
            _ = lifetime.changed() => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "tunnel stopped")),
        };
        if reply.status != StatusCode::SWITCHING_PROTOCOLS.as_u16() {
            let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY);
            return Ok(empty(status));
        }
        if rpc {
            log_rpc_path(relayed);
        }

        let mut builder = Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header(header::UPGRADE, "websocket")
            .header(header::CONNECTION, "Upgrade")
            .header("sec-websocket-accept", websocket_accept(&ws_key));
        if let Some(proto) = reply.protocol.as_deref().filter(|p| !p.is_empty())
            && let Ok(val) = HeaderValue::from_str(proto)
        {
            builder = builder.header("sec-websocket-protocol", val);
        }
        let response = builder
            .body(
                Empty::<Bytes>::new()
                    .map_err(|never| match never {})
                    .boxed(),
            )
            .map_err(io::Error::other)?;

        tokio::spawn(async move {
            let Ok(upgraded) = downstream.await else {
                return;
            };
            let _ = pump_websocket::<()>(upgraded, tunnel_read, tunnel_write, lifetime).await;
        });

        return Ok(response);
    }

    if !is_supported_http_method(request.method()) {
        return Ok(empty(StatusCode::METHOD_NOT_ALLOWED));
    }
    let method = request.method().as_str().to_owned();
    let is_head = request.method() == Method::HEAD;

    frame::write_json(
        &mut tunnel_write,
        &TunnelRequestHead {
            method,
            path,
            headers,
            protocols: Vec::new(),
        },
    )
    .await?;

    let mut req_body = request.into_body();
    let mut upload_lifetime = lifetime.clone();
    let mut upload_handle = tokio::spawn(async move {
        let upload = async {
            while let Some(next) = req_body.frame().await {
                let frame = next.map_err(io::Error::other)?;
                if let Ok(data) = frame.into_data() {
                    for chunk in data.chunks(frame::CHUNK_SIZE) {
                        frame::write_frame(&mut tunnel_write, frame::FRAME_DATA, chunk).await?;
                    }
                }
            }
            frame::write_frame(&mut tunnel_write, frame::FRAME_END, &[]).await?;
            let _ = tunnel_write.shutdown().await;
            Ok::<(), io::Error>(())
        };
        tokio::select! {
            res = upload => res,
            _ = upload_lifetime.changed() => Err(io::Error::new(io::ErrorKind::ConnectionAborted, "tunnel stopped")),
        }
    });

    let head: TunnelResponseHead = tokio::select! {
        res = frame::read_json(&mut tunnel_read) => {
            match res {
                Ok(head) => head,
                Err(err) => {
                    upload_handle.abort();
                    return Err(err);
                }
            }
        }
        _ = lifetime.changed() => {
            upload_handle.abort();
            return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "tunnel stopped"));
        }
        upload_err = async {
            match (&mut upload_handle).await {
                Ok(Ok(())) => std::future::pending::<io::Error>().await,
                Ok(Err(err)) => err,
                Err(join_err) => io::Error::other(join_err),
            }
        } => {
            return Err(upload_err);
        }
    };

    if head.status >= 400 {
        upload_handle.abort();
    }

    let status = StatusCode::from_u16(head.status)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    let no_body = is_head || matches!(head.status, 204 | 205 | 304);
    let omit_content_length = matches!(head.status, 204 | 205 | 304);

    let mut builder = Response::builder().status(status);
    for (name, value) in head.headers {
        if should_strip_response_header(&name, omit_content_length) {
            continue;
        }
        if let (Ok(header_name), Ok(header_value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            builder = builder.header(header_name, header_value);
        }
    }

    if no_body {
        upload_handle.abort();
        return builder
            .body(
                Empty::<Bytes>::new()
                    .map_err(|never| match never {})
                    .boxed(),
            )
            .map_err(io::Error::other);
    }

    let (body_tx, body_rx) = mpsc::channel::<Result<Bytes, io::Error>>(16);
    tokio::spawn(async move {
        let pump = async {
            loop {
                match frame::read_frame(&mut tunnel_read).await {
                    Ok(msg) if msg.kind == frame::FRAME_END => break,
                    Ok(msg) if msg.kind == frame::FRAME_DATA => {
                        if body_tx.send(Ok(Bytes::from(msg.data))).await.is_err() {
                            break;
                        }
                    }
                    Ok(_) => {
                        let _ = body_tx
                            .send(Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "Invalid response body frame",
                            )))
                            .await;
                        break;
                    }
                    Err(err) => {
                        let _ = body_tx.send(Err(err)).await;
                        break;
                    }
                }
            }
        };
        tokio::select! {
            _ = pump => {}
            _ = lifetime.changed() => {}
        }
        upload_handle.abort();
    });

    builder
        .body(ChannelBody { rx: body_rx }.boxed())
        .map_err(io::Error::other)
}

async fn forward(
    mut request: Request<Incoming>,
    tx: mpsc::Sender<Open>,
    authority: String,
    prefix: String,
    lifetime: watch::Receiver<()>,
) -> Result<Response<Body>, io::Error> {
    if request
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        != Some(authority.as_str())
    {
        return Ok(empty(StatusCode::FORBIDDEN));
    }
    let Some(uri) = destination(request.uri(), &prefix) else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    *request.uri_mut() = uri;
    let (reply, rx) = oneshot::channel();
    tx.try_send(reply).map_err(io::Error::other)?;
    let super::OpenedStream { stream, relayed } = rx.await.map_err(io::Error::other)??;
    forward_io(request, stream.compat(), relayed, lifetime).await
}

fn log_rpc_path(relayed: bool) {
    let message = if relayed {
        c"Cove RPC WebSocket opened: relay"
    } else {
        c"Cove RPC WebSocket opened: direct"
    };
    #[cfg(target_os = "android")]
    {
        use std::ffi::{c_char, c_int};
        #[link(name = "log")]
        unsafe extern "C" {
            fn __android_log_write(
                priority: c_int,
                tag: *const c_char,
                message: *const c_char,
            ) -> c_int;
        }
        unsafe {
            __android_log_write(4, c"CoveP2p".as_ptr(), message.as_ptr());
        }
    }
    #[cfg(not(target_os = "android"))]
    eprintln!("{}", message.to_string_lossy());
}

pub(super) async fn serve(
    socket: TcpStream,
    tx: mpsc::Sender<Open>,
    authority: String,
    prefix: String,
    lifetime: watch::Receiver<()>,
) {
    let service = service_fn(move |request| {
        let request = forward(
            request,
            tx.clone(),
            authority.clone(),
            prefix.clone(),
            lifetime.clone(),
        );
        async move {
            let response = match timeout(Duration::from_secs(90), request).await {
                Ok(Ok(response)) => response,
                Ok(Err(_)) | Err(_) => text_response(StatusCode::BAD_GATEWAY, Bytes::new()),
            };
            Ok::<_, Infallible>(response)
        }
    });
    let _ = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(5))
        .serve_connection(TokioIo::new(socket), service)
        .with_upgrades()
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use tokio::net::TcpListener;

    async fn spawn_proxy_over_duplex<F, Fut>(
        handler: F,
    ) -> (String, String, watch::Sender<()>, tokio::task::JoinHandle<()>)
    where
        F: Fn(tokio::io::DuplexStream) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let authority = listener.local_addr().unwrap().to_string();
        let prefix = "/.cove-tunnel/secret".to_owned();
        let (lifetime_tx, lifetime) = watch::channel(());
        let handler = Arc::new(handler);
        let auth_clone = authority.clone();
        let prefix_clone = prefix.clone();

        let join = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let auth = auth_clone.clone();
                let pfx = prefix_clone.clone();
                let life = lifetime.clone();
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let service = service_fn(move |mut request: Request<Incoming>| {
                        let auth = auth.clone();
                        let pfx = pfx.clone();
                        let life = life.clone();
                        let handler = Arc::clone(&handler);
                        async move {
                            if request.headers().get(header::HOST).and_then(|h| h.to_str().ok())
                                != Some(auth.as_str())
                            {
                                return Ok::<_, Infallible>(empty(StatusCode::FORBIDDEN));
                            }
                            let Some(uri) = destination(request.uri(), &pfx) else {
                                return Ok(empty(StatusCode::NOT_FOUND));
                            };
                            *request.uri_mut() = uri;
                            let (client_stream, server_stream) = tokio::io::duplex(256 * 1024);
                            tokio::spawn(handler(server_stream));
                            Ok(forward_io(request, client_stream, false, life)
                                .await
                                .unwrap_or_else(|_| empty(StatusCode::BAD_GATEWAY)))
                        }
                    });
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .serve_connection(TokioIo::new(socket), service)
                        .with_upgrades()
                        .await;
                });
            }
        });

        (authority, prefix, lifetime_tx, join)
    }

    async fn read_http_response(stream: &mut TcpStream) -> (String, Vec<u8>) {
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut buf).await.unwrap();
            assert!(n > 0, "unexpected EOF reading headers");
            raw.extend_from_slice(&buf[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
        let mut body = raw[header_end..].to_vec();
        let content_length = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while body.len() < content_length {
            let n = stream.read(&mut buf).await.unwrap();
            assert!(n > 0, "unexpected EOF reading body");
            body.extend_from_slice(&buf[..n]);
        }
        (head, body)
    }

    #[test]
    fn requires_capability_before_forwarding_http_and_upgrade_paths() {
        let prefix = "/.cove-tunnel/secret";
        for path in [
            "/ws",
            "/.cove-tunnel/secret2/ws",
            "/.cove-tunnel/secret//other/",
            "http://other/.cove-tunnel/secret/ws",
        ] {
            assert_eq!(destination(&path.parse().unwrap(), prefix), None);
        }
        assert_eq!(
            destination(&"/.cove-tunnel/secret/ws?ticket=t".parse().unwrap(), prefix).unwrap(),
            "/ws?ticket=t"
        );
    }

    #[tokio::test]
    async fn streams_http_chunks_206_range_headers_and_early_rejection() {
        let (authority, prefix, _life, server_task) = spawn_proxy_over_duplex(|stream| async move {
            let (mut r, mut w) = tokio::io::split(stream);
            let head: serde_json::Value = frame::read_json(&mut r).await.unwrap();
            assert!(head["headers"].as_array().is_some());
            let path = head["path"].as_str().unwrap();

            if path == "/reject" {
                let _first_chunk = frame::read_frame(&mut r).await.unwrap();
                frame::write_json(
                    &mut w,
                    &serde_json::json!({
                        "status": 413,
                        "headers": [["content-length", "9"]],
                    }),
                )
                .await
                .unwrap();
                frame::write_frame(&mut w, frame::FRAME_DATA, b"Too large")
                    .await
                    .unwrap();
                frame::write_frame(&mut w, frame::FRAME_END, &[]).await.unwrap();
                return;
            }

            let mut received = Vec::new();
            loop {
                let f = frame::read_frame(&mut r).await.unwrap();
                match f.kind {
                    frame::FRAME_DATA => received.extend_from_slice(&f.data),
                    frame::FRAME_END => break,
                    other => panic!("unexpected frame {other}"),
                }
            }

            let reply = if path == "/video" {
                b"0123".to_vec()
            } else {
                received
            };
            let len_str = reply.len().to_string();
            let (status, extra): (u16, Vec<(&str, &str)>) = if path == "/video" {
                (206, vec![("content-range", "bytes 0-3/16"), ("accept-ranges", "bytes")])
            } else {
                (201, vec![])
            };
            let mut headers = vec![
                ("content-type", "application/octet-stream"),
                ("content-length", len_str.as_str()),
            ];
            headers.extend(extra);
            frame::write_json(
                &mut w,
                &serde_json::json!({
                    "status": status,
                    "headers": headers,
                }),
            )
            .await
            .unwrap();
            for chunk in reply.chunks(frame::CHUNK_SIZE) {
                frame::write_frame(&mut w, frame::FRAME_DATA, chunk).await.unwrap();
            }
            frame::write_frame(&mut w, frame::FRAME_END, &[]).await.unwrap();
        })
        .await;

        // 1. Large chunked POST (> 64 KiB) preserving Content-Length.
        let payload = vec![b'a'; frame::CHUNK_SIZE + 512];
        let mut client = TcpStream::connect(&authority).await.unwrap();
        let req = format!(
            "POST {prefix}/upload HTTP/1.1\r\nHost: {authority}\r\nCookie: ignored=1\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        client.write_all(req.as_bytes()).await.unwrap();
        client.write_all(&payload).await.unwrap();
        let (head, body) = read_http_response(&mut client).await;
        assert!(head.starts_with("HTTP/1.1 201 Created"));
        assert!(head.to_ascii_lowercase().contains(&format!("content-length: {}", payload.len())));
        assert_eq!(body, payload);

        // 2. 206 Partial Content preserving Content-Range & Content-Length.
        let mut video_client = TcpStream::connect(&authority).await.unwrap();
        let video_req = format!(
            "GET {prefix}/video HTTP/1.1\r\nHost: {authority}\r\nRange: bytes=0-3\r\n\r\n"
        );
        video_client.write_all(video_req.as_bytes()).await.unwrap();
        let (video_head, video_body) = read_http_response(&mut video_client).await;
        assert!(video_head.starts_with("HTTP/1.1 206 Partial Content"));
        let lower_head = video_head.to_ascii_lowercase();
        assert!(lower_head.contains("content-range: bytes 0-3/16"));
        assert!(lower_head.contains("content-length: 4"));
        assert_eq!(video_body, b"0123");

        // 3. 413 early rejection before request body finishes.
        let mut reject_client = TcpStream::connect(&authority).await.unwrap();
        let reject_req = format!(
            "POST {prefix}/reject HTTP/1.1\r\nHost: {authority}\r\nContent-Length: 1000\r\n\r\nfirst"
        );
        reject_client.write_all(reject_req.as_bytes()).await.unwrap();
        let (reject_head, reject_body) = read_http_response(&mut reject_client).await;
        assert!(reject_head.starts_with("HTTP/1.1 413 Payload Too Large"));
        assert_eq!(reject_body, b"Too large");

        server_task.abort();
    }

    #[tokio::test]
    async fn upgrades_websocket_forwards_fragments_and_preserves_custom_close_code() {
        let (authority, prefix, _life, server_task) = spawn_proxy_over_duplex(|stream| async move {
            let (mut r, mut w) = tokio::io::split(stream);
            let head: serde_json::Value = frame::read_json(&mut r).await.unwrap();
            assert_eq!(head["method"], "WS");
            assert_eq!(head["path"], "/ws?mode=mobile");
            assert_eq!(head["protocols"], serde_json::json!(["cove-test"]));

            frame::write_json(
                &mut w,
                &serde_json::json!({
                    "status": 101,
                    "protocol": "cove-test",
                }),
            )
            .await
            .unwrap();

            let f1 = frame::read_frame(&mut r).await.unwrap();
            assert_eq!(f1.kind, frame::FRAME_TEXT);
            assert_eq!(f1.data, b"hello-fragmented");
            frame::write_frame(&mut w, frame::FRAME_TEXT, b"echo:hello-fragmented")
                .await
                .unwrap();

            let f2 = frame::read_frame(&mut r).await.unwrap();
            assert_eq!(f2.kind, frame::FRAME_DATA);
            assert_eq!(f2.data, vec![0, 255, 16, 128]);
            frame::write_frame(&mut w, frame::FRAME_DATA, &[0, 255, 16, 128])
                .await
                .unwrap();

            let close = frame::encode_close_payload(4001, "expired");
            frame::write_frame(&mut w, frame::FRAME_CLOSE, &close).await.unwrap();
        })
        .await;

        let mut client = TcpStream::connect(&authority).await.unwrap();
        let ws_key = "dGhlIHNhbXBsZSBub25jZQ==";
        let upgrade_req = format!(
            "GET {prefix}/ws?mode=mobile HTTP/1.1\r\n\
             Host: {authority}\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: {ws_key}\r\n\
             Sec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Protocol: cove-test\r\n\r\n"
        );
        client.write_all(upgrade_req.as_bytes()).await.unwrap();

        let mut buf = BytesMut::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = client.read(&mut tmp).await.unwrap();
            assert!(n > 0);
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let resp_head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        buf.advance(header_end);
        assert!(resp_head.starts_with("HTTP/1.1 101 Switching Protocols"));
        assert!(resp_head.contains(&format!("sec-websocket-accept: {}", websocket_accept(ws_key))));
        assert!(resp_head.to_ascii_lowercase().contains("sec-websocket-protocol: cove-test"));

        // Send a client-masked Ping first, expect Pong back locally.
        async fn write_masked_frame(
            client: &mut TcpStream,
            opcode: OpCode,
            fin: bool,
            data: &[u8],
        ) {
            let mut codec = Codec::new();
            let mut hdr = Header::new(opcode);
            hdr.set_fin(fin);
            hdr.set_masked(true);
            hdr.set_mask(0x1234_5678);
            hdr.set_payload_len(data.len());
            let mut masked = data.to_vec();
            Codec::apply_mask(&hdr, &mut masked);
            client.write_all(codec.encode_header(&hdr)).await.unwrap();
            client.write_all(&masked).await.unwrap();
        }

        async fn read_server_ws_frame(
            client: &mut TcpStream,
            buf: &mut BytesMut,
            codec: &Codec,
        ) -> (OpCode, Vec<u8>) {
            let hdr = loop {
                match codec.decode_header(buf).unwrap() {
                    Parsing::Done { value, offset } => {
                        buf.advance(offset);
                        break value;
                    }
                    Parsing::NeedMore(_) => {
                        let n = client.read_buf(buf).await.unwrap();
                        assert!(n > 0);
                    }
                }
            };
            let mut payload = vec![0u8; hdr.payload_len()];
            let have = buf.len().min(payload.len());
            if have > 0 {
                payload[..have].copy_from_slice(&buf[..have]);
                buf.advance(have);
            }
            if have < payload.len() {
                client.read_exact(&mut payload[have..]).await.unwrap();
            }
            (hdr.opcode(), payload)
        }

        let codec = Codec::new();
        write_masked_frame(&mut client, OpCode::Ping, true, b"hi").await;
        assert_eq!(read_server_ws_frame(&mut client, &mut buf, &codec).await, (OpCode::Pong, b"hi".to_vec()));

        // Send fragmented text message ("hello-" + "fragmented").
        write_masked_frame(&mut client, OpCode::Text, false, b"hello-").await;
        write_masked_frame(&mut client, OpCode::Continue, true, b"fragmented").await;
        assert_eq!(
            read_server_ws_frame(&mut client, &mut buf, &codec).await,
            (OpCode::Text, b"echo:hello-fragmented".to_vec())
        );

        // Send binary frame and read back binary echo + custom 4001 Close.
        write_masked_frame(&mut client, OpCode::Binary, true, &[0, 255, 16, 128]).await;
        assert_eq!(
            read_server_ws_frame(&mut client, &mut buf, &codec).await,
            (OpCode::Binary, vec![0, 255, 16, 128])
        );

        let (close_opcode, close_payload) = read_server_ws_frame(&mut client, &mut buf, &codec).await;
        assert_eq!(close_opcode, OpCode::Close);
        assert_eq!(frame::decode_close_payload(&close_payload).unwrap(), (4001, "expired".to_owned()));

        server_task.abort();
    }
}
