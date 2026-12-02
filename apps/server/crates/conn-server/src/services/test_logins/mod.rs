//! Test users stored in `<state-dir>/app.sqlite` via the Laravel `TestLogin` model, with
//! `password` and `otp_secret` encrypted at rest using `APP_KEY` (`laravel-app.key`), plus
//! one-shot automatic import from legacy `<state-dir>/secrets/test-logins.bin`.

use std::{
    io::Read as _,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use conn_contract::{
    SaveTestLoginInput, TestLoginList, TestLoginSecrets, TestLoginSummary,
    TestLoginSummaryCreatedBy, UpdateTestLoginInput,
};
use conn_engine::BoxFuture;
use conn_mcp::TestLoginsPort;
use laravel::model::update;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::{laravel_app::AppHandle, models::TestLogin};

pub mod origin;
pub mod totp;

/// T3 has no count cap; bound each store to 1,024 rows matching legacy `conn-features`.
pub const MAX_LOGINS: usize = 1024;
/// Bounds the legacy secret-store file read, including files written by T3.
const MAX_LEGACY_BYTES: u64 = 16 * 1024 * 1024;
/// Legacy #596 marker key in `legacy_imports` preventing re-import after user deletions.
/// Retained for #596 upgrade compatibility; NOT sufficient on its own to unlink the legacy file
/// because #596 wrote it even when entries were skipped or over capacity.
const LEGACY_IMPORT_SOURCE: &str = "test_logins";
/// Verified completion marker in `legacy_imports` written only when every login in
/// `test-logins.bin` imported cleanly; required before retiring the file.
const LEGACY_IMPORT_SOURCE_V2: &str = "test_logins_v2";

#[derive(Debug, thiserror::Error)]
pub enum TestLoginError {
    #[error("Conn could not read or save its test logins.")]
    Store,
    #[error("No test login with this id.")]
    NotFound(String),
}

impl TestLoginError {
    pub fn to_contract(&self) -> Value {
        match self {
            Self::Store => json!({"_tag":"TestLoginStoreError"}),
            Self::NotFound(id) => json!({"_tag":"TestLoginNotFoundError","id":id}),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyStoredLogin {
    id: String,
    label: String,
    url: String,
    username: String,
    password: String,
    #[serde(deserialize_with = "Option::deserialize")]
    otp_secret: Option<String>,
    created_at: String,
    created_by: TestLoginSummaryCreatedBy,
}

#[derive(Serialize, Deserialize)]
struct LegacyStored {
    version: u8,
    logins: Vec<LegacyStoredLogin>,
}

#[derive(Clone, Debug)]
pub struct TestLogins {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    app: AppHandle,
    legacy_dir: PathBuf,
    write_lock: Mutex<()>,
    import_lock: Mutex<()>,
    imported: AtomicBool,
}

impl TestLogins {
    pub fn new(app: AppHandle, state_dir: &Path) -> Self {
        Self {
            inner: Arc::new(Inner {
                app,
                legacy_dir: state_dir.join("secrets"),
                write_lock: Mutex::new(()),
                import_lock: Mutex::new(()),
                imported: AtomicBool::new(false),
            }),
        }
    }

    async fn ensure_imported(&self) -> Result<(), TestLoginError> {
        if self.inner.imported.load(Ordering::Acquire) {
            return Ok(());
        }
        let _guard = self.inner.import_lock.lock().await;
        if self.inner.imported.load(Ordering::Acquire) {
            return Ok(());
        }

        let (has_v2, has_v1) = self
            .inner
            .app
            .scope(async || -> laravel::Result<(bool, bool)> {
                let v2 = LEGACY_IMPORT_SOURCE_V2;
                let v1 = LEGACY_IMPORT_SOURCE;
                let has_v2 = !laravel::db::query!(
                    "SELECT source FROM legacy_imports WHERE source = {v2} LIMIT 1"
                )
                .select()
                .await?
                .is_empty();
                let has_v1 = !laravel::db::query!(
                    "SELECT source FROM legacy_imports WHERE source = {v1} LIMIT 1"
                )
                .select()
                .await?
                .is_empty();
                Ok((has_v2, has_v1))
            })
            .await
            .map_err(|_| TestLoginError::Store)?;

        let legacy_path = self.inner.legacy_dir.join("test-logins.bin");
        if has_v2 {
            retire_legacy_file_after_checkpoint(&self.inner.app, legacy_path).await;
            self.inner.imported.store(true, Ordering::Release);
            return Ok(());
        }
        if has_v1 {
            // Legacy #596 marker without verified v2 completion: never re-import (so intentional
            // deletions cannot resurrect) and never unlink the source file (so skipped or
            // over-cap logins from #596 are never destroyed).
            self.inner.imported.store(true, Ordering::Release);
            return Ok(());
        }

        let read_path = legacy_path.clone();
        let legacy_logins = tokio::task::spawn_blocking(move || read_legacy(&read_path))
            .await
            .map_err(|_| TestLoginError::Store)??;

        enum ImportOutcome {
            VerifiedComplete,
            LegacyV1Retained,
            CapacityReached,
        }

        let now_ms = conn_support::time::now_ms() as i64;
        let outcome = self
            .inner
            .app
            .scope(async || -> Result<ImportOutcome, TestLoginError> {
                laravel::db::transaction(async |tx| {
                    // Acquire SQLite's RESERVED write lock BEFORE any decision-making reads so
                    // row insert, capacity check, and per-login markers commit atomically.
                    acquire_write_lock_tx(tx).await?;
                    let v2 = LEGACY_IMPORT_SOURCE_V2;
                    let v1 = LEGACY_IMPORT_SOURCE;
                    let already_v2 = !laravel::db::query!(
                        tx,
                        "SELECT source FROM legacy_imports WHERE source = {v2} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    if already_v2 {
                        return Ok(ImportOutcome::VerifiedComplete);
                    }
                    let already_v1 = !laravel::db::query!(
                        tx,
                        "SELECT source FROM legacy_imports WHERE source = {v1} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    if already_v1 {
                        return Ok(ImportOutcome::LegacyV1Retained);
                    }

                    let count_rows =
                        laravel::db::query!(tx, "SELECT COUNT(*) AS count FROM test_logins")
                            .select()
                            .await?;
                    let mut current_count = count_rows
                        .first()
                        .and_then(|row| row.try_get::<i64>("count").ok())
                        .and_then(|n| usize::try_from(n).ok())
                        .unwrap_or(usize::MAX);
                    let mut capacity_reached = false;

                    if let Some(logins) = legacy_logins {
                        let ts = laravel::time::Timestamp::now();
                        for login in logins {
                            let login_id = login.id.clone();
                            let login_marker = format!("{LEGACY_IMPORT_SOURCE}:login:{login_id}");
                            let exists = !laravel::db::query!(
                                tx,
                                "SELECT 1 FROM test_logins WHERE login_id = {login_id} LIMIT 1"
                            )
                            .select()
                            .await?
                            .is_empty();
                            let previously_imported = !laravel::db::query!(
                                tx,
                                "SELECT 1 FROM legacy_imports WHERE source = {login_marker} LIMIT 1"
                            )
                            .select()
                            .await?
                            .is_empty();
                            if exists {
                                if !previously_imported {
                                    laravel::db::query!(
                                        tx,
                                        "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({login_marker}, {now_ms})"
                                    )
                                    .insert()
                                    .await?;
                                }
                                continue;
                            }
                            if previously_imported {
                                continue;
                            }
                            if current_count >= MAX_LOGINS {
                                capacity_reached = true;
                                continue;
                            }
                            let password_enc = laravel::crypt::encrypt_string(&login.password)?;
                            let otp_enc = nonempty(login.otp_secret)
                                .as_deref()
                                .map(laravel::crypt::encrypt_string)
                                .transpose()?;
                            let label = login.label;
                            let url = login.url;
                            let username = login.username;
                            let created_by = created_by_str(login.created_by);
                            let created_at_iso = login.created_at;
                            laravel::db::query!(
                                tx,
                                "INSERT INTO test_logins ( \
                                    login_id, label, url, username, password, otp_secret, \
                                    created_by, created_at_iso, created_at, updated_at \
                                 ) VALUES ( \
                                    {login_id}, {label}, {url}, {username}, {password_enc}, {otp_enc}, \
                                    {created_by}, {created_at_iso}, {ts}, {ts} \
                                 )"
                            )
                            .insert()
                            .await?;
                            laravel::db::query!(
                                tx,
                                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({login_marker}, {now_ms})"
                            )
                            .insert()
                            .await?;
                            current_count += 1;
                        }
                    }
                    if !capacity_reached {
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({v1}, {now_ms})"
                        )
                        .insert()
                        .await?;
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({v2}, {now_ms})"
                        )
                        .insert()
                        .await?;
                        return Ok(ImportOutcome::VerifiedComplete);
                    }
                    Ok(ImportOutcome::CapacityReached)
                })
                .await
                .map_err(|_| TestLoginError::Store)
            })
            .await?;

        match outcome {
            ImportOutcome::CapacityReached => {
                eprintln!(
                    "test logins: store reached {MAX_LOGINS} entries with unimported legacy logins remaining; retaining {} and keeping legacy import incomplete",
                    legacy_path.display()
                );
                Ok(())
            }
            ImportOutcome::LegacyV1Retained => {
                self.inner.imported.store(true, Ordering::Release);
                Ok(())
            }
            ImportOutcome::VerifiedComplete => {
                retire_legacy_file_after_checkpoint(&self.inner.app, legacy_path).await;
                self.inner.imported.store(true, Ordering::Release);
                Ok(())
            }
        }
    }

    pub async fn list(&self) -> Result<TestLoginList, TestLoginError> {
        self.ensure_imported().await?;
        let items = self
            .inner
            .app
            .scope(async || -> Result<Vec<TestLoginSummary>, TestLoginError> {
                let rows = laravel::db::query!(
                    "SELECT login_id, label, url, username, password, otp_secret, created_by, created_at_iso \
                     FROM test_logins ORDER BY id ASC"
                )
                .select()
                .await
                .map_err(|_| TestLoginError::Store)?;

                let mut items = Vec::with_capacity(rows.len());
                for row in rows {
                    let login_id = match row.try_get::<String>("login_id") {
                        Ok(id) => id,
                        Err(error) => {
                            eprintln!("test logins: skipped unreadable login row: {error:#}");
                            continue;
                        }
                    };
                    let password_cipher = match row.try_get::<String>("password") {
                        Ok(cipher) => cipher,
                        Err(error) => {
                            eprintln!(
                                "test logins: skipped unreadable login {login_id} (password): {error:#}"
                            );
                            continue;
                        }
                    };
                    match laravel::crypt::decrypt_string(&password_cipher) {
                        Ok(_) => {}
                        Err(error)
                            if error
                                .chain()
                                .any(|cause| cause.is::<laravel::crypt::DecryptError>()) =>
                        {
                            eprintln!(
                                "test logins: skipped undecryptable login {login_id}: {error:#}"
                            );
                            continue;
                        }
                        Err(_) => return Err(TestLoginError::Store),
                    }
                    let otp_cipher = match row.try_get::<Option<String>>("otp_secret") {
                        Ok(cipher) => cipher,
                        Err(error) => {
                            eprintln!(
                                "test logins: skipped unreadable login {login_id} (otp_secret): {error:#}"
                            );
                            continue;
                        }
                    };
                    let has_otp = match otp_cipher {
                        Some(cipher) => match laravel::crypt::decrypt_string(&cipher) {
                            Ok(_) => true,
                            Err(error)
                                if error
                                    .chain()
                                    .any(|cause| cause.is::<laravel::crypt::DecryptError>()) =>
                            {
                                eprintln!(
                                    "test logins: skipped undecryptable login {login_id} (otp_secret): {error:#}"
                                );
                                continue;
                            }
                            Err(_) => return Err(TestLoginError::Store),
                        },
                        None => false,
                    };
                    let summary = match (|| -> laravel::Result<TestLoginSummary> {
                        Ok(TestLoginSummary {
                            id: login_id.clone(),
                            label: row.try_get("label")?,
                            url: row.try_get("url")?,
                            username: row.try_get("username")?,
                            has_otp,
                            created_at: row.try_get("created_at_iso")?,
                            created_by: parse_created_by(&row.try_get::<String>("created_by")?),
                        })
                    })() {
                        Ok(summary) => summary,
                        Err(error) => {
                            eprintln!(
                                "test logins: skipped unreadable login {login_id}: {error:#}"
                            );
                            continue;
                        }
                    };
                    items.push(summary);
                }
                Ok(items)
            })
            .await?;
        Ok(TestLoginList { items })
    }

    pub async fn save(
        &self,
        input: SaveTestLoginInput,
        created_by: TestLoginSummaryCreatedBy,
    ) -> Result<TestLoginSummary, TestLoginError> {
        self.ensure_imported().await?;
        let _guard = self.inner.write_lock.lock().await;
        let created_at_iso = conn_support::time::iso_from_ms(conn_support::time::now_ms());
        let login_id = conn_support::uuid_v4();
        let label = conn_support::text::js_trim(&input.label.unwrap_or_default()).to_owned();
        let url = conn_support::text::js_trim(&input.url).to_owned();
        let username = input.username;
        let password = input.password;
        let otp_secret = nonempty(input.otp_secret);
        let has_otp = otp_secret.is_some();
        let created_by_text = created_by_str(created_by);

        self.inner
            .app
            .scope(async || -> Result<TestLoginSummary, TestLoginError> {
                let mut capacity_exceeded = false;
                let tx_outcome = laravel::db::transaction(async |tx| {
                    // Acquire SQLite's RESERVED write lock BEFORE existence/capacity checks so
                    // concurrent saves and partial legacy imports serialize on the DB write
                    // boundary and can never exceed MAX_LOGINS.
                    acquire_write_lock_tx(tx).await?;
                    let exists = !laravel::db::query!(
                        tx,
                        "SELECT 1 FROM test_logins WHERE login_id = {login_id} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    let password_enc = laravel::crypt::encrypt_string(&password)?;
                    let otp_enc = otp_secret
                        .as_deref()
                        .map(laravel::crypt::encrypt_string)
                        .transpose()?;
                    let ts = laravel::time::Timestamp::now();
                    if exists {
                        laravel::db::query!(
                            tx,
                            "UPDATE test_logins \
                             SET label = {label}, url = {url}, username = {username}, \
                                 password = {password_enc}, otp_secret = {otp_enc}, \
                                 updated_at = {ts} \
                             WHERE login_id = {login_id}"
                        )
                        .update()
                        .await?;
                    } else {
                        let count_rows =
                            laravel::db::query!(tx, "SELECT COUNT(*) AS count FROM test_logins")
                                .select()
                                .await?;
                        let count = count_rows
                            .first()
                            .and_then(|row| row.try_get::<i64>("count").ok())
                            .and_then(|n| usize::try_from(n).ok())
                            .unwrap_or(usize::MAX);
                        if count >= MAX_LOGINS {
                            capacity_exceeded = true;
                            return Err(laravel::Error::msg("test_logins_capacity"));
                        }
                        laravel::db::query!(
                            tx,
                            "INSERT INTO test_logins ( \
                                login_id, label, url, username, password, otp_secret, \
                                created_by, created_at_iso, created_at, updated_at \
                             ) VALUES ( \
                                {login_id}, {label}, {url}, {username}, {password_enc}, {otp_enc}, \
                                {created_by_text}, {created_at_iso}, {ts}, {ts} \
                             )"
                        )
                        .insert()
                        .await?;
                    }
                    Ok(())
                })
                .await;
                if capacity_exceeded {
                    return Err(TestLoginError::Store);
                }
                tx_outcome.map_err(|_| TestLoginError::Store)?;
                Ok(TestLoginSummary {
                    id: login_id,
                    label,
                    url,
                    username,
                    has_otp,
                    created_at: created_at_iso,
                    created_by,
                })
            })
            .await
    }

    pub async fn update(
        &self,
        input: UpdateTestLoginInput,
    ) -> Result<TestLoginSummary, TestLoginError> {
        self.ensure_imported().await?;
        let _guard = self.inner.write_lock.lock().await;
        let updated = self
            .inner
            .app
            .scope(async || -> Result<TestLogin, TestLoginError> {
                let id = input.id.clone();
                let mut login = TestLogin::query()
                    .filter(TestLogin::login_id.eq(id))
                    .first()
                    .await
                    .map_err(|_| TestLoginError::Store)?
                    .ok_or_else(|| TestLoginError::NotFound(input.id.clone()))?;

                let label = input
                    .label
                    .map(|value| conn_support::text::js_trim(&value).to_owned())
                    .unwrap_or_else(|| login.label.clone());
                let url = input
                    .url
                    .map(|value| conn_support::text::js_trim(&value).to_owned())
                    .unwrap_or_else(|| login.url.clone());
                let username = input.username.unwrap_or_else(|| login.username.clone());
                let password = input
                    .password
                    .unwrap_or_else(|| login.password.as_ref().to_owned());
                let otp_secret = match input.otp_secret {
                    Some(value) => nonempty(value),
                    None => login.otp_secret.as_ref().map(|s| s.as_ref().to_owned()),
                };

                update!(login {
                    label,
                    url,
                    username,
                    password,
                    otp_secret,
                })
                .await
                .map_err(|_| TestLoginError::Store)?;
                Ok(login)
            })
            .await?;
        Ok(row_to_summary(&updated))
    }

    pub async fn remove(&self, id: &str) -> Result<(), TestLoginError> {
        self.ensure_imported().await?;
        let _guard = self.inner.write_lock.lock().await;
        let id = id.to_owned();
        self.inner
            .app
            .scope(async || -> Result<(), TestLoginError> {
                let deleted = laravel::db::query!("DELETE FROM test_logins WHERE login_id = {id}")
                    .delete()
                    .await
                    .map_err(|_| TestLoginError::Store)?;
                if deleted == 0 {
                    return Err(TestLoginError::NotFound(id));
                }
                Ok(())
            })
            .await
    }

    pub async fn reveal(&self, id: &str) -> Result<TestLoginSecrets, TestLoginError> {
        self.ensure_imported().await?;
        let id = id.to_owned();
        let login = self
            .inner
            .app
            .scope(async || -> Result<TestLogin, TestLoginError> {
                TestLogin::query()
                    .filter(TestLogin::login_id.eq(id.clone()))
                    .first()
                    .await
                    .map_err(|_| TestLoginError::Store)?
                    .ok_or(TestLoginError::NotFound(id))
            })
            .await?;
        Ok(TestLoginSecrets {
            password: login.password.into_inner(),
            otp_secret: login.otp_secret.map(laravel::crypt::Encrypted::into_inner),
        })
    }
}

impl TestLoginsPort for TestLogins {
    fn list(&self) -> BoxFuture<'_, Result<TestLoginList, String>> {
        Box::pin(async move { TestLogins::list(self).await.map_err(|e| e.to_string()) })
    }

    fn save(
        &self,
        input: SaveTestLoginInput,
        created_by: TestLoginSummaryCreatedBy,
    ) -> BoxFuture<'_, Result<TestLoginSummary, String>> {
        Box::pin(async move {
            TestLogins::save(self, input, created_by)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn reveal(&self, id: &str) -> BoxFuture<'_, Result<TestLoginSecrets, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            TestLogins::reveal(self, &id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn totp_code(&self, otp_secret: &str, now_ms: u64) -> Option<String> {
        totp::parse_totp_setup(otp_secret).map(|setup| totp::totp_code(&setup, now_ms))
    }
}

async fn retire_legacy_file_after_checkpoint(app: &AppHandle, legacy_path: PathBuf) {
    let exists = tokio::task::spawn_blocking({
        let check = legacy_path.clone();
        move || check.try_exists().unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    if !exists {
        return;
    }
    match app.durable_checkpoint().await {
        Ok(true) => {}
        Ok(false) => {
            eprintln!(
                "test logins: WAL checkpoint busy; retaining {} for retry on next boot",
                legacy_path.display()
            );
            return;
        }
        Err(error) => {
            eprintln!(
                "test logins: WAL checkpoint failed ({error}); retaining {} for retry on next boot",
                legacy_path.display()
            );
            return;
        }
    }
    let _ = tokio::task::spawn_blocking(move || match std::fs::remove_file(&legacy_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => eprintln!(
            "test logins: could not remove retired {}: {error}",
            legacy_path.display()
        ),
    })
    .await;
}

async fn acquire_write_lock_tx(tx: &mut laravel::db::AnyTransaction<'_>) -> laravel::Result<()> {
    laravel::db::query!(
        tx,
        "DELETE FROM legacy_imports WHERE source = '__test_logins_write_lock__'"
    )
    .delete()
    .await?;
    Ok(())
}

fn created_by_str(created_by: TestLoginSummaryCreatedBy) -> String {
    match created_by {
        TestLoginSummaryCreatedBy::User => "user".to_owned(),
        TestLoginSummaryCreatedBy::Agent => "agent".to_owned(),
    }
}

fn parse_created_by(value: &str) -> TestLoginSummaryCreatedBy {
    match value {
        "agent" => TestLoginSummaryCreatedBy::Agent,
        _ => TestLoginSummaryCreatedBy::User,
    }
}

fn row_to_summary(row: &TestLogin) -> TestLoginSummary {
    TestLoginSummary {
        id: row.login_id.clone(),
        label: row.label.clone(),
        url: row.url.clone(),
        username: row.username.clone(),
        has_otp: row.otp_secret.is_some(),
        created_at: row.created_at_iso.clone(),
        created_by: parse_created_by(&row.created_by),
    }
}

fn nonempty(value: Option<String>) -> Option<String> {
    value
        .map(|s| conn_support::text::js_trim(&s).to_owned())
        .filter(|s| !s.is_empty())
}

fn read_legacy(path: &Path) -> Result<Option<Vec<LegacyStoredLogin>>, TestLoginError> {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(TestLoginError::Store),
    };
    let mut bytes = Vec::new();
    file.take(MAX_LEGACY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| TestLoginError::Store)?;
    if bytes.len() as u64 > MAX_LEGACY_BYTES {
        return Err(TestLoginError::Store);
    }
    let stored: LegacyStored = serde_json::from_slice(&bytes).map_err(|_| TestLoginError::Store)?;
    if stored.version != 1 || stored.logins.len() > MAX_LOGINS {
        return Err(TestLoginError::Store);
    }
    Ok(Some(stored.logins))
}

#[cfg(test)]
mod tests;
