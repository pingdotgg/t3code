//! Review guide rows: stored and read through the `laravel-rust` `PullRequestReviewGuide`
//! model in `<state-dir>/app.sqlite`, with a read-only legacy fallback to `<state-dir>/review-guides.sqlite`
//! and T3's `statev2.sqlite` when a pull request has no row in `app.sqlite` yet.

use super::{Failure, operation_error};
use crate::{laravel_app::AppHandle, models::PullRequestReviewGuide as StoredReviewGuide};
use conn_contract::{PullRequestReviewGuide, from_json, to_json};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use std::path::PathBuf;

// Bound stored rows to 8 MiB; T3 does not cap its stored guide JSON.
const MAX_GUIDE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
#[error("Could not read the stored review guide.")]
struct ReadError;

/// Legacy file earlier versions of this server kept review guides in (read-only fallback only).
pub(super) const OWN_FILE: &str = "review-guides.sqlite";

#[cfg(test)]
pub(super) async fn load(
    paths: Vec<PathBuf>,
    host: String,
    repository: String,
    number: u32,
) -> Result<Value, Failure> {
    load_with_app(None, paths, host, repository, number).await
}

pub(super) async fn load_with_app(
    app: Option<&AppHandle>,
    legacy_paths: Vec<PathBuf>,
    host: String,
    repository: String,
    number: u32,
) -> Result<Value, Failure> {
    if let Some(app) = app {
        let host_query = host.clone();
        let repository_query = repository.clone();
        let number_query = i64::from(number);
        let row = app
            .scope(async || {
                StoredReviewGuide::query()
                    .filter(
                        StoredReviewGuide::host.eq(host_query)
                            & StoredReviewGuide::repository.eq(repository_query)
                            & StoredReviewGuide::number.eq(number_query),
                    )
                    .first()
                    .await
            })
            .await
            .map_err(|_| {
                operation_error("reviewGuide", "Could not read the stored review guide.")
            })?;
        if let Some(record) = row {
            let guide = decode_guide(&record.guide_json).map_err(|_| {
                operation_error("reviewGuide", "Could not read the stored review guide.")
            })?;
            return Ok(to_json(&guide));
        }
    }

    tokio::task::spawn_blocking(move || {
        for path in legacy_paths {
            if let Some(guide) = read_legacy(path, &host, &repository, number)? {
                return Ok(Some(guide));
            }
        }
        Ok::<_, ReadError>(None)
    })
    .await
    .map_err(|_| operation_error("reviewGuide", "Could not read the stored review guide."))?
    .map(|guide| guide.map_or(Value::Null, |g| to_json(&g)))
    .map_err(|_| operation_error("reviewGuide", "Could not read the stored review guide."))
}

fn read_legacy(
    path: PathBuf,
    host: &str,
    repository: &str,
    number: u32,
) -> Result<Option<PullRequestReviewGuide>, ReadError> {
    if !path.try_exists().map_err(|_| ReadError)? {
        return Ok(None);
    }
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| ReadError)?;
    connection
        .execute_batch("PRAGMA cache_size=-256; PRAGMA mmap_size=0; PRAGMA query_only=ON;")
        .map_err(|_| ReadError)?;
    let table: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='pull_request_review_guides')",
            [],
            |row| row.get(0),
        )
        .map_err(|_| ReadError)?;
    if !table {
        return Ok(None);
    }
    let row: Option<Option<String>> = connection
        .query_row(
            "SELECT CASE WHEN length(CAST(guide_json AS BLOB)) <= ?4 THEN guide_json ELSE NULL END FROM pull_request_review_guides WHERE host=?1 AND repository=?2 AND number=?3",
            rusqlite::params![host, repository, number, MAX_GUIDE_BYTES],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| ReadError)?;
    let Some(raw) = row else {
        return Ok(None);
    };
    let raw = raw.ok_or(ReadError)?;
    decode_guide(&raw).map(Some)
}

fn decode_guide(raw: &str) -> Result<PullRequestReviewGuide, ReadError> {
    if raw.len() > MAX_GUIDE_BYTES {
        return Err(ReadError);
    }
    let mut value: Value = serde_json::from_str(raw).map_err(|_| ReadError)?;
    normalize_selection(value.get_mut("modelSelection").ok_or(ReadError)?)?;
    let mut guide = from_json::<PullRequestReviewGuide>(value.clone()).map_err(|_| ReadError)?;
    nonblank(&mut guide.head_sha)?;
    for (index, stop) in guide.stops.iter_mut().enumerate() {
        if value
            .get("stops")
            .and_then(|s| s.get(index))
            .and_then(|s| s.get("attention"))
            .is_none()
        {
            return Err(ReadError);
        }
        nonblank(&mut stop.title)?;
        if let Some(attention) = stop.attention.as_mut() {
            nonblank(&mut attention.note)?;
        }
        for excerpt in &mut stop.excerpts {
            nonblank(&mut excerpt.path)?;
            if excerpt.start < 1 || excerpt.end < 1 {
                return Err(ReadError);
            }
        }
        for file in &mut stop.files {
            nonblank(&mut file.path)?;
        }
        for note in &mut stop.notes {
            nonblank(&mut note.path)?;
            nonblank(&mut note.title)?;
            if note.line < 1 {
                return Err(ReadError);
            }
        }
        for question in &mut stop.questions {
            nonblank(question)?;
        }
    }
    Ok(guide)
}

/// `PullRequestReviewGuideRepository.put`: one row per pull request, replaced on a new guide.
pub(super) async fn store(
    app: &AppHandle,
    host: String,
    repository: String,
    number: u32,
    guide: Value,
) -> Result<(), String> {
    let text = guide.to_string();
    // A guide the reader would refuse must not replace the readable one.
    if text.len() > MAX_GUIDE_BYTES {
        return Err("The review guide is too large to store.".into());
    }
    app.scope(async || {
        StoredReviewGuide::upsert(
            [laravel::model::row!(StoredReviewGuide {
                host,
                repository,
                number: i64::from(number),
                guide_json: text,
            })],
            (
                StoredReviewGuide::host,
                StoredReviewGuide::repository,
                StoredReviewGuide::number,
            ),
            (StoredReviewGuide::guide_json,),
        )
        .await
    })
    .await
    .map(|_| ())
    .map_err(|error| error.to_string())
}

fn nonblank(value: &mut String) -> Result<(), ReadError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(ReadError);
    }
    if trimmed.len() != value.len() {
        *value = trimmed.to_owned();
    }
    Ok(())
}

fn normalize_selection(value: &mut Value) -> Result<(), ReadError> {
    let source = value.as_object().ok_or(ReadError)?;
    fn string(v: Option<&Value>) -> Result<&str, ReadError> {
        v.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(ReadError)
    }
    let instance = string(source.get("instanceId").or_else(|| source.get("provider")))?;
    let model = string(source.get("model"))?;
    let mut out = json!({"instanceId":instance,"model":model});
    if let Some(options) = source.get("options").filter(|v| !v.is_null()) {
        let selections = if let Some(options) = options.as_object() {
            options
                .iter()
                .filter_map(|(id, value)| {
                    let id = id.trim();
                    if id.is_empty() {
                        return None;
                    }
                    if let Some(value) = value.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        Some(json!({"id":id,"value":value}))
                    } else {
                        value.as_bool().map(|value| json!({"id":id,"value":value}))
                    }
                })
                .collect()
        } else {
            options
                .as_array()
                .ok_or(ReadError)?
                .iter()
                .map(|selection| {
                    let id = string(selection.get("id"))?;
                    let value = selection.get("value").ok_or(ReadError)?;
                    let value = if value.is_boolean() {
                        value.clone()
                    } else {
                        json!(string(Some(value))?)
                    };
                    Ok(json!({"id":id,"value":value}))
                })
                .collect::<Result<Vec<_>, ReadError>>()?
        };
        out["options"] = json!(selections);
    }
    *value = out;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "conn-guides-{label}-{}-{}",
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

    #[tokio::test]
    async fn model_round_trip_upserts_normalizes_and_enforces_size_cap() {
        let dir = TempDir::new("roundtrip");
        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot laravel app");
        let fixture: Value =
            serde_json::from_str(include_str!("guide-fixture.json")).expect("fixture");

        // Store a guide using legacy `provider` + object `options` to prove normalization on read.
        let mut initial = fixture["guide"].clone();
        initial["modelSelection"] = json!({
            "provider": "codex",
            "model": "gpt-6.1-sol",
            "options": {"reasoning_effort": "high", "fast": false}
        });
        store(&app, "github.com".into(), "a/b".into(), 7, initial)
            .await
            .expect("initial store");

        assert!(
            !dir.0.join(OWN_FILE).exists(),
            "writes go to app.sqlite and must not create legacy review-guides.sqlite"
        );

        let loaded = load_with_app(
            Some(&app),
            vec![dir.0.join(OWN_FILE), dir.0.join("statev2.sqlite")],
            "github.com".into(),
            "a/b".into(),
            7,
        )
        .await
        .expect("load stored guide");
        assert_eq!(
            loaded["headSha"], fixture["guide"]["headSha"],
            "loaded guide matches stored headSha"
        );
        assert_eq!(
            loaded["modelSelection"]["instanceId"], "codex",
            "provider field normalized to instanceId"
        );
        assert!(
            loaded["modelSelection"]["options"].is_array(),
            "options object normalized to selection array"
        );

        // Overwrite the same (host, repository, number) key via upsert and confirm single row.
        let mut updated = fixture["guide"].clone();
        updated["headSha"] = json!("new-head-sha");
        store(&app, "github.com".into(), "a/b".into(), 7, updated.clone())
            .await
            .expect("upsert overwrite");

        let count = app
            .scope(async || StoredReviewGuide::query().count().await)
            .await
            .expect("count rows");
        assert_eq!(count, 1, "upsert replaces row for same PR key");

        let reloaded = load_with_app(Some(&app), vec![], "github.com".into(), "a/b".into(), 7)
            .await
            .expect("reload updated guide");
        assert_eq!(reloaded, updated, "reloaded guide reflects updated row");

        // Enforce 8 MiB size cap on store without clobbering the readable row.
        let oversized = json!({"headSha": "x".repeat(MAX_GUIDE_BYTES + 1)});
        let err = store(&app, "github.com".into(), "a/b".into(), 7, oversized)
            .await
            .expect_err("oversized guide must be rejected");
        assert_eq!(
            err, "The review guide is too large to store.",
            "exact size-cap error preserved"
        );
        let intact = load_with_app(Some(&app), vec![], "github.com".into(), "a/b".into(), 7)
            .await
            .expect("previous guide stays intact");
        assert_eq!(
            intact, updated,
            "rejected oversized write must not replace previous guide"
        );

        app.shutdown().await;
    }

    #[tokio::test]
    async fn app_sqlite_wins_and_falls_back_read_only_to_legacy_sqlite() {
        let dir = TempDir::new("legacy-fallback");
        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot laravel app");
        let fixture: Value =
            serde_json::from_str(include_str!("guide-fixture.json")).expect("fixture");
        let schema = fixture["schema"].as_str().expect("schema");
        let stored = fixture["stored"].as_str().expect("stored");

        // Seed T3's statev2.sqlite with PR #7.
        let t3_path = dir.0.join("statev2.sqlite");
        let t3_db = Connection::open(&t3_path).expect("open statev2");
        t3_db.execute_batch(schema).expect("create T3 table");
        t3_db
            .execute(
                "INSERT INTO pull_request_review_guides (host, repository, number, guide_json) VALUES ('github.com', 'a/b', 7, ?1)",
                [stored],
            )
            .expect("insert T3 row");
        drop(t3_db);

        // Seed legacy review-guides.sqlite with PR #8.
        let legacy_path = dir.0.join(OWN_FILE);
        let mut legacy_guide = fixture["guide"].clone();
        legacy_guide["headSha"] = json!("legacy-own-head");
        let legacy_db = Connection::open(&legacy_path).expect("open legacy review-guides");
        legacy_db
            .execute_batch(schema)
            .expect("create legacy table");
        legacy_db
            .execute(
                "INSERT INTO pull_request_review_guides (host, repository, number, guide_json) VALUES ('github.com', 'a/b', 8, ?1)",
                [legacy_guide.to_string()],
            )
            .expect("insert legacy row");
        drop(legacy_db);

        let legacy_paths = vec![legacy_path.clone(), t3_path.clone()];

        // Fallback reads PR #7 from statev2.sqlite and PR #8 from review-guides.sqlite.
        let from_t3 = load_with_app(
            Some(&app),
            legacy_paths.clone(),
            "github.com".into(),
            "a/b".into(),
            7,
        )
        .await
        .expect("fallback to statev2");
        assert_eq!(from_t3, fixture["guide"], "reads T3 statev2 fallback");

        let from_legacy = load_with_app(
            Some(&app),
            legacy_paths.clone(),
            "github.com".into(),
            "a/b".into(),
            8,
        )
        .await
        .expect("fallback to legacy review-guides");
        assert_eq!(
            from_legacy, legacy_guide,
            "reads legacy review-guides.sqlite fallback"
        );

        // Once stored in app.sqlite, app.sqlite takes precedence over legacy databases.
        let mut newer = fixture["guide"].clone();
        newer["headSha"] = json!("app-sqlite-head");
        store(&app, "github.com".into(), "a/b".into(), 7, newer.clone())
            .await
            .expect("store newer guide in app.sqlite");

        let preferred = load_with_app(
            Some(&app),
            legacy_paths,
            "github.com".into(),
            "a/b".into(),
            7,
        )
        .await
        .expect("load preferred guide");
        assert_eq!(
            preferred, newer,
            "app.sqlite row must take precedence over legacy statev2.sqlite"
        );

        app.shutdown().await;
    }
}
