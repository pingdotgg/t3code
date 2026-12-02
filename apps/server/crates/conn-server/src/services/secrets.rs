//! Secret request answers stored in `<state-dir>/app.sqlite` via the Laravel `SecretRequest`
//! model (encrypted at rest with `APP_KEY`), behind project-scoped, one-use references, with
//! `0600` temp file delivery and 24-hour TTL expiry sweeps.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, PoisonError},
    time::Duration,
};

use conn_contract::{SecretRequestAnswerInput, SecretRequestAnswerInputAnswer, ThreadId};
use conn_engine::{BoxFuture, Engine};
use conn_mcp::{SecretPermit, SecretsPort};
use conn_support::{hex::hex, hmac::hmac_sha256, secret_store};
use laravel::model::{create, update};
use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedMutexGuard, Semaphore};

use crate::{laravel_app::AppHandle, models::SecretRequest, services::clock::Clock};

/// T3 expires saved answers and shell files after 24 hours.
pub const TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// Bounds simultaneous waits and retained entries without keeping answers in memory.
const MAX_REQUESTS: usize = 64;
const MAX_STORED: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("secret request: {0}")]
pub struct SecretError(pub &'static str);

impl SecretError {
    pub fn to_contract(self) -> Value {
        json!({"_tag":"SecretRequestError", "reason":self.0})
    }

    pub fn message(self) -> String {
        texts()
            .get("errors")
            .and_then(|v| v.get(self.0))
            .and_then(Value::as_str)
            .unwrap_or("Could not use the secret.")
            .to_owned()
    }
}

fn texts() -> Value {
    serde_json::from_str(include_str!("secret-texts.json")).unwrap_or(Value::Null)
}

pub fn unsaved_note(status: &str) -> Value {
    texts()
        .get("notes")
        .and_then(|n| n.get(status))
        .cloned()
        .unwrap_or(Value::Null)
}

struct Inner {
    app: AppHandle,
    dir: PathBuf,
    engine: Arc<dyn Engine>,
    clock: Arc<dyn Clock>,
    file_lock: Mutex<()>,
    legacy_import_lock: Mutex<()>,
    waits: Arc<Semaphore>,
    /// Per-reference lock so a caller reading a reference and spending it only after its own
    /// write succeeds holds it against concurrent answers or consumes of the same reference.
    claims: std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// On-disk JSON payload stored inside legacy `<state-dir>/secrets/secret-request-<id>.bin` files.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyStored {
    project_id: String,
    value: String,
    saved_at: i64,
}

#[derive(Clone)]
pub struct SecretRequests(Arc<Inner>);

/// Holds one reference against other answers and consumes until it drops. Reading does not
/// spend it; [`Claim::spend`] marks it spent so a caller spends only after its own work succeeds.
pub struct Claim {
    service: SecretRequests,
    reference: String,
    guard: Option<OwnedMutexGuard<()>>,
}

impl std::fmt::Debug for Claim {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Claim")
            .field("reference", &self.reference)
            .finish_non_exhaustive()
    }
}

impl Claim {
    /// Returns the decrypted saved value while leaving the reference unspent.
    pub async fn read(&self, project: &str) -> Result<String, SecretError> {
        self.service.import_legacy_answers().await?;
        let reference = self.reference.clone();
        let project = project.to_owned();
        let now = self.service.0.clock.now_ms();
        self.service
            .0
            .app
            .scope(async || -> Result<String, SecretError> {
                let row = SecretRequest::query()
                    .filter(
                        SecretRequest::reference.eq(reference.clone())
                            & SecretRequest::spent.eq(false),
                    )
                    .first()
                    .await
                    .map_err(|_| SecretError("read_failed"))?
                    .ok_or(SecretError("ref_unavailable"))?;
                if row.project_id != project {
                    return Err(SecretError("ref_unavailable"));
                }
                if now > row.expires_at_ms || now.saturating_sub(row.saved_at_ms) > TTL_MS {
                    let row_id = row.id;
                    laravel::db::query!("DELETE FROM secret_requests WHERE id = {row_id}")
                        .delete()
                        .await
                        .map_err(|_| SecretError("consume_failed"))?;
                    return Err(SecretError("ref_expired"));
                }
                Ok(row.value.into_inner())
            })
            .await
    }

    /// Marks the reference spent and scrubs its stored value. A failed update leaves it usable
    /// and is logged.
    pub async fn spend(self) -> Result<(), SecretError> {
        let reference = self.reference.clone();
        self.service
            .0
            .app
            .scope(async || -> Result<(), SecretError> {
                let row = SecretRequest::query()
                    .filter(SecretRequest::reference.eq(reference) & SecretRequest::spent.eq(false))
                    .first()
                    .await
                    .map_err(|error| {
                        eprintln!("Could not delete a used secret reference: {error}");
                        SecretError("consume_failed")
                    })?;
                if let Some(mut row) = row {
                    update!(row {
                        spent: true,
                        value: String::new(),
                    })
                    .await
                    .map_err(|error| {
                        eprintln!("Could not delete a used secret reference: {error}");
                        SecretError("consume_failed")
                    })?;
                }
                Ok(())
            })
            .await
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        drop(self.guard.take());
        let mut claims = self
            .service
            .0
            .claims
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if claims
            .get(&self.reference)
            .is_some_and(|lock| Arc::strong_count(lock) == 1)
        {
            claims.remove(&self.reference);
        }
    }
}

impl std::fmt::Debug for SecretRequests {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretRequests")
            .field("dir", &self.0.dir)
            .finish_non_exhaustive()
    }
}

impl SecretRequests {
    pub fn new(
        app: AppHandle,
        state_dir: &Path,
        engine: Arc<dyn Engine>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let service = Self(Arc::new(Inner {
            app,
            dir: state_dir.join("secrets"),
            engine,
            clock,
            file_lock: Mutex::new(()),
            legacy_import_lock: Mutex::new(()),
            waits: Arc::new(Semaphore::new(MAX_REQUESTS)),
            claims: std::sync::Mutex::new(HashMap::new()),
        }));
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let weak = Arc::downgrade(&service.0);
            runtime.spawn(async move {
                loop {
                    let Some(inner) = weak.upgrade() else {
                        return;
                    };
                    let service = Self(inner);
                    let _ = service.sweep().await;
                    drop(service);
                    tokio::time::sleep(Duration::from_secs(60 * 60)).await;
                }
            });
        }
        service
    }

    pub fn reserve(&self) -> Result<tokio::sync::OwnedSemaphorePermit, SecretError> {
        self.0
            .waits
            .clone()
            .try_acquire_owned()
            .map_err(|_| SecretError("store_failed"))
    }

    /// Waits until no other claim holds `reference`, then holds it.
    pub async fn claim(&self, reference: &str) -> Result<Claim, SecretError> {
        suffix(reference)?;
        let lock = self
            .0
            .claims
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(reference.to_owned())
            .or_default()
            .clone();
        // Built before the wait, so a caller that stops waiting still releases the entry.
        let mut claim = Claim {
            service: self.clone(),
            reference: reference.to_owned(),
            guard: None,
        };
        claim.guard = Some(lock.lock_owned().await);
        Ok(claim)
    }

    async fn disk<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Path, i64) -> Result<T, SecretError> + Send + 'static,
    ) -> Result<T, SecretError> {
        let dir = self.0.dir.clone();
        let now = self.0.clock.now_ms();
        tokio::task::spawn_blocking(move || f(&dir, now))
            .await
            .map_err(|_| SecretError("store_failed"))?
    }

    async fn projection(&self, thread: &str) -> Result<Value, SecretError> {
        self.0
            .engine
            .get_thread_projection(ThreadId::from(thread))
            .await
            .map_err(|_| SecretError("load_failed"))
    }

    /// Imports any legacy `<state-dir>/secrets/secret-request-<id>.bin` files into `app.sqlite`.
    ///
    /// Live (unexpired) entries are inserted into `secret_requests` preserving their original
    /// `secret-ref:<id>`, `project_id`, `saved_at_ms`, and `expires_at_ms`; the legacy `.bin` file
    /// is removed only after SQLite commit succeeds. Expired `.bin` files are removed immediately
    /// without importing.
    pub async fn import_legacy_answers(&self) -> Result<(), SecretError> {
        let _guard = self.0.legacy_import_lock.lock().await;
        let legacy_files = self
            .disk(|dir, _| {
                let mut found = Vec::new();
                for entry in entries(dir)? {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let Some(id) = name
                        .strip_prefix("secret-request-")
                        .and_then(|rest| rest.strip_suffix(".bin"))
                        .filter(|id| is_ref_id(id))
                    else {
                        continue;
                    };
                    found.push((id.to_owned(), format!("secret-request-{id}")));
                }
                Ok(found)
            })
            .await?;

        if legacy_files.is_empty() {
            return Ok(());
        }

        let now = self.0.clock.now_ms();
        for (id, store_name) in legacy_files {
            let store_name_read = store_name.clone();
            let bytes = match self
                .disk(move |dir, _| {
                    secret_store::read(dir, &store_name_read)
                        .map_err(|_| SecretError("read_failed"))
                })
                .await
            {
                Ok(Some(bytes)) => bytes,
                Ok(None) => continue,
                Err(_) => {
                    eprintln!("secret requests: skipped unreadable legacy file {store_name}");
                    continue;
                }
            };
            let stored: LegacyStored = match serde_json::from_slice(&bytes) {
                Ok(stored) => stored,
                Err(error) => {
                    eprintln!(
                        "secret requests: skipped malformed legacy file {store_name}: {error}"
                    );
                    continue;
                }
            };
            let expires_at_ms = stored.saved_at.saturating_add(TTL_MS);

            if now > expires_at_ms || now.saturating_sub(stored.saved_at) > TTL_MS {
                let store_name_remove = store_name.clone();
                self.disk(move |dir, _| {
                    secret_store::remove(dir, &store_name_remove)
                        .map_err(|_| SecretError("store_failed"))
                })
                .await?;
                continue;
            }

            let reference = format!("secret-ref:{id}");
            let project_id = stored.project_id;
            let value = stored.value;
            let saved_at_ms = stored.saved_at;
            self.0
                .app
                .scope(async || -> Result<(), SecretError> {
                    let existing = SecretRequest::query()
                        .filter(SecretRequest::reference.eq(reference.clone()))
                        .first()
                        .await
                        .map_err(|_| SecretError("store_failed"))?;
                    if existing.is_none() {
                        create!(SecretRequest {
                            reference,
                            project_id,
                            value,
                            saved_at_ms,
                            expires_at_ms,
                            spent: false,
                        })
                        .await
                        .map_err(|_| SecretError("store_failed"))?;
                    }
                    Ok(())
                })
                .await?;

            // Remove the legacy .bin file only after SQLite commit AND a verified WAL durability
            // checkpoint succeed; otherwise leave it for retry on a later sweep or boot.
            match self.0.app.durable_checkpoint().await {
                Ok(true) => {
                    let store_name_remove = store_name.clone();
                    self.disk(move |dir, _| {
                        secret_store::remove(dir, &store_name_remove)
                            .map_err(|_| SecretError("store_failed"))
                    })
                    .await?;
                }
                Ok(false) => {
                    eprintln!(
                        "secret requests: WAL checkpoint busy; retaining legacy {store_name} for retry"
                    );
                }
                Err(error) => {
                    eprintln!(
                        "secret requests: WAL checkpoint failed ({error}); retaining legacy {store_name} for retry"
                    );
                }
            }
        }

        Ok(())
    }

    /// Expires DB rows past their 24h TTL and removes expired shell delivery files.
    pub async fn sweep(&self) -> Result<(), SecretError> {
        self.import_legacy_answers().await?;
        let now = self.0.clock.now_ms();
        self.0
            .app
            .scope(async || {
                laravel::db::query!("DELETE FROM secret_requests WHERE expires_at_ms < {now}")
                    .delete()
                    .await
            })
            .await
            .map_err(|_| SecretError("store_failed"))?;
        self.disk(sweep_files).await
    }

    async fn check_capacity(&self) -> Result<(), SecretError> {
        let db_count = self
            .0
            .app
            .scope(async || -> Result<usize, SecretError> {
                let rows = laravel::db::query!(
                    "SELECT COUNT(*) AS count FROM secret_requests WHERE spent = 0"
                )
                .select()
                .await
                .map_err(|_| SecretError("store_failed"))?;
                let count = rows
                    .first()
                    .and_then(|row| row.try_get::<i64>("count").ok())
                    .unwrap_or(0);
                Ok(usize::try_from(count).unwrap_or(usize::MAX))
            })
            .await?;
        let file_count = self
            .disk(|dir, _| Ok(entries(&dir.join("files"))?.take(MAX_STORED).count()))
            .await?;
        if db_count.saturating_add(file_count) >= MAX_STORED {
            Err(SecretError("store_failed"))
        } else {
            Ok(())
        }
    }

    pub async fn answer(&self, input: SecretRequestAnswerInput) -> Result<(), SecretError> {
        let records = self.projection(&input.thread_id).await?;
        let item = turn_item(&records, &input.turn_item_id);
        let Some(item) = item.filter(|i| {
            i.get("type").and_then(Value::as_str) == Some("secret_request")
                && i.get("runId").is_some_and(Value::is_string)
                && i.get("nodeId").is_some_and(Value::is_string)
        }) else {
            return Err(SecretError("not_found"));
        };
        if item.get("secretStatus").and_then(Value::as_str) != Some("pending") {
            return Err(SecretError("already_answered"));
        }
        let run = item
            .get("runId")
            .and_then(Value::as_str)
            .and_then(|id| run(&records, id));
        if run.is_none_or(|r| terminal(r.get("status").and_then(Value::as_str))) {
            return Err(SecretError("agent_stopped"));
        }
        let secret = match input.answer {
            SecretRequestAnswerInputAnswer::Save(save) => Some(save.secret),
            SecretRequestAnswerInputAnswer::Decline(_) => None,
            SecretRequestAnswerInputAnswer::Reference(_) => {
                return Err(SecretError("reference_unreadable"));
            }
        };
        let thread = input.thread_id.clone();
        let id = input.turn_item_id.clone();
        let project = records
            .get("thread")
            .and_then(|t| t.get("projectId"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let saved = secret.is_some();
        // A save that holds this reference finishes first, so its spend never hits this value.
        let (reference, _claim) = if saved {
            let (thread, id) = (thread.clone(), id.clone());
            let reference = self.disk(move |dir, _| ref_for(dir, &thread, &id)).await?;
            let claim = self.claim(&reference).await?;
            (Some(reference), Some(claim))
        } else {
            (None, None)
        };
        if let (Some(value), Some(reference)) = (secret, reference.clone()) {
            self.sweep().await?;
            let now = self.0.clock.now_ms();
            let existing = self
                .0
                .app
                .scope(async || {
                    SecretRequest::query()
                        .filter(SecretRequest::reference.eq(reference.clone()))
                        .first()
                        .await
                })
                .await
                .map_err(|_| SecretError("store_failed"))?;
            let needs_write = existing.as_ref().is_none_or(|row| row.spent);
            if needs_write {
                self.check_capacity().await?;
                let expires_at_ms = now.saturating_add(TTL_MS);
                self.0
                    .app
                    .scope(async || -> Result<(), SecretError> {
                        if let Some(mut row) = existing {
                            update!(row {
                                project_id: project,
                                value,
                                saved_at_ms: now,
                                expires_at_ms,
                                spent: false,
                            })
                            .await
                            .map_err(|_| SecretError("store_failed"))?;
                        } else {
                            create!(SecretRequest {
                                reference,
                                project_id: project,
                                value,
                                saved_at_ms: now,
                                expires_at_ms,
                                spent: false,
                            })
                            .await
                            .map_err(|_| SecretError("store_failed"))?;
                        }
                        Ok(())
                    })
                    .await?;
            }
        }
        let status = if saved { "saved" } else { "declined" };
        let mut command = item.clone();
        if let Some(fields) = command.as_object_mut() {
            fields.insert(
                "commandId".into(),
                json!(format!("secret-request:{}:{status}", input.turn_item_id)),
            );
            fields.insert("turnItemId".into(), json!(input.turn_item_id));
            fields.insert("secretStatus".into(), json!(status));
        }
        if self.0.engine.record_secret_request(command).await.is_err() {
            if let Some(ref reference) = reference
                && self.remove_reference(reference).await.is_err()
            {
                eprintln!("Could not delete a secret request value");
            }
            return Err(SecretError("record_failed"));
        }
        if saved {
            let current = self.projection(&input.thread_id).await?;
            let recorded = turn_item(&current, &input.turn_item_id);
            if recorded
                .is_some_and(|i| i.get("secretStatus").and_then(Value::as_str) != Some("saved"))
            {
                if let Some(ref reference) = reference
                    && self.remove_reference(reference).await.is_err()
                {
                    eprintln!("Could not delete a secret request value");
                }
                return Err(SecretError("agent_stopped"));
            }
        }
        Ok(())
    }

    async fn remove_reference(&self, reference: &str) -> Result<(), SecretError> {
        let reference = reference.to_owned();
        self.0
            .app
            .scope(async || {
                laravel::db::query!("DELETE FROM secret_requests WHERE reference = {reference}")
                    .delete()
                    .await
            })
            .await
            .map(|_| ())
            .map_err(|_| SecretError("store_failed"))
    }

    pub async fn saved_ref(&self, thread: &str, item: &str) -> Result<Option<String>, SecretError> {
        self.import_legacy_answers().await?;
        let (thread, item) = (thread.to_owned(), item.to_owned());
        let reference = self
            .disk(move |dir, _| ref_for(dir, &thread, &item))
            .await?;
        let exists = self
            .0
            .app
            .scope(async || {
                let rows = laravel::db::query!(
                    "SELECT id FROM secret_requests WHERE reference = {reference} AND spent = 0"
                )
                .select()
                .await?;
                Ok::<bool, laravel::Error>(!rows.is_empty())
            })
            .await
            .map_err(|_| SecretError("read_failed"))?;
        Ok(exists.then_some(reference))
    }

    pub async fn consume(&self, reference: &str, project: &str) -> Result<String, SecretError> {
        let claim = self.claim(reference).await?;
        let value = claim.read(project).await?;
        claim.spend().await?;
        Ok(value)
    }

    pub async fn save_to_file(&self, thread: &str, item: &str) -> Result<String, SecretError> {
        let records = self.projection(thread).await?;
        let card = turn_item(&records, item);
        if !card.is_some_and(|i| {
            i.get("type").and_then(Value::as_str) == Some("secret_request")
                && i.get("secretStatus").and_then(Value::as_str) == Some("saved")
                && i.get("delivery").and_then(Value::as_str) == Some("file")
        }) {
            return Err(SecretError("not_a_file_request"));
        }
        let project = records
            .get("thread")
            .and_then(|t| t.get("projectId"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let (thread, item) = (thread.to_owned(), item.to_owned());
        let reference = self
            .disk(move |dir, _| ref_for(dir, &thread, &item))
            .await?;
        let claim = self.claim(&reference).await?;
        let _lock = self.0.file_lock.lock().await;
        let file_ref = reference.clone();
        let (file, already_exists) = self
            .disk(move |dir, _| {
                let file = file_path(dir, &file_ref)?;
                let exists = file.try_exists().map_err(|_| SecretError("store_failed"))?;
                Ok((file, exists))
            })
            .await?;
        if !already_exists {
            let value = claim.read(&project).await?;
            let file_for_write = file.clone();
            self.disk(move |dir, _| write_file(dir, &file_for_write, &value))
                .await?;
        }
        claim.spend().await?;
        Ok(file.to_string_lossy().into_owned())
    }

    pub async fn save_pasted(
        &self,
        thread: &str,
        namespace: &str,
        key: &str,
        value: String,
    ) -> Result<String, SecretError> {
        self.sweep().await?;
        let thread = thread.to_owned();
        let key = format!("pasted\0{namespace}\0{key}");
        let _lock = self.0.file_lock.lock().await;
        let reference = self.disk(move |dir, _| ref_for(dir, &thread, &key)).await?;
        let file_ref = reference.clone();
        let (file, already_exists) = self
            .disk(move |dir, _| {
                let file = file_path(dir, &file_ref)?;
                let exists = file.try_exists().map_err(|_| SecretError("store_failed"))?;
                Ok((file, exists))
            })
            .await?;
        if !already_exists {
            self.check_capacity().await?;
            let file_for_write = file.clone();
            self.disk(move |dir, _| write_file(dir, &file_for_write, &value))
                .await?;
        }
        Ok(file.to_string_lossy().into_owned())
    }
}

impl SecretsPort for SecretRequests {
    fn reserve(&self) -> Result<SecretPermit, String> {
        SecretRequests::reserve(self)
            .map(SecretPermit::new)
            .map_err(|e| e.message())
    }

    fn save_pasted(
        &self,
        thread: &str,
        namespace: &str,
        key: &str,
        value: String,
    ) -> BoxFuture<'_, Result<String, String>> {
        let (thread, namespace, key) = (thread.to_owned(), namespace.to_owned(), key.to_owned());
        Box::pin(async move {
            SecretRequests::save_pasted(self, &thread, &namespace, &key, value)
                .await
                .map_err(|e| e.message())
        })
    }

    fn saved_ref(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<Option<String>, String>> {
        let (thread, item) = (thread.to_owned(), item.to_owned());
        Box::pin(async move {
            SecretRequests::saved_ref(self, &thread, &item)
                .await
                .map_err(|e| e.message())
        })
    }

    fn save_to_file(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<String, String>> {
        let (thread, item) = (thread.to_owned(), item.to_owned());
        Box::pin(async move {
            SecretRequests::save_to_file(self, &thread, &item)
                .await
                .map_err(|e| e.message())
        })
    }
}

pub fn turn_item<'a>(projection: &'a Value, id: &str) -> Option<&'a Value> {
    projection
        .get("turnItems")?
        .as_array()?
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
}

pub fn run<'a>(projection: &'a Value, id: &str) -> Option<&'a Value> {
    projection
        .get("runs")?
        .as_array()?
        .iter()
        .find(|run| run.get("id").and_then(Value::as_str) == Some(id))
}

pub fn terminal(status: Option<&str>) -> bool {
    !matches!(
        status,
        Some("preparing" | "starting" | "running" | "waiting" | "queued")
    )
}

fn create_salt_file(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    secret_store::ensure_dir(dir)?;
    let partial = dir.join(format!("{name}.{}.tmp", conn_support::uuid_v4()));
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&partial)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        match std::fs::hard_link(&partial, dir.join(format!("{name}.bin"))) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            other => other,
        }
    })();
    let _ = std::fs::remove_file(partial);
    result
}

fn ref_for(dir: &Path, thread: &str, item: &str) -> Result<String, SecretError> {
    let salt = match secret_store::read(dir, "secret-request-salt")
        .map_err(|_| SecretError("store_failed"))?
    {
        Some(salt) => salt,
        None => {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).map_err(|_| SecretError("store_failed"))?;
            create_salt_file(dir, "secret-request-salt", &bytes)
                .map_err(|_| SecretError("store_failed"))?;
            secret_store::read(dir, "secret-request-salt")
                .map_err(|_| SecretError("store_failed"))?
                .ok_or(SecretError("store_failed"))?
        }
    };
    let tag = hmac_sha256(
        hex(&salt).as_bytes(),
        format!("{thread}\0{item}").as_bytes(),
    );
    Ok(format!(
        "secret-ref:{}",
        hex(&tag).chars().take(32).collect::<String>()
    ))
}

fn is_ref_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn suffix(reference: &str) -> Result<&str, SecretError> {
    reference
        .strip_prefix("secret-ref:")
        .filter(|s| is_ref_id(s))
        .ok_or(SecretError("invalid_ref"))
}

fn file_path(dir: &Path, reference: &str) -> Result<PathBuf, SecretError> {
    Ok(dir.join("files").join(suffix(reference)?))
}

fn write_file(dir: &Path, file: &Path, value: &str) -> Result<(), SecretError> {
    let files = dir.join("files");
    secret_store::ensure_dir(&files).map_err(|_| SecretError("store_failed"))?;
    conn_support::fs::write_private(file, value.as_bytes()).map_err(|_| SecretError("store_failed"))
}

fn entries(dir: &Path) -> Result<impl Iterator<Item = std::fs::DirEntry>, SecretError> {
    match std::fs::read_dir(dir) {
        Ok(entries) => Ok(Some(entries).into_iter().flatten().filter_map(Result::ok)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(None.into_iter().flatten().filter_map(Result::ok))
        }
        Err(_) => Err(SecretError("store_failed")),
    }
}

fn sweep_files(dir: &Path, now: i64) -> Result<(), SecretError> {
    for entry in entries(&dir.join("files"))? {
        let name = entry.file_name().to_string_lossy().into_owned();
        let suffix = name
            .strip_suffix(".partial")
            .or_else(|| {
                let (prefix, pid) = name.split_once(".tmp-")?;
                (!pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit())).then_some(prefix)
            })
            .unwrap_or(&name);
        if !is_ref_id(suffix) {
            continue;
        }
        let expired = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .is_none_or(|t| {
                i128::from(now) - i128::try_from(t.as_millis()).unwrap_or(i128::MAX)
                    > i128::from(TTL_MS)
            });
        if expired {
            std::fs::remove_file(entry.path()).map_err(|_| SecretError("store_failed"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{path::PathBuf, sync::Arc};

    use conn_contract::{SecretRequestAnswerInput, ThreadId, from_json};
    use conn_engine::{BoxFuture, Engine, EngineError};
    use conn_mcp::SecretsPort;
    use serde_json::{Value, json};

    use super::{SecretError, SecretRequests, TTL_MS};
    use crate::{laravel_app::AppHandle, services::clock::TestClock};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "conn-secrets-{label}-{}-{}",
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

    struct TestEngine {
        records: std::sync::Mutex<Value>,
        fail_record: bool,
    }

    impl Engine for TestEngine {
        fn dispatch(
            &self,
            _: conn_contract::Command,
        ) -> BoxFuture<
            '_,
            Result<
                conn_contract::DispatchCommandResult,
                EngineError<conn_contract::DispatchCommandError>,
            >,
        > {
            Box::pin(async { Err(EngineError::Internal("unused".into())) })
        }

        fn subscribe_shell(
            &self,
            _: conn_contract::SubscribeShellInput,
        ) -> BoxFuture<
            '_,
            Result<
                conn_engine::Subscription<
                    conn_contract::ShellStreamItem,
                    conn_contract::GetShellSnapshotError,
                >,
                EngineError<conn_contract::GetShellSnapshotError>,
            >,
        > {
            Box::pin(async { Err(EngineError::Internal("unused".into())) })
        }

        fn subscribe_thread(
            &self,
            _: conn_contract::SubscribeThreadInput,
        ) -> BoxFuture<
            '_,
            Result<
                conn_engine::Subscription<
                    conn_contract::ThreadStreamItem,
                    conn_contract::GetThreadProjectionError,
                >,
                EngineError<conn_contract::GetThreadProjectionError>,
            >,
        > {
            Box::pin(async { Err(EngineError::Internal("unused".into())) })
        }

        fn get_thread_projection(
            &self,
            _: ThreadId,
        ) -> BoxFuture<'_, Result<Value, EngineError<conn_contract::GetThreadProjectionError>>>
        {
            let records = self.records.lock().expect("lock").clone();
            Box::pin(std::future::ready(Ok(records)))
        }

        fn record_secret_request(&self, command: Value) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                if self.fail_record {
                    Err("record failed".into())
                } else {
                    let mut records = self.records.lock().expect("lock");
                    records["turnItems"][0]["secretStatus"] = command["secretStatus"].clone();
                    Ok(())
                }
            })
        }
    }

    fn pending_projection(project: &str, delivery: &str) -> std::sync::Mutex<Value> {
        std::sync::Mutex::new(json!({
            "thread": {"projectId": project},
            "runs": [{"id": "run", "status": "running"}],
            "turnItems": [{
                "id": "item",
                "type": "secret_request",
                "threadId": "thread",
                "runId": "run",
                "nodeId": "node",
                "secretStatus": "pending",
                "delivery": delivery,
                "label": "API Key",
                "reason": "Fixture"
            }]
        }))
    }

    /// A test-only answered `secretRef` saved in `app.sqlite` for `project`.
    pub(crate) struct Answered {
        pub(crate) service: SecretRequests,
        pub(crate) reference: String,
        engine: Arc<TestEngine>,
    }

    impl Answered {
        pub(crate) async fn answer_again(&self, secret: &str) -> Result<(), SecretError> {
            self.engine.records.lock().expect("lock")["turnItems"][0]["secretStatus"] =
                json!("pending");
            self.service.answer(save_answer(secret)).await
        }
    }

    pub(crate) async fn answered_reference(
        app: AppHandle,
        dir: &std::path::Path,
        project: &str,
        secret: &str,
    ) -> Answered {
        let engine = Arc::new(TestEngine {
            records: pending_projection(project, "secretRef"),
            fail_record: false,
        });
        let service = SecretRequests::new(
            app,
            dir,
            engine.clone(),
            Arc::new(crate::services::clock::SystemClock),
        );
        service.answer(save_answer(secret)).await.expect("answer");
        let reference = service
            .saved_ref("thread", "item")
            .await
            .expect("saved_ref")
            .expect("reference");
        Answered {
            service,
            reference,
            engine,
        }
    }

    fn save_answer(secret: &str) -> SecretRequestAnswerInput {
        from_json(json!({
            "threadId": "thread",
            "turnItemId": "item",
            "answer": {"type": "save", "secret": secret}
        }))
        .expect("save answer")
    }

    #[tokio::test(flavor = "current_thread")]
    async fn secret_is_encrypted_at_rest_project_scoped_and_one_use_only() {
        let dir = TempDir::new("one-use");
        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");
        let clock = Arc::new(TestClock::new(1_700_000_000_000));
        let engine = Arc::new(TestEngine {
            records: pending_projection("proj-a", "secretRef"),
            fail_record: false,
        });
        let secrets = SecretRequests::new(app.clone(), &dir.0, engine, clock);

        secrets
            .answer(save_answer("top-secret-token"))
            .await
            .expect("answer save");
        let reference = secrets
            .saved_ref("thread", "item")
            .await
            .expect("saved_ref")
            .expect("reference exists");
        assert!(
            reference.starts_with("secret-ref:"),
            "reference must use secret-ref: prefix"
        );

        // Verify value column is encrypted in app.sqlite.
        let raw_value: String = app
            .scope(async || -> laravel::Result<String> {
                let reference = reference.clone();
                let rows = laravel::db::query!(
                    "SELECT value FROM secret_requests WHERE reference = {reference}"
                )
                .select()
                .await?;
                rows.first().expect("row").try_get("value")
            })
            .await
            .expect("raw query");
        assert_ne!(
            raw_value, "top-secret-token",
            "stored secret must be encrypted"
        );
        assert!(
            !raw_value.contains("top-secret-token"),
            "plaintext secret must never appear in database"
        );

        // Wrong project is rejected without spending the secret.
        assert_eq!(
            secrets
                .consume(&reference, "proj-b")
                .await
                .expect_err("wrong project fails"),
            SecretError("ref_unavailable"),
            "cross-project consume must return ref_unavailable"
        );

        // Claim reads without spending; spend marks spent and scrubs value.
        let claim = secrets.claim(&reference).await.expect("claim");
        assert_eq!(
            claim.read("proj-a").await.expect("read"),
            "top-secret-token",
            "claim.read decrypts secret"
        );
        assert_eq!(
            claim.read("proj-a").await.expect("read twice before spend"),
            "top-secret-token",
            "reading without spending leaves reference usable"
        );
        claim.spend().await.expect("spend");

        // Second consume fails and saved_ref returns None.
        assert_eq!(
            secrets
                .consume(&reference, "proj-a")
                .await
                .expect_err("second consume fails"),
            SecretError("ref_unavailable"),
            "spent reference cannot be consumed again"
        );
        assert_eq!(
            secrets
                .saved_ref("thread", "item")
                .await
                .expect("saved_ref after spend"),
            None,
            "spent reference is no longer returned by saved_ref"
        );

        app.shutdown().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn file_delivery_writes_0600_file_and_ttl_expires_stale_rows() {
        let dir = TempDir::new("file-ttl");
        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");
        let clock = Arc::new(TestClock::new(1_700_000_000_000));
        let engine = Arc::new(TestEngine {
            records: pending_projection("proj-a", "file"),
            fail_record: false,
        });
        let secrets = SecretRequests::new(app.clone(), &dir.0, engine.clone(), clock.clone());

        secrets
            .answer(save_answer("shell-secret-value"))
            .await
            .expect("save file secret");
        let path = SecretsPort::save_to_file(&secrets, "thread", "item")
            .await
            .expect("save_to_file");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read secret file"),
            "shell-secret-value",
            "file delivery writes plaintext secret"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path)
                .expect("file metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "secret file must have 0600 permissions");
            let dir_mode = std::fs::metadata(dir.0.join("secrets/files"))
                .expect("files dir metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(
                dir_mode, 0o700,
                "secrets/files dir must have 0700 permissions"
            );
        }
        assert_eq!(
            secrets
                .saved_ref("thread", "item")
                .await
                .expect("saved_ref"),
            None,
            "file delivery spends DB copy"
        );
        // Idempotent retry returns the same file path.
        assert_eq!(
            secrets
                .save_to_file("thread", "item")
                .await
                .expect("retry save_to_file"),
            path,
            "retrying file delivery returns same path"
        );

        // Pasted value writes 0600 file and ignores replacement on retry.
        let pasted =
            SecretsPort::save_pasted(&secrets, "thread", "ns", "key1", "first-pasted".into())
                .await
                .expect("save_pasted");
        let pasted_retry =
            SecretsPort::save_pasted(&secrets, "thread", "ns", "key1", "second-pasted".into())
                .await
                .expect("retry save_pasted");
        assert_eq!(pasted, pasted_retry, "pasted key is idempotent");
        assert_eq!(
            std::fs::read_to_string(&pasted).expect("read pasted"),
            "first-pasted",
            "first pasted value is preserved"
        );

        // TTL expiration test: reopen card, save new secret, advance clock past 24h.
        engine.records.lock().expect("lock")["turnItems"][0]["secretStatus"] = json!("pending");
        secrets
            .answer(save_answer("ephemeral-secret"))
            .await
            .expect("save second secret");
        let reference = secrets
            .saved_ref("thread", "item")
            .await
            .expect("saved_ref")
            .expect("ref present");
        clock.advance_ms(TTL_MS + 1);
        assert_eq!(
            secrets
                .consume(&reference, "proj-a")
                .await
                .expect_err("expired ref fails"),
            SecretError("ref_expired"),
            "secret past 24h TTL must return ref_expired"
        );

        // RAII reserve permit works and releases on drop.
        let permit = SecretsPort::reserve(&secrets).expect("reserve permit");
        drop(permit);

        // Direct `SecretRequests::claim` reads and spends from `app.sqlite`.
        engine.records.lock().expect("lock")["turnItems"][0]["secretStatus"] = json!("pending");
        secrets
            .answer(save_answer("webhook-signing-key"))
            .await
            .expect("save webhook secret");
        let webhook_ref = secrets
            .saved_ref("thread", "item")
            .await
            .expect("saved_ref")
            .expect("ref present");
        let held = secrets.claim(&webhook_ref).await.expect("claim");
        assert_eq!(
            held.read("proj-a").await.expect("read"),
            "webhook-signing-key",
            "SecretRequests::claim reads decrypted value"
        );
        held.spend().await.expect("spend");
        assert_eq!(
            secrets
                .saved_ref("thread", "item")
                .await
                .expect("saved_ref"),
            None,
            "SecretRequests::claim spends reference"
        );

        app.shutdown().await;
    }

    #[tokio::test]
    async fn upgrades_live_and_purges_expired_legacy_bin_answers() {
        let dir = TempDir::new("legacy-bin-upgrade");
        let secrets_dir = dir.0.join("secrets");
        let now_ms = 2_000_000_000_000_i64;
        let clock = Arc::new(TestClock::new(now_ms));

        let live_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let expired_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let live_ref = format!("secret-ref:{live_id}");
        let expired_ref = format!("secret-ref:{expired_id}");

        let live_payload = serde_json::to_vec(&json!({
            "projectId": "proj-live",
            "value": "migrated-secret-value",
            "savedAt": now_ms - 1_000,
        }))
        .expect("serialize live payload");
        let expired_payload = serde_json::to_vec(&json!({
            "projectId": "proj-expired",
            "value": "stale-secret-value",
            "savedAt": now_ms - TTL_MS - 1_000,
        }))
        .expect("serialize expired payload");

        conn_support::secret_store::write(
            &secrets_dir,
            &format!("secret-request-{live_id}"),
            &live_payload,
        )
        .expect("write live legacy bin");
        conn_support::secret_store::write(
            &secrets_dir,
            &format!("secret-request-{expired_id}"),
            &expired_payload,
        )
        .expect("write expired legacy bin");

        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");
        let engine = Arc::new(TestEngine {
            records: std::sync::Mutex::new(json!({})),
            fail_record: false,
        });
        let secrets = SecretRequests::new(app.clone(), &dir.0, engine, clock);

        secrets
            .import_legacy_answers()
            .await
            .expect("import legacy answers");

        assert!(
            !secrets_dir
                .join(format!("secret-request-{live_id}.bin"))
                .exists(),
            "live legacy .bin must be removed after SQLite commit"
        );
        assert!(
            !secrets_dir
                .join(format!("secret-request-{expired_id}.bin"))
                .exists(),
            "expired legacy .bin must be removed immediately"
        );

        // Live secret is readable in its original project scope and fails in another project.
        assert_eq!(
            secrets
                .consume(&live_ref, "proj-other")
                .await
                .expect_err("wrong project rejected"),
            SecretError("ref_unavailable")
        );
        assert_eq!(
            secrets
                .consume(&live_ref, "proj-live")
                .await
                .expect("consume migrated secret"),
            "migrated-secret-value"
        );

        // Expired secret was never imported.
        assert_eq!(
            secrets
                .consume(&expired_ref, "proj-expired")
                .await
                .expect_err("expired secret not imported"),
            SecretError("ref_unavailable")
        );

        app.shutdown().await;
    }

    #[tokio::test]
    async fn sweeps_abandoned_write_private_tmp_files() {
        let dir = TempDir::new("sweep-tmp-files");
        let files_dir = dir.0.join("secrets").join("files");
        std::fs::create_dir_all(&files_dir).expect("create files dir");

        let tmp_file = files_dir.join("0123456789abcdef0123456789abcdef.tmp-4242");
        let keep_file = files_dir.join("not-a-secret-file.txt");
        std::fs::write(&tmp_file, b"orphaned-secret").expect("write tmp file");
        std::fs::write(&keep_file, b"keep-me").expect("write keep file");

        // Advance clock past TTL_MS relative to current system time so the newly written file is expired.
        let now_ms = i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("epoch")
                .as_millis(),
        )
        .expect("now_ms")
            + TTL_MS
            + 60_000;
        let clock = Arc::new(TestClock::new(now_ms));

        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");
        let engine = Arc::new(TestEngine {
            records: std::sync::Mutex::new(json!({})),
            fail_record: false,
        });
        let secrets = SecretRequests::new(app.clone(), &dir.0, engine, clock);

        secrets.sweep().await.expect("sweep");

        assert!(
            !tmp_file.exists(),
            "abandoned write_private .tmp-<pid> file must be swept after TTL"
        );
        assert!(
            keep_file.exists(),
            "unrelated file must not be touched by sweeper"
        );

        app.shutdown().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn malformed_legacy_secret_file_is_isolated_from_valid_and_sqlite_claims() {
        let dir = TempDir::new("isolated-malformed-legacy");
        let secrets_dir = dir.0.join("secrets");
        let now_ms = 1_700_000_000_000i64;
        let clock = Arc::new(TestClock::new(now_ms));

        let bad_id = "00000000000000000000000000000001";
        let good_id = "00000000000000000000000000000002";
        let sql_id = "00000000000000000000000000000003";

        // 1. Write 1 corrupt legacy file and 1 valid legacy file.
        conn_support::secret_store::write(
            &secrets_dir,
            &format!("secret-request-{bad_id}"),
            b"{ not valid json",
        )
        .expect("write corrupt legacy");
        let good_payload = json!({
            "projectId": "proj-1",
            "value": "legacy-good-secret",
            "savedAt": now_ms,
        })
        .to_string()
        .into_bytes();
        conn_support::secret_store::write(
            &secrets_dir,
            &format!("secret-request-{good_id}"),
            &good_payload,
        )
        .expect("write good legacy");

        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");
        // 2. Also insert 1 claim directly into SQLite.
        let sql_ref = format!("secret-ref:{sql_id}");
        app.scope(async || {
            super::create!(super::SecretRequest {
                reference: sql_ref.clone(),
                project_id: "proj-1".to_owned(),
                value: "sqlite-secret".to_owned(),
                saved_at_ms: now_ms,
                expires_at_ms: now_ms + TTL_MS,
                spent: false,
            })
            .await
        })
        .await
        .expect("insert sqlite claim");

        let engine = Arc::new(TestEngine {
            records: std::sync::Mutex::new(json!({})),
            fail_record: false,
        });
        let secrets = SecretRequests::new(app.clone(), &dir.0, engine, clock);

        // Unrelated SQLite claim and valid legacy claim must both succeed!
        let sql_claim = secrets.claim(&sql_ref).await.expect("claim sql1");
        assert_eq!(
            sql_claim.read("proj-1").await.expect("read sql1"),
            "sqlite-secret"
        );
        drop(sql_claim);

        let good_claim = secrets
            .claim(&format!("secret-ref:{good_id}"))
            .await
            .expect("claim good1");
        assert_eq!(
            good_claim.read("proj-1").await.expect("read good1"),
            "legacy-good-secret"
        );
        drop(good_claim);

        // Accessing the corrupted reference fails cleanly.
        let bad_claim = secrets
            .claim(&format!("secret-ref:{bad_id}"))
            .await
            .expect("claim bad1");
        assert!(
            bad_claim.read("proj-1").await.is_err(),
            "corrupted legacy reference must fail cleanly"
        );

        app.shutdown().await;
    }
}
