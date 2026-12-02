use std::path::PathBuf;

use conn_contract::{
    SaveTestLoginInput, TestLoginSummaryCreatedBy, UpdateTestLoginInput, from_json,
};
use conn_mcp::TestLoginsPort;
use serde_json::json;

use super::{MAX_LEGACY_BYTES, MAX_LOGINS, TestLoginError, TestLogins, origin, totp};
use crate::{laravel_app::AppHandle, models::TestLogin};

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "conn-test-logins-{label}-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn boot_store(label: &str) -> (TempDir, AppHandle, TestLogins) {
    let dir = TempDir::new(label);
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot laravel app");
    let store = TestLogins::new(app.clone(), &dir.0);
    (dir, app, store)
}

fn input() -> SaveTestLoginInput {
    from_json(json!({
        "url": " https://example.test/login ",
        "username": " admin ",
        "password": " exact password ",
        "label": " Admin ",
        "otpSecret": " OTP "
    }))
    .unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn crud_encrypts_secrets_at_rest_and_round_trips_totp() {
    let (_dir, app, store) = boot_store("crud").await;

    let saved = store
        .save(
            SaveTestLoginInput {
                label: Some("  Admin  ".into()),
                url: "  http://myapp.test/login  ".into(),
                username: "admin@myapp.test".into(),
                password: "super-secret-password".into(),
                otp_secret: Some("  JBSWY3DPEHPK3PXP  ".into()),
            },
            TestLoginSummaryCreatedBy::Agent,
        )
        .await
        .expect("save login");
    assert_eq!(saved.label, "Admin", "label must be trimmed");
    assert_eq!(saved.url, "http://myapp.test/login", "url must be trimmed");
    assert!(saved.has_otp, "has_otp must reflect stored otp_secret");
    assert_eq!(
        saved.created_by,
        TestLoginSummaryCreatedBy::Agent,
        "created_by must round-trip"
    );

    // Verify raw SQLite columns hold ciphertext, never plaintext.
    let (raw_pw, raw_otp) = app
        .scope(async || -> laravel::Result<(String, Option<String>)> {
            let id = saved.id.clone();
            let rows = laravel::db::query!(
                "SELECT password, otp_secret FROM test_logins WHERE login_id = {id}"
            )
            .select()
            .await?;
            let row = rows.first().expect("stored row");
            Ok((row.try_get("password")?, row.try_get("otp_secret")?))
        })
        .await
        .expect("raw sqlite read");
    assert_ne!(
        raw_pw, "super-secret-password",
        "password column must be encrypted at rest"
    );
    assert!(
        !raw_pw.contains("super-secret-password"),
        "plaintext password must not appear in ciphertext"
    );
    let raw_otp = raw_otp.expect("otp_secret stored");
    assert_ne!(
        raw_otp, "JBSWY3DPEHPK3PXP",
        "otp_secret column must be encrypted at rest"
    );

    // Reveal decrypts both fields cleanly.
    let revealed = store.reveal(&saved.id).await.expect("reveal");
    assert_eq!(
        revealed.password, "super-secret-password",
        "decrypted password must match"
    );
    assert_eq!(
        revealed.otp_secret.as_deref(),
        Some("JBSWY3DPEHPK3PXP"),
        "decrypted otp_secret must match"
    );

    // Port TOTP helper computes RFC 6238 code.
    let code =
        TestLoginsPort::totp_code(&store, revealed.otp_secret.as_deref().expect("otp"), 59_000)
            .expect("totp code");
    assert_eq!(code.len(), 6, "default TOTP code has 6 digits");
    let setup = totp::parse_totp_setup("JBSWY3DPEHPK3PXP").expect("totp setup");
    assert_eq!(
        code,
        totp::totp_code(&setup, 59_000),
        "port totp_code matches helper"
    );

    // Update clearing otp_secret sets has_otp = false.
    let updated = store
        .update(UpdateTestLoginInput {
            id: saved.id.clone(),
            label: Some("Staff".into()),
            url: None,
            username: None,
            password: None,
            otp_secret: Some(Some("   ".into())),
        })
        .await
        .expect("update login");
    assert_eq!(updated.label, "Staff", "label updated");
    assert!(!updated.has_otp, "blank otp_secret clears otp");
    let revealed_after = store.reveal(&saved.id).await.expect("reveal after update");
    assert_eq!(
        revealed_after.password, "super-secret-password",
        "untouched password stays intact"
    );
    assert_eq!(
        revealed_after.otp_secret, None,
        "cleared otp_secret reveals as None"
    );

    store.remove(&saved.id).await.expect("remove login");
    assert!(
        matches!(
            store.reveal(&saved.id).await,
            Err(TestLoginError::NotFound(_))
        ),
        "removed login must return NotFound"
    );

    assert_eq!(
        origin::matching_origin(&["myapp.test".into()], "http://www.myapp.test/login"),
        Some("http://www.myapp.test".into()),
        "origin matching strips www and allows http for .test"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn one_shot_legacy_import_preserves_legacy_file_and_never_resurrects_deleted_rows() {
    let dir = TempDir::new("legacy-import");
    let secrets_dir = dir.0.join("secrets");
    let legacy_payload = json!({
        "version": 1,
        "logins": [{
            "id": "legacy-1",
            "label": "Legacy User",
            "url": "https://example.com/login",
            "username": "legacy@example.com",
            "password": "legacy-password",
            "otpSecret": "GEZDGNBVGY3TQOJQ",
            "createdAt": "2026-01-02T03:04:05Z",
            "createdBy": "user"
        }]
    });
    conn_support::secret_store::write(
        &secrets_dir,
        "test-logins",
        legacy_payload.to_string().as_bytes(),
    )
    .expect("write legacy test-logins.bin");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = TestLogins::new(app.clone(), &dir.0);

    let listed = store.list().await.expect("list after import");
    assert_eq!(listed.items.len(), 1, "legacy login must be imported");
    assert_eq!(listed.items[0].id, "legacy-1", "legacy id preserved");
    assert_eq!(
        listed.items[0].created_at, "2026-01-02T03:04:05Z",
        "legacy createdAt preserved"
    );
    assert!(listed.items[0].has_otp, "legacy otp preserved");
    assert!(
        !secrets_dir.join("test-logins.bin").exists(),
        "plaintext legacy test-logins.bin must be retired after verified import"
    );

    let secrets = store.reveal("legacy-1").await.expect("reveal imported");
    assert_eq!(
        secrets.password, "legacy-password",
        "imported password decrypts cleanly"
    );
    assert_eq!(
        secrets.otp_secret.as_deref(),
        Some("GEZDGNBVGY3TQOJQ"),
        "imported otp_secret decrypts cleanly"
    );

    // Delete the imported row and simulate a full server restart.
    store.remove("legacy-1").await.expect("remove imported");
    app.shutdown().await;

    let rebooted = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("reboot app");
    let reopened = TestLogins::new(rebooted.clone(), &dir.0);
    let after_restart = reopened.list().await.expect("list after restart");
    assert!(
        after_restart.items.is_empty(),
        "deleted login must not be resurrected from legacy file on restart"
    );
    rebooted.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn save_update_reveal_remove_keep_order_and_exact_secrets_across_restarts() {
    let (dir, app, store) = boot_store("order-and-restart").await;
    assert!(store.list().await.unwrap().items.is_empty());

    let first = store
        .save(input(), TestLoginSummaryCreatedBy::User)
        .await
        .unwrap();
    let second = store
        .save(input(), TestLoginSummaryCreatedBy::Agent)
        .await
        .unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(first.label, "Admin");
    assert_eq!(first.url, "https://example.test/login");
    assert_eq!(first.username, " admin ");
    assert!(first.has_otp);

    app.shutdown().await;
    let rebooted = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("reboot app");
    let reopened = TestLogins::new(rebooted.clone(), &dir.0);
    assert_eq!(
        reopened.list().await.unwrap().items,
        vec![first.clone(), second.clone()]
    );
    let secrets = reopened.reveal(&first.id).await.unwrap();
    assert_eq!(secrets.password, " exact password ");
    assert_eq!(secrets.otp_secret.as_deref(), Some("OTP"));

    let next = reopened
        .update(
            from_json(json!({
                "id": first.id,
                "label": " New ",
                "url": " localhost ",
                "password": "",
                "otpSecret": null
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(next.created_at, first.created_at);
    assert_eq!(next.created_by, first.created_by);
    assert_eq!(next.label, "New");
    assert_eq!(next.url, "localhost");
    assert_eq!(next.username, first.username);
    assert!(!next.has_otp);
    assert_eq!(reopened.reveal(&first.id).await.unwrap().password, "");

    let listed = reopened.list().await.unwrap();
    assert_eq!(listed.items, vec![next, second.clone()]);
    assert!(!serde_json::to_string(&listed).unwrap().contains("password"));

    reopened.remove(&first.id).await.unwrap();
    for error in [
        reopened.remove(&first.id).await.unwrap_err(),
        reopened.reveal(&first.id).await.unwrap_err(),
        reopened
            .update(from_json(json!({"id": first.id})).unwrap())
            .await
            .unwrap_err(),
    ] {
        assert_eq!(
            error.to_contract(),
            json!({"_tag": "TestLoginNotFoundError", "id": first.id})
        );
    }
    assert_eq!(reopened.list().await.unwrap().items, vec![second]);
    rebooted.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn concurrent_saves_preserve_both_entries() {
    let (_dir, app, store) = boot_store("concurrent").await;
    let (a, b) = tokio::join!(
        store.save(input(), TestLoginSummaryCreatedBy::User),
        store.save(input(), TestLoginSummaryCreatedBy::Agent)
    );
    let ids: Vec<_> = store
        .list()
        .await
        .unwrap()
        .items
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&a.unwrap().id));
    assert!(ids.contains(&b.unwrap().id));
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn reads_t3_records_and_refuses_corruption_without_overwriting_it() {
    let dir = TempDir::new("t3-valid");
    let record = json!({
        "version": 1,
        "logins": [{
            "id": "legacy",
            "label": "",
            "url": "localhost",
            "username": "u",
            "password": "p",
            "otpSecret": null,
            "createdAt": "2026-11-16T00:00:00.000Z",
            "createdBy": "user"
        }]
    });
    conn_support::secret_store::write(
        &dir.0.join("secrets"),
        "test-logins",
        record.to_string().as_bytes(),
    )
    .unwrap();
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = TestLogins::new(app.clone(), &dir.0);
    assert_eq!(store.list().await.unwrap().items[0].id, "legacy");
    app.shutdown().await;

    for (idx, bytes) in [
        b"broken".as_slice(),
        b"{\"version\":2,\"logins\":[]}",
        b"{\"version\":1,\"logins\":[{}]}",
        br#"{"version":1,"logins":[{"id":"legacy","label":"","url":"localhost","username":"u","password":"p","createdAt":"2026-11-16T00:00:00.000Z","createdBy":"user"}]}"#,
    ]
    .into_iter()
    .enumerate()
    {
        let dir = TempDir::new(&format!("t3-corrupt-{idx}"));
        conn_support::secret_store::write(&dir.0.join("secrets"), "test-logins", bytes).unwrap();
        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");
        let store = TestLogins::new(app.clone(), &dir.0);
        assert_eq!(
            store.list().await.unwrap_err().to_contract(),
            json!({"_tag": "TestLoginStoreError"})
        );
        assert!(
            store
                .save(input(), TestLoginSummaryCreatedBy::Agent)
                .await
                .is_err()
        );
        assert_eq!(
            conn_support::secret_store::read(&dir.0.join("secrets"), "test-logins")
                .unwrap()
                .unwrap(),
            bytes
        );
        app.shutdown().await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn refuses_full_or_oversized_stores_without_changing_them() {
    let dir = TempDir::new("full");
    let logins: Vec<_> = (0..MAX_LOGINS)
        .map(|i| {
            json!({
                "id": format!("legacy-{i}"),
                "label": "",
                "url": "localhost",
                "username": "u",
                "password": "p",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:00.000Z",
                "createdBy": "user"
            })
        })
        .collect();
    let full = json!({"version": 1, "logins": logins}).to_string();
    conn_support::secret_store::write(&dir.0.join("secrets"), "test-logins", full.as_bytes())
        .unwrap();
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = TestLogins::new(app.clone(), &dir.0);
    assert_eq!(store.list().await.unwrap().items.len(), MAX_LOGINS);
    assert!(
        store
            .save(input(), TestLoginSummaryCreatedBy::Agent)
            .await
            .is_err()
    );
    assert!(
        !dir.0.join("secrets/test-logins.bin").exists(),
        "plaintext legacy test-logins.bin must be retired after verified import"
    );
    assert_eq!(store.list().await.unwrap().items.len(), MAX_LOGINS);
    app.shutdown().await;

    let oversized_dir = TempDir::new("oversized");
    conn_support::secret_store::write(
        &oversized_dir.0.join("secrets"),
        "test-logins",
        b"placeholder",
    )
    .unwrap();
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(oversized_dir.0.join("secrets/test-logins.bin"))
        .unwrap();
    file.set_len(MAX_LEGACY_BYTES + 1).unwrap();
    let oversized_app = AppHandle::boot_with_options(&oversized_dir.0, None, None)
        .await
        .expect("boot app");
    let oversized_store = TestLogins::new(oversized_app.clone(), &oversized_dir.0);
    assert!(oversized_store.list().await.is_err());
    assert!(
        oversized_store
            .save(input(), TestLoginSummaryCreatedBy::Agent)
            .await
            .is_err()
    );
    assert_eq!(file.metadata().unwrap().len(), MAX_LEGACY_BYTES + 1);
    drop(file);
    oversized_app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn test_login_model_debug_redacts_password_and_otp_secret() {
    let (_dir, app, store) = boot_store("debug-redaction").await;
    let saved = store
        .save(
            SaveTestLoginInput {
                label: Some("Admin".into()),
                url: "https://example.test/login".into(),
                username: "admin@example.test".into(),
                password: "super-secret-password-xyz".into(),
                otp_secret: Some("JBSWY3DPEHPK3PXP".into()),
            },
            TestLoginSummaryCreatedBy::User,
        )
        .await
        .expect("save login");

    let model = app
        .scope(async || {
            let id = saved.id.clone();
            TestLogin::query()
                .filter(TestLogin::login_id.eq(id))
                .first()
                .await
        })
        .await
        .expect("query TestLogin")
        .expect("stored TestLogin");

    let debug = format!("{model:?}");
    assert!(
        debug.contains("[redacted]"),
        "TestLogin Debug output must contain [redacted], got: {debug}"
    );
    assert!(
        !debug.contains("super-secret-password-xyz"),
        "TestLogin Debug output must never contain plaintext password"
    );
    assert!(
        !debug.contains("JBSWY3DPEHPK3PXP"),
        "TestLogin Debug output must never contain plaintext otp_secret"
    );
    app.shutdown().await;
}

/// T3's `matchingOrigin`, `parseSavedUrl`, `parseTotpSetup` and `totpCode`
/// (recorded once from T3's code).
#[test]
fn fill_rules_match_t3s_functions() {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("credential-cases.json")).expect("T3 cases");
    assert_eq!(cases.len(), 299, "expected all 299 T3 parity cases");
    for case in cases {
        let actual = match case["kind"].as_str().expect("kind") {
            "origin" => {
                let saved: Vec<String> =
                    serde_json::from_value(case["saved"].clone()).expect("saved");
                serde_json::json!(origin::matching_origin(
                    &saved,
                    case["tab"].as_str().expect("tab")
                ))
            }
            "savedHost" => serde_json::json!(
                origin::parse_saved_url(case["saved"].as_str().expect("saved")).map(|t| t.host)
            ),
            "totp" => serde_json::json!(
                totp::parse_totp_setup(case["setup"].as_str().expect("setup"))
                    .map(|setup| totp::totp_code(&setup, case["now"].as_u64().expect("now")))
            ),
            other => panic!("unknown case {other}"),
        };
        assert_eq!(actual, case["expected"], "{case}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn corrupt_ciphertext_row_is_skipped_in_list_while_healthy_rows_succeed() {
    let (_dir, app, store) = boot_store("corrupt-row").await;
    let healthy = store
        .save(input(), TestLoginSummaryCreatedBy::User)
        .await
        .expect("save healthy");
    let corrupt = store
        .save(input(), TestLoginSummaryCreatedBy::User)
        .await
        .expect("save corrupt");

    let corrupt_id = corrupt.id.clone();
    app.scope(async || {
        laravel::db::query!(
            "UPDATE test_logins SET password = 'not-valid-ciphertext' WHERE login_id = {corrupt_id}"
        )
        .update()
        .await
    })
    .await
    .expect("corrupt password ciphertext");

    let listed = store
        .list()
        .await
        .expect("list must succeed by skipping the undecryptable row");
    assert_eq!(listed.items.len(), 1);
    assert_eq!(listed.items[0].id, healthy.id);

    // Corrupt row must still be removable directly by SQL without decrypting it first!
    store
        .remove(&corrupt.id)
        .await
        .expect("corrupt ciphertext row must be removable so it never stays stuck against the cap");
    assert!(
        matches!(
            store.remove(&corrupt.id).await,
            Err(TestLoginError::NotFound(_))
        ),
        "second remove of deleted corrupt row must return NotFound"
    );

    // Store/DB errors (e.g. closed pool) must propagate Err rather than returning an empty list.
    app.shutdown().await;
    assert!(
        matches!(store.list().await, Err(TestLoginError::Store)),
        "DB/pool error during list() must propagate TestLoginError::Store"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn lingering_legacy_test_logins_file_is_removed_on_restart_when_marker_exists() {
    let dir = TempDir::new("lingering-legacy");
    let secrets_dir = dir.0.join("secrets");
    let legacy_file = secrets_dir.join("test-logins.bin");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = TestLogins::new(app.clone(), &dir.0);
    // First list records the legacy_imports marker.
    assert!(store.list().await.expect("list").items.is_empty());
    app.shutdown().await;

    // Simulate a crash that left test-logins.bin behind after legacy_imports was recorded.
    conn_support::secret_store::write(&secrets_dir, "test-logins", br#"{"version":1,"logins":[]}"#)
        .expect("write lingering file");
    assert!(legacy_file.exists());

    let rebooted = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("reboot");
    let reopened = TestLogins::new(rebooted.clone(), &dir.0);
    assert!(
        reopened
            .list()
            .await
            .expect("list after reboot")
            .items
            .is_empty()
    );
    assert!(
        !legacy_file.exists(),
        "lingering plaintext test-logins.bin must be removed when marker is already recorded"
    );
    rebooted.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_import_hitting_capacity_withholds_marker_and_retains_file_until_room_opens() {
    let dir = TempDir::new("legacy-capacity-retain");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");

    // Pre-populate MAX_LOGINS - 1 rows directly in app.sqlite WITHOUT recording legacy_imports.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let enc = laravel::crypt::encrypt_string("pw")?;
            let now = laravel::time::Timestamp::now();
            for i in 0..(MAX_LOGINS - 1) {
                let id = format!("existing-{i}");
                laravel::db::query!(
                    tx,
                    "INSERT INTO test_logins (login_id, label, url, username, password, created_by, created_at_iso, created_at, updated_at) \
                     VALUES ({id}, 'pre', 'https://example.test', 'u', {enc}, 'user', '2026-01-01T00:00:00Z', {now}, {now})"
                )
                .insert()
                .await?;
            }
            Ok(())
        })
        .await
    })
    .await
    .expect("seed existing logins");

    // Place 2 legacy logins in test-logins.bin: only 1 fits before MAX_LOGINS is hit!
    let legacy_payload = json!({
        "version": 1,
        "logins": [
            {
                "id": "legacy-fit",
                "label": "Fits",
                "url": "https://example.test",
                "username": "u1",
                "password": "p1",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:00.000Z",
                "createdBy": "user"
            },
            {
                "id": "legacy-overflow",
                "label": "Overflow",
                "url": "https://example.test",
                "username": "u2",
                "password": "p2",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:01.000Z",
                "createdBy": "user"
            }
        ]
    });
    let legacy_file = dir.0.join("secrets").join("test-logins.bin");
    conn_support::secret_store::write(
        &dir.0.join("secrets"),
        "test-logins",
        legacy_payload.to_string().as_bytes(),
    )
    .expect("write legacy file");

    let store = TestLogins::new(app.clone(), &dir.0);
    let listed = store.list().await.expect("list at capacity");
    assert_eq!(listed.items.len(), MAX_LOGINS);
    assert!(
        listed.items.iter().any(|item| item.id == "legacy-fit"),
        "first legacy login that fit should be imported"
    );
    assert!(
        !listed.items.iter().any(|item| item.id == "legacy-overflow"),
        "overflow legacy login must wait for capacity"
    );
    assert!(
        legacy_file.exists(),
        "test-logins.bin MUST NOT be unlinked when legacy logins remain unimported"
    );
    let marker_exists = app
        .scope(async || {
            let rows = laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source = 'test_logins'"
            )
            .select()
            .await?;
            Ok::<bool, laravel::Error>(!rows.is_empty())
        })
        .await
        .expect("check legacy_imports");
    assert!(
        !marker_exists,
        "legacy_imports('test_logins') MUST NOT be marked when capacity stopped import"
    );

    // Free one slot by deleting an existing login (and also delete `legacy-fit` to verify
    // it is NOT resurrected when `legacy-overflow` imports!).
    store.remove("existing-0").await.expect("remove existing-0");
    store.remove("legacy-fit").await.expect("remove legacy-fit");

    let after_room = store.list().await.expect("list after freeing capacity");
    assert_eq!(after_room.items.len(), MAX_LOGINS - 1);
    assert!(
        after_room
            .items
            .iter()
            .any(|item| item.id == "legacy-overflow"),
        "remaining legacy login must import once room opens"
    );
    assert!(
        !after_room.items.iter().any(|item| item.id == "legacy-fit"),
        "deleted legacy login must not resurrect on retry"
    );
    assert!(
        !legacy_file.exists(),
        "test-logins.bin must retire once all legacy logins have imported"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn busy_wal_reader_retains_legacy_test_logins_file_until_checkpoint_succeeds() {
    let dir = TempDir::new("wal-checkpoint-busy");
    let legacy_payload = json!({
        "version": 1,
        "logins": [{
            "id": "legacy-wal",
            "label": "WAL",
            "url": "https://example.test",
            "username": "u",
            "password": "p",
            "otpSecret": null,
            "createdAt": "2026-11-16T00:00:00.000Z",
            "createdBy": "user"
        }]
    });
    let legacy_file = dir.0.join("secrets").join("test-logins.bin");
    conn_support::secret_store::write(
        &dir.0.join("secrets"),
        "test-logins",
        legacy_payload.to_string().as_bytes(),
    )
    .expect("write legacy file");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");

    // Open an independent read transaction on app.sqlite BEFORE the import writes frames to WAL,
    // holding the WAL read mark so PRAGMA wal_checkpoint(PASSIVE) cannot checkpoint new frames.
    let reader = rusqlite::Connection::open(app.db_path()).expect("open reader");
    reader
        .execute_batch("BEGIN TRANSACTION; SELECT COUNT(*) FROM test_logins;")
        .expect("hold wal read snapshot");

    let store = TestLogins::new(app.clone(), &dir.0);
    let listed = store.list().await.expect("list while reader active");
    assert_eq!(listed.items.len(), 1);
    assert_eq!(listed.items[0].id, "legacy-wal");
    assert!(
        legacy_file.exists(),
        "legacy file MUST be retained when WAL checkpoint cannot flush new frames past active reader"
    );

    // Release the reader and reopen: durable checkpoint now succeeds and retires the legacy file.
    reader.execute_batch("COMMIT;").expect("release reader");
    drop(reader);
    let reopened = TestLogins::new(app.clone(), &dir.0);
    assert_eq!(
        reopened
            .list()
            .await
            .expect("list after release")
            .items
            .len(),
        1
    );
    assert!(
        !legacy_file.exists(),
        "legacy file must retire once WAL checkpoint completes cleanly"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn upgrading_from_596_test_logins_marker_retains_legacy_file_untouched() {
    let dir = TempDir::new("upgrade-596-marker-retain");
    let legacy_payload = json!({
        "version": 1,
        "logins": [{
            "id": "skipped-in-596",
            "label": "Skipped",
            "url": "https://example.test",
            "username": "u",
            "password": "p",
            "otpSecret": null,
            "createdAt": "2026-11-16T00:00:00.000Z",
            "createdBy": "user"
        }]
    });
    let legacy_file = dir.0.join("secrets").join("test-logins.bin");
    conn_support::secret_store::write(
        &dir.0.join("secrets"),
        "test-logins",
        legacy_payload.to_string().as_bytes(),
    )
    .expect("write legacy file");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    // Simulate #596 unversioned marker without `test_logins_v2`.
    app.scope(async || {
        laravel::db::query!(
            "INSERT INTO legacy_imports (source, imported_at_ms) VALUES ('test_logins', 1)"
        )
        .insert()
        .await
    })
    .await
    .expect("seed #596 test_logins marker");

    let store = TestLogins::new(app.clone(), &dir.0);
    let listed = store.list().await.expect("list after #596 upgrade");
    assert!(
        listed.items.is_empty(),
        "pre-existing #596 marker must not re-import deleted logins"
    );
    assert!(
        legacy_file.exists(),
        "pre-existing #596 unversioned marker MUST NOT unlink test-logins.bin on upgrade"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_import_repairs_existing_row_marker_atomically_and_roundtrips_secrets() {
    let dir = TempDir::new("legacy-atomic-marker-repair");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");

    // Pre-populate MAX_LOGINS - 1 rows including `existing-in-legacy` WITHOUT any per-login marker.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let enc = laravel::crypt::encrypt_string("pre-pw")?;
            let now = laravel::time::Timestamp::now();
            laravel::db::query!(
                tx,
                "INSERT INTO test_logins (login_id, label, url, username, password, created_by, created_at_iso, created_at, updated_at) \
                 VALUES ('existing-in-legacy', 'pre', 'https://example.test', 'u0', {enc}, 'user', '2026-01-01T00:00:00Z', {now}, {now})"
            )
            .insert()
            .await?;
            for i in 0..(MAX_LOGINS - 2) {
                let id = format!("filler-{i}");
                laravel::db::query!(
                    tx,
                    "INSERT INTO test_logins (login_id, label, url, username, password, created_by, created_at_iso, created_at, updated_at) \
                     VALUES ({id}, 'filler', 'https://example.test', 'u', {enc}, 'user', '2026-01-01T00:00:00Z', {now}, {now})"
                )
                .insert()
                .await?;
            }
            Ok(())
        })
        .await
    })
    .await
    .expect("seed existing logins");

    let legacy_payload = json!({
        "version": 1,
        "logins": [
            {
                "id": "existing-in-legacy",
                "label": "Pre Existing",
                "url": "https://example.test",
                "username": "u0",
                "password": "pre-pw",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:00.000Z",
                "createdBy": "user"
            },
            {
                "id": "legacy-with-otp",
                "label": "With OTP",
                "url": "https://example.test",
                "username": "u1",
                "password": "secret-password-1",
                "otpSecret": "JBSWY3DPEHPK3PXP",
                "createdAt": "2026-11-16T00:00:01.000Z",
                "createdBy": "agent"
            },
            {
                "id": "legacy-overflow",
                "label": "Overflow",
                "url": "https://example.test",
                "username": "u2",
                "password": "secret-password-2",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:02.000Z",
                "createdBy": "user"
            }
        ]
    });
    let legacy_file = dir.0.join("secrets").join("test-logins.bin");
    conn_support::secret_store::write(
        &dir.0.join("secrets"),
        "test-logins",
        legacy_payload.to_string().as_bytes(),
    )
    .expect("write legacy file");

    let store = TestLogins::new(app.clone(), &dir.0);
    let listed = store.list().await.expect("list at capacity");
    assert_eq!(listed.items.len(), MAX_LOGINS);
    assert!(
        legacy_file.exists(),
        "file must stay while overflow remains"
    );

    // Verify encrypted password + otp_secret inserted inside transaction roundtrip via reveal().
    let secrets = store
        .reveal("legacy-with-otp")
        .await
        .expect("reveal otp login");
    assert_eq!(secrets.password, "secret-password-1");
    assert_eq!(secrets.otp_secret.as_deref(), Some("JBSWY3DPEHPK3PXP"));

    // Delete `existing-in-legacy`: because its missing per-login marker was repaired atomically
    // during the first pass, retrying must import `legacy-overflow` WITHOUT resurrecting
    // `existing-in-legacy`.
    store
        .remove("existing-in-legacy")
        .await
        .expect("remove existing-in-legacy");

    let after = store.list().await.expect("list after room opens");
    assert_eq!(after.items.len(), MAX_LOGINS);
    assert!(
        after.items.iter().any(|item| item.id == "legacy-overflow"),
        "overflow login must import once capacity opens"
    );
    assert!(
        !after
            .items
            .iter()
            .any(|item| item.id == "existing-in-legacy"),
        "deleted already-present login must NOT resurrect after marker repair"
    );
    assert!(
        !legacy_file.exists(),
        "test-logins.bin must retire once all logins are accounted for"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn save_enforces_max_logins_atomically_under_sqlite_write_lock() {
    let dir = TempDir::new("save-capacity-atomic-lock");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = TestLogins::new(app.clone(), &dir.0);
    // Mark legacy import complete first so save() goes directly into its write transaction.
    assert!(store.list().await.expect("initial list").items.is_empty());

    // Pre-populate MAX_LOGINS - 1 rows in app.sqlite.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let enc = laravel::crypt::encrypt_string("pw")?;
            let now = laravel::time::Timestamp::now();
            for i in 0..(MAX_LOGINS - 1) {
                let id = format!("seed-{i}");
                laravel::db::query!(
                    tx,
                    "INSERT INTO test_logins (login_id, label, url, username, password, created_by, created_at_iso, created_at, updated_at) \
                     VALUES ({id}, 'seed', 'https://example.test', 'u', {enc}, 'user', '2026-01-01T00:00:00Z', {now}, {now})"
                )
                .insert()
                .await?;
            }
            Ok(())
        })
        .await
    })
    .await
    .expect("seed MAX_LOGINS - 1 rows");

    let final_enc = app
        .scope(async || laravel::crypt::encrypt_string("final-pw"))
        .await
        .expect("encrypt final password");

    // Hold SQLite's RESERVED write lock on an independent connection while spawning `store.save`.
    let writer = rusqlite::Connection::open(app.db_path()).expect("open sqlite writer");
    writer
        .execute_batch("BEGIN IMMEDIATE;")
        .expect("acquire sqlite write lock");

    let save_store = store.clone();
    let save_task = tokio::spawn(async move {
        save_store
            .save(input(), TestLoginSummaryCreatedBy::User)
            .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    assert!(
        !save_task.is_finished(),
        "save() must acquire SQLite's write lock BEFORE checking COUNT(*)"
    );

    // Fill the final slot inside the held write transaction and commit.
    let now_rfc3339 = laravel::time::Timestamp::now().to_string();
    writer
        .execute(
            "INSERT INTO test_logins (login_id, label, url, username, password, created_by, created_at_iso, created_at, updated_at) \
             VALUES (?1, 'winner', 'https://example.test', 'u', ?2, 'user', '2026-01-01T00:00:00Z', ?3, ?3)",
            rusqlite::params!["slot-winner", final_enc, now_rfc3339],
        )
        .expect("insert final row");
    writer.execute_batch("COMMIT;").expect("commit final row");
    drop(writer);

    // Now save() acquires the write lock, observes COUNT(*) == MAX_LOGINS, and MUST refuse!
    let save_result = save_task.await.expect("save task join");
    assert!(
        matches!(save_result, Err(TestLoginError::Store)),
        "save() MUST fail when a concurrent SQLite writer took the final slot, got {save_result:?}"
    );
    assert_eq!(
        store.list().await.expect("list after race").items.len(),
        MAX_LOGINS,
        "total logins must never exceed MAX_LOGINS"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_save_and_partial_legacy_import_across_handles_never_exceed_max_logins() {
    let dir = TempDir::new("save-import-race");
    let app1 = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app1");
    let app2 = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app2");

    // Pre-populate MAX_LOGINS - 1 rows WITHOUT setting `legacy_imports`.
    app1.scope(async || {
        laravel::db::transaction(async |tx| {
            let enc = laravel::crypt::encrypt_string("pw")?;
            let now = laravel::time::Timestamp::now();
            for i in 0..(MAX_LOGINS - 1) {
                let id = format!("pre-{i}");
                laravel::db::query!(
                    tx,
                    "INSERT INTO test_logins (login_id, label, url, username, password, created_by, created_at_iso, created_at, updated_at) \
                     VALUES ({id}, 'pre', 'https://example.test', 'u', {enc}, 'user', '2026-01-01T00:00:00Z', {now}, {now})"
                )
                .insert()
                .await?;
            }
            Ok(())
        })
        .await
    })
    .await
    .expect("seed pre rows");

    let legacy_payload = json!({
        "version": 1,
        "logins": [
            {
                "id": "legacy-race-1",
                "label": "Legacy 1",
                "url": "https://example.test",
                "username": "u1",
                "password": "p1",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:00.000Z",
                "createdBy": "user"
            },
            {
                "id": "legacy-race-2",
                "label": "Legacy 2",
                "url": "https://example.test",
                "username": "u2",
                "password": "p2",
                "otpSecret": null,
                "createdAt": "2026-11-16T00:00:01.000Z",
                "createdBy": "user"
            }
        ]
    });
    let legacy_file = dir.0.join("secrets").join("test-logins.bin");
    conn_support::secret_store::write(
        &dir.0.join("secrets"),
        "test-logins",
        legacy_payload.to_string().as_bytes(),
    )
    .expect("write legacy file");

    let store1 = TestLogins::new(app1.clone(), &dir.0);
    let store2 = TestLogins::new(app2.clone(), &dir.0);

    let mut save_input = input();
    save_input.password = "race-secret-pw".into();
    save_input.otp_secret = Some("JBSWY3DPEHPK3PXP".into());

    let (list_res, save_res) = tokio::join!(
        store1.list(),
        store2.save(save_input, TestLoginSummaryCreatedBy::Agent),
    );
    list_res.expect("list/partial import succeeds");

    let final_items = store1.list().await.expect("final list").items;
    assert_eq!(
        final_items.len(),
        MAX_LOGINS,
        "concurrent save() and partial legacy import across handles must NEVER exceed MAX_LOGINS"
    );
    if let Ok(saved) = save_res {
        let revealed = store2
            .reveal(&saved.id)
            .await
            .expect("reveal saved login secrets");
        assert_eq!(revealed.password, "race-secret-pw");
        assert_eq!(revealed.otp_secret.as_deref(), Some("JBSWY3DPEHPK3PXP"));
    }
    assert!(
        legacy_file.exists(),
        "test-logins.bin must stay retained while at least one legacy login could not fit"
    );
    app1.shutdown().await;
    app2.shutdown().await;
}
