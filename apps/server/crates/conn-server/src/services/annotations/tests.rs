//! Parity tests for `Annotations` (including cases from `apps/server/src/annotations/AnnotationStore.test.ts`).

use std::{path::PathBuf, sync::Arc};

use conn_contract::{AnnotationCapture, AnnotationRemoveInputScope, from_json};
use conn_engine::BoxFuture;
use conn_mcp::AnnotationsPort;
use serde_json::{Value, json};

use super::{
    AnnotationError, Annotations, MAX_SCREENSHOT_BYTES, MAX_TOMBSTONES, ProjectLookup,
    is_annotation_id,
};
use crate::{
    laravel_app::AppHandle,
    services::clock::{SystemClock, TestClock},
};

const PROJECT: &str = "project:annotations";
const OTHER: &str = "project:other";

#[derive(Debug)]
struct Known;

impl ProjectLookup for Known {
    fn exists(&self, project_id: String) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async move { Ok(project_id == PROJECT || project_id == OTHER) })
    }
}

#[derive(Debug)]
struct FixedProjects(Vec<String>);

impl ProjectLookup for FixedProjects {
    fn exists(&self, project_id: String) -> BoxFuture<'_, Result<bool, String>> {
        let exists = self.0.iter().any(|p| p == &project_id);
        Box::pin(std::future::ready(Ok(exists)))
    }
}

#[derive(Debug)]
struct Any;

impl ProjectLookup for Any {
    fn exists(&self, _project_id: String) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async { Ok(true) })
    }
}

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "conn-annotations-{name}-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn open(dir: &std::path::Path) -> (AppHandle, Annotations) {
    let app = AppHandle::boot_with_options(dir, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(app.clone(), dir, Arc::new(SystemClock), Arc::new(Known));
    (app, store)
}

async fn store(name: &str) -> (AppHandle, Annotations, Dir) {
    let dir = Dir::new(name);
    let (app, store) = open(&dir.0).await;
    (app, store, dir)
}

fn capture(id: &str) -> AnnotationCapture {
    with_comment(id, "Make it bigger")
}

fn with_comment(id: &str, comment: &str) -> AnnotationCapture {
    from_json(json!({"id": id, "comment": comment})).expect("capture")
}

fn rich_capture(id: &str, comment: &str, screenshot: Option<&str>) -> AnnotationCapture {
    let mut value = json!({
        "id": id,
        "comment": comment,
        "source": "browser",
        "url": "http://localhost:3000/dashboard",
        "element": "button.save"
    });
    if let Some(shot) = screenshot {
        value["screenshot"] = json!(shot);
    }
    from_json(value).expect("annotation capture")
}

fn ids(list: &Value) -> Vec<String> {
    list["annotations"]
        .as_array()
        .expect("list")
        .iter()
        .map(|a| a["id"].as_str().unwrap_or_default().to_owned())
        .collect()
}

#[tokio::test(flavor = "current_thread")]
async fn atomic_claim_monotonic_numbering_question_release_and_screenshots() {
    let dir = Dir::new("lifecycle");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let clock = Arc::new(TestClock::new(1_700_000_000_000));
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        clock.clone(),
        Arc::new(FixedProjects(vec!["proj:one".into()])),
    );

    let mut sub = store.subscribe("proj:one").await.expect("subscribe");
    let initial = sub
        .recv()
        .await
        .expect("initial snapshot")
        .expect("ok list");
    assert_eq!(initial, json!({"annotations": []}), "starts empty");

    // Create #1 with a tiny PNG screenshot.
    let png = "data:image/png;base64,iVBORw0KGgo=";
    let created1 = store
        .create(
            "proj:one",
            rich_capture("note-1", "Fix button alignment", Some(png)),
        )
        .await
        .expect("create #1");
    assert_eq!(created1["number"], 1, "first annotation gets #1");
    assert_eq!(created1["status"], "todo", "starts as todo");
    assert_eq!(created1["hasScreenshot"], true, "records screenshot");
    let shot_path = AnnotationsPort::screenshot_path(&store, "proj:one", "note-1".into())
        .await
        .expect("screenshot path ok")
        .expect("screenshot path exists");
    assert!(shot_path.exists(), "screenshot file written on disk");
    assert!(
        shot_path.to_string_lossy().contains("proj_one"),
        "project directory is sanitized"
    );

    // Live subscriber gets the update.
    let update1 = sub.recv().await.expect("live update").expect("ok update");
    assert_eq!(
        update1["annotations"].as_array().map(Vec::len),
        Some(1),
        "subscriber receives new annotation"
    );

    // Create #2 and remove #1; next create must get #3 (strictly monotonic, never reused).
    let created2 = store
        .create("proj:one", rich_capture("note-2", "Second note", None))
        .await
        .expect("create #2");
    assert_eq!(created2["number"], 2, "second annotation gets #2");
    let _ = sub.recv().await;

    let removed = store
        .remove("proj:one", Some(vec!["note-1".into()]), None)
        .await
        .expect("remove #1");
    assert_eq!(removed, vec!["note-1"], "removed id reported");
    assert!(!shot_path.exists(), "removed annotation deletes screenshot");
    let _ = sub.recv().await;

    // Re-creating a removed id is refused.
    assert_eq!(
        store
            .create("proj:one", rich_capture("note-1", "Resurrect", None))
            .await
            .expect_err("removed id must be rejected"),
        AnnotationError::Removed {
            id: "note-1".into()
        },
        "tombstone blocks recreating removed id"
    );

    let created3 = store
        .create("proj:one", rich_capture("note-3", "Third note", None))
        .await
        .expect("create #3");
    assert_eq!(
        created3["number"], 3,
        "numbers stay strictly monotonic after deletion"
    );
    let _ = sub.recv().await;

    // Concurrent auto-claims: each todo is claimed at most once.
    let (c1, c2) = tokio::join!(store.claim("proj:one", None), store.claim("proj:one", None));
    let c1 = c1.expect("claim 1").expect("some 1");
    let c2 = c2.expect("claim 2").expect("some 2");
    assert_ne!(
        c1["id"], c2["id"],
        "two concurrent claims get distinct rows"
    );
    assert_eq!(
        store.claim("proj:one", None).await.expect("third claim"),
        None,
        "no more todo rows left"
    );

    // Claiming an already in_progress row by id returns Conflict.
    let conflict = store
        .claim("proj:one", Some("note-2".into()))
        .await
        .expect_err("duplicate claim must conflict");
    assert_eq!(
        conflict,
        AnnotationError::Conflict {
            id: "note-2".into(),
            status: "in_progress".into(),
            expected: "todo".into(),
        },
        "conflict reports current and expected status"
    );

    // Release #2 as a question: auto-claim must skip it, claim by id clears question + summary.
    let released = store
        .release(
            "proj:one",
            "note-2".into(),
            Some("Which shade of blue?".into()),
            true,
        )
        .await
        .expect("release as question");
    assert_eq!(released["status"], "todo", "released back to todo");
    assert_eq!(released["question"], true, "question flag set");
    assert_eq!(
        store.claim("proj:one", None).await.expect("auto claim"),
        None,
        "auto-claim must skip question annotations"
    );
    let answered = store
        .claim("proj:one", Some("note-2".into()))
        .await
        .expect("claim by id")
        .expect("claimed");
    assert_eq!(answered["status"], "in_progress", "claimed by id");
    assert!(answered.get("question").is_none(), "question cleared");
    assert!(
        answered.get("summary").is_none(),
        "question summary cleared on explicit claim"
    );

    // Complete #2, then remove done scope leaves #3 (in_progress) intact.
    let done = store
        .complete("proj:one", "note-2".into(), Some("Fixed".into()))
        .await
        .expect("complete");
    assert_eq!(done["status"], "done", "marked done");
    let removed_done = store
        .remove("proj:one", None, Some(AnnotationRemoveInputScope::Done))
        .await
        .expect("remove done");
    assert_eq!(removed_done, vec!["note-2"], "only done row removed");

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn one_shot_legacy_import_loads_json_records_sequence_and_tombstones() {
    let dir = Dir::new("legacy");
    let legacy_dir = dir.0.join("annotations").join("proj_legacy");
    std::fs::create_dir_all(&legacy_dir).expect("create legacy dir");
    std::fs::write(
        legacy_dir.join("_sequence.json"),
        json!({"lastNumber": 5, "revision": 9}).to_string(),
    )
    .expect("write sequence");
    std::fs::write(
        legacy_dir.join("_deleted.json"),
        json!(["old-deleted"]).to_string(),
    )
    .expect("write deleted");
    std::fs::write(
        legacy_dir.join("legacy-note.json"),
        json!({
            "id": "legacy-note",
            "comment": "Imported from disk",
            "projectId": "proj:legacy",
            "number": 4,
            "revision": 8,
            "status": "todo",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00.000Z"
        })
        .to_string(),
    )
    .expect("write record");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["proj:legacy".into()])),
    );

    let listed = store.list("proj:legacy").await.expect("list imported");
    assert_eq!(
        listed["annotations"].as_array().map(Vec::len),
        Some(1),
        "legacy record imported"
    );
    assert_eq!(
        listed["annotations"][0]["id"], "legacy-note",
        "legacy id preserved"
    );
    assert_eq!(
        listed["annotations"][0]["number"], 4,
        "legacy number preserved"
    );

    // Deleted legacy id stays blocked.
    assert_eq!(
        store
            .create("proj:legacy", rich_capture("old-deleted", "Nope", None))
            .await
            .expect_err("legacy tombstone enforced"),
        AnnotationError::Removed {
            id: "old-deleted".into()
        },
        "legacy tombstone preserved"
    );

    // New annotation continues past legacy lastNumber=5 -> gets #6.
    let next = store
        .create("proj:legacy", rich_capture("fresh-note", "Fresh", None))
        .await
        .expect("create after import");
    assert_eq!(
        next["number"], 6,
        "sequence continues past legacy lastNumber"
    );
    assert!(
        legacy_dir.join("legacy-note.json").exists(),
        "legacy file kept on disk for safe downgrade"
    );

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn numbers_new_annotations_and_keeps_the_number_when_one_is_edited() {
    let (app, store, _dir) = store("numbers").await;
    let first = store.create(PROJECT, capture("a")).await.expect("a");
    let second = store.create(PROJECT, capture("b")).await.expect("b");
    assert_eq!(
        (first["number"].clone(), second["number"].clone()),
        (json!(1), json!(2))
    );
    assert_eq!(first["status"], "todo");
    assert!(
        second["revision"].as_u64() > first["revision"].as_u64(),
        "revision rises"
    );
    store.claim(PROJECT, Some("a".into())).await.expect("claim");
    let edited = store
        .create(PROJECT, with_comment("a", "  Bigger  "))
        .await
        .expect("edit");
    assert_eq!(edited["number"], 1);
    assert_eq!(edited["comment"], "Bigger");
    assert_eq!(edited["status"], "in_progress");
    let other = store
        .create(OTHER, capture("a"))
        .await
        .expect("other project");
    assert_eq!(other["number"], 1);
    let list = store.list(PROJECT).await.expect("list");
    let pairs: Vec<(String, u64)> = list["annotations"]
        .as_array()
        .expect("array")
        .iter()
        .map(|a| {
            (
                a["id"].as_str().unwrap_or_default().to_owned(),
                a["number"].as_u64().unwrap_or(0),
            )
        })
        .collect();
    assert_eq!(pairs, [("a".to_owned(), 1), ("b".to_owned(), 2)]);
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn refuses_an_empty_comment_an_unknown_project_and_a_removed_id() {
    let (app, store, _dir) = store("refuses").await;
    let empty = store.create(PROJECT, with_comment("a", "   ")).await;
    assert!(
        matches!(empty, Err(AnnotationError::Invalid { .. })),
        "{empty:?}"
    );
    let unknown = store.create("project:gone", capture("a")).await;
    assert!(
        matches!(unknown, Err(AnnotationError::ProjectNotFound { .. })),
        "{unknown:?}"
    );
    store.create(PROJECT, capture("a")).await.expect("a");
    let removed = store
        .remove(PROJECT, Some(vec!["a".into(), "missing".into()]), None)
        .await
        .expect("remove");
    assert_eq!(removed, ["a"]);
    let again = store.create(PROJECT, capture("a")).await;
    assert_eq!(again, Err(AnnotationError::Removed { id: "a".into() }));
    let next = store.create(PROJECT, capture("b")).await.expect("b");
    assert_eq!(next["number"], 2, "numbers are not reused");
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn claims_the_oldest_todo_that_is_not_a_question_and_by_id_only_from_todo() {
    let (app, store, _dir) = store("claims").await;
    for id in ["a", "b", "c"] {
        store.create(PROJECT, capture(id)).await.expect("create");
    }
    let first = store
        .claim(PROJECT, None)
        .await
        .expect("claim")
        .expect("one");
    assert_eq!(first["id"], "a");
    store
        .release(PROJECT, "a".into(), Some("Which colour?".into()), true)
        .await
        .expect("question");
    let second = store
        .claim(PROJECT, None)
        .await
        .expect("claim")
        .expect("one");
    assert_eq!(
        (second["id"].clone(), second["status"].clone()),
        (json!("b"), json!("in_progress"))
    );
    assert!(second["claimedAt"].is_string());
    let conflict = store.claim(PROJECT, Some("b".into())).await;
    assert!(
        matches!(conflict, Err(AnnotationError::Conflict { .. })),
        "{conflict:?}"
    );
    let missing = store.claim(PROJECT, Some("zzz".into())).await;
    assert!(
        matches!(missing, Err(AnnotationError::NotFound { .. })),
        "{missing:?}"
    );
    let third = store
        .claim(PROJECT, None)
        .await
        .expect("claim")
        .expect("one");
    assert_eq!(third["id"], "c");
    assert_eq!(
        store.claim(PROJECT, None).await.expect("claim"),
        None,
        "nothing waits"
    );
    let answered = store
        .claim(PROJECT, Some("a".into()))
        .await
        .expect("claim")
        .expect("one");
    assert_eq!(answered["status"], "in_progress");
    assert!(answered.get("question").is_none(), "{answered}");
    assert!(answered.get("summary").is_none(), "{answered}");
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn completes_and_releases_idempotently_and_only_from_in_progress() {
    let (app, store, _dir) = store("complete").await;
    store.create(PROJECT, capture("a")).await.expect("a");
    store.create(PROJECT, capture("b")).await.expect("b");
    let early = store
        .complete(PROJECT, "a".into(), Some("Done".into()))
        .await;
    assert!(
        matches!(early, Err(AnnotationError::Conflict { .. })),
        "{early:?}"
    );
    let unchanged = store
        .release(PROJECT, "a".into(), Some("Blocked".into()), false)
        .await
        .expect("release");
    assert_eq!(unchanged["status"], "todo");
    assert!(unchanged.get("summary").is_none());
    store.claim(PROJECT, Some("a".into())).await.expect("claim");
    let done = store
        .complete(
            PROJECT,
            "a".into(),
            Some("Made it bigger; lint passes.".into()),
        )
        .await
        .expect("done");
    assert_eq!(done["status"], "done");
    assert!(done["completedAt"].is_string());
    let again = store
        .complete(PROJECT, "a".into(), Some("Other".into()))
        .await
        .expect("again");
    assert_eq!(again, done, "unchanged");
    let late = store.release(PROJECT, "a".into(), None, false).await;
    assert!(
        matches!(late, Err(AnnotationError::Conflict { .. })),
        "{late:?}"
    );
    store.claim(PROJECT, Some("b".into())).await.expect("claim");
    let question = store
        .release(PROJECT, "b".into(), Some("  ".into()), true)
        .await;
    assert!(
        matches!(question, Err(AnnotationError::Invalid { .. })),
        "{question:?}"
    );
    let released = store
        .release(PROJECT, "b".into(), Some("Tests are red.".into()), false)
        .await
        .expect("released");
    assert_eq!(released["status"], "todo");
    assert_eq!(released["summary"], "Tests are red.");
    assert!(released.get("claimedAt").is_none());
    assert!(released.get("question").is_none());
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn removes_done_ones_or_everything_not_in_progress() {
    let (app, store, _dir) = store("scopes").await;
    for id in ["a", "b", "c"] {
        store.create(PROJECT, capture(id)).await.expect("create");
    }
    store.claim(PROJECT, Some("a".into())).await.expect("claim");
    store
        .complete(PROJECT, "a".into(), None)
        .await
        .expect("complete");
    store.claim(PROJECT, Some("b".into())).await.expect("claim");
    let done = store
        .remove(PROJECT, None, Some(AnnotationRemoveInputScope::Done))
        .await
        .expect("done");
    assert_eq!(done, ["a"]);
    let idle = store
        .remove(PROJECT, None, Some(AnnotationRemoveInputScope::Idle))
        .await
        .expect("idle");
    assert_eq!(idle, ["c"]);
    assert_eq!(ids(&store.list(PROJECT).await.expect("list")), ["b"]);
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn reloads_records_numbers_and_removals_from_disk() {
    let (app, store, dir) = store("reload").await;
    store.create(PROJECT, capture("a")).await.expect("a");
    store.create(PROJECT, capture("b")).await.expect("b");
    store.claim(PROJECT, Some("b".into())).await.expect("claim");
    store
        .remove(PROJECT, Some(vec!["a".into()]), None)
        .await
        .expect("remove");
    let before = store.list(PROJECT).await.expect("list");
    app.shutdown().await;

    let (reopened_app, reopened) = open(&dir.0).await;
    assert_eq!(reopened.list(PROJECT).await.expect("list"), before);
    let next = reopened.create(PROJECT, capture("c")).await.expect("c");
    assert_eq!(next["number"], 3);
    assert!(next["revision"].as_u64() > before["annotations"][0]["revision"].as_u64());
    let removed = reopened.create(PROJECT, capture("a")).await;
    assert_eq!(removed, Err(AnnotationError::Removed { id: "a".into() }));
    reopened_app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn stores_the_screenshot_as_a_file_and_returns_its_path() {
    let (app, store, _dir) = store("screenshot").await;
    let bytes = b"not really a png";
    let mut shot = capture("a");
    shot.screenshot = Some(format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(bytes)
    ));
    let record = store.create(PROJECT, shot).await.expect("a");
    assert_eq!(record["hasScreenshot"], true);
    assert!(record.get("screenshot").is_none(), "{record}");
    let file = store
        .screenshot_path(PROJECT, "a".into())
        .await
        .expect("path")
        .expect("a file");
    assert!(file.ends_with("a.png"), "{}", file.display());
    assert_eq!(std::fs::read(&file).expect("read"), bytes);
    assert_eq!(
        store.screenshot_path(PROJECT, "missing".into()).await,
        Ok(None)
    );
    let mut invalid = capture("b");
    invalid.screenshot = Some("data:text/plain;base64,aGk=".into());
    assert!(matches!(
        store.create(PROJECT, invalid).await,
        Err(AnnotationError::Invalid { .. })
    ));
    store
        .remove(PROJECT, Some(vec!["a".into()]), None)
        .await
        .expect("remove");
    assert!(!file.exists(), "the screenshot goes with it");
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn streams_the_list_on_subscribe_and_after_each_change_in_the_project() {
    let (app, store, _dir) = store("stream").await;
    let mut lists = store.subscribe(PROJECT).await.expect("subscribe");
    assert!(next(&mut lists).await.is_empty());
    store
        .create(OTHER, capture("elsewhere"))
        .await
        .expect("other");
    store.create(PROJECT, capture("a")).await.expect("a");
    assert_eq!(next(&mut lists).await, ["a:todo"]);
    store.claim(PROJECT, None).await.expect("claim");
    assert_eq!(next(&mut lists).await, ["a:in_progress"]);
    app.shutdown().await;
}

async fn next(
    lists: &mut tokio::sync::mpsc::Receiver<Result<Value, AnnotationError>>,
) -> Vec<String> {
    let list = lists.recv().await.expect("item").expect("list");
    list["annotations"]
        .as_array()
        .expect("array")
        .iter()
        .map(|a| {
            format!(
                "{}:{}",
                a["id"].as_str().unwrap_or_default(),
                a["status"].as_str().unwrap_or_default()
            )
        })
        .collect()
}

/// Ids name files: only the contract's id form gets a path.
#[test]
fn only_contract_ids_name_files() {
    for good in ["a", "A1_b-c", &"x".repeat(200)] {
        assert!(is_annotation_id(good), "{good}");
    }
    for bad in [
        "",
        "_a",
        "-a",
        "../a",
        "a/b",
        "a.b",
        "a b",
        &"x".repeat(201),
    ] {
        assert!(!is_annotation_id(bad), "{bad}");
    }
}

/// The T3 server's files are read as they are: a record it wrote loads here.
#[tokio::test(flavor = "current_thread")]
async fn reads_the_t3_servers_files() {
    let dir = Dir::new("t3-files");
    let folder = dir.0.join("annotations").join("project_annotations");
    std::fs::create_dir_all(&folder).expect("dir");
    std::fs::write(
        folder.join("_sequence.json"),
        r#"{"lastNumber":4,"revision":9}"#,
    )
    .expect("seq");
    std::fs::write(folder.join("_deleted.json"), r#"["gone"]"#).expect("deleted");
    std::fs::write(
        folder.join("t3.json"),
        json!({
            "id": "t3",
            "comment": "From T3",
            "projectId": PROJECT,
            "number": 4,
            "revision": 9,
            "status": "todo",
            "hasScreenshot": false,
            "createdAt": "2026-11-01T00:00:00.000Z"
        })
        .to_string(),
    )
    .expect("record");
    std::fs::write(folder.join("gone.json"), "{}").expect("stale");

    let (app, store) = open(&dir.0).await;
    assert_eq!(ids(&store.list(PROJECT).await.expect("list")), ["t3"]);
    let next = store.create(PROJECT, capture("new")).await.expect("new");
    assert_eq!(
        (next["number"].clone(), next["revision"].clone()),
        (json!(5), json!(10))
    );
    app.shutdown().await;
}

/// T3's disk decoder (`Schema.fromJsonString(AnnotationRecord)`): a record the schema refuses
/// is skipped like unreadable JSON, so the healthy notes still decode as one
/// `AnnotationList`. Its file stays, and it counts toward no number or revision. A healthy
/// record is listed as decoded: unknown fields go, `null` in an `unknown` field stays.
#[tokio::test(flavor = "current_thread")]
async fn an_incomplete_record_is_skipped_and_kept_on_disk() {
    let dir = Dir::new("incomplete");
    let folder = dir.0.join("annotations").join("project_annotations");
    std::fs::create_dir_all(&folder).expect("dir");
    let record = |id: &str, number: u64| {
        json!({
            "id": id,
            "comment": "Fixture",
            "projectId": PROJECT,
            "number": number,
            "revision": number,
            "status": "todo",
            "hasScreenshot": false,
            "createdAt": "2026-01-02T10:00:00Z"
        })
    };
    let mut legacy = record("legacy", 3);
    legacy["appearance"] = Value::Null;
    legacy["extra"] = json!(true);
    std::fs::write(folder.join("legacy.json"), legacy.to_string()).expect("legacy");
    let invalid = [
        ("old", "status", Value::Null),
        ("blank-project", "projectId", json!("  \u{feff}")),
        ("null-url", "url", Value::Null),
        ("null-bounds", "boundingBox", Value::Null),
        ("null-screenshot", "screenshot", Value::Null),
        ("nan-number", "number", json!("NaN")),
        ("nan-x", "x", json!("NaN")),
        ("object-status", "status", json!({"todo": null})),
        ("object-source", "source", json!({"browser": null})),
        ("array-rect", "boundingBox", json!([1, 2, 3, 4])),
        ("array-frame", "components", json!([["App", 4]])),
    ];
    for (id, field, value) in &invalid {
        let mut bad = record(id, 70);
        match (*field, value) {
            ("status", Value::Null) => {
                bad.as_object_mut().expect("record").remove("status");
            }
            _ => bad[*field] = value.clone(),
        }
        std::fs::write(folder.join(format!("{id}.json")), bad.to_string()).expect(id);
    }
    std::fs::write(folder.join("syntax.json"), "{broken").expect("syntax");

    let (app, store) = open(&dir.0).await;
    let good = store.create(PROJECT, capture("good")).await.expect("good");
    assert_eq!(good["number"], 4, "an invalid record takes no number");
    assert_eq!(good["revision"], 4, "an invalid record takes no revision");

    let list = store.list(PROJECT).await.expect("list");
    assert_eq!(ids(&list), ["legacy", "good"]);
    let listed = &list["annotations"][0];
    assert!(listed.get("extra").is_none(), "{listed}");
    assert_eq!(listed.get("appearance"), Some(&Value::Null), "{listed}");
    let decoded: conn_contract::AnnotationList = from_json(list).expect("the client's list");
    assert_eq!(decoded.annotations.len(), 2);
    app.shutdown().await;

    let (reopened_app, reopened) = open(&dir.0).await;
    let list = reopened.list(PROJECT).await.expect("list after reopen");
    assert_eq!(ids(&list), ["legacy", "good"]);
    let listed = &list["annotations"][0];
    assert!(listed.get("extra").is_none(), "{listed}");
    assert_eq!(listed.get("appearance"), Some(&Value::Null), "{listed}");
    reopened_app.shutdown().await;

    for (id, _, _) in &invalid {
        assert!(folder.join(format!("{id}.json")).exists(), "{id} stays");
    }
    assert!(folder.join("syntax.json").exists());
}

/// Every non-SQLite/key file under `dir`, with its bytes, outside `dir/annotations/<one folder>`.
fn sentinel_files_outside_annotations(dir: &std::path::Path) -> Vec<(String, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).expect("state dir") {
        let path = entry.expect("entry").path();
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        if name == "annotations" {
            for inner in std::fs::read_dir(&path).expect("root") {
                let inner = inner.expect("entry").path();
                assert!(inner.is_dir(), "a file in the annotations root: {inner:?}");
            }
        } else if name.starts_with("app.sqlite") || name == "laravel-app.key" {
            continue;
        } else {
            found.push((name, std::fs::read(&path).expect("read")));
        }
    }
    found.sort();
    found
}

/// Finding 1: no project id reaches a file outside its own folder under the annotations
/// root. The state files survive every call with every hostile id, and an id made only of
/// dots gets an escaped folder of its own.
#[tokio::test(flavor = "current_thread")]
async fn no_project_id_leaves_the_annotations_root() {
    let dir = Dir::new("hostile");
    std::fs::write(dir.0.join("auth.json"), r#"{"version":1,"sessions":[]}"#).expect("auth");
    std::fs::write(dir.0.join("settings.json"), "{}").expect("settings");
    let before = sentinel_files_outside_annotations(&dir.0);

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(app.clone(), &dir.0, Arc::new(SystemClock), Arc::new(Any));
    let long = "a".repeat(300);
    let hostile = [
        "..",
        ".",
        "...",
        "",
        "/",
        "../..",
        "../../etc",
        "a/../..",
        "/tmp",
        "\\..",
        "..\0",
        "\0",
        ".. ",
        " ..",
        "%2E%2E",
        "annotations",
        "~",
        long.as_str(),
    ];
    for id in hostile {
        for file in ["auth", "settings", "_sequence", "_deleted"] {
            if let Ok(created) = store.create(id, capture(file)).await {
                assert_eq!(created["projectId"], id);
            }
            let _ = store.list(id).await;
            let _ = store.claim(id, None).await;
            let _ = store.subscribe(id).await;
            let _ = store.screenshot_path(id, file.to_owned()).await;
            let _ = store.remove(id, Some(vec![file.into()]), None).await;
            let _ = store.remove(id, None, None).await;
        }
        assert_eq!(
            sentinel_files_outside_annotations(&dir.0),
            before,
            "id {id:?}"
        );
    }
    assert!(
        store.create("", capture("a")).await.is_err(),
        "an empty id names no folder"
    );
    app.shutdown().await;
}

/// Finding 1: the engine refuses `.` and `..` as project ids.
#[tokio::test(flavor = "current_thread")]
async fn the_engine_refuses_dot_project_ids() {
    let dir = Dir::new("dotdot");
    std::fs::create_dir_all(dir.0.join("repo")).expect("repo");
    let engine: Arc<dyn conn_engine::Engine> = Arc::new(
        conn_engine::SqliteEngine::open(conn_engine::EngineConfig::new(
            dir.0.join("engine.sqlite"),
        ))
        .expect("engine"),
    );
    for id in [".", ".."] {
        let created = engine
            .call(
                "projects.mutate",
                json!({
                    "type": "project.create",
                    "commandId": format!("c{id}"),
                    "projectId": id,
                    "title": "x",
                    "workspaceRoot": dir.0.join("repo").to_string_lossy()
                }),
            )
            .await;
        let Err(conn_engine::EngineError::Rejected(error)) = created else {
            panic!("`{id}` is refused as a contract error: {created:?}");
        };
        assert_eq!(error["cause"]["_tag"], "ProjectInvalidError", "{error}");
    }
}

/// Finding 10: a screenshot over `MAX_SCREENSHOT_BYTES` is refused with a clear error before
/// it is decoded; one at the cap is stored.
#[tokio::test(flavor = "current_thread")]
async fn a_screenshot_over_the_cap_is_refused() {
    let (app, store, _dir) = store("screenshot-cap").await;
    let encode = |len: usize| {
        format!(
            "data:image/png;base64,{}",
            conn_support::base64::encode(&vec![7u8; len])
        )
    };
    let with = |id: &str, url: String| -> AnnotationCapture {
        from_json(json!({"id": id, "comment": "c", "screenshot": url})).expect("capture")
    };
    let error = store
        .create(PROJECT, with("big", encode(MAX_SCREENSHOT_BYTES + 1)))
        .await
        .expect_err("over the cap");
    assert_eq!(
        error,
        AnnotationError::Invalid {
            reason: "The screenshot is larger than 8 MB.".into()
        }
    );
    let stored = store
        .create(PROJECT, with("cap", encode(MAX_SCREENSHOT_BYTES)))
        .await
        .expect("at the cap");
    assert_eq!(stored["hasScreenshot"], true);
    let error = store
        .create(PROJECT, with("bad", "data:image/gif;base64,AAAA".into()))
        .await
        .expect_err("not an image type");
    assert_eq!(
        error,
        AnnotationError::Invalid {
            reason: "The screenshot must be a base64 PNG, JPEG or WebP data URL.".into()
        }
    );
    app.shutdown().await;
}

/// Finding 10: tombstones keep at most `MAX_TOMBSTONES` ids, the oldest go first; a
/// longer legacy `_deleted.json` the T3 server wrote still loads, and every id in it stays
/// refused until a removal here trims it.
#[tokio::test(flavor = "current_thread")]
async fn removed_ids_are_bounded_and_a_longer_t3_file_loads() {
    let dir = Dir::new("tombstones");
    let folder = dir.0.join("annotations").join("project_annotations");
    std::fs::create_dir_all(&folder).expect("dir");
    let old: Vec<String> = (0..MAX_TOMBSTONES + 2).map(|i| format!("old{i}")).collect();
    std::fs::write(folder.join("_deleted.json"), json!(old).to_string()).expect("deleted");

    let (app, store) = open(&dir.0).await;
    assert_eq!(
        store.create(PROJECT, capture("old0")).await,
        Err(AnnotationError::Removed { id: "old0".into() })
    );
    store.create(PROJECT, capture("new")).await.expect("new");
    store
        .remove(PROJECT, Some(vec!["new".into()]), None)
        .await
        .expect("remove");

    let kept: Vec<String> = app
        .scope(async || -> laravel::Result<Vec<String>> {
            let project = PROJECT;
            let rows = laravel::db::query!(
                "SELECT annotation_id FROM annotation_tombstones WHERE project_id = {project} ORDER BY id ASC"
            )
            .select()
            .await?;
            rows.into_iter()
                .map(|r| r.try_get::<String>("annotation_id"))
                .collect()
        })
        .await
        .expect("query tombstones");
    assert_eq!(kept.len(), MAX_TOMBSTONES);
    assert_eq!(
        kept.first().map(String::as_str),
        Some("old3"),
        "oldest first out"
    );
    assert_eq!(kept.last().map(String::as_str), Some("new"));
    assert!(
        store.create(PROJECT, capture("old2")).await.is_ok(),
        "trimmed"
    );
    assert_eq!(
        store.create(PROJECT, capture("new")).await,
        Err(AnnotationError::Removed { id: "new".into() })
    );
    app.shutdown().await;
}

#[tokio::test]
async fn create_rolls_back_annotation_row_when_sequence_write_fails() {
    let dir = Dir::new("annotations-atomic-rollback");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["proj:atomic".into()])),
    );
    let mut rx = store.subscribe("proj:atomic").await.expect("subscribe");
    // Consume the initial snapshot emitted asynchronously on subscribe.
    let _ = rx.recv().await;

    // Inject a sequence table failure to simulate a crash/error after inserting the annotation row.
    {
        let conn = rusqlite::Connection::open(app.db_path()).expect("open sqlite");
        conn.execute_batch(
            "CREATE TRIGGER fail_annotation_seq \
             BEFORE INSERT ON annotation_project_sequences \
             BEGIN \
               SELECT RAISE(ABORT, 'injected sequence failure'); \
             END;",
        )
        .expect("create trigger");
    }

    let err = store
        .create(
            "proj:atomic",
            rich_capture("first-note", "Will roll back", None),
        )
        .await
        .expect_err("create must fail when sequence write fails");
    assert!(matches!(err, AnnotationError::Store { .. }));
    assert!(
        rx.try_recv().is_err(),
        "AnnotationChanged must not broadcast on rolled-back mutation"
    );

    // Drop the trigger and verify the failed insert was rolled back cleanly:
    // creating again must succeed as #1 without hitting the (project_id, number) unique constraint.
    {
        let conn = rusqlite::Connection::open(app.db_path()).expect("open sqlite");
        conn.execute_batch("DROP TRIGGER fail_annotation_seq;")
            .expect("drop trigger");
    }

    let created = store
        .create(
            "proj:atomic",
            rich_capture("second-note", "Clean retry", None),
        )
        .await
        .expect("create after rollback succeeds");
    assert_eq!(created["number"], 1);
    let refreshed = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
        .await
        .expect("timeout waiting for AnnotationChanged")
        .expect("channel open")
        .expect("list ok");
    assert_eq!(refreshed["annotations"].as_array().map(Vec::len), Some(1));

    app.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn legacy_import_retries_after_transient_unreadable_file() {
    use std::os::unix::fs::PermissionsExt;

    let dir = Dir::new("annotations-import-retry");
    let legacy_dir = dir.0.join("annotations").join("proj_retry");
    std::fs::create_dir_all(&legacy_dir).expect("create legacy dir");
    let record_path = legacy_dir.join("retry-note.json");
    std::fs::write(
        &record_path,
        json!({
            "id": "retry-note",
            "projectId": "proj:retry",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Must not be lost on transient read error",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00.000Z"
        })
        .to_string(),
    )
    .expect("write legacy record");
    std::fs::set_permissions(&record_path, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 000");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["proj:retry".into()])),
    );

    let err = store
        .list("proj:retry")
        .await
        .expect_err("unreadable legacy file must fail import");
    assert!(matches!(err, AnnotationError::Store { .. }));

    // Restore permissions and retry: legacy_imports marker must not have been written.
    std::fs::set_permissions(&record_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod 0600");

    let listed = store
        .list("proj:retry")
        .await
        .expect("retry after restoring permissions succeeds");
    assert_eq!(listed["annotations"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed["annotations"][0]["id"], "retry-note");

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn failed_annotation_screenshot_update_never_clobbers_existing_screenshot() {
    let dir = Dir::new("failed-screenshot-update");
    let (app, store) = open(&dir.0).await;

    let original_png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"original-png-bytes")
    );
    let replacement_png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"replacement-png-bytes")
    );
    let cap1: AnnotationCapture = from_json(json!({
        "id": "shot-1",
        "comment": "first",
        "screenshot": original_png,
    }))
    .expect("cap1");
    store.create(PROJECT, cap1).await.expect("create shot-1");
    let shot_path = store
        .screenshot_path(PROJECT, "shot-1".to_string())
        .await
        .expect("screenshot_path")
        .expect("exists");
    assert_eq!(
        std::fs::read(&shot_path).expect("read"),
        b"original-png-bytes"
    );

    // Inject a trigger that aborts the UPDATE inside the transaction.
    app.scope(async || {
        laravel::db::query!(
            "CREATE TRIGGER abort_annotation_update BEFORE UPDATE ON annotations \
             BEGIN SELECT RAISE(ABORT, 'simulated failure'); END"
        )
        .statement()
        .await
    })
    .await
    .expect("create trigger");

    let cap2: AnnotationCapture = from_json(json!({
        "id": "shot-1",
        "comment": "second",
        "screenshot": replacement_png,
    }))
    .expect("cap2");
    assert!(
        store.create(PROJECT, cap2).await.is_err(),
        "update must fail when transaction aborts"
    );

    // Original screenshot must be completely intact and no orphaned version directory left behind.
    assert_eq!(
        std::fs::read(&shot_path).expect("read original"),
        b"original-png-bytes",
        "failed DB transaction must never clobber existing screenshot on disk"
    );
    let screenshots_root = shot_path
        .parent()
        .and_then(std::path::Path::parent)
        .expect("screenshots root");
    let version_dirs: Vec<_> = std::fs::read_dir(screenshots_root)
        .expect("read_dir screenshots")
        .filter_map(|e| e.ok())
        .collect();
    assert_eq!(
        version_dirs.len(),
        1,
        "only the committed original screenshot version directory may remain after rollback"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn committed_screenshot_survives_annotation_reload_failure() {
    let (app, store, _dir) = store("screenshot-reload-failure").await;
    store.list(PROJECT).await.expect("finish legacy import");
    // SQLite accepts this timestamp, but the model cannot decode it after commit.
    app.scope(async || {
        laravel::db::query!(
            "CREATE TRIGGER break_annotation_reload AFTER INSERT ON annotations \
             BEGIN UPDATE annotations SET created_at = 'invalid' WHERE id = NEW.id; END"
        )
        .statement()
        .await
    })
    .await
    .expect("create trigger");
    let screenshot = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"committed-png-bytes")
    );
    let result = store
        .create(
            PROJECT,
            rich_capture("reload-failure", "note", Some(&screenshot)),
        )
        .await;
    assert!(
        matches!(result, Err(AnnotationError::Store { .. })),
        "{result:?}"
    );

    let file = app
        .scope(async || {
            let rows = laravel::db::query!(
                "SELECT screenshot_file FROM annotations WHERE annotation_id = 'reload-failure'"
            )
            .select()
            .await
            .expect("read committed row");
            rows.first()
                .expect("transaction committed")
                .try_get::<String>("screenshot_file")
                .expect("committed screenshot reference")
        })
        .await;
    let (_, dir) = store.directory(PROJECT).expect("project directory");
    assert_eq!(
        std::fs::read(dir.join(file)).expect("committed screenshot survives"),
        b"committed-png-bytes"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn partial_legacy_annotation_import_never_resurrects_deleted_annotation() {
    let dir = Dir::new("partial-legacy-delete");
    let folder = dir.0.join("annotations").join("proj_partial-del");
    std::fs::create_dir_all(&folder).expect("dir");
    std::fs::write(
        folder.join("good-note.json"),
        json!({
            "id": "good-note",
            "projectId": "proj:partial-del",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Valid note",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write good");
    let bad_path = folder.join("bad-note.json");
    std::fs::write(&bad_path, "{ not valid json").expect("write bad");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["proj:partial-del".into()])),
    );

    // 1. Initial list performs partial legacy import of `good-note`.
    let first = store.list("proj:partial-del").await.expect("first list");
    assert_eq!(first["annotations"].as_array().map(Vec::len), Some(1));
    assert_eq!(first["annotations"][0]["id"], "good-note");

    // 2. Delete `good-note` while `bad-note.json` is still corrupt (legacy_imports unset).
    let removed = store
        .remove("proj:partial-del", Some(vec!["good-note".into()]), None)
        .await
        .expect("remove good-note");
    assert_eq!(removed, vec!["good-note"]);

    // 3. Listing again re-runs partial legacy import; tombstone MUST block resurrection!
    let after_delete = store
        .list("proj:partial-del")
        .await
        .expect("list after delete");
    assert_eq!(
        after_delete["annotations"].as_array().map(Vec::len),
        Some(0),
        "deleted annotation must NOT be resurrected during partial legacy import retry"
    );

    // 4. Repair `bad-note.json`; list imports ONLY `bad-note`, never resurrecting `good-note`.
    std::fs::write(
        &bad_path,
        json!({
            "id": "bad-note",
            "projectId": "proj:partial-del",
            "number": 2,
            "revision": 2,
            "status": "todo",
            "comment": "Repaired sibling",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:01:00Z"
        })
        .to_string(),
    )
    .expect("repair bad-note");

    let after_repair = store
        .list("proj:partial-del")
        .await
        .expect("list after repair");
    let items = after_repair["annotations"].as_array().expect("array");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "bad-note");

    app.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn screenshot_publication_failure_aborts_before_db_commit_and_preserves_existing() {
    use std::os::unix::fs::PermissionsExt as _;

    let dir = Dir::new("screenshot-publish-fail");
    let (app, store) = open(&dir.0).await;
    let project_dir = dir.0.join("annotations").join(super::folder_name(PROJECT));
    let screenshots_dir = project_dir.join("screenshots");
    std::fs::create_dir_all(&project_dir).expect("create project dir");
    // Block directory creation by placing a regular file where `screenshots/` must live.
    std::fs::write(&screenshots_dir, b"blocker").expect("write blocker");

    let original_png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"original-png-bytes")
    );
    let replacement_png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"replacement-png-bytes")
    );

    let failed_create = store
        .create(
            PROJECT,
            from_json(json!({
                "id": "shot-pub",
                "comment": "first",
                "screenshot": original_png,
            }))
            .expect("cap1"),
        )
        .await;
    assert!(
        failed_create.is_err(),
        "create must fail when screenshot publication fails"
    );
    let listed = store.list(PROJECT).await.expect("list after failed create");
    assert_eq!(
        listed["annotations"].as_array().map(Vec::len),
        Some(0),
        "DB must NOT commit has_screenshot=1 when screenshot publication failed"
    );

    // Unblock screenshots dir and create the annotation successfully.
    std::fs::remove_file(&screenshots_dir).expect("remove blocker");
    store
        .create(
            PROJECT,
            from_json(json!({
                "id": "shot-pub",
                "comment": "first",
                "screenshot": original_png,
            }))
            .expect("cap1 retry"),
        )
        .await
        .expect("create succeeds");
    let original_path = store
        .screenshot_path(PROJECT, "shot-pub".into())
        .await
        .expect("path ok")
        .expect("path exists");
    assert_eq!(
        std::fs::read(&original_path).expect("read original"),
        b"original-png-bytes"
    );

    // Make `screenshots/` read-only so publishing the replacement fails before DB commit.
    std::fs::set_permissions(&screenshots_dir, std::fs::Permissions::from_mode(0o555))
        .expect("chmod 0555");
    let failed_update = store
        .create(
            PROJECT,
            from_json(json!({
                "id": "shot-pub",
                "comment": "second",
                "screenshot": replacement_png,
            }))
            .expect("cap2"),
        )
        .await;
    std::fs::set_permissions(&screenshots_dir, std::fs::Permissions::from_mode(0o755))
        .expect("restore 0755");
    assert!(
        failed_update.is_err(),
        "update must fail when replacement screenshot publication fails"
    );
    let current_path = store
        .screenshot_path(PROJECT, "shot-pub".into())
        .await
        .expect("path ok")
        .expect("original path still referenced");
    assert_eq!(current_path, original_path);
    assert_eq!(
        std::fs::read(&current_path).expect("read original intact"),
        b"original-png-bytes"
    );

    // Retrying now publishes a new immutable version and retires the old version after commit.
    store
        .create(
            PROJECT,
            from_json(json!({
                "id": "shot-pub",
                "comment": "second",
                "screenshot": replacement_png,
            }))
            .expect("cap2 retry"),
        )
        .await
        .expect("update succeeds");
    let new_path = store
        .screenshot_path(PROJECT, "shot-pub".into())
        .await
        .expect("new path ok")
        .expect("new path exists");
    assert_ne!(new_path, original_path);
    assert!(!original_path.exists(), "old screenshot version retired");
    assert_eq!(
        std::fs::read(&new_path).expect("read replacement"),
        b"replacement-png-bytes"
    );

    app.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_annotation_writes_across_two_pools_avoid_busy_snapshot() {
    let dir = Dir::new("wal-contention");
    let app1 = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app1");
    let app2 = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app2");
    let store1 = Annotations::new(
        app1.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["p-a".into(), "p-b".into()])),
    );
    let store2 = Annotations::new(
        app2.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["p-a".into(), "p-b".into()])),
    );

    for i in 0..8 {
        store1
            .create("p-a", rich_capture(&format!("a-{i}"), "note", None))
            .await
            .expect("seed a");
        store2
            .create("p-b", rich_capture(&format!("b-{i}"), "note", None))
            .await
            .expect("seed b");
    }

    let s1 = store1.clone();
    let s2 = store2.clone();
    let t1 = tokio::spawn(async move {
        for _ in 0..8 {
            if let Some(claimed) = s1.claim("p-a", None).await.expect("claim a") {
                let id = claimed["id"].as_str().unwrap().to_owned();
                s1.release("p-a", id.clone(), Some("retry".into()), false)
                    .await
                    .expect("release a");
                s1.claim("p-a", Some(id.clone()))
                    .await
                    .expect("reclaim a")
                    .expect("some");
                s1.complete("p-a", id, Some("done".into()))
                    .await
                    .expect("complete a");
            }
        }
    });
    let t2 = tokio::spawn(async move {
        for _ in 0..8 {
            if let Some(claimed) = s2.claim("p-b", None).await.expect("claim b") {
                let id = claimed["id"].as_str().unwrap().to_owned();
                s2.complete("p-b", id, Some("done".into()))
                    .await
                    .expect("complete b");
            }
        }
    });

    t1.await.expect("t1");
    t2.await.expect("t2");
    app1.shutdown().await;
    app2.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn partial_legacy_annotation_import_does_not_mark_complete_and_retries_after_repair() {
    let dir = Dir::new("partial-legacy-retry");
    let folder = dir.0.join("annotations").join("proj_partial");
    std::fs::create_dir_all(&folder).expect("dir");
    std::fs::write(
        folder.join("good-note.json"),
        json!({
            "id": "good-note",
            "projectId": "proj:partial",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Valid note",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write good");
    let bad_path = folder.join("bad-note.json");
    std::fs::write(&bad_path, "{ not valid json").expect("write bad");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["proj:partial".into()])),
    );

    let first = store.list("proj:partial").await.expect("first list");
    assert_eq!(first["annotations"].as_array().map(Vec::len), Some(1));
    assert_eq!(first["annotations"][0]["id"], "good-note");

    // Repair the corrupt legacy file; because legacy_imports was NOT marked complete, the next
    // list/restart imports the repaired row idempotently.
    std::fs::write(
        &bad_path,
        json!({
            "id": "bad-note",
            "projectId": "proj:partial",
            "number": 2,
            "revision": 2,
            "status": "todo",
            "comment": "Repaired note",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:01:00Z"
        })
        .to_string(),
    )
    .expect("repair bad");

    let second = store.list("proj:partial").await.expect("second list");
    assert_eq!(
        second["annotations"].as_array().map(Vec::len),
        Some(2),
        "repaired legacy annotation must be imported on retry"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn post_commit_failure_in_create_never_deletes_committed_screenshot() {
    let dir = Dir::new("post-commit-failure-keeps-shot");
    let (app, store) = open(&dir.0).await;

    let png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"committed-png-bytes")
    );
    store
        .inner
        .fail_after_create_commit
        .store(true, std::sync::atomic::Ordering::Release);

    let capture: AnnotationCapture = from_json(json!({
        "id": "committed-shot",
        "comment": "must survive post-commit error",
        "screenshot": png,
    }))
    .expect("capture");
    let err = store
        .create(PROJECT, capture)
        .await
        .expect_err("simulated post-commit failure");
    assert!(matches!(err, AnnotationError::Store { .. }));

    // The committed row and its screenshot file MUST BOTH remain intact!
    let shot_path = store
        .screenshot_path(PROJECT, "committed-shot".to_owned())
        .await
        .expect("screenshot_path")
        .expect("committed screenshot must NOT be deleted on post-commit error");
    assert_eq!(
        std::fs::read(&shot_path).expect("read committed screenshot"),
        b"committed-png-bytes"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn recovery_sweep_preserves_colliding_project_screenshots_and_runs_with_import_marker() {
    let dir = Dir::new("colliding-projects-sweep");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec!["proj:one".into(), "proj_one".into()]));
    let store1 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects.clone(),
    );

    let png_a = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"project-colon-one")
    );
    let png_b = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"project-underscore-one")
    );

    let cap_a: AnnotationCapture = from_json(json!({
        "id": "note-a",
        "comment": "from proj:one",
        "screenshot": png_a,
    }))
    .expect("cap_a");
    let cap_b: AnnotationCapture = from_json(json!({
        "id": "note-b",
        "comment": "from proj_one",
        "screenshot": png_b,
    }))
    .expect("cap_b");

    store1.create("proj:one", cap_a).await.expect("create a");
    store1.create("proj_one", cap_b).await.expect("create b");

    let path_a = store1
        .screenshot_path("proj:one", "note-a".to_owned())
        .await
        .expect("path_a")
        .expect("path_a exists");
    let path_b = store1
        .screenshot_path("proj_one", "note-b".to_owned())
        .await
        .expect("path_b")
        .expect("path_b exists");
    // Confirm both projects share the same sanitized screenshots root.
    assert_eq!(
        path_a.parent().and_then(std::path::Path::parent),
        path_b.parent().and_then(std::path::Path::parent),
        "proj:one and proj_one collide on sanitized directory"
    );

    // Plant a crash-orphan nonce dir in the shared screenshots folder while legacy_imports
    // markers are ALREADY recorded for both projects.
    let screenshots_root = path_a
        .parent()
        .and_then(std::path::Path::parent)
        .expect("screenshots root");
    let orphan_dir = screenshots_root.join("orphan-nonce-999");
    std::fs::create_dir_all(&orphan_dir).expect("create orphan dir");
    std::fs::write(orphan_dir.join("ghost.png"), b"orphan").expect("write orphan file");

    // Simulate restart with a fresh Annotations instance: legacy_imports markers already exist,
    // yet startup sweep MUST run, remove the orphan, and keep BOTH projects' live screenshots!
    let store2 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_001_000)),
        projects,
    );
    store2.list("proj:one").await.expect("list proj:one");

    assert!(
        !orphan_dir.exists(),
        "orphan nonce directory MUST be cleaned up even when legacy_imports marker already exists"
    );
    assert_eq!(
        std::fs::read(&path_a).expect("read proj:one screenshot"),
        b"project-colon-one",
        "proj:one live screenshot must survive sweep"
    );
    assert_eq!(
        std::fs::read(&path_b).expect("read proj_one screenshot"),
        b"project-underscore-one",
        "colliding proj_one live screenshot must NOT be deleted when sweeping proj:one"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn partial_legacy_annotation_import_does_not_resurrect_after_tombstone_pruning() {
    let dir = Dir::new("partial-legacy-pruned-tombstone");
    let folder = dir.0.join("annotations").join("proj_prune");
    std::fs::create_dir_all(&folder).expect("dir");
    std::fs::write(
        folder.join("good-note.json"),
        json!({
            "id": "good-note",
            "projectId": "proj:prune",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Valid note",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write good");
    std::fs::write(folder.join("bad-note.json"), "{ invalid").expect("write bad");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec!["proj:prune".into()]));
    let store1 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects.clone(),
    );

    let first = store1.list("proj:prune").await.expect("first list");
    assert_eq!(first["annotations"].as_array().map(Vec::len), Some(1));

    // Delete `good-note` while partial import is still incomplete (bad-note.json still corrupt).
    store1
        .remove("proj:prune", Some(vec!["good-note".into()]), None)
        .await
        .expect("remove good-note");

    // Simulate >10,000 newer deletions pruning `good-note`'s tombstone row.
    app.scope(async || {
        laravel::db::query!("DELETE FROM annotation_tombstones")
            .delete()
            .await
    })
    .await
    .expect("clear tombstones");

    // Reopen store and re-list: per-record marker in `legacy_imports` must prevent resurrection.
    let store2 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_001_000)),
        projects,
    );
    let after = store2.list("proj:prune").await.expect("list after prune");
    assert_eq!(
        after["annotations"].as_array().map(Vec::len),
        Some(0),
        "deleted partially-imported annotation must NOT resurrect after tombstone pruning"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn screenshot_replacement_waits_for_durable_checkpoint_before_unlinking_old_file() {
    let dir = Dir::new("screenshot-replace-durable-checkpoint");
    let (app, store1) = open(&dir.0).await;

    let png_v1 = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"version-1-bytes")
    );
    let png_v2 = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"version-2-bytes")
    );
    let cap1: AnnotationCapture = from_json(json!({
        "id": "replace-1",
        "comment": "v1",
        "screenshot": png_v1,
    }))
    .expect("cap1");
    store1.create(PROJECT, cap1).await.expect("create v1");
    let path_v1 = store1
        .screenshot_path(PROJECT, "replace-1".to_owned())
        .await
        .expect("path v1")
        .expect("v1 exists");

    // Hold a WAL read snapshot so PRAGMA wal_checkpoint(PASSIVE) cannot flush the replacement commit.
    let reader = rusqlite::Connection::open(app.db_path()).expect("open reader");
    reader
        .execute_batch("BEGIN TRANSACTION; SELECT COUNT(*) FROM annotations;")
        .expect("hold wal reader");

    let cap2: AnnotationCapture = from_json(json!({
        "id": "replace-1",
        "comment": "v2",
        "screenshot": png_v2,
    }))
    .expect("cap2");
    store1.create(PROJECT, cap2).await.expect("replace with v2");
    let path_v2 = store1
        .screenshot_path(PROJECT, "replace-1".to_owned())
        .await
        .expect("path v2")
        .expect("v2 exists");
    assert_ne!(path_v1, path_v2);
    assert_eq!(
        std::fs::read(&path_v2).expect("read v2"),
        b"version-2-bytes"
    );
    assert!(
        path_v1.exists(),
        "superseded screenshot MUST be retained when WAL checkpoint is busy"
    );

    // Release WAL reader and restart store: startup orphan sweep now checkpoints and cleans up v1.
    reader.execute_batch("COMMIT;").expect("release reader");
    drop(reader);

    let store2 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_002_000)),
        Arc::new(FixedProjects(vec![PROJECT.into()])),
    );
    store2.list(PROJECT).await.expect("list after restart");
    assert!(
        !path_v1.exists(),
        "superseded screenshot must be cleaned up by startup sweep once WAL checkpoints cleanly"
    );
    assert_eq!(
        std::fs::read(&path_v2).expect("read v2 after sweep"),
        b"version-2-bytes"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelling_screenshot_sweep_holds_locks_until_blocking_worker_finishes_unlinks() {
    let dir = Dir::new("sweep-cancel-holds-locks");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec!["proj:one".into(), "proj_one".into()]));
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects,
    );

    // Plant an orphan nonce directory in the shared sanitized directory `proj_one`.
    let shared_dir = dir.0.join("annotations").join("proj_one");
    let orphan_dir = shared_dir.join("screenshots").join("orphan-cancel-nonce");
    std::fs::create_dir_all(&orphan_dir).expect("create orphan dir");
    std::fs::write(orphan_dir.join("orphan.png"), b"orphan-bytes").expect("write orphan");

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    *store
        .inner
        .sweep_blocking_hook
        .lock()
        .expect("lock sweep hook") = Some(super::SweepBlockingHook(Box::new(move || {
        let _ = entered_tx.send(());
        let _ = release_rx.recv();
    })));

    let sweep_store = store.clone();
    let sweep_task = tokio::spawn(async move { sweep_store.list("proj:one").await });

    // Wait until the blocking worker is actively inside `spawn_blocking` after reading `live_files`
    // and right before unlinking orphan directories.
    entered_rx
        .await
        .expect("sweep worker reached blocking hook");

    // Cancel the async caller while the blocking sweep worker is still running.
    sweep_task.abort();
    let _ = sweep_task.await;

    // Cross-process flock MUST still be held by the blocking sweep worker.
    #[cfg(unix)]
    {
        let lock_file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(dir.0.join(super::SCREENSHOT_LOCK_FILE))
            .expect("open screenshot lock file");
        let nonblocking = rustix::fs::flock(
            &lock_file,
            rustix::fs::FlockOperation::NonBlockingLockExclusive,
        );
        assert!(
            nonblocking.is_err(),
            "cross-process flock MUST remain held after cancelling async sweep caller"
        );
    }

    // In-process screenshot publication on colliding project `proj_one` MUST block until the
    // sweep worker finishes its final unlink and drops the owned guards.
    let publish_store = store.clone();
    let png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"concurrent-live-png")
    );
    let publish_task = tokio::spawn(async move {
        let cap: AnnotationCapture = from_json(json!({
            "id": "live-after-cancel",
            "comment": "must not be deleted by cancelled sweep",
            "screenshot": png,
        }))
        .expect("capture");
        publish_store.create("proj_one", cap).await
    });

    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert!(
        !publish_task.is_finished(),
        "concurrent screenshot publication MUST wait until cancelled sweep finishes unlinking"
    );

    // Let the sweep worker finish unlinking and release its owned guards.
    release_tx.send(()).expect("release sweep worker");
    publish_task
        .await
        .expect("publish join")
        .expect("publish succeeds after sweep releases locks");

    assert!(
        !orphan_dir.exists(),
        "cancelled sweep worker must have finished removing the orphan directory"
    );
    let live_path = store
        .screenshot_path("proj_one", "live-after-cancel".to_owned())
        .await
        .expect("screenshot_path")
        .expect("newly published screenshot must survive intact");
    assert_eq!(
        std::fs::read(&live_path).expect("read live screenshot"),
        b"concurrent-live-png"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn colliding_project_legacy_screenshot_survives_replacement_and_removal_until_unreferenced() {
    let dir = Dir::new("colliding-legacy-screenshot-protect");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec!["proj:one".into(), "proj_one".into()]));
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects,
    );

    // Confirm both projects collide on the same sanitized directory `proj_one`.
    assert_eq!(super::folder_name("proj:one"), "proj_one");
    assert_eq!(super::folder_name("proj_one"), "proj_one");

    let shared_dir = dir.0.join("annotations").join("proj_one");
    std::fs::create_dir_all(&shared_dir).expect("create shared dir");
    let legacy_a1 = shared_dir.join("a1.png");
    let legacy_a2 = shared_dir.join("a2.png");
    std::fs::write(&legacy_a1, b"legacy-a1-png").expect("write a1.png");
    std::fs::write(&legacy_a2, b"legacy-a2-png").expect("write a2.png");

    // Seed both projects in SQLite with legacy screenshot rows (has_screenshot=1, screenshot_file=NULL)
    // and mark legacy project imports done so `create`/`remove` operate directly on SQLite rows.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            for project in ["proj:one", "proj_one"] {
                let marker = super::legacy_project_marker(project);
                laravel::db::query!(
                    tx,
                    "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({marker}, 1)"
                )
                .insert()
                .await?;
                let empty_payload = "{}";
                for (num, id) in [(1i64, "a1"), (2i64, "a2")] {
                    laravel::db::query!(
                        tx,
                        "INSERT INTO annotations ( \
                            project_id, annotation_id, number, revision, status, comment, \
                            summary, question, has_screenshot, screenshot_file, created_at_iso, \
                            claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                         ) VALUES ( \
                            {project}, {id}, {num}, {num}, 'todo', 'legacy note', \
                            NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                            NULL, NULL, {empty_payload}, {ts}, {ts} \
                         )"
                    )
                    .insert()
                    .await?;
                }
                laravel::db::query!(
                    tx,
                    "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                     VALUES ({project}, 2, 2)"
                )
                .insert()
                .await?;
            }
            Ok(())
        })
        .await
    })
    .await
    .expect("seed colliding legacy annotations");

    // 1. Replacement on `proj:one`'s `a1` MUST NOT delete `proj_one`'s live legacy `a1.png`.
    let replacement_png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"new-proj-colon-one-a1")
    );
    store
        .create(
            "proj:one",
            rich_capture("a1", "updated with new shot", Some(&replacement_png)),
        )
        .await
        .expect("replace proj:one a1");
    assert_eq!(
        std::fs::read(&legacy_a1).expect("legacy a1.png must remain intact for proj_one"),
        b"legacy-a1-png"
    );
    assert_eq!(
        store
            .screenshot_path("proj_one", "a1".to_owned())
            .await
            .expect("path ok"),
        Some(legacy_a1.clone())
    );
    let new_colon_path = store
        .screenshot_path("proj:one", "a1".to_owned())
        .await
        .expect("new path ok")
        .expect("versioned screenshot exists");
    assert_ne!(new_colon_path, legacy_a1);
    assert_eq!(
        std::fs::read(&new_colon_path).expect("read new shot"),
        b"new-proj-colon-one-a1"
    );

    // 2. Explicit removal of `proj:one`'s `a2` MUST NOT delete `proj_one`'s live legacy `a2.png`.
    store
        .remove("proj:one", Some(vec!["a2".to_owned()]), None)
        .await
        .expect("remove proj:one a2");
    assert_eq!(
        std::fs::read(&legacy_a2).expect("legacy a2.png must remain intact for proj_one"),
        b"legacy-a2-png"
    );
    assert_eq!(
        store
            .screenshot_path("proj_one", "a2".to_owned())
            .await
            .expect("path ok"),
        Some(legacy_a2.clone())
    );

    // 3. Once `proj_one` ALSO replaces `a1` and removes `a2`, zero live rows reference those
    //    legacy paths across all projects, so BOTH legacy files are now cleanly unlinked.
    let replacement_png_2 = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"new-proj-underscore-one-a1")
    );
    store
        .create(
            "proj_one",
            rich_capture("a1", "updated proj_one a1", Some(&replacement_png_2)),
        )
        .await
        .expect("replace proj_one a1");
    assert!(
        !legacy_a1.exists(),
        "legacy a1.png must be unlinked once zero projects reference it"
    );

    store
        .remove("proj_one", Some(vec!["a2".to_owned()]), None)
        .await
        .expect("remove proj_one a2");
    assert!(
        !legacy_a2.exists(),
        "legacy a2.png must be unlinked once zero projects reference it"
    );

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn annotation_item_marker_does_not_collide_with_whole_project_marker_or_colons() {
    assert_ne!(
        super::legacy_item_marker("p", "n"),
        super::legacy_project_marker("item:p:n")
    );
    assert!(
        !super::legacy_item_marker("p", "n").starts_with("annotations:"),
        "item markers must live outside the annotations: namespace"
    );
    assert_ne!(
        super::legacy_item_marker("a:b", "c"),
        super::legacy_item_marker("a", "b:c"),
        "length-prefixed item markers must never collide across project/id colons"
    );

    let dir = Dir::new("item-marker-namespace");
    let folder_p = dir.0.join("annotations").join(super::folder_name("p"));
    let folder_colliding = dir
        .0
        .join("annotations")
        .join(super::folder_name("item:p:n"));
    std::fs::create_dir_all(&folder_p).expect("dir p");
    std::fs::create_dir_all(&folder_colliding).expect("dir item:p:n");

    std::fs::write(
        folder_p.join("n.json"),
        json!({
            "id": "n",
            "projectId": "p",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Item n in project p",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write p/n.json");
    std::fs::write(
        folder_colliding.join("other-note.json"),
        json!({
            "id": "other-note",
            "projectId": "item:p:n",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Whole-project note in item:p:n",
            "hasScreenshot": false,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write item:p:n/other-note.json");

    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        Arc::new(FixedProjects(vec!["p".into(), "item:p:n".into()])),
    );

    let list_p = store.list("p").await.expect("list p");
    assert_eq!(ids(&list_p), ["n"]);

    let list_colliding = store.list("item:p:n").await.expect("list item:p:n");
    assert_eq!(
        ids(&list_colliding),
        ["other-note"],
        "importing item `n` in project `p` must NOT skip whole-project legacy import for `item:p:n`"
    );

    app.shutdown().await;
}

#[test]
fn screenshot_retry_syncs_full_parent_chain_after_parent_sync_failure() {
    for failed_parent in 0..3 {
        let dir = Dir::new("screenshot-sync-retry");
        let annotations_root = dir.0.join("annotations");
        let project_dir = annotations_root.join("proj_retry");
        let screenshots_root = project_dir.join(super::SCREENSHOTS_SUBDIR);
        let parents = [project_dir.clone(), annotations_root, dir.0.clone()];
        let failed_path = parents.get(failed_parent).expect("parent under test");
        let failed = super::write_versioned_screenshot_with_sync(
            &project_dir,
            "a1",
            "png",
            b"failed-bytes",
            |path| {
                if path == failed_path {
                    return Err(std::io::Error::other("injected parent sync failure"));
                }
                Ok(())
            },
        );
        assert!(
            failed.is_err(),
            "parent sync failure must abort publication"
        );
        assert!(screenshots_root.is_dir(), "ancestors remain for the retry");
        assert_eq!(
            std::fs::read_dir(&screenshots_root)
                .expect("screenshots")
                .count(),
            0
        );

        let mut synced = Vec::new();
        let (_, target) = super::write_versioned_screenshot_with_sync(
            &project_dir,
            "a1",
            "png",
            b"retry-bytes",
            |path| {
                synced.push(path.to_path_buf());
                Ok(())
            },
        )
        .expect("retry succeeds");
        let mut expected = vec![
            target.parent().expect("nonce dir").to_path_buf(),
            screenshots_root,
        ];
        expected.extend(parents);
        assert_eq!(synced, expected, "retry must sync every ancestor");
        assert_eq!(
            std::fs::read(target).expect("published screenshot"),
            b"retry-bytes"
        );
    }
}

#[test]
fn screenshot_publish_syncs_full_directory_chain_up_to_state_dir() {
    let dir = Dir::new("screenshot-sync-chain");
    let state_dir = dir.0.clone();
    let annotations_root = state_dir.join("annotations");
    let project_dir = annotations_root.join("proj_fresh");
    let screenshots_root = project_dir.join(super::SCREENSHOTS_SUBDIR);

    // 1. Cold state_dir (annotations/ does not exist yet): must sync nonce_dir, screenshots,
    //    project_dir, annotations_root, AND state_dir.
    let mut synced_cold = Vec::new();
    let (_, target1) = super::write_versioned_screenshot_with_sync(
        &project_dir,
        "a1",
        "png",
        b"cold-bytes",
        |path| {
            synced_cold.push(path.to_path_buf());
            Ok(())
        },
    )
    .expect("cold write");
    let nonce_dir1 = target1.parent().expect("nonce dir").to_path_buf();
    assert_eq!(
        synced_cold,
        vec![
            nonce_dir1,
            screenshots_root.clone(),
            project_dir.clone(),
            annotations_root.clone(),
            state_dir.clone(),
        ],
        "creating annotations/ must sync every parent all the way up to state_dir"
    );

    // 2. Subsequent publications sync the same full chain, even with existing ancestors.
    let mut synced_warm = Vec::new();
    let (_, target2) = super::write_versioned_screenshot_with_sync(
        &project_dir,
        "a2",
        "png",
        b"warm-bytes",
        |path| {
            synced_warm.push(path.to_path_buf());
            Ok(())
        },
    )
    .expect("warm write");
    let nonce_dir2 = target2.parent().expect("nonce dir").to_path_buf();
    assert_eq!(
        synced_warm,
        vec![
            nonce_dir2,
            screenshots_root,
            project_dir,
            annotations_root.clone(),
            state_dir.clone(),
        ]
    );

    // 3. A second project also syncs up to state_dir, even though annotations/ exists.
    let project_dir2 = annotations_root.join("proj_second");
    let screenshots_root2 = project_dir2.join(super::SCREENSHOTS_SUBDIR);
    let mut synced_second_proj = Vec::new();
    let (_, target3) = super::write_versioned_screenshot_with_sync(
        &project_dir2,
        "b1",
        "png",
        b"second-bytes",
        |path| {
            synced_second_proj.push(path.to_path_buf());
            Ok(())
        },
    )
    .expect("second project write");
    let nonce_dir3 = target3.parent().expect("nonce dir").to_path_buf();
    assert_eq!(
        synced_second_proj,
        vec![
            nonce_dir3,
            screenshots_root2,
            project_dir2,
            annotations_root,
            state_dir,
        ]
    );
}

#[test]
fn screenshot_publish_retry_after_state_dir_sync_failure_still_syncs_full_ancestor_chain() {
    let dir = Dir::new("screenshot-sync-retry");
    let state_dir = dir.0.clone();
    let annotations_root = state_dir.join("annotations");
    let project_dir = annotations_root.join("proj_retry_sync");
    let screenshots_root = project_dir.join(super::SCREENSHOTS_SUBDIR);

    // 1. First publish fails while syncing `state_dir`, leaving `annotations/` and `project_dir`
    //    already created on disk.
    let mut first_synced = Vec::new();
    let err = super::write_versioned_screenshot_with_sync(
        &project_dir,
        "a1",
        "png",
        b"attempt-1",
        |path| {
            first_synced.push(path.to_path_buf());
            if path == state_dir {
                Err(std::io::Error::other("simulated state_dir fsync failure"))
            } else {
                Ok(())
            }
        },
    )
    .expect_err("first attempt must fail when state_dir sync fails");
    assert_eq!(err.kind(), std::io::ErrorKind::Other);
    assert!(
        annotations_root.exists() && project_dir.exists() && screenshots_root.exists(),
        "ancestor directories remain on disk after failed state_dir sync"
    );
    assert_eq!(first_synced.last(), Some(&state_dir));

    // 2. Retry MUST unconditionally sync the entire chain all the way up to `state_dir`.
    let mut retry_synced = Vec::new();
    let (_, target) = super::write_versioned_screenshot_with_sync(
        &project_dir,
        "a1",
        "png",
        b"attempt-2",
        |path| {
            retry_synced.push(path.to_path_buf());
            Ok(())
        },
    )
    .expect("retry succeeds");
    let nonce_dir = target.parent().expect("nonce dir").to_path_buf();
    assert_eq!(
        retry_synced,
        vec![
            nonce_dir,
            screenshots_root,
            project_dir,
            annotations_root,
            state_dir,
        ],
        "retry after prior failed state_dir sync must still sync every ancestor through state_dir"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn explicit_remove_retains_screenshot_when_wal_checkpoint_busy_until_startup_sweep() {
    let dir = Dir::new("remove-durable-checkpoint");
    let (app, store1) = open(&dir.0).await;

    let png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"removed-shot-bytes")
    );
    store1
        .create(
            PROJECT,
            rich_capture("rem-wal", "will be removed", Some(&png)),
        )
        .await
        .expect("create rem-wal");
    let shot_path = store1
        .screenshot_path(PROJECT, "rem-wal".to_owned())
        .await
        .expect("path ok")
        .expect("shot exists");
    assert_eq!(
        std::fs::read(&shot_path).expect("read shot"),
        b"removed-shot-bytes"
    );

    // Hold a WAL read snapshot so PRAGMA wal_checkpoint(PASSIVE) returns busy/false.
    let reader = rusqlite::Connection::open(app.db_path()).expect("open reader");
    reader
        .execute_batch("BEGIN TRANSACTION; SELECT COUNT(*) FROM annotations;")
        .expect("hold wal reader");

    let removed = store1
        .remove(PROJECT, Some(vec!["rem-wal".to_owned()]), None)
        .await
        .expect("remove succeeds");
    assert_eq!(removed, vec!["rem-wal"]);
    assert!(
        shot_path.exists(),
        "explicit remove MUST leave screenshot on disk when WAL checkpoint is busy"
    );

    // Release WAL reader and restart store: startup orphan sweep now checkpoints and cleans it up.
    reader.execute_batch("COMMIT;").expect("release reader");
    drop(reader);

    let store2 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_002_000)),
        Arc::new(FixedProjects(vec![PROJECT.into()])),
    );
    store2.list(PROJECT).await.expect("list after restart");
    assert!(
        !shot_path.exists(),
        "startup orphan sweep must clean up the removed screenshot once WAL checkpoints cleanly"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_import_and_screenshot_retirement_serialize_under_screenshot_lock() {
    let dir = Dir::new("legacy-import-retire-lock");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec![
        "proj:one".into(),
        "proj_one".into(),
        "proj:two".into(),
        "proj_two".into(),
    ]));
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects,
    );

    // Part 1: While `retire_screenshots_after_checkpoint` holds `screenshot_lock` + `flock`, a
    // concurrent legacy annotation import MUST block before running its SQLite write transaction,
    // AND retirement MUST preserve `a1.png` because `a1.json` belongs to unimported `proj_one`.
    let shared_one = dir.0.join("annotations").join("proj_one");
    std::fs::create_dir_all(&shared_one).expect("create proj_one dir");
    let a1_png = shared_one.join("a1.png");
    std::fs::write(&a1_png, b"legacy-a1").expect("write a1.png");
    std::fs::write(
        shared_one.join("a1.json"),
        json!({
            "id": "a1",
            "projectId": "proj_one",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Legacy note for proj_one",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write a1.json");

    // Seed `proj:one` as already imported with row `a1` (has_screenshot=1, screenshot_file=NULL),
    // leaving `proj_one` unimported.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            let marker = super::legacy_project_marker("proj:one");
            laravel::db::query!(
                tx,
                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({marker}, 1)"
            )
            .insert()
            .await?;
            let empty_payload = "{}";
            laravel::db::query!(
                tx,
                "INSERT INTO annotations ( \
                    project_id, annotation_id, number, revision, status, comment, \
                    summary, question, has_screenshot, screenshot_file, created_at_iso, \
                    claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                 ) VALUES ( \
                    'proj:one', 'a1', 1, 1, 'todo', 'legacy', \
                    NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                    NULL, NULL, {empty_payload}, {ts}, {ts} \
                 )"
            )
            .insert()
            .await?;
            laravel::db::query!(
                tx,
                "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                 VALUES ('proj:one', 1, 1)"
            )
            .insert()
            .await?;
            Ok(())
        })
        .await
    })
    .await
    .expect("seed proj:one");

    let (retire_entered_tx, retire_entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (retire_release_tx, retire_release_rx) = std::sync::mpsc::channel::<()>();
    *store
        .inner
        .retire_blocking_hook
        .lock()
        .expect("lock retire hook") = Some(super::SweepBlockingHook(Box::new(move || {
        let _ = retire_entered_tx.send(());
        let _ = retire_release_rx.recv();
    })));

    let retire_store = store.clone();
    let retire_task = tokio::spawn(async move {
        retire_store
            .remove("proj:one", Some(vec!["a1".to_owned()]), None)
            .await
    });
    retire_entered_rx
        .await
        .expect("retire worker reached blocking hook while holding locks");

    // Launch legacy import for `proj_one`: it MUST block behind `screenshot_lock` + `flock` and
    // must NOT commit its SQLite transaction before `retire_screenshots_after_checkpoint` releases.
    let import_store = store.clone();
    let import_task = tokio::spawn(async move { import_store.list("proj_one").await });
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert!(
        !import_task.is_finished(),
        "legacy import MUST wait for active screenshot retirement holding screenshot_lock"
    );
    let committed_mid_retire: i64 = app
        .scope(async || -> laravel::Result<i64> {
            let rows = laravel::db::query!(
                "SELECT COUNT(*) AS c FROM annotations WHERE project_id = 'proj_one'"
            )
            .select()
            .await?;
            rows[0].try_get("c")
        })
        .await
        .expect("query proj_one count");
    assert_eq!(
        committed_mid_retire, 0,
        "legacy import must NOT commit a new legacy screenshot reference mid-retirement"
    );

    retire_release_tx.send(()).expect("release retire hook");
    retire_task
        .await
        .expect("retire join")
        .expect("retire succeeds");
    assert_eq!(
        std::fs::read(&a1_png)
            .expect("a1.png MUST survive retirement while proj_one is unimported"),
        b"legacy-a1"
    );
    let listed = import_task
        .await
        .expect("import join")
        .expect("import succeeds after retirement releases locks");
    assert_eq!(ids(&listed), ["a1"]);
    let imported_shot_path = store
        .screenshot_path("proj_one", "a1".to_owned())
        .await
        .expect("screenshot_path ok")
        .expect("imported proj_one annotation MUST still resolve its legacy screenshot");
    assert_eq!(imported_shot_path, a1_png);
    assert_eq!(
        std::fs::read(&imported_shot_path).expect("read imported legacy screenshot"),
        b"legacy-a1"
    );

    // Part 2: When legacy import acquires `screenshot_lock` first and commits `proj_two`'s
    // legacy row before retirement runs, retirement sees `proj_two`'s row and preserves `b1.png`.
    let shared_two = dir.0.join("annotations").join("proj_two");
    std::fs::create_dir_all(&shared_two).expect("create proj_two dir");
    let b1_png = shared_two.join("b1.png");
    std::fs::write(&b1_png, b"legacy-b1").expect("write b1.png");
    std::fs::write(
        shared_two.join("b1.json"),
        json!({
            "id": "b1",
            "projectId": "proj_two",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Legacy note for proj_two",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write b1.json");
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            let marker = super::legacy_project_marker("proj:two");
            laravel::db::query!(
                tx,
                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({marker}, 1)"
            )
            .insert()
            .await?;
            let empty_payload = "{}";
            laravel::db::query!(
                tx,
                "INSERT INTO annotations ( \
                    project_id, annotation_id, number, revision, status, comment, \
                    summary, question, has_screenshot, screenshot_file, created_at_iso, \
                    claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                 ) VALUES ( \
                    'proj:two', 'b1', 1, 1, 'todo', 'legacy', \
                    NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                    NULL, NULL, {empty_payload}, {ts}, {ts} \
                 )"
            )
            .insert()
            .await?;
            laravel::db::query!(
                tx,
                "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                 VALUES ('proj:two', 1, 1)"
            )
            .insert()
            .await?;
            Ok(())
        })
        .await
    })
    .await
    .expect("seed proj:two");

    store.list("proj_two").await.expect("import proj_two");
    store
        .remove("proj:two", Some(vec!["b1".to_owned()]), None)
        .await
        .expect("remove proj:two b1");
    assert_eq!(
        std::fs::read(&b1_png).expect("b1.png must survive for proj_two"),
        b"legacy-b1"
    );

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn case_insensitive_colliding_projects_preserve_live_legacy_screenshots() {
    let dir = Dir::new("case-insensitive-legacy-shots");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec!["Proj".into(), "proj".into()]));
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects,
    );

    let upper_dir = dir.0.join("annotations").join("Proj");
    std::fs::create_dir_all(&upper_dir).expect("create Proj dir");
    let upper_a1 = upper_dir.join("a1.png");
    let upper_a2 = upper_dir.join("A2.png");
    let upper_b3 = upper_dir.join("B3.png");
    std::fs::write(&upper_a1, b"legacy-a1-bytes").expect("write a1.png");
    std::fs::write(&upper_a2, b"legacy-a2-bytes").expect("write A2.png");
    std::fs::write(&upper_b3, b"legacy-b3-bytes").expect("write B3.png");

    let lower_dir = dir.0.join("annotations").join("proj");
    let case_insensitive_fs = lower_dir.join("a1.png").exists();

    // Seed `Proj` with (`a1`, `A2`, `B3`) and `proj` with (`a1`, `a2`) as legacy screenshot rows.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            let empty_payload = "{}";
            for (project, items) in [
                ("Proj", vec![(1i64, "a1"), (2i64, "A2"), (3i64, "B3")]),
                ("proj", vec![(1i64, "a1"), (2i64, "a2")]),
            ] {
                let marker = super::legacy_project_marker(project);
                laravel::db::query!(
                    tx,
                    "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({marker}, 1)"
                )
                .insert()
                .await?;
                let max_num = i64::try_from(items.len()).unwrap_or(0);
                for (num, id) in items {
                    laravel::db::query!(
                        tx,
                        "INSERT INTO annotations ( \
                            project_id, annotation_id, number, revision, status, comment, \
                            summary, question, has_screenshot, screenshot_file, created_at_iso, \
                            claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                         ) VALUES ( \
                            {project}, {id}, {num}, {num}, 'todo', 'legacy note', \
                            NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                            NULL, NULL, {empty_payload}, {ts}, {ts} \
                         )"
                    )
                    .insert()
                    .await?;
                }
                laravel::db::query!(
                    tx,
                    "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                     VALUES ({project}, {max_num}, {max_num})"
                )
                .insert()
                .await?;
            }
            Ok(())
        })
        .await
    })
    .await
    .expect("seed Proj and proj");

    // 1. Single-item replacement on `Proj`'s `a1` MUST preserve `a1.png` because `proj` still
    //    references `a1` (case-insensitive folder match `Proj` == `proj`).
    let replacement = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"new-Proj-a1")
    );
    store
        .create("Proj", rich_capture("a1", "updated", Some(&replacement)))
        .await
        .expect("update Proj a1");
    assert_eq!(
        std::fs::read(&upper_a1).expect("a1.png must survive while proj references a1"),
        b"legacy-a1-bytes"
    );

    // 2. Batch removal on `Proj` of `A2` and `B3` MUST preserve `A2.png` (case-insensitive match
    //    against `proj`'s `a2`) while unlinking `B3.png` (unreferenced by `proj`).
    store
        .remove("Proj", Some(vec!["A2".to_owned(), "B3".to_owned()]), None)
        .await
        .expect("batch remove Proj A2 + B3");
    assert_eq!(
        std::fs::read(&upper_a2).expect("A2.png must survive while proj references a2"),
        b"legacy-a2-bytes"
    );
    assert!(
        !upper_b3.exists(),
        "B3.png has zero remaining references and should be unlinked"
    );

    // 3. Removing `Proj`'s `a1` still leaves `a1.png` intact for `proj`.
    store
        .remove("Proj", Some(vec!["a1".to_owned()]), None)
        .await
        .expect("remove Proj a1");
    assert_eq!(
        std::fs::read(&upper_a1).expect("a1.png must still survive for proj"),
        b"legacy-a1-bytes"
    );

    // 4. Once `proj` removes `a1` and `a2`, zero projects reference them (on case-insensitive
    //    macOS volumes the shared files in `Proj/` are now cleanly unlinked).
    store
        .remove("proj", Some(vec!["a1".to_owned(), "a2".to_owned()]), None)
        .await
        .expect("remove proj a1 + a2");
    if case_insensitive_fs {
        assert!(!upper_a1.exists(), "a1.png unlinked once proj releases it");
        assert!(!upper_a2.exists(), "A2.png unlinked once proj releases it");
    }

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn startup_orphan_sweep_cleans_unreferenced_legacy_screenshots_and_preserves_live_and_unimported()
 {
    let dir = Dir::new("startup-legacy-orphan-sweep");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec![
        "proj:one".into(),
        "Proj_one".into(),
        "proj_pending".into(),
    ]));
    let store1 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects.clone(),
    );

    let proj_dir = dir.0.join("annotations").join("proj_one");
    std::fs::create_dir_all(&proj_dir).expect("create proj_one dir");
    let rem_legacy_json = proj_dir.join("rem-legacy.json");
    let rem_legacy_png = proj_dir.join("rem-legacy.png");
    std::fs::write(
        &rem_legacy_json,
        json!({
            "id": "rem-legacy",
            "projectId": "proj:one",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Imported then removed during busy WAL checkpoint",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write rem-legacy.json");
    std::fs::write(&rem_legacy_png, b"removed-legacy-png").expect("write rem-legacy.png");

    // 1. Import `rem-legacy` into `proj:one`.
    let initial = store1.list("proj:one").await.expect("initial import");
    assert_eq!(ids(&initial), ["rem-legacy"]);

    // 2. Plant:
    //    - `keep-live.png` referenced by colliding project `Proj_one` (case-insensitive folder collision!)
    //    - `unimported.json` + `unimported.png` belonging to an unimported project
    //    - `corrupt-note.json` + `corrupt-note.webp` awaiting repair/import
    //    - Unreferenced direct legacy images with extra extensions (.jpeg, .gif, .svg)
    let keep_live_png = proj_dir.join("keep-live.png");
    std::fs::write(&keep_live_png, b"colliding-live-png").expect("write keep-live.png");
    let unimported_png = proj_dir.join("unimported.png");
    std::fs::write(
        proj_dir.join("unimported.json"),
        json!({
            "id": "unimported",
            "projectId": "proj_pending",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Not imported yet",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write unimported.json");
    std::fs::write(&unimported_png, b"unimported-png").expect("write unimported.png");
    let corrupt_webp = proj_dir.join("corrupt-note.webp");
    std::fs::write(proj_dir.join("corrupt-note.json"), "{ invalid").expect("write corrupt.json");
    std::fs::write(&corrupt_webp, b"corrupt-note-webp").expect("write corrupt-note.webp");
    let orphan_jpeg = proj_dir.join("orphan-extra.jpeg");
    let orphan_gif = proj_dir.join("orphan-extra.gif");
    let orphan_svg = proj_dir.join("orphan-extra.svg");
    std::fs::write(&orphan_jpeg, b"orphan-jpeg").expect("write orphan.jpeg");
    std::fs::write(&orphan_gif, b"orphan-gif").expect("write orphan.gif");
    std::fs::write(&orphan_svg, b"<svg/>").expect("write orphan.svg");

    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            let marker = super::legacy_project_marker("Proj_one");
            laravel::db::query!(
                tx,
                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({marker}, 1)"
            )
            .insert()
            .await?;
            let empty_payload = "{}";
            laravel::db::query!(
                tx,
                "INSERT INTO annotations ( \
                    project_id, annotation_id, number, revision, status, comment, \
                    summary, question, has_screenshot, screenshot_file, created_at_iso, \
                    claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                 ) VALUES ( \
                    'Proj_one', 'keep-live', 1, 1, 'todo', 'live colliding legacy note', \
                    NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                    NULL, NULL, {empty_payload}, {ts}, {ts} \
                 )"
            )
            .insert()
            .await?;
            laravel::db::query!(
                tx,
                "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                 VALUES ('Proj_one', 1, 1)"
            )
            .insert()
            .await?;
            Ok(())
        })
        .await
    })
    .await
    .expect("seed Proj_one live legacy row");

    // 3. Hold a WAL read snapshot so explicit removal of `rem-legacy` cannot checkpoint and MUST
    //    retain `rem-legacy.png` on disk.
    let reader = rusqlite::Connection::open(app.db_path()).expect("open reader");
    reader
        .execute_batch("BEGIN TRANSACTION; SELECT COUNT(*) FROM annotations;")
        .expect("hold wal reader");

    let removed = store1
        .remove("proj:one", Some(vec!["rem-legacy".to_owned()]), None)
        .await
        .expect("remove rem-legacy");
    assert_eq!(removed, vec!["rem-legacy"]);
    assert!(
        rem_legacy_png.exists(),
        "explicit removal of legacy screenshot during busy WAL checkpoint must retain rem-legacy.png"
    );

    // 4. Release WAL reader and restart with a fresh Annotations instance: startup orphan sweep
    //    must clean up `rem-legacy.png` and unreferenced orphans while preserving `keep-live.png`
    //    and any screenshots beside unimported JSON files!
    reader.execute_batch("COMMIT;").expect("release reader");
    drop(reader);

    let store2 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_002_000)),
        projects,
    );
    store2.list("proj:one").await.expect("list after restart");

    assert!(
        !rem_legacy_png.exists(),
        "startup orphan sweep must clean up removed legacy rem-legacy.png once row is gone"
    );
    assert!(!orphan_jpeg.exists(), "unreferenced .jpeg must be swept");
    assert!(!orphan_gif.exists(), "unreferenced .gif must be swept");
    assert!(!orphan_svg.exists(), "unreferenced .svg must be swept");
    assert_eq!(
        std::fs::read(&keep_live_png).expect("colliding project's live legacy screenshot survives"),
        b"colliding-live-png"
    );
    assert_eq!(
        std::fs::read(&unimported_png)
            .expect("legacy screenshot beside unimported .json must survive"),
        b"unimported-png"
    );
    assert_eq!(
        std::fs::read(&corrupt_webp)
            .expect("legacy screenshot beside corrupt/unimported .json must survive"),
        b"corrupt-note-webp"
    );
    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn retirement_preserves_legacy_screenshot_when_unimported_json_exists_case_insensitively() {
    let dir = Dir::new("retire-unimported-json-guard");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec!["proj:one".into(), "proj_one".into()]));
    let store = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects,
    );

    let shared_dir = dir.0.join("annotations").join("proj_one");
    std::fs::create_dir_all(&shared_dir).expect("create proj_one dir");
    let a1_png = shared_dir.join("a1.png");
    let b2_png = shared_dir.join("b2.png");
    std::fs::write(&a1_png, b"unimported-a1-bytes").expect("write a1.png");
    std::fs::write(&b2_png, b"unimported-b2-bytes").expect("write b2.png");
    // Uppercase `A1.json` collides case-insensitively with `proj:one`'s `a1`.
    std::fs::write(
        shared_dir.join("A1.json"),
        json!({
            "id": "A1",
            "projectId": "proj_one",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Unimported A1 for proj_one",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write A1.json");
    std::fs::write(
        shared_dir.join("b2.json"),
        json!({
            "id": "b2",
            "projectId": "proj_one",
            "number": 2,
            "revision": 1,
            "status": "todo",
            "comment": "Unimported b2 for proj_one",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write b2.json");

    // Seed `proj:one` as already imported with legacy rows `a1` and `b2`; `proj_one` is unimported.
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            let marker = super::legacy_project_marker("proj:one");
            laravel::db::query!(
                tx,
                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({marker}, 1)"
            )
            .insert()
            .await?;
            let empty_payload = "{}";
            for (num, id) in [(1i64, "a1"), (2i64, "b2")] {
                laravel::db::query!(
                    tx,
                    "INSERT INTO annotations ( \
                        project_id, annotation_id, number, revision, status, comment, \
                        summary, question, has_screenshot, screenshot_file, created_at_iso, \
                        claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                     ) VALUES ( \
                        'proj:one', {id}, {num}, 1, 'todo', 'legacy', \
                        NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                        NULL, NULL, {empty_payload}, {ts}, {ts} \
                     )"
                )
                .insert()
                .await?;
            }
            laravel::db::query!(
                tx,
                "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                 VALUES ('proj:one', 2, 2)"
            )
            .insert()
            .await?;
            Ok(())
        })
        .await
    })
    .await
    .expect("seed proj:one");

    // 1. Replacing `proj:one`'s `a1` with a versioned screenshot tries to retire `a1.png`,
    //    but MUST preserve it because `A1.json` belongs to unimported `proj_one`.
    let replacement = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"new-proj-colon-a1")
    );
    store
        .create(
            "proj:one",
            rich_capture("a1", "updated", Some(&replacement)),
        )
        .await
        .expect("update proj:one a1");
    assert_eq!(
        std::fs::read(&a1_png)
            .expect("a1.png must survive replacement while A1.json is unimported"),
        b"unimported-a1-bytes"
    );

    // 2. Removing `proj:one`'s `b2` tries to retire `b2.png`, but MUST preserve it while `b2.json`
    //    is unimported.
    store
        .remove("proj:one", Some(vec!["b2".to_owned()]), None)
        .await
        .expect("remove proj:one b2");
    assert_eq!(
        std::fs::read(&b2_png).expect("b2.png must survive removal while b2.json is unimported"),
        b"unimported-b2-bytes"
    );

    // 3. Importing `proj_one` now succeeds and reads its preserved legacy screenshot bytes.
    let imported = store.list("proj_one").await.expect("import proj_one");
    assert_eq!(ids(&imported), ["A1", "b2"]);
    let b2_path = store
        .screenshot_path("proj_one", "b2".to_owned())
        .await
        .expect("b2 screenshot_path")
        .expect("b2 screenshot exists");
    assert_eq!(
        std::fs::read(&b2_path).expect("read imported b2.png"),
        b"unimported-b2-bytes"
    );

    app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn startup_orphan_sweep_cleans_obsolete_legacy_screenshot_with_project_only_marker() {
    let dir = Dir::new("startup-sweep-project-only-marker");
    let app = AppHandle::boot_with_options(&dir.0, None, None)
        .await
        .expect("boot app");
    let projects = Arc::new(FixedProjects(vec![
        "proj:legacy".into(),
        "proj_legacy".into(),
        "proj_unimported".into(),
    ]));
    let store1 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_000_000)),
        projects.clone(),
    );

    let proj_dir = dir.0.join("annotations").join("proj_legacy");
    std::fs::create_dir_all(&proj_dir).expect("create proj_legacy dir");

    // 1. Legacy annotation `a1` imported by an older server that only wrote the whole-project
    //    marker `annotations:proj:legacy` (no per-item marker, no tombstone).
    let a1_legacy_png = proj_dir.join("a1.png");
    std::fs::write(&a1_legacy_png, b"obsolete-a1-legacy-png").expect("write a1.png");
    std::fs::write(
        proj_dir.join("a1.json"),
        json!({
            "id": "a1",
            "projectId": "proj:legacy",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Imported under project-only marker",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write a1.json");

    // 2. Legacy annotation `b2` with a live row pointing to a versioned screenshot and ZERO
    //    `legacy_imports` markers (e.g. older partial import).
    let b2_legacy_png = proj_dir.join("b2.png");
    std::fs::write(&b2_legacy_png, b"obsolete-b2-legacy-png").expect("write b2.png");
    std::fs::write(
        proj_dir.join("b2.json"),
        json!({
            "id": "b2",
            "projectId": "proj_legacy",
            "number": 1,
            "revision": 2,
            "status": "todo",
            "comment": "Already live with versioned screenshot",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write b2.json");
    let b2_versioned_rel = "screenshots/live-b2-nonce/b2.png";
    let b2_versioned_path = proj_dir.join(b2_versioned_rel);
    std::fs::create_dir_all(b2_versioned_path.parent().expect("b2 versioned dir"))
        .expect("create b2 versioned dir");
    std::fs::write(&b2_versioned_path, b"live-b2-versioned-png").expect("write b2 versioned png");

    // 3. Truly unimported annotation `c3` with no markers, no live row, and no tombstone.
    let c3_unimported_png = proj_dir.join("c3.png");
    std::fs::write(&c3_unimported_png, b"unimported-c3-png").expect("write c3.png");
    std::fs::write(
        proj_dir.join("c3.json"),
        json!({
            "id": "c3",
            "projectId": "proj_unimported",
            "number": 1,
            "revision": 1,
            "status": "todo",
            "comment": "Still unimported",
            "hasScreenshot": true,
            "createdAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .expect("write c3.json");

    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let ts = laravel::time::Timestamp::now();
            let project_only_marker = super::legacy_project_marker("proj:legacy");
            laravel::db::query!(
                tx,
                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) \
                 VALUES ({project_only_marker}, 1)"
            )
            .insert()
            .await?;
            let empty_payload = "{}";
            laravel::db::query!(
                tx,
                "INSERT INTO annotations ( \
                    project_id, annotation_id, number, revision, status, comment, \
                    summary, question, has_screenshot, screenshot_file, created_at_iso, \
                    claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                 ) VALUES ( \
                    'proj:legacy', 'a1', 1, 1, 'todo', 'Imported under project-only marker', \
                    NULL, 0, 1, NULL, '2026-01-01T00:00:00Z', \
                    NULL, NULL, {empty_payload}, {ts}, {ts} \
                 )"
            )
            .insert()
            .await?;
            laravel::db::query!(
                tx,
                "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                 VALUES ('proj:legacy', 1, 1)"
            )
            .insert()
            .await?;
            laravel::db::query!(
                tx,
                "INSERT INTO annotations ( \
                    project_id, annotation_id, number, revision, status, comment, \
                    summary, question, has_screenshot, screenshot_file, created_at_iso, \
                    claimed_at_iso, completed_at_iso, payload_json, created_at, updated_at \
                 ) VALUES ( \
                    'proj_legacy', 'b2', 1, 2, 'todo', 'Already live with versioned screenshot', \
                    NULL, 0, 1, {b2_versioned_rel}, '2026-01-01T00:00:00Z', \
                    NULL, NULL, {empty_payload}, {ts}, {ts} \
                 )"
            )
            .insert()
            .await?;
            laravel::db::query!(
                tx,
                "INSERT OR REPLACE INTO annotation_project_sequences (project_id, last_number, revision) \
                 VALUES ('proj_legacy', 1, 2)"
            )
            .insert()
            .await?;
            Ok(())
        })
        .await
    })
    .await
    .expect("seed legacy project-only and live-row state");

    // Hold a WAL read snapshot while updating `a1` to a versioned screenshot so retirement of the
    // obsolete legacy `a1.png` is deferred to startup orphan sweep.
    let reader = rusqlite::Connection::open(app.db_path()).expect("open reader");
    reader
        .execute_batch("BEGIN TRANSACTION; SELECT COUNT(*) FROM annotations;")
        .expect("hold wal reader");

    let new_png = format!(
        "data:image/png;base64,{}",
        conn_support::base64::encode(b"new-a1-versioned-png")
    );
    store1
        .create(
            "proj:legacy",
            rich_capture("a1", "Updated with versioned screenshot", Some(&new_png)),
        )
        .await
        .expect("update a1 with versioned screenshot");

    let a1_versioned_path = store1
        .screenshot_path("proj:legacy", "a1".to_owned())
        .await
        .expect("versioned screenshot_path")
        .expect("versioned screenshot exists");
    assert_ne!(a1_versioned_path, a1_legacy_png);
    assert!(
        a1_legacy_png.exists(),
        "busy WAL checkpoint must defer retiring obsolete legacy a1.png"
    );

    // Release WAL reader and restart store: startup orphan sweep must sweep obsolete `a1.png` and
    // `b2.png`, preserve both live versioned screenshots, and preserve unimported `c3.png`.
    reader.execute_batch("COMMIT;").expect("release reader");
    drop(reader);

    let store2 = Annotations::new(
        app.clone(),
        &dir.0,
        Arc::new(TestClock::new(1_700_000_002_000)),
        projects,
    );
    store2
        .list("proj:legacy")
        .await
        .expect("list after restart");

    assert!(
        !a1_legacy_png.exists(),
        "startup orphan sweep must clean obsolete legacy a1.png under project-only marker"
    );
    assert!(
        !b2_legacy_png.exists(),
        "startup orphan sweep must clean obsolete legacy b2.png when live row already exists"
    );
    assert_eq!(
        std::fs::read(&a1_versioned_path).expect("live a1 versioned screenshot survives"),
        b"new-a1-versioned-png"
    );
    assert_eq!(
        std::fs::read(&b2_versioned_path).expect("live b2 versioned screenshot survives"),
        b"live-b2-versioned-png"
    );
    assert_eq!(
        std::fs::read(&c3_unimported_png).expect("unimported c3.png must survive"),
        b"unimported-c3-png"
    );

    app.shutdown().await;
}
