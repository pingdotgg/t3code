//! The webhook delivery log and the replay keys, in `<state-dir>/app.sqlite`, with the T3
//! server's tables and rules (`scheduled_task_webhook_deliveries`,
//! `scheduled_task_webhook_replay_keys`), plus one-shot import from legacy
//! `<state-dir>/scheduled-task-webhooks.sqlite`.

use std::path::Path;

use tokio::sync::Mutex;

use crate::{laravel_app::AppHandle, models::WebhookDelivery};

/// Rows kept per task in each bucket (`WEBHOOK_DELIVERY_RETENTION` and the two suppression
/// buckets).
pub const MAIN_RETENTION: i64 = 50;
pub const DEDUPE_RETENTION: i64 = 20;
pub const FILTERED_RETENTION: i64 = 20;
/// `PROMPT_TOO_LONG`: its rows count in the suppression bucket.
pub const PROMPT_TOO_LONG: &str = "The filled-in prompt is too long.";
/// How long a replay key holds (7 days).
pub const REPLAY_KEY_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Legacy SQLite file name for one-shot import.
const LEGACY_FILE_NAME: &str = "scheduled-task-webhooks.sqlite";
/// Marker key in `legacy_imports` preventing re-import after deletions.
const LEGACY_IMPORT_SOURCE: &str = "scheduled_task_webhooks";

pub type Result<T> = std::result::Result<T, String>;

/// One logged request, as `recordDelivery` writes it (body, headers and query already
/// limited and redacted by the caller).
#[derive(Clone, PartialEq, Eq)]
pub struct DeliveryRow {
    pub delivery_id: String,
    pub task_id: String,
    pub received_at: String,
    pub method: String,
    pub query: String,
    pub headers_json: String,
    pub body: String,
    pub body_bytes: i64,
    pub body_truncated: bool,
    pub outcome: String,
    pub signature_verified: bool,
    pub missing_fields_json: String,
    pub rendered_prompt: Option<String>,
    pub error: Option<String>,
}

impl std::fmt::Debug for DeliveryRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The body may hold what the sender considers private.
        f.debug_struct("DeliveryRow")
            .field("delivery_id", &self.delivery_id)
            .field("task_id", &self.task_id)
            .field("outcome", &self.outcome)
            .finish_non_exhaustive()
    }
}

impl From<WebhookDelivery> for DeliveryRow {
    fn from(model: WebhookDelivery) -> Self {
        Self {
            delivery_id: model.delivery_id,
            task_id: model.task_id,
            received_at: model.received_at,
            method: model.method,
            query: model.query_string,
            headers_json: model.headers_json,
            body: model.body,
            body_bytes: model.body_bytes,
            body_truncated: model.body_truncated,
            outcome: model.outcome,
            signature_verified: model.signature_verified,
            missing_fields_json: model.missing_fields_json,
            rendered_prompt: model.rendered_prompt,
            error: model.error,
        }
    }
}

/// `deliveryBucket`: each suppression bucket keeps its own rows, never real run history.
pub fn bucket(outcome: &str, error: Option<&str>) -> &'static str {
    match outcome {
        "filtered" => "filtered",
        "duplicate" | "coalesced" | "rate_limited" => "dedupe",
        _ if error == Some(PROMPT_TOO_LONG) => "dedupe",
        _ => "main",
    }
}

async fn prune(
    tx: &mut laravel::db::AnyTransaction<'_>,
    task_id: &str,
    bucket: &str,
) -> laravel::Result<()> {
    let keep = match bucket {
        "main" => MAIN_RETENTION,
        "filtered" => FILTERED_RETENTION,
        _ => DEDUPE_RETENTION,
    };
    let task_id = task_id.to_owned();
    let bucket = bucket.to_owned();
    laravel::db::query!(
        tx,
        "DELETE FROM scheduled_task_webhook_deliveries
         WHERE task_id = {task_id}
           AND (CASE WHEN outcome = 'filtered' THEN 'filtered'
                     WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited')
                       OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
                     ELSE 'main' END) = {bucket}
           AND delivery_id NOT IN (
             SELECT delivery_id FROM scheduled_task_webhook_deliveries
             WHERE task_id = {task_id}
               AND (CASE WHEN outcome = 'filtered' THEN 'filtered'
                         WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited')
                           OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
                         ELSE 'main' END) = {bucket}
             ORDER BY received_at DESC, rowid DESC LIMIT {keep})"
    )
    .delete()
    .await?;
    Ok(())
}

/// `recordDelivery`: writes the row and trims its bucket. A second write of the same id
/// replaces the outcome fields.
pub async fn record(app: &AppHandle, row: &DeliveryRow) -> Result<()> {
    let row = row.clone();
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            let delivery_id = row.delivery_id.clone();
            let task_id = row.task_id.clone();
            let received_at = row.received_at.clone();
            let method = row.method.clone();
            let query = row.query.clone();
            let headers_json = row.headers_json.clone();
            let body = row.body.clone();
            let body_bytes = row.body_bytes;
            let body_truncated = row.body_truncated;
            let outcome = row.outcome.clone();
            let signature_verified = row.signature_verified;
            let missing_fields_json = row.missing_fields_json.clone();
            let rendered_prompt = row.rendered_prompt.clone();
            let error = row.error.clone();
            laravel::db::query!(
                tx,
                "INSERT INTO scheduled_task_webhook_deliveries (
                   delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes,
                   body_truncated, outcome, signature_verified, missing_fields_json, rendered_prompt, error)
                 VALUES (
                   {delivery_id}, {task_id}, {received_at}, {method}, {query}, {headers_json}, {body}, {body_bytes},
                   {body_truncated}, {outcome}, {signature_verified}, {missing_fields_json}, {rendered_prompt}, {error})
                 ON CONFLICT (delivery_id) DO UPDATE SET
                   outcome = excluded.outcome,
                   signature_verified = excluded.signature_verified,
                   missing_fields_json = excluded.missing_fields_json,
                   rendered_prompt = excluded.rendered_prompt,
                   error = excluded.error"
            )
            .insert()
            .await?;
            prune(tx, &row.task_id, bucket(&row.outcome, row.error.as_deref())).await?;
            Ok(())
        })
        .await
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

/// `markDeliveryFailed`: the delivery's run did not start (or its end was not recorded).
pub async fn mark_failed(app: &AppHandle, delivery_id: &str, message: &str) -> Result<()> {
    let delivery_id = delivery_id.to_owned();
    let message = message.to_owned();
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            // Execute the UPDATE first so SQLite acquires the RESERVED write lock before
            // reading, avoiding WAL SQLITE_BUSY_SNAPSHOT under concurrent commits.
            let updated = laravel::db::query!(
                tx,
                "UPDATE scheduled_task_webhook_deliveries
                 SET outcome = 'dispatch_failed', error = {message}
                 WHERE delivery_id = {delivery_id}"
            )
            .update()
            .await?;
            if updated == 0 {
                return Ok(());
            }
            let rows = laravel::db::query!(
                tx,
                "SELECT task_id FROM scheduled_task_webhook_deliveries WHERE delivery_id = {delivery_id}"
            )
            .select()
            .await?;
            let Some(found) = rows.first() else {
                return Ok(());
            };
            let task: String = found.try_get("task_id")?;
            // An oversized prompt moves the row into the suppression bucket.
            prune(tx, &task, bucket("dispatch_failed", Some(&message))).await?;
            Ok(())
        })
        .await
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

fn read_any_row(row: &laravel::db::AnyRow) -> laravel::Result<DeliveryRow> {
    Ok(DeliveryRow {
        delivery_id: row.try_get("delivery_id")?,
        task_id: row.try_get("task_id")?,
        received_at: row.try_get("received_at")?,
        method: row.try_get("method")?,
        query: row.try_get("query")?,
        headers_json: row.try_get("headers_json")?,
        body: row.try_get("body")?,
        body_bytes: row.try_get("body_bytes")?,
        body_truncated: row.try_get("body_truncated")?,
        outcome: row.try_get("outcome")?,
        signature_verified: row.try_get("signature_verified")?,
        missing_fields_json: row.try_get("missing_fields_json")?,
        rendered_prompt: row.try_get("rendered_prompt")?,
        error: row.try_get("error")?,
    })
}

/// A task's deliveries, newest first (at most 90 rows by the retention rules).
pub async fn list(app: &AppHandle, task_id: &str) -> Result<Vec<DeliveryRow>> {
    let task_id = task_id.to_owned();
    app.scope(async || -> laravel::Result<Vec<DeliveryRow>> {
        let rows = laravel::db::query!(
            "SELECT delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes,
                    body_truncated, outcome, signature_verified, missing_fields_json, rendered_prompt, error
             FROM scheduled_task_webhook_deliveries
             WHERE task_id = {task_id}
             ORDER BY received_at DESC, rowid DESC"
        )
        .select()
        .await?;
        rows.iter().map(read_any_row).collect()
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

pub async fn get(app: &AppHandle, task_id: &str, delivery_id: &str) -> Result<Option<DeliveryRow>> {
    let task_id = task_id.to_owned();
    let delivery_id = delivery_id.to_owned();
    app.scope(async || {
        WebhookDelivery::query()
            .filter(WebhookDelivery::task_id.eq(task_id))
            .filter(WebhookDelivery::delivery_id.eq(delivery_id))
            .first()
            .await
            .map(|opt| opt.map(DeliveryRow::from))
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

/// `hasReplayKey`: an empty key never matches.
pub async fn has_replay_key(app: &AppHandle, task_id: &str, key: &str, now: i64) -> Result<bool> {
    if key.is_empty() {
        return Ok(false);
    }
    let task_id = task_id.to_owned();
    let key = key.to_owned();
    app.scope(async || -> laravel::Result<bool> {
        let rows = laravel::db::query!(
            "SELECT 1 FROM scheduled_task_webhook_replay_keys
             WHERE task_id = {task_id} AND replay_key = {key} AND expires_at > {now}
             LIMIT 1"
        )
        .select()
        .await?;
        Ok(!rows.is_empty())
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

/// `claimReplayKey`, with `hasReplayKey` in the same transaction: drops expired keys and
/// records this one for 7 days. `false` when a live key already holds it.
pub async fn claim_replay_key(
    app: &AppHandle,
    claim_lock: &Mutex<()>,
    task_id: &str,
    key: &str,
    delivery_id: &str,
    now: i64,
) -> Result<bool> {
    if key.is_empty() {
        return Ok(true);
    }
    let _guard = claim_lock.lock().await;
    let task_id = task_id.to_owned();
    let key = key.to_owned();
    let delivery_id = delivery_id.to_owned();
    let expires_at = now.saturating_add(REPLAY_KEY_MS);
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            // Execute a write first so SQLite acquires the RESERVED write lock before reading,
            // avoiding WAL SQLITE_BUSY_SNAPSHOT when another writer commits concurrently.
            laravel::db::query!(
                tx,
                "DELETE FROM scheduled_task_webhook_replay_keys WHERE expires_at <= {now}"
            )
            .delete()
            .await?;
            let held = !laravel::db::query!(
                tx,
                "SELECT 1 FROM scheduled_task_webhook_replay_keys
                 WHERE task_id = {task_id} AND replay_key = {key} AND expires_at > {now}
                 LIMIT 1"
            )
            .select()
            .await?
            .is_empty();
            if held {
                return Ok(false);
            }
            laravel::db::query!(
                tx,
                "INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
                 VALUES ({task_id}, {key}, {delivery_id}, {expires_at})"
            )
            .insert()
            .await?;
            Ok(true)
        })
        .await
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

/// `releaseWebhookReplay`: a delivery that did not run gives its key back.
pub async fn release_replay(app: &AppHandle, delivery_id: &str) -> Result<()> {
    let delivery_id = delivery_id.to_owned();
    app.scope(async || {
        laravel::db::query!(
            "DELETE FROM scheduled_task_webhook_replay_keys WHERE delivery_id = {delivery_id}"
        )
        .delete()
        .await
        .map(|_| ())
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

/// A deleted task's deliveries and keys.
pub async fn delete_task(app: &AppHandle, task_id: &str) -> Result<()> {
    let task_id = task_id.to_owned();
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            laravel::db::query!(
                tx,
                "DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = {task_id}"
            )
            .delete()
            .await?;
            laravel::db::query!(
                tx,
                "DELETE FROM scheduled_task_webhook_replay_keys WHERE task_id = {task_id}"
            )
            .delete()
            .await?;
            Ok(())
        })
        .await
    })
    .await
    .map_err(|e| format!("{e:#}"))
}

struct LegacyReplayKey {
    task_id: String,
    replay_key: String,
    delivery_id: String,
    expires_at: i64,
}

/// One-shot read-only import of legacy `<state-dir>/scheduled-task-webhooks.sqlite`, guarded
/// by `legacy_imports` so deleted deliveries/keys never resurrect on restart. Leaves the
/// legacy SQLite file untouched.
pub async fn import_legacy_sqlite(app: &AppHandle, state_dir: &Path, now_ms: i64) -> Result<()> {
    let already_recorded = app
        .scope(async || -> laravel::Result<bool> {
            let source = LEGACY_IMPORT_SOURCE;
            let rows =
                laravel::db::query!("SELECT source FROM legacy_imports WHERE source = {source}")
                    .select()
                    .await?;
            Ok(!rows.is_empty())
        })
        .await
        .map_err(|e| format!("{e:#}"))?;
    if already_recorded {
        return Ok(());
    }

    let legacy_path = state_dir.join(LEGACY_FILE_NAME);
    let legacy_exists = {
        let legacy_path = legacy_path.clone();
        tokio::task::spawn_blocking(move || {
            legacy_path.try_exists().map_err(|error| {
                format!(
                    "cannot stat legacy webhook store {}: {error}",
                    legacy_path.display()
                )
            })
        })
        .await
        .map_err(|e| e.to_string())??
    };

    if legacy_exists {
        const LEGACY_IMPORT_BATCH_SIZE: usize = 200;

        let mut last_delivery_rowid: i64 = 0;
        loop {
            let legacy_path = legacy_path.clone();
            let (batch, next_rowid) = tokio::task::spawn_blocking(move || {
                read_legacy_deliveries_batch(
                    &legacy_path,
                    last_delivery_rowid,
                    LEGACY_IMPORT_BATCH_SIZE,
                )
            })
            .await
            .map_err(|e| e.to_string())??;
            if batch.is_empty() {
                break;
            }
            let batch_len = batch.len();
            app.scope(async || {
                laravel::db::transaction(async |tx| {
                    for row in batch {
                        let delivery_id = row.delivery_id;
                        let task_id = row.task_id;
                        let received_at = row.received_at;
                        let method = row.method;
                        let query = row.query;
                        let headers_json = row.headers_json;
                        let body = row.body;
                        let body_bytes = row.body_bytes;
                        let body_truncated = row.body_truncated;
                        let outcome = row.outcome;
                        let signature_verified = row.signature_verified;
                        let missing_fields_json = row.missing_fields_json;
                        let rendered_prompt = row.rendered_prompt;
                        let error = row.error;
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO scheduled_task_webhook_deliveries (
                               delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes,
                               body_truncated, outcome, signature_verified, missing_fields_json, rendered_prompt, error)
                             VALUES (
                               {delivery_id}, {task_id}, {received_at}, {method}, {query}, {headers_json}, {body}, {body_bytes},
                               {body_truncated}, {outcome}, {signature_verified}, {missing_fields_json}, {rendered_prompt}, {error})"
                        )
                        .insert()
                        .await?;
                    }
                    Ok(())
                })
                .await
            })
            .await
            .map_err(|e| format!("{e:#}"))?;
            let Some(next_rowid) = next_rowid else {
                break;
            };
            last_delivery_rowid = next_rowid;
            if batch_len < LEGACY_IMPORT_BATCH_SIZE {
                break;
            }
        }

        let mut last_key_rowid: i64 = 0;
        loop {
            let legacy_path = legacy_path.clone();
            let (batch, next_rowid) = tokio::task::spawn_blocking(move || {
                read_legacy_replay_keys_batch(
                    &legacy_path,
                    now_ms,
                    last_key_rowid,
                    LEGACY_IMPORT_BATCH_SIZE,
                )
            })
            .await
            .map_err(|e| e.to_string())??;
            if batch.is_empty() {
                break;
            }
            let batch_len = batch.len();
            app.scope(async || {
                laravel::db::transaction(async |tx| {
                    for key in batch {
                        let task_id = key.task_id;
                        let replay_key = key.replay_key;
                        let delivery_id = key.delivery_id;
                        let expires_at = key.expires_at;
                        let exists = !laravel::db::query!(
                            tx,
                            "SELECT 1 FROM scheduled_task_webhook_replay_keys
                             WHERE task_id = {task_id} AND replay_key = {replay_key} AND delivery_id = {delivery_id}
                             LIMIT 1"
                        )
                        .select()
                        .await?
                        .is_empty();
                        if !exists {
                            laravel::db::query!(
                                tx,
                                "INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
                                 VALUES ({task_id}, {replay_key}, {delivery_id}, {expires_at})"
                            )
                            .insert()
                            .await?;
                        }
                    }
                    Ok(())
                })
                .await
            })
            .await
            .map_err(|e| format!("{e:#}"))?;
            let Some(next_rowid) = next_rowid else {
                break;
            };
            last_key_rowid = next_rowid;
            if batch_len < LEGACY_IMPORT_BATCH_SIZE {
                break;
            }
        }
    }

    app.scope(async || {
        let source = LEGACY_IMPORT_SOURCE;
        laravel::db::query!(
            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({source}, {now_ms})"
        )
        .insert()
        .await
    })
    .await
    .map_err(|e| format!("{e:#}"))?;
    Ok(())
}

fn open_legacy_sqlite(path: &Path) -> Result<rusqlite::Connection> {
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    rusqlite::Connection::open_with_flags(path, flags).map_err(|error| {
        format!(
            "cannot open legacy webhook store {}: {error}",
            path.display()
        )
    })
}

fn legacy_has_table(conn: &rusqlite::Connection, name: &str) -> Result<bool> {
    match conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |_| Ok(()),
    ) {
        Ok(()) => Ok(true),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(false),
        Err(error) => Err(format!(
            "cannot inspect legacy webhook store table {name}: {error}"
        )),
    }
}

fn read_legacy_deliveries_batch(
    path: &Path,
    after_rowid: i64,
    limit: usize,
) -> Result<(Vec<DeliveryRow>, Option<i64>)> {
    let conn = open_legacy_sqlite(path)?;
    if !legacy_has_table(&conn, "scheduled_task_webhook_deliveries")? {
        return Ok((Vec::new(), None));
    }
    let mut stmt = conn
        .prepare(
            "SELECT rowid, delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes,
                    body_truncated, outcome, signature_verified, missing_fields_json, rendered_prompt, error
             FROM scheduled_task_webhook_deliveries
             WHERE rowid > ?1
             ORDER BY rowid ASC
             LIMIT ?2",
        )
        .map_err(|error| format!("cannot prepare legacy webhook deliveries query: {error}"))?;
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let rows = stmt
        .query_map(rusqlite::params![after_rowid, limit_i64], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                DeliveryRow {
                    delivery_id: row.get(1)?,
                    task_id: row.get(2)?,
                    received_at: row.get(3)?,
                    method: row.get(4)?,
                    query: row.get(5)?,
                    headers_json: row.get(6)?,
                    body: row.get(7)?,
                    body_bytes: row.get(8)?,
                    body_truncated: row.get(9)?,
                    outcome: row.get(10)?,
                    signature_verified: row.get(11)?,
                    missing_fields_json: row.get(12)?,
                    rendered_prompt: row.get(13)?,
                    error: row.get(14)?,
                },
            ))
        })
        .map_err(|error| format!("cannot query legacy webhook deliveries: {error}"))?;
    let mut deliveries = Vec::with_capacity(limit);
    let mut last_rowid = None;
    for row in rows {
        let (rowid, delivery) =
            row.map_err(|error| format!("cannot read legacy webhook delivery row: {error}"))?;
        last_rowid = Some(rowid);
        deliveries.push(delivery);
    }
    Ok((deliveries, last_rowid))
}

fn read_legacy_replay_keys_batch(
    path: &Path,
    now_ms: i64,
    after_rowid: i64,
    limit: usize,
) -> Result<(Vec<LegacyReplayKey>, Option<i64>)> {
    let conn = open_legacy_sqlite(path)?;
    if !legacy_has_table(&conn, "scheduled_task_webhook_replay_keys")? {
        return Ok((Vec::new(), None));
    }
    let mut stmt = conn
        .prepare(
            "SELECT rowid, task_id, replay_key, delivery_id, expires_at
             FROM scheduled_task_webhook_replay_keys
             WHERE expires_at > ?1 AND rowid > ?2
             ORDER BY rowid ASC
             LIMIT ?3",
        )
        .map_err(|error| format!("cannot prepare legacy webhook replay keys query: {error}"))?;
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let rows = stmt
        .query_map(rusqlite::params![now_ms, after_rowid, limit_i64], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                LegacyReplayKey {
                    task_id: row.get(1)?,
                    replay_key: row.get(2)?,
                    delivery_id: row.get(3)?,
                    expires_at: row.get(4)?,
                },
            ))
        })
        .map_err(|error| format!("cannot query legacy webhook replay keys: {error}"))?;
    let mut keys = Vec::with_capacity(limit);
    let mut last_rowid = None;
    for row in rows {
        let (rowid, key) =
            row.map_err(|error| format!("cannot read legacy webhook replay key row: {error}"))?;
        last_rowid = Some(rowid);
        keys.push(key);
    }
    Ok((keys, last_rowid))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, outcome: &str, at: &str) -> DeliveryRow {
        DeliveryRow {
            delivery_id: id.to_owned(),
            task_id: "t".to_owned(),
            received_at: at.to_owned(),
            method: "POST".to_owned(),
            query: String::new(),
            headers_json: "{}".to_owned(),
            body: String::new(),
            body_bytes: 0,
            body_truncated: false,
            outcome: outcome.to_owned(),
            signature_verified: false,
            missing_fields_json: "[]".to_owned(),
            rendered_prompt: None,
            error: None,
        }
    }

    async fn boot_temp(name: &str) -> (std::path::PathBuf, AppHandle) {
        let dir = std::env::temp_dir().join(format!(
            "conn-hooks-store-{name}-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        let app = AppHandle::boot_with_options(&dir, None, None)
            .await
            .expect("boot");
        (dir, app)
    }

    #[tokio::test]
    async fn retention_keeps_each_bucket_apart() {
        let (dir, app) = boot_temp("retention").await;
        for i in 0..60 {
            record(
                &app,
                &row(
                    &format!("m{i}"),
                    "accepted",
                    &format!("2026-01-01T00:00:{i:02}.000Z"),
                ),
            )
            .await
            .expect("record");
        }
        for i in 0..30 {
            record(
                &app,
                &row(
                    &format!("f{i}"),
                    "filtered",
                    &format!("2026-01-01T00:01:{i:02}.000Z"),
                ),
            )
            .await
            .expect("record");
            record(
                &app,
                &row(
                    &format!("d{i}"),
                    "duplicate",
                    &format!("2026-01-01T00:02:{i:02}.000Z"),
                ),
            )
            .await
            .expect("record");
        }
        let rows = list(&app, "t").await.expect("list");
        let count = |prefix: &str| {
            rows.iter()
                .filter(|r| r.delivery_id.starts_with(prefix))
                .count()
        };
        assert_eq!((count("m"), count("f"), count("d")), (50, 20, 20));
        assert_eq!(rows.first().map(|r| r.delivery_id.as_str()), Some("d29"));
        // A failed prompt moves a main row to the suppression bucket.
        mark_failed(&app, "m59", PROMPT_TOO_LONG)
            .await
            .expect("mark");
        assert_eq!(
            get(&app, "t", "m59").await.expect("get").map(|r| r.outcome),
            None,
            "trimmed: the dedupe bucket was full of newer rows"
        );
        delete_task(&app, "t").await.expect("delete");
        assert!(list(&app, "t").await.expect("list").is_empty());
        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    #[tokio::test]
    async fn replay_keys_expire_and_release() {
        let (dir, app) = boot_temp("keys").await;
        let lock = Mutex::new(());
        assert!(!has_replay_key(&app, "t", "", 0).await.expect("empty"));
        assert!(
            claim_replay_key(&app, &lock, "t", "k", "d1", 1_000)
                .await
                .expect("claim")
        );
        assert!(
            !claim_replay_key(&app, &lock, "t", "k", "d2", 1_500)
                .await
                .expect("held")
        );
        assert!(has_replay_key(&app, "t", "k", 2_000).await.expect("held"));
        assert!(
            !has_replay_key(&app, "u", "k", 2_000)
                .await
                .expect("per task")
        );
        assert!(
            !has_replay_key(&app, "t", "k", 1_000 + REPLAY_KEY_MS)
                .await
                .expect("expired")
        );
        release_replay(&app, "d1").await.expect("release");
        assert!(
            !has_replay_key(&app, "t", "k", 2_000)
                .await
                .expect("released")
        );
        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    /// A replay key is kept 7 days by the wall clock, as T3's `claimReplayKey`
    /// (`webhookDedupe.ts`): it still holds after a container woke 10 minutes, 2 hours or
    /// 3 days later, and is gone after 7 days.
    #[tokio::test]
    async fn replay_keys_hold_through_wall_clock_jumps() {
        let (dir, app) = boot_temp("jump").await;
        let lock = Mutex::new(());
        let t0 = 1_782_896_400_000;
        assert!(
            claim_replay_key(&app, &lock, "t", "k", "d1", t0)
                .await
                .expect("claim")
        );
        for jump_ms in [600_000, 7_200_000, 259_200_000] {
            assert!(
                has_replay_key(&app, "t", "k", t0 + jump_ms)
                    .await
                    .expect("held")
            );
            assert!(
                !claim_replay_key(&app, &lock, "t", "k", "d2", t0 + jump_ms)
                    .await
                    .expect("duplicate")
            );
        }
        assert!(
            claim_replay_key(&app, &lock, "t", "k", "d3", t0 + REPLAY_KEY_MS)
                .await
                .expect("expired")
        );
        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    #[tokio::test]
    async fn legacy_sqlite_imports_once_and_skips_expired_replay_keys() {
        let (dir, app) = boot_temp("legacy").await;
        let legacy_path = dir.join(LEGACY_FILE_NAME);
        let conn = rusqlite::Connection::open(&legacy_path).expect("legacy db");
        conn.execute_batch(
            "CREATE TABLE scheduled_task_webhook_deliveries (
               delivery_id TEXT PRIMARY KEY,
               task_id TEXT NOT NULL,
               received_at TEXT NOT NULL,
               method TEXT NOT NULL,
               query TEXT NOT NULL,
               headers_json TEXT NOT NULL,
               body TEXT NOT NULL,
               body_bytes INTEGER NOT NULL,
               body_truncated INTEGER NOT NULL,
               outcome TEXT NOT NULL,
               signature_verified INTEGER NOT NULL,
               missing_fields_json TEXT NOT NULL,
               rendered_prompt TEXT,
               error TEXT
             );
             CREATE TABLE scheduled_task_webhook_replay_keys (
               task_id TEXT NOT NULL,
               replay_key TEXT NOT NULL,
               delivery_id TEXT NOT NULL,
               expires_at INTEGER NOT NULL
             );
             INSERT INTO scheduled_task_webhook_deliveries VALUES (
               'd-legacy', 'task-1', '2026-07-01T09:00:00.000Z', 'POST', '', '{}', '{}', 2,
               0, 'accepted', 1, '[]', 'Prompt', NULL
             );
             INSERT INTO scheduled_task_webhook_replay_keys VALUES
               ('task-1', 'live-key', 'd-legacy', 2000),
               ('task-1', 'expired-key', 'd-old', 500);",
        )
        .expect("seed legacy");
        drop(conn);

        import_legacy_sqlite(&app, &dir, 1000)
            .await
            .expect("import");
        assert!(legacy_path.exists(), "legacy file is left untouched");
        let rows = list(&app, "task-1").await.expect("list");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].delivery_id, "d-legacy");
        assert!(
            has_replay_key(&app, "task-1", "live-key", 1000)
                .await
                .expect("live")
        );
        assert!(
            !has_replay_key(&app, "task-1", "expired-key", 1000)
                .await
                .expect("expired skipped")
        );

        // Delete the imported task's data and re-run import: nothing resurrects.
        delete_task(&app, "task-1").await.expect("delete");
        import_legacy_sqlite(&app, &dir, 1000)
            .await
            .expect("re-import noop");
        assert!(list(&app, "task-1").await.expect("list").is_empty());
        assert!(
            !has_replay_key(&app, "task-1", "live-key", 1000)
                .await
                .expect("no resurrect")
        );
        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    #[tokio::test]
    async fn claim_replay_key_handles_concurrent_sqlite_writer_without_busy_snapshot() {
        let (dir, app) = boot_temp("replay-concurrent-writer").await;
        let claim_lock = Mutex::new(());
        let db_path = app.db_path().to_path_buf();

        // Spawn an independent SQLite writer hammering app.sqlite in WAL mode while
        // claim_replay_key runs repeatedly.
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_writer = std::sync::Arc::clone(&stop);
        let writer = tokio::task::spawn_blocking(move || {
            let conn = rusqlite::Connection::open(&db_path).expect("open external writer");
            conn.busy_timeout(std::time::Duration::from_secs(5))
                .expect("busy_timeout");
            let mut n = 0_i64;
            while !stop_writer.load(std::sync::atomic::Ordering::Relaxed) {
                n += 1;
                let source = format!("concurrent-writer-{n}");
                conn.execute(
                    "INSERT OR REPLACE INTO legacy_imports (source, imported_at_ms) VALUES (?1, ?2)",
                    rusqlite::params![source, n],
                )
                .expect("external writer commit");
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        });

        for i in 0..40 {
            let key = format!("k-{i}");
            let delivery = format!("d-{i}");
            let claimed = claim_replay_key(&app, &claim_lock, "task-race", &key, &delivery, 1_000)
                .await
                .expect("claim_replay_key must not fail with SQLITE_BUSY_SNAPSHOT");
            assert!(claimed, "first claim for {key} must succeed");
        }

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        writer.await.expect("writer join");
        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_webhook_import_fails_closed_on_unreadable_file_and_retries() {
        use std::os::unix::fs::PermissionsExt;

        let (dir, app) = boot_temp("legacy-webhook-retry").await;
        let legacy_path = dir.join("scheduled-task-webhooks.sqlite");
        let conn = rusqlite::Connection::open(&legacy_path).expect("open legacy");
        conn.execute_batch(
            "CREATE TABLE scheduled_task_webhook_deliveries (
                delivery_id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                received_at TEXT NOT NULL,
                method TEXT NOT NULL,
                query TEXT NOT NULL,
                headers_json TEXT NOT NULL,
                body TEXT NOT NULL,
                body_bytes INTEGER NOT NULL,
                body_truncated INTEGER NOT NULL,
                outcome TEXT NOT NULL,
                signature_verified INTEGER NOT NULL,
                missing_fields_json TEXT NOT NULL,
                rendered_prompt TEXT,
                error TEXT
            );
            CREATE TABLE scheduled_task_webhook_replay_keys (
                task_id TEXT NOT NULL,
                replay_key TEXT NOT NULL,
                delivery_id TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                PRIMARY KEY (task_id, replay_key)
            );
            INSERT INTO scheduled_task_webhook_replay_keys VALUES ('task-1', 'dup-key', 'd-1', 999999);",
        )
        .expect("seed legacy");
        drop(conn);

        std::fs::set_permissions(&legacy_path, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");

        let err = import_legacy_sqlite(&app, &dir, 1000)
            .await
            .expect_err("unreadable legacy sqlite must fail import");
        assert!(
            err.contains("cannot open legacy webhook store"),
            "unexpected error: {err}"
        );

        // Restore permissions and retry: marker must not have been written, so replay key imports now.
        std::fs::set_permissions(&legacy_path, std::fs::Permissions::from_mode(0o600))
            .expect("chmod 0600");
        import_legacy_sqlite(&app, &dir, 1000)
            .await
            .expect("retry import succeeds");
        assert!(
            has_replay_key(&app, "task-1", "dup-key", 1000)
                .await
                .expect("has replay key"),
            "replay key must be imported on retry"
        );

        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    #[tokio::test]
    async fn streaming_legacy_webhook_import_handles_multiple_batches_and_idempotent_rerun() {
        let dir = std::env::temp_dir().join(format!(
            "conn-webhook-streaming-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        let app = AppHandle::boot_with_options(&dir, None, None)
            .await
            .expect("boot app");
        let legacy_path = dir.join(LEGACY_FILE_NAME);
        let conn = rusqlite::Connection::open(&legacy_path).expect("open legacy");
        conn.execute_batch(
            "CREATE TABLE scheduled_task_webhook_deliveries (
               delivery_id TEXT PRIMARY KEY,
               task_id TEXT NOT NULL,
               received_at TEXT NOT NULL,
               method TEXT NOT NULL,
               query TEXT NOT NULL,
               headers_json TEXT NOT NULL,
               body TEXT NOT NULL,
               body_bytes INTEGER NOT NULL,
               body_truncated INTEGER NOT NULL,
               outcome TEXT NOT NULL,
               signature_verified INTEGER NOT NULL,
               missing_fields_json TEXT NOT NULL,
               rendered_prompt TEXT,
               error TEXT
             );
             CREATE TABLE scheduled_task_webhook_replay_keys (
               task_id TEXT NOT NULL,
               replay_key TEXT NOT NULL,
               delivery_id TEXT NOT NULL,
               expires_at INTEGER NOT NULL
             );",
        )
        .expect("create legacy tables");
        for i in 0..450 {
            conn.execute(
                "INSERT INTO scheduled_task_webhook_deliveries (
                   delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes,
                   body_truncated, outcome, signature_verified, missing_fields_json, rendered_prompt, error)
                 VALUES (?1, 'task-1', '2026-04-01T00:00:00.000Z', 'POST', '', '{}', '{}', 2, 0, 'accepted', 0, '[]', 'p', NULL)",
                [format!("del-{i:04}")],
            )
            .expect("insert legacy delivery");
        }
        for i in 0..5 {
            conn.execute(
                "INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
                 VALUES ('task-1', ?1, ?2, 9999999999)",
                [format!("rk-{i}"), format!("del-{i:04}")],
            )
            .expect("insert legacy replay key");
        }
        drop(conn);

        import_legacy_sqlite(&app, &dir, 1000)
            .await
            .expect("first streaming import");
        let count = app
            .scope(async || {
                let rows = laravel::db::query!(
                    "SELECT COUNT(*) AS cnt FROM scheduled_task_webhook_deliveries"
                )
                .select()
                .await?;
                rows[0].try_get::<i64>("cnt")
            })
            .await
            .expect("count deliveries");
        assert_eq!(count, 450, "all 450 deliveries across batches must import");

        // Simulate interruption by clearing legacy_imports marker and re-running idempotently.
        app.scope(async || {
            let source = LEGACY_IMPORT_SOURCE;
            laravel::db::query!("DELETE FROM legacy_imports WHERE source = {source}")
                .delete()
                .await
        })
        .await
        .expect("clear marker");
        import_legacy_sqlite(&app, &dir, 1000)
            .await
            .expect("idempotent re-import");
        let count_after = app
            .scope(async || {
                let rows = laravel::db::query!(
                    "SELECT COUNT(*) AS cnt FROM scheduled_task_webhook_deliveries"
                )
                .select()
                .await?;
                rows[0].try_get::<i64>("cnt")
            })
            .await
            .expect("count deliveries after rerun");
        assert_eq!(count_after, 450);

        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }

    #[tokio::test]
    async fn mark_failed_acquires_write_lock_without_busy_snapshot() {
        let dir = std::env::temp_dir().join(format!(
            "conn-webhook-mark-failed-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        let app = AppHandle::boot_with_options(&dir, None, None)
            .await
            .expect("boot app");
        let r = row("del-1", "accepted", "2026-04-01T00:00:00.000Z");
        record(&app, &r).await.expect("record");
        mark_failed(&app, "del-1", "boom")
            .await
            .expect("mark_failed");
        let loaded = get(&app, &r.task_id, "del-1")
            .await
            .expect("get")
            .expect("found");
        assert_eq!(loaded.outcome, "dispatch_failed");
        assert_eq!(loaded.error.as_deref(), Some("boom"));
        app.shutdown().await;
        std::fs::remove_dir_all(dir).expect("clean up");
    }
}
