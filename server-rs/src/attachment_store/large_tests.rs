use super::*;
use serde_json::{json, Value};

#[test]
fn direct_limit_is_file_only_and_claims_keep_the_real_size() {
    let upload = |kind, mime, size| {
        create_upload_with_limit(b"test", kind, "x.bin", mime, size, 0, MAX_DIRECT_FILE_BYTES)
    };
    let default = |size| {
        create_upload(
            b"test",
            "file",
            "x.bin",
            "application/octet-stream",
            size,
            0,
        )
    };
    assert!(default(MAX_FILE_BYTES).is_ok());
    assert!(default(MAX_FILE_BYTES + 1).is_err());
    for size in [1, MAX_FILE_BYTES, MAX_FILE_BYTES + 1, MAX_DIRECT_FILE_BYTES] {
        let (_, token) = upload("file", "application/octet-stream", size).unwrap();
        let claims = verify_upload(b"test", &token, 1).unwrap();
        assert_eq!(claims.size_bytes, size);
        assert!(serde_json::to_value(claims)
            .unwrap()
            .get("fullSizeBytes")
            .is_none());
    }
    for size in [0, MAX_DIRECT_FILE_BYTES + 1, u64::MAX] {
        assert!(upload("file", "application/octet-stream", size).is_err());
    }
    assert!(upload("image", "image/png", MAX_IMAGE_BYTES).is_ok());
    assert!(upload("image", "image/png", MAX_IMAGE_BYTES + 1).is_err());
    assert!(upload("image", "image/tiff", 1).is_err());
}

fn file(size: u64) -> Value {
    json!({"type":"file", "name":"x.bin", "mimeType":"application/octet-stream", "id":"file-id", "sizeBytes":size})
}

#[test]
fn compatibility_sizes_round_trip_without_changing_small_files() {
    for size in [1, MAX_FILE_BYTES, MAX_FILE_BYTES + 1, MAX_DIRECT_FILE_BYTES] {
        let parsed: Attachment = serde_json::from_value(file(size)).unwrap();
        let encoded = serde_json::to_value(parsed).unwrap();
        let mut expected = file(size.min(MAX_FILE_BYTES));
        if size > MAX_FILE_BYTES {
            expected["fullSizeBytes"] = json!(size);
        }
        assert_eq!(encoded, expected);
        assert_eq!(
            serde_json::from_value::<Attachment>(encoded)
                .unwrap()
                .size_bytes,
            size
        );
    }
}

#[test]
fn malformed_or_inconsistent_sizes_are_rejected_on_decode() {
    for invalid in [file(0), file(MAX_DIRECT_FILE_BYTES + 1)] {
        assert!(serde_json::from_value::<Attachment>(invalid).is_err());
    }
    for full in [
        Value::Null,
        json!(-1),
        json!(1.25),
        json!("100000000"),
        json!(MAX_FILE_BYTES),
        json!(MAX_DIRECT_FILE_BYTES + 1),
    ] {
        let mut wire = file(MAX_FILE_BYTES);
        wire["fullSizeBytes"] = full;
        assert!(serde_json::from_value::<Attachment>(wire).is_err());
    }
    let mut mismatched = file(10);
    mismatched["fullSizeBytes"] = json!(MAX_DIRECT_FILE_BYTES);
    assert!(serde_json::from_value::<Attachment>(mismatched).is_err());
    let mut image = json!({"type":"image", "name":"x.png", "id":"x", "mimeType":"image/png", "sizeBytes":MAX_IMAGE_BYTES});
    assert!(serde_json::from_value::<Attachment>(image.clone()).is_ok());
    image["fullSizeBytes"] = json!(MAX_DIRECT_FILE_BYTES);
    assert!(serde_json::from_value::<Attachment>(image.clone()).is_err());
    image.as_object_mut().unwrap().remove("fullSizeBytes");
    image["sizeBytes"] = json!(MAX_IMAGE_BYTES + 1);
    assert!(serde_json::from_value::<Attachment>(image).is_err());
}

#[tokio::test]
async fn claims_check_actual_length_and_rollback_keeps_the_retry_source() {
    let dir = std::env::temp_dir().join(format!("large-claim-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let id = pending_id(Some("bin"));
    let path = dir.join(format!("{id}.bin"));
    let pending = fs::File::create(&path).unwrap();
    let mut raw = file(MAX_FILE_BYTES);
    raw["fullSizeBytes"] = json!(MAX_FILE_BYTES + 1);
    raw["id"] = json!(id);
    let items = vec![serde_json::from_value::<Attachment>(raw).unwrap()];
    pending.set_len(MAX_FILE_BYTES).unwrap();
    assert!(claim_for_send(&dir, "thread", &items).await.is_err());
    pending.set_len(MAX_FILE_BYTES + 1).unwrap();
    drop(pending);
    let (claimed, guard) = claim_for_send(&dir, "thread", &items).await.unwrap();
    let encoded = serde_json::to_value(&claimed[0]).unwrap();
    assert_eq!(encoded["sizeBytes"], MAX_FILE_BYTES);
    assert_eq!(encoded["fullSizeBytes"], MAX_FILE_BYTES + 1);
    assert!(find_by_id(&dir, &claimed[0].id).is_some());
    let mut misreported = claimed[0].clone();
    misreported.size_bytes = MAX_FILE_BYTES;
    misreported.name = "other.txt".into();
    assert!(claim(&dir, "thread", &[misreported]).is_err());
    drop(guard);
    assert!(find_by_id(&dir, &claimed[0].id).is_none());
    assert!(path.exists());
    fs::remove_dir_all(dir).unwrap();
}
