use super::*;
use crate::attachment_store::{MAX_DIRECT_FILE_BYTES, MAX_FILE_BYTES};
use axum::http::Request;
use tokio::{io::AsyncReadExt, net::TcpStream};
use tower::ServiceExt;

#[test]
fn only_unforwarded_loopback_and_tailnet_peers_are_direct() {
    use UploadRoute::*;
    for (ip, expected) in [
        ("127.0.0.1", Loopback),
        ("::1", Loopback),
        ("::ffff:127.0.0.2", Loopback),
        ("100.64.0.0", Tailnet),
        ("::ffff:100.127.255.255", Tailnet),
        ("fd7a:115c:a1e0::1", Tailnet),
        ("100.63.255.255", Restricted),
        ("100.128.0.0", Restricted),
        ("fd7a:115c:a1e1::1", Restricted),
        ("192.168.1.10", Restricted),
        ("10.0.0.1", Restricted),
        ("203.0.113.1", Restricted),
        ("::", Restricted),
    ] {
        let peer = Some(ip.parse().unwrap());
        assert_eq!(
            UploadRoute::classify(peer, &HeaderMap::new()),
            expected,
            "{ip}"
        );
        for name in [
            "cf-ray",
            "cf-connecting-ip",
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "x-real-ip",
            "via",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(name, "100.100.100.100".parse().unwrap());
            assert_eq!(
                UploadRoute::classify(peer, &headers),
                Restricted,
                "{ip} {name}"
            );
        }
    }
}

fn large_upload() -> (Arc<UploadState>, attachment_store::UploadClaims, String) {
    let state = Arc::new(UploadState {
        directory: std::env::temp_dir().join(format!("direct-upload-{}", uuid::Uuid::new_v4())),
        signing_key: [3; 32],
    });
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let (claims, token) = attachment_store::create_upload_with_limit(
        &state.signing_key,
        "file",
        "large.bin",
        "application/octet-stream",
        MAX_FILE_BYTES + 1,
        now,
        MAX_DIRECT_FILE_BYTES,
    )
    .unwrap();
    (state, claims, token)
}

#[tokio::test]
async fn unknown_peer_cannot_supply_its_own_socket_info_or_trigger_a_body_read() {
    let (state, claims, token) = large_upload();
    async fn unexpected_read() -> Result<axum::body::Bytes, std::io::Error> {
        panic!("body polled")
    }
    let body = Body::from_stream(futures_util::stream::once(unexpected_read()));
    let request = Request::post(format!("/api/attachments/upload/{token}"))
        .header("x-t3-internal-socket-peer", "127.0.0.1")
        .header(header::HOST, "local.ts.net")
        .header(header::CONTENT_LENGTH, claims.size_bytes)
        .body(body)
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(!state.directory.exists());
}

#[tokio::test]
async fn same_large_url_refused_on_proxy_but_streams_on_real_loopback() {
    let (state, claims, token) = large_upload();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let service =
        router(state.clone()).into_make_service_with_connect_info::<crate::auth_http::SocketPeer>();
    let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let request = format!(
        "POST /api/attachments/upload/{token} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
    );
    let mut proxied = TcpStream::connect(address).await.unwrap();
    proxied
        .write_all(
            format!("{request}cf-ray: via-proxy\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    let mut response = String::new();
    proxied.read_to_string(&mut response).await.unwrap();
    assert!(response.starts_with("HTTP/1.1 413"), "{response}");
    assert!(!state.directory.exists());

    let mut direct = TcpStream::connect(address).await.unwrap();
    direct
        .write_all(format!("{request}Content-Length: {}\r\n\r\n", claims.size_bytes).as_bytes())
        .await
        .unwrap();
    let chunk = vec![42; 64 * 1024];
    let mut remaining = claims.size_bytes as usize;
    while remaining != 0 {
        let length = remaining.min(chunk.len());
        direct.write_all(&chunk[..length]).await.unwrap();
        remaining -= length;
    }
    response.clear();
    direct.read_to_string(&mut response).await.unwrap();
    assert!(response.starts_with("HTTP/1.1 204"), "{response}");
    let path =
        crate::attachment_paths::find_by_id(&state.directory, &claims.attachment_id).unwrap();
    assert_eq!(path.metadata().unwrap().len(), claims.size_bytes);
    assert_eq!(std::fs::read_dir(&state.directory).unwrap().count(), 1);
    server.abort();
    std::fs::remove_dir_all(&state.directory).unwrap();
}
