use super::*;

#[test]
fn binds_dial_addresses_to_the_expected_peer() {
    let target = libp2p::PeerId::random();
    let other = libp2p::PeerId::random();
    let transport = "/ip4/192.0.2.1/tcp/4001";
    let relay = format!("{transport}/p2p/{other}");
    assert_eq!(
        target_address(&relay, target, true).unwrap().to_string(),
        format!("{relay}/p2p-circuit/p2p/{target}")
    );
    assert!(target_address(&relay, target, false).is_err());
    assert!(target_address(transport, target, true).is_err());
    assert!(target_address(&format!("{relay}/p2p-circuit/p2p/{other}"), target, true).is_err());
}

#[tokio::test]
async fn shares_one_failed_dial_and_drops_cancelled_open_requests() {
    let (tx, mut requests) = mpsc::channel(OPEN_QUEUE_CAPACITY);
    let (first, first_result) = oneshot::channel();
    let (cancelled, cancelled_result) = oneshot::channel();
    let (second, second_result) = oneshot::channel();
    let (dial_started, started) = oneshot::channel();
    let (finish_dial, finished) = oneshot::channel();

    let dial = async {
        dial_started.send(()).unwrap();
        finished.await.unwrap();
        Err("dial failed".into())
    };
    let queue_requests = async {
        started.await.unwrap();
        tx.send(cancelled).await.unwrap();
        tx.send(second).await.unwrap();
        drop(cancelled_result);
        finish_dial.send(()).unwrap();
    };
    let ((waiting, result), ()) =
        tokio::join!(dial_batch(&mut requests, first, dial), queue_requests);
    let error = result.unwrap_err().to_string();
    assert!(requests.is_empty());
    assert_eq!(waiting.len(), 2);
    for reply in waiting {
        reply.send(Err(io::Error::other(error.clone()))).unwrap();
    }
    for reply in [first_result, second_result] {
        assert_eq!(reply.await.unwrap().unwrap_err().to_string(), "dial failed");
    }
}
