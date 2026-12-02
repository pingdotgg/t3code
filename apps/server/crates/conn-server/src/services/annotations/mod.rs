//! Annotations backed by `<state-dir>/app.sqlite` via the Laravel `Annotation` model,
//! `annotation_project_sequences`, and `annotation_tombstones`, with screenshots stored under
//! `<state-dir>/annotations/<project>/`, live `AnnotationChanged` broadcast notifications, and
//! one-shot import from legacy `<state-dir>/annotations/<project>/*.json`.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
};

use conn_contract::{AnnotationCapture, AnnotationRemoveInputScope, to_json};
use conn_engine::BoxFuture;
use conn_mcp::AnnotationsPort;
use laravel::{model::create, time::Timestamp};
use serde_json::{Map, Value, json};
use tokio::sync::{Mutex, broadcast, mpsc};

use crate::{
    events::AnnotationChanged, laravel_app::AppHandle, models::Annotation, services::clock::Clock,
};

mod record;

/// The most annotations one project keeps.
pub const MAX_PER_PROJECT: usize = 1_000;
const SCREENSHOT_EXTENSIONS: [&str; 3] = ["jpg", "png", "webp"];
/// The largest screenshot, decoded (8 MiB).
pub const MAX_SCREENSHOT_BYTES: usize = 8 * 1024 * 1024;
/// The most removed ids kept per project; the oldest go first.
pub const MAX_TOMBSTONES: usize = 10 * MAX_PER_PROJECT;

/// The contract's annotation errors, each with its `_tag` and fields.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AnnotationError {
    #[error("This project is not on this server.")]
    ProjectNotFound { project_id: String },
    #[error("{reason}")]
    Store { reason: String },
    #[error("Annotation {id} is gone. The user may have removed it; do not recreate it.")]
    NotFound { project_id: String, id: String },
    #[error("Annotation {id} is {status}; it must be {expected}. Read the list again.")]
    Conflict {
        id: String,
        status: String,
        expected: String,
    },
    #[error("Annotation {id} was removed.")]
    Removed { id: String },
    #[error("{reason}")]
    Invalid { reason: String },
}

impl AnnotationError {
    fn store(reason: &str) -> Self {
        Self::Store {
            reason: reason.to_owned(),
        }
    }

    fn store_io(reason: &str) -> impl Fn(io::Error) -> Self + '_ {
        move |error| {
            eprintln!("annotations: {reason} {error}");
            Self::Store {
                reason: reason.to_owned(),
            }
        }
    }

    fn invalid(reason: &str) -> Self {
        Self::Invalid {
            reason: reason.to_owned(),
        }
    }

    /// The error as the contract encodes it: its tag and fields, no message.
    pub fn to_contract(&self) -> Value {
        match self {
            Self::ProjectNotFound { project_id } => {
                json!({"_tag": "AnnotationProjectNotFoundError", "projectId": project_id})
            }
            Self::Store { reason } => json!({"_tag": "AnnotationStoreError", "reason": reason}),
            Self::NotFound { project_id, id } => {
                json!({"_tag": "AnnotationNotFoundError", "projectId": project_id, "id": id})
            }
            Self::Conflict {
                id,
                status,
                expected,
            } => {
                json!({"_tag": "AnnotationConflictError", "id": id, "status": status, "expected": expected})
            }
            Self::Removed { id } => json!({"_tag": "AnnotationRemovedError", "id": id}),
            Self::Invalid { reason } => json!({"_tag": "AnnotationInvalidError", "reason": reason}),
        }
    }
}

/// `AnnotationId`: `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$`. Ids name screenshot files, so every id
/// is checked before any path is built from it.
pub fn is_annotation_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.len() <= 200
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn require_id(id: &str) -> Result<(), AnnotationError> {
    if is_annotation_id(id) {
        Ok(())
    } else {
        Err(AnnotationError::invalid("Invalid annotation id."))
    }
}

/// Whether a project exists here (`ProjectService.getById`).
pub trait ProjectLookup: Send + Sync + std::fmt::Debug {
    fn exists(&self, project_id: String) -> BoxFuture<'_, Result<bool, String>>;
}

/// [`ProjectLookup`] on the engine's shell: a project that is not deleted.
#[derive(Clone)]
pub struct EngineProjects(pub Arc<dyn conn_engine::Engine>);

impl std::fmt::Debug for EngineProjects {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EngineProjects")
    }
}

impl ProjectLookup for EngineProjects {
    fn exists(&self, project_id: String) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async move {
            let shell = self.0.shell_snapshot().await.map_err(|e| match e {
                conn_engine::EngineError::Internal(message) => message,
                conn_engine::EngineError::Rejected(_) => "The shell snapshot was refused.".into(),
            })?;
            Ok(shell["projects"].as_array().is_some_and(|projects| {
                projects
                    .iter()
                    .any(|p| p["id"] == project_id.as_str() && p["deletedAt"].is_null())
            }))
        })
    }
}

/// A decoded `data:image/...;base64,` screenshot.
struct Screenshot {
    extension: &'static str,
    bytes: Vec<u8>,
}

/// Why a screenshot was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
enum ScreenshotError {
    #[error("The screenshot must be a base64 PNG, JPEG or WebP data URL.")]
    Invalid,
    #[error("The screenshot is larger than 8 MB.")]
    TooLarge,
}

fn decode_screenshot(data_url: &str) -> Result<Screenshot, ScreenshotError> {
    let invalid = ScreenshotError::Invalid;
    let rest = data_url.strip_prefix("data:image/").ok_or(invalid)?;
    let (kind, data) = rest.split_once(";base64,").ok_or(invalid)?;
    let extension = match kind {
        "png" => "png",
        "webp" => "webp",
        "jpg" | "jpeg" => "jpg",
        _ => return Err(invalid),
    };
    let compact: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err(invalid);
    }
    if compact.len() / 4 * 3 > MAX_SCREENSHOT_BYTES + 3 {
        return Err(ScreenshotError::TooLarge);
    }
    let bytes = conn_support::base64::decode(&compact).ok_or(invalid)?;
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        return Err(ScreenshotError::TooLarge);
    }
    Ok(Screenshot { extension, bytes })
}

/// The project's folder name under the annotations root: `directoryFor`, with a name made
/// only of dots escaped.
fn folder_name(project_id: &str) -> String {
    let name: String = project_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if name.bytes().all(|b| b == b'.') {
        name.replace('.', "%2E")
    } else {
        name
    }
}

fn screenshot_file(dir: &Path, id: &str, extension: &str) -> PathBuf {
    dir.join(format!("{id}.{extension}"))
}

async fn acquire_write_lock_tx(
    tx: &mut laravel::db::AnyTransaction<'_>,
    project_id: &str,
) -> laravel::Result<()> {
    let project = project_id.to_owned();
    laravel::db::query!(
        tx,
        "INSERT INTO annotation_project_sequences (project_id, last_number, revision) \
         VALUES ({project}, 0, 0) \
         ON CONFLICT(project_id) DO UPDATE SET revision = annotation_project_sequences.revision"
    )
    .statement()
    .await?;
    Ok(())
}

fn remove_screenshots(dir: &Path, id: &str, keep: Option<&str>) {
    for extension in SCREENSHOT_EXTENSIONS {
        if Some(extension) != keep {
            let _ = std::fs::remove_file(screenshot_file(dir, id, extension));
        }
    }
}

fn read_if_exists(path: &Path) -> io::Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Core columns stored directly on the `annotations` table; everything else lives in `payload_json`.
const CORE_KEYS: [&str; 12] = [
    "id",
    "projectId",
    "number",
    "revision",
    "status",
    "comment",
    "summary",
    "question",
    "hasScreenshot",
    "createdAt",
    "claimedAt",
    "completedAt",
];

fn extract_extra_payload(mut fields: Map<String, Value>) -> String {
    for key in CORE_KEYS {
        fields.remove(key);
    }
    fields.remove("screenshot");
    Value::Object(fields).to_string()
}

fn row_to_json(row: &Annotation) -> Value {
    let mut map = serde_json::from_str::<Value>(&row.payload_json)
        .ok()
        .and_then(|v| match v {
            Value::Object(obj) => Some(obj),
            _ => None,
        })
        .unwrap_or_default();
    for key in CORE_KEYS {
        map.remove(key);
    }
    map.insert("id".into(), json!(row.annotation_id));
    map.insert("comment".into(), json!(row.comment));
    map.insert("projectId".into(), json!(row.project_id));
    map.insert("number".into(), json!(row.number));
    map.insert("revision".into(), json!(row.revision));
    map.insert("status".into(), json!(row.status));
    map.insert("hasScreenshot".into(), json!(row.has_screenshot));
    map.insert("createdAt".into(), json!(row.created_at_iso));
    if let Some(summary) = &row.summary {
        map.insert("summary".into(), json!(summary));
    }
    if row.question {
        map.insert("question".into(), json!(true));
    }
    if let Some(claimed_at) = &row.claimed_at_iso {
        map.insert("claimedAt".into(), json!(claimed_at));
    }
    if let Some(completed_at) = &row.completed_at_iso {
        map.insert("completedAt".into(), json!(completed_at));
    }
    Value::Object(map)
}

struct LegacyProjectData {
    last_number: i64,
    revision: i64,
    deleted: Vec<String>,
    records: Vec<Map<String, Value>>,
    rejected_count: usize,
}

fn load_legacy_project(dir: &Path) -> io::Result<Option<LegacyProjectData>> {
    if !dir.try_exists()? {
        return Ok(None);
    }
    let invalid = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_owned());
    let sequence: Value = match read_if_exists(&dir.join("_sequence.json"))? {
        Some(text) => serde_json::from_str(&text).map_err(|_| invalid("_sequence.json"))?,
        None => json!({"lastNumber": 0, "revision": 0}),
    };
    let deleted_order: Vec<String> = match read_if_exists(&dir.join("_deleted.json"))? {
        Some(text) => serde_json::from_str(&text).map_err(|_| invalid("_deleted.json"))?,
        None => Vec::new(),
    };
    let deleted_set: BTreeSet<String> = deleted_order.iter().cloned().collect();
    let mut last_number = sequence["lastNumber"]
        .as_u64()
        .and_then(|v| i64::try_from(v).ok())
        .unwrap_or(0);
    let mut revision = sequence["revision"]
        .as_u64()
        .and_then(|v| i64::try_from(v).ok())
        .unwrap_or(0);
    let mut records = Vec::new();
    let mut rejected_count = 0usize;
    for entry in std::fs::read_dir(dir)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if name.starts_with('_') || !is_annotation_id(id) || deleted_set.contains(id) {
            continue;
        }
        let text = std::fs::read_to_string(dir.join(&name))?;
        let parsed = parse_disk_json(&text);
        let Some(Value::Object(raw)) = parsed else {
            eprintln!("annotations: skipped an unreadable legacy annotation file {name}");
            rejected_count += 1;
            continue;
        };
        if raw.get("id").and_then(Value::as_str).unwrap_or_default() != id {
            eprintln!("annotations: skipped legacy annotation file {name} with mismatched id");
            rejected_count += 1;
            continue;
        }
        let decoded = match record::decode(raw) {
            Ok(decoded) => decoded,
            Err(error) => {
                eprintln!("annotations: skipped an invalid legacy annotation file {name}: {error}");
                rejected_count += 1;
                continue;
            }
        };
        if let Some(num) = decoded
            .get("number")
            .and_then(Value::as_u64)
            .and_then(|v| i64::try_from(v).ok())
        {
            last_number = last_number.max(num);
        }
        if let Some(rev) = decoded
            .get("revision")
            .and_then(Value::as_u64)
            .and_then(|v| i64::try_from(v).ok())
        {
            revision = revision.max(rev);
        }
        records.push(decoded);
    }
    records.sort_by_key(|r| r.get("number").and_then(Value::as_u64).unwrap_or(0));
    Ok(Some(LegacyProjectData {
        last_number,
        revision,
        deleted: deleted_order,
        records,
        rejected_count,
    }))
}

/// The annotation store. Clones share it.
#[derive(Clone, Debug)]
pub struct Annotations {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    app: AppHandle,
    root: PathBuf,
    clock: Arc<dyn Clock>,
    projects: Arc<dyn ProjectLookup>,
    /// Per-project mutex serializing writes and one-shot legacy imports.
    locks: StdMutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Projects whose one-shot legacy import check already ran in this process.
    imported: StdMutex<HashSet<String>>,
    /// Broadcast channel for live annotation change notifications.
    changes: broadcast::Sender<AnnotationChanged>,
}

impl Annotations {
    pub fn new(
        app: AppHandle,
        state_dir: &Path,
        clock: Arc<dyn Clock>,
        projects: Arc<dyn ProjectLookup>,
    ) -> Self {
        let (changes, _) = broadcast::channel(64);
        Self {
            inner: Arc::new(Inner {
                app,
                root: state_dir.join("annotations"),
                clock,
                projects,
                locks: StdMutex::new(HashMap::new()),
                imported: StdMutex::new(HashSet::new()),
                changes,
            }),
        }
    }

    /// Subscribe to raw [`AnnotationChanged`] events.
    pub fn subscribe_events(&self) -> broadcast::Receiver<AnnotationChanged> {
        self.inner.changes.subscribe()
    }

    fn directory(&self, project_id: &str) -> Result<(String, PathBuf), AnnotationError> {
        let name = folder_name(project_id);
        let dir = self.inner.root.join(&name);
        let one_child = matches!(
            Path::new(&name).components().collect::<Vec<_>>().as_slice(),
            [std::path::Component::Normal(part)] if *part == name.as_str()
        );
        if one_child && dir.parent() == Some(self.inner.root.as_path()) {
            Ok((name, dir))
        } else {
            Err(AnnotationError::invalid(
                "This project id cannot name a folder.",
            ))
        }
    }

    fn now_iso(&self) -> String {
        conn_support::time::iso_from_millis(self.inner.clock.now_ms())
    }

    async fn require_project(&self, project_id: &str) -> Result<(), AnnotationError> {
        match self.inner.projects.exists(project_id.to_owned()).await {
            Ok(true) => Ok(()),
            Ok(false) => Err(AnnotationError::ProjectNotFound {
                project_id: project_id.to_owned(),
            }),
            Err(error) => {
                eprintln!("annotations: Could not read the project. {error}");
                Err(AnnotationError::store("Could not read the project."))
            }
        }
    }

    fn project_lock(&self, project_id: &str) -> Arc<Mutex<()>> {
        let mut locks = match self.inner.locks.lock() {
            Ok(locks) => locks,
            Err(poisoned) => poisoned.into_inner(),
        };
        locks
            .entry(project_id.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn is_imported_cached(&self, project_id: &str) -> bool {
        let imported = match self.inner.imported.lock() {
            Ok(imported) => imported,
            Err(poisoned) => poisoned.into_inner(),
        };
        imported.contains(project_id)
    }

    fn mark_imported_cached(&self, project_id: &str) {
        let mut imported = match self.inner.imported.lock() {
            Ok(imported) => imported,
            Err(poisoned) => poisoned.into_inner(),
        };
        imported.insert(project_id.to_owned());
    }

    /// Runs one-shot legacy import for `project_id` while the caller holds `project_lock`.
    async fn ensure_imported_locked(
        &self,
        project_id: &str,
        dir: &Path,
    ) -> Result<(), AnnotationError> {
        if self.is_imported_cached(project_id) {
            return Ok(());
        }
        let source = format!("annotations:{project_id}");
        let already_recorded = self
            .inner
            .app
            .scope(async || {
                let rows = laravel::db::query!(
                    "SELECT source FROM legacy_imports WHERE source = {source}"
                )
                .select()
                .await?;
                Ok::<bool, laravel::Error>(!rows.is_empty())
            })
            .await
            .map_err(|_| AnnotationError::store("Could not read the annotations."))?;

        if already_recorded {
            self.mark_imported_cached(project_id);
            return Ok(());
        }

        let dir_owned = dir.to_path_buf();
        let legacy = tokio::task::spawn_blocking(move || load_legacy_project(&dir_owned))
            .await
            .map_err(|_| AnnotationError::store("Could not read the annotations."))?
            .map_err(AnnotationError::store_io("Could not read the annotations."))?;

        let now_ms = self.inner.clock.now_ms();
        let project = project_id.to_owned();
        let source = format!("annotations:{project_id}");
        let complete = legacy.as_ref().is_none_or(|data| data.rejected_count == 0);

        self.inner
            .app
            .scope(async || -> Result<(), AnnotationError> {
                if let Some(data) = legacy {
                    for id in data.deleted {
                        laravel::db::query!(
                            "INSERT OR IGNORE INTO annotation_tombstones (project_id, annotation_id) VALUES ({project}, {id})"
                        )
                        .insert()
                        .await
                        .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                    }
                    for rec in data.records {
                        let annotation_id = rec
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let exists = Annotation::query()
                            .filter(
                                Annotation::project_id.eq(project.clone())
                                    & Annotation::annotation_id.eq(annotation_id.clone()),
                            )
                            .first()
                            .await
                            .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                        if exists.is_some() {
                            continue;
                        }
                        let number = rec
                            .get("number")
                            .and_then(Value::as_u64)
                            .and_then(|v| i64::try_from(v).ok())
                            .unwrap_or(0);
                        let revision = rec
                            .get("revision")
                            .and_then(Value::as_u64)
                            .and_then(|v| i64::try_from(v).ok())
                            .unwrap_or(0);
                        let status = rec
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("todo")
                            .to_owned();
                        let comment = rec
                            .get("comment")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let summary = rec
                            .get("summary")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let question = rec
                            .get("question")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let has_screenshot = rec
                            .get("hasScreenshot")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let created_at_iso = rec
                            .get("createdAt")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let claimed_at_iso = rec
                            .get("claimedAt")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let completed_at_iso = rec
                            .get("completedAt")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let payload_json = extract_extra_payload(rec);
                        create!(Annotation {
                            project_id: project.clone(),
                            annotation_id,
                            number,
                            revision,
                            status,
                            comment,
                            summary,
                            question,
                            has_screenshot,
                            created_at_iso,
                            claimed_at_iso,
                            completed_at_iso,
                            payload_json,
                        })
                        .await
                        .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                    }
                    let last_number = data.last_number;
                    let revision = data.revision;
                    laravel::db::query!(
                        "INSERT INTO annotation_project_sequences (project_id, last_number, revision) \
                         VALUES ({project}, {last_number}, {revision}) \
                         ON CONFLICT(project_id) DO UPDATE SET \
                           last_number = MAX(last_number, excluded.last_number), \
                           revision = MAX(revision, excluded.revision)"
                    )
                    .insert()
                    .await
                    .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                }
                if complete {
                    laravel::db::query!(
                        "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({source}, {now_ms})"
                    )
                    .insert()
                    .await
                    .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                }
                Ok(())
            })
            .await?;

        if complete {
            self.mark_imported_cached(project_id);
        }
        Ok(())
    }

    fn notify(&self, project_id: &str, revision: i64) {
        let _ = self.inner.changes.send(AnnotationChanged {
            project_id: project_id.to_owned(),
            revision: u64::try_from(revision).unwrap_or(0),
        });
    }

    /// `list`: sorted by number.
    pub async fn list(&self, project_id: &str) -> Result<Value, AnnotationError> {
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;
        let project = project_id.to_owned();
        let rows = self
            .inner
            .app
            .scope(async || {
                Annotation::query()
                    .filter(Annotation::project_id.eq(project))
                    .order_by(Annotation::number.asc())
                    .get()
                    .await
            })
            .await
            .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
        let annotations: Vec<Value> = rows.iter().map(row_to_json).collect();
        Ok(json!({ "annotations": annotations }))
    }

    /// `subscribe`: the list now, then after each change in the project. A slow reader sees
    /// only the newest list.
    pub async fn subscribe(
        &self,
        project_id: &str,
    ) -> Result<mpsc::Receiver<Result<Value, AnnotationError>>, AnnotationError> {
        self.require_project(project_id).await?;
        let _ = self.directory(project_id)?;
        let mut events = self.inner.changes.subscribe();
        let first = self.list(project_id).await?;
        let (tx, rx) = mpsc::channel(1);
        let store = self.clone();
        let project = project_id.to_owned();
        tokio::spawn(async move {
            if tx.send(Ok(first)).await.is_err() {
                return;
            }
            loop {
                let should_refresh = tokio::select! {
                    () = tx.closed() => return,
                    event = events.recv() => match event {
                        Ok(changed) => changed.project_id == project,
                        Err(broadcast::error::RecvError::Lagged(_)) => true,
                        Err(broadcast::error::RecvError::Closed) => return,
                    }
                };
                if !should_refresh {
                    continue;
                }
                let list = store.list(&project).await;
                let failed = list.is_err();
                if tx.send(list).await.is_err() || failed {
                    return;
                }
            }
        });
        Ok(rx)
    }

    /// `create`: a new id gets the next monotonic number; an existing id takes the new capture
    /// and keeps its number, status and times. A removed id is refused.
    pub async fn create(
        &self,
        project_id: &str,
        capture: AnnotationCapture,
    ) -> Result<Value, AnnotationError> {
        let comment = capture.comment.trim().to_owned();
        if comment.is_empty() {
            return Err(AnnotationError::invalid("An annotation needs a comment."));
        }
        let mut capture = capture;
        let image = match capture.screenshot.take() {
            None => None,
            Some(url) => Some(
                tokio::task::spawn_blocking(move || decode_screenshot(&url))
                    .await
                    .unwrap_or(Err(ScreenshotError::Invalid))
                    .map_err(|error| AnnotationError::invalid(&error.to_string()))?,
            ),
        };
        let fields = match to_json(&capture) {
            Value::Object(fields) => fields,
            _ => Map::new(),
        };
        let id = fields
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        require_id(&id)?;
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;

        let now_iso = self.now_iso();
        let payload_json = extract_extra_payload(fields);
        let project = project_id.to_owned();

        // Check tombstones, existing record, and capacity before writing screenshot to disk.
        let existing = self
            .inner
            .app
            .scope(async || -> Result<Option<Annotation>, AnnotationError> {
                let removed = laravel::db::query!(
                    "SELECT annotation_id FROM annotation_tombstones \
                     WHERE project_id = {project} AND annotation_id = {id}"
                )
                .select()
                .await
                .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                if !removed.is_empty() {
                    return Err(AnnotationError::Removed { id: id.clone() });
                }
                let existing = Annotation::query()
                    .filter(
                        Annotation::project_id.eq(project.clone())
                            & Annotation::annotation_id.eq(id.clone()),
                    )
                    .first()
                    .await
                    .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                if existing.is_none() {
                    let rows = laravel::db::query!(
                        "SELECT COUNT(*) AS count FROM annotations WHERE project_id = {project}"
                    )
                    .select()
                    .await
                    .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                    let count = rows
                        .first()
                        .and_then(|row| row.try_get::<i64>("count").ok())
                        .unwrap_or(0);
                    if usize::try_from(count).unwrap_or(usize::MAX) >= MAX_PER_PROJECT {
                        return Err(AnnotationError::invalid(
                            "This project has 1000 annotations. Remove some first.",
                        ));
                    }
                }
                Ok(existing)
            })
            .await?;

        let staged_image: Option<(PathBuf, &'static str)> = if let Some(image) = image {
            let dir_owned = dir.clone();
            let id_owned = id.clone();
            let nonce = conn_support::uuid_v4();
            let extension = image.extension;
            let staged_path = tokio::task::spawn_blocking(move || {
                std::fs::create_dir_all(&dir_owned)?;
                let staged = dir_owned.join(format!("{id_owned}.staged-{nonce}.{extension}"));
                conn_support::fs::write_atomic(&staged, &image.bytes, 0o644)?;
                Ok::<PathBuf, io::Error>(staged)
            })
            .await
            .map_err(|_| AnnotationError::store("Could not save the screenshot."))?
            .map_err(AnnotationError::store_io("Could not save the screenshot."))?;
            Some((staged_path, extension))
        } else {
            None
        };
        let has_new_image = staged_image.is_some();

        let tx_result = self
            .inner
            .app
            .scope(async || -> Result<(Annotation, i64), AnnotationError> {
                let next_revision = laravel::db::transaction(async |tx| {
                    acquire_write_lock_tx(tx, &project).await?;
                    let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                    let next_revision = revision + 1;
                    let has_screenshot =
                        has_new_image || existing.as_ref().is_some_and(|row| row.has_screenshot);
                    let updated_at = Timestamp::now();
                    if let Some(existing) = existing {
                        let row_id = existing.id;
                        laravel::db::query!(
                            tx,
                            "UPDATE annotations \
                             SET comment = {comment}, \
                                 has_screenshot = {has_screenshot}, \
                                 payload_json = {payload_json}, \
                                 revision = {next_revision}, \
                                 updated_at = {updated_at} \
                             WHERE id = {row_id}"
                        )
                        .update()
                        .await?;
                        save_sequence_tx(
                            tx,
                            &project,
                            last_number.max(existing.number),
                            next_revision,
                        )
                        .await?;
                    } else {
                        let number = last_number + 1;
                        let created_at = updated_at;
                        let status = "todo".to_owned();
                        let summary: Option<String> = None;
                        let question = false;
                        let claimed_at_iso: Option<String> = None;
                        let completed_at_iso: Option<String> = None;
                        laravel::db::query!(
                            tx,
                            "INSERT INTO annotations ( \
                                project_id, annotation_id, number, revision, status, comment, \
                                summary, question, has_screenshot, created_at_iso, \
                                claimed_at_iso, completed_at_iso, payload_json, \
                                created_at, updated_at \
                             ) VALUES ( \
                                {project}, {id}, {number}, {next_revision}, {status}, {comment}, \
                                {summary}, {question}, {has_screenshot}, {now_iso}, \
                                {claimed_at_iso}, {completed_at_iso}, {payload_json}, \
                                {created_at}, {updated_at} \
                             )"
                        )
                        .insert()
                        .await?;
                        save_sequence_tx(tx, &project, number, next_revision).await?;
                    }
                    Ok(next_revision)
                })
                .await
                .map_err(|_| AnnotationError::store("Could not save the annotation."))?;
                let saved = Annotation::query()
                    .filter(
                        Annotation::project_id.eq(project.clone())
                            & Annotation::annotation_id.eq(id.clone()),
                    )
                    .first()
                    .await
                    .map_err(|_| AnnotationError::store("Could not save the annotation."))?
                    .ok_or_else(|| AnnotationError::store("Could not save the annotation."))?;
                Ok((saved, next_revision))
            })
            .await;

        let (saved, next_revision) = match tx_result {
            Ok(result) => result,
            Err(error) => {
                if let Some((staged_path, _)) = staged_image {
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = std::fs::remove_file(staged_path);
                    })
                    .await;
                }
                return Err(error);
            }
        };

        if let Some((staged_path, extension)) = staged_image {
            let dir_owned = dir.clone();
            let id_owned = id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let target = screenshot_file(&dir_owned, &id_owned, extension);
                if std::fs::rename(&staged_path, &target).is_ok() {
                    remove_screenshots(&dir_owned, &id_owned, Some(extension));
                } else {
                    let _ = std::fs::remove_file(&staged_path);
                }
            })
            .await;
        }

        self.notify(project_id, next_revision);
        Ok(row_to_json(&saved))
    }

    /// `remove`: `ids`, else every record; `scope` `done` keeps only done ones, `idle`
    /// everything not in progress. Removed ids are recorded in `annotation_tombstones` and
    /// numbers are never reused.
    pub async fn remove(
        &self,
        project_id: &str,
        ids: Option<Vec<String>>,
        scope: Option<AnnotationRemoveInputScope>,
    ) -> Result<Vec<String>, AnnotationError> {
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;

        let project = project_id.to_owned();
        let (removed, next_revision) = self
            .inner
            .app
            .scope(
                async || -> Result<(Vec<String>, Option<i64>), AnnotationError> {
                    let rows = Annotation::query()
                        .filter(Annotation::project_id.eq(project.clone()))
                        .order_by(Annotation::number.asc())
                        .get()
                        .await
                        .map_err(|_| AnnotationError::store("Could not remove the annotations."))?;
                    let candidates: Vec<&Annotation> = match &ids {
                        None => rows.iter().collect(),
                        Some(ids) => ids
                            .iter()
                            .filter(|id| is_annotation_id(id))
                            .filter_map(|id| rows.iter().find(|r| r.annotation_id == *id))
                            .collect(),
                    };
                    let removed: Vec<String> = candidates
                        .into_iter()
                        .filter(|r| match scope {
                            Some(AnnotationRemoveInputScope::Done) => r.status == "done",
                            Some(AnnotationRemoveInputScope::Idle) => r.status != "in_progress",
                            None => true,
                        })
                        .map(|r| r.annotation_id.clone())
                        .collect();
                    if removed.is_empty() {
                        return Ok((Vec::new(), None));
                    }

                    let next_revision = laravel::db::transaction(async |tx| {
                        for id in &removed {
                            laravel::db::query!(
                                tx,
                                "INSERT OR IGNORE INTO annotation_tombstones (project_id, annotation_id) \
                                 VALUES ({project}, {id})"
                            )
                            .insert()
                            .await?;
                            laravel::db::query!(
                                tx,
                                "DELETE FROM annotations \
                                 WHERE project_id = {project} AND annotation_id = {id}"
                            )
                            .delete()
                            .await?;
                        }

                        // Prune oldest tombstones beyond MAX_TOMBSTONES.
                        let keep = i64::try_from(MAX_TOMBSTONES).unwrap_or(10_000);
                        laravel::db::query!(
                            tx,
                            "DELETE FROM annotation_tombstones \
                             WHERE project_id = {project} AND id NOT IN ( \
                                 SELECT id FROM annotation_tombstones \
                                 WHERE project_id = {project} \
                                 ORDER BY id DESC LIMIT {keep} \
                             )"
                        )
                        .delete()
                        .await?;

                        let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                        let next_revision = revision + 1;
                        save_sequence_tx(tx, &project, last_number, next_revision).await?;
                        Ok(next_revision)
                    })
                    .await
                    .map_err(|_| AnnotationError::store("Could not remove the annotations."))?;

                    Ok((removed, Some(next_revision)))
                },
            )
            .await?;

        if let Some(next_revision) = next_revision {
            let removed_for_fs = removed.clone();
            let dir_owned = dir;
            let _ = tokio::task::spawn_blocking(move || {
                for id in &removed_for_fs {
                    remove_screenshots(&dir_owned, id, None);
                }
            })
            .await;
            self.notify(project_id, next_revision);
        }
        Ok(removed)
    }

    /// `claim`: atomic `todo` → `in_progress` via conditional SQLite `UPDATE` inside
    /// `app.scope(...)`. By id only from `todo` (claiming a question clears `question` and its
    /// question `summary`); without an id, claims the oldest `todo` that is not a question.
    pub async fn claim(
        &self,
        project_id: &str,
        id: Option<String>,
    ) -> Result<Option<Value>, AnnotationError> {
        if let Some(id) = &id {
            require_id(id)?;
        }
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;

        let now_iso = self.now_iso();
        let project = project_id.to_owned();
        let claimed = self
            .inner
            .app
            .scope(
                async || -> Result<Option<(Annotation, i64)>, AnnotationError> {
                    let updated_at = Timestamp::now();
                    match id {
                        Some(target_id) => {
                            let existing = Annotation::query()
                                .filter(
                                    Annotation::project_id.eq(project.clone())
                                        & Annotation::annotation_id.eq(target_id.clone()),
                                )
                                .first()
                                .await
                                .map_err(|_| {
                                    AnnotationError::store("Could not read the annotations.")
                                })?
                                .ok_or_else(|| AnnotationError::NotFound {
                                    project_id: project.clone(),
                                    id: target_id.clone(),
                                })?;
                            if existing.status != "todo" {
                                return Err(AnnotationError::Conflict {
                                    id: existing.annotation_id,
                                    status: existing.status,
                                    expected: "todo".to_owned(),
                                });
                            }
                            let row_id = existing.id;
                            let next_revision = laravel::db::transaction(async |tx| {
                                let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                                let next_revision = revision + 1;
                                let affected = laravel::db::query!(
                                    tx,
                                    "UPDATE annotations \
                                     SET status = 'in_progress', \
                                         claimed_at_iso = {now_iso}, \
                                         completed_at_iso = NULL, \
                                         summary = CASE WHEN question = 1 THEN NULL ELSE summary END, \
                                         question = 0, \
                                         revision = {next_revision}, \
                                         updated_at = {updated_at} \
                                     WHERE id = {row_id} \
                                       AND status = 'todo'"
                                )
                                .update()
                                .await?;
                                if affected == 0 {
                                    return Ok(None);
                                }
                                save_sequence_tx(tx, &project, last_number, next_revision).await?;
                                Ok(Some(next_revision))
                            })
                            .await
                            .map_err(|_| {
                                AnnotationError::store("Could not save the annotation.")
                            })?;
                            let Some(next_revision) = next_revision else {
                                return Err(AnnotationError::Conflict {
                                    id: existing.annotation_id,
                                    status: existing.status,
                                    expected: "todo".to_owned(),
                                });
                            };
                            let updated = Annotation::find(row_id)
                                .await
                                .map_err(|_| {
                                    AnnotationError::store("Could not save the annotation.")
                                })?
                                .ok_or_else(|| {
                                    AnnotationError::store("Could not save the annotation.")
                                })?;
                            Ok(Some((updated, next_revision)))
                        }
                        None => {
                            let candidate = Annotation::query()
                                .filter(
                                    Annotation::project_id.eq(project.clone())
                                        & Annotation::status.eq("todo")
                                        & Annotation::question.eq(false),
                                )
                                .order_by(Annotation::number.asc())
                                .first()
                                .await
                                .map_err(|_| {
                                    AnnotationError::store("Could not read the annotations.")
                                })?;
                            let Some(candidate) = candidate else {
                                return Ok(None);
                            };
                            let row_id = candidate.id;
                            let next_revision = laravel::db::transaction(async |tx| {
                                let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                                let next_revision = revision + 1;
                                let affected = laravel::db::query!(
                                    tx,
                                    "UPDATE annotations \
                                     SET status = 'in_progress', \
                                         claimed_at_iso = {now_iso}, \
                                         completed_at_iso = NULL, \
                                         question = 0, \
                                         revision = {next_revision}, \
                                         updated_at = {updated_at} \
                                     WHERE id = {row_id} \
                                       AND status = 'todo' \
                                       AND question = 0"
                                )
                                .update()
                                .await?;
                                if affected == 0 {
                                    return Ok(None);
                                }
                                save_sequence_tx(tx, &project, last_number, next_revision).await?;
                                Ok(Some(next_revision))
                            })
                            .await
                            .map_err(|_| {
                                AnnotationError::store("Could not save the annotation.")
                            })?;
                            let Some(next_revision) = next_revision else {
                                return Ok(None);
                            };
                            let updated = Annotation::find(row_id)
                                .await
                                .map_err(|_| {
                                    AnnotationError::store("Could not save the annotation.")
                                })?
                                .ok_or_else(|| {
                                    AnnotationError::store("Could not save the annotation.")
                                })?;
                            Ok(Some((updated, next_revision)))
                        }
                    }
                },
            )
            .await?;

        match claimed {
            Some((row, next_revision)) => {
                self.notify(project_id, next_revision);
                Ok(Some(row_to_json(&row)))
            }
            None => Ok(None),
        }
    }

    /// `complete`: from `in_progress`; a `done` annotation is returned unchanged.
    pub async fn complete(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
    ) -> Result<Value, AnnotationError> {
        require_id(&id)?;
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;

        let now_iso = self.now_iso();
        let trimmed_summary = summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let project = project_id.to_owned();

        let (row, changed_revision) = self
            .inner
            .app
            .scope(
                async || -> Result<(Annotation, Option<i64>), AnnotationError> {
                    let current = Annotation::query()
                        .filter(
                            Annotation::project_id.eq(project.clone())
                                & Annotation::annotation_id.eq(id.clone()),
                        )
                        .first()
                        .await
                        .map_err(|_| AnnotationError::store("Could not read the annotations."))?
                        .ok_or_else(|| AnnotationError::NotFound {
                            project_id: project.clone(),
                            id: id.clone(),
                        })?;
                    if current.status == "done" {
                        return Ok((current, None));
                    }
                    if current.status != "in_progress" {
                        return Err(AnnotationError::Conflict {
                            id: current.annotation_id,
                            status: current.status,
                            expected: "in_progress".to_owned(),
                        });
                    }
                    let updated_at = Timestamp::now();
                    let next_summary = trimmed_summary.or(current.summary);
                    let row_id = current.id;
                    let next_revision = laravel::db::transaction(async |tx| {
                        let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                        let next_revision = revision + 1;
                        laravel::db::query!(
                            tx,
                            "UPDATE annotations \
                             SET status = 'done', \
                                 completed_at_iso = {now_iso}, \
                                 summary = {next_summary}, \
                                 revision = {next_revision}, \
                                 updated_at = {updated_at} \
                             WHERE id = {row_id} AND status = 'in_progress'"
                        )
                        .update()
                        .await?;
                        save_sequence_tx(tx, &project, last_number, next_revision).await?;
                        Ok(next_revision)
                    })
                    .await
                    .map_err(|_| AnnotationError::store("Could not save the annotation."))?;
                    let updated = Annotation::find(row_id)
                        .await
                        .map_err(|_| AnnotationError::store("Could not save the annotation."))?
                        .ok_or_else(|| AnnotationError::store("Could not save the annotation."))?;
                    Ok((updated, Some(next_revision)))
                },
            )
            .await?;

        if let Some(next_revision) = changed_revision {
            self.notify(project_id, next_revision);
        }
        Ok(row_to_json(&row))
    }

    /// `release`: back to `todo` from `in_progress`; a `todo` annotation is returned unchanged.
    /// A question needs its text as summary.
    pub async fn release(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
        question: bool,
    ) -> Result<Value, AnnotationError> {
        require_id(&id)?;
        let text_summary = summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if question && text_summary.is_none() {
            return Err(AnnotationError::invalid(
                "A question needs the question as summary.",
            ));
        }
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;

        let project = project_id.to_owned();
        let (row, changed_revision) = self
            .inner
            .app
            .scope(
                async || -> Result<(Annotation, Option<i64>), AnnotationError> {
                    let current = Annotation::query()
                        .filter(
                            Annotation::project_id.eq(project.clone())
                                & Annotation::annotation_id.eq(id.clone()),
                        )
                        .first()
                        .await
                        .map_err(|_| AnnotationError::store("Could not read the annotations."))?
                        .ok_or_else(|| AnnotationError::NotFound {
                            project_id: project.clone(),
                            id: id.clone(),
                        })?;
                    if current.status == "todo" {
                        return Ok((current, None));
                    }
                    if current.status != "in_progress" {
                        return Err(AnnotationError::Conflict {
                            id: current.annotation_id,
                            status: current.status,
                            expected: "in_progress".to_owned(),
                        });
                    }
                    let updated_at = Timestamp::now();
                    let next_summary = text_summary.or(current.summary);
                    let row_id = current.id;
                    let next_revision = laravel::db::transaction(async |tx| {
                        let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                        let next_revision = revision + 1;
                        laravel::db::query!(
                            tx,
                            "UPDATE annotations \
                             SET status = 'todo', \
                                 claimed_at_iso = NULL, \
                                 completed_at_iso = NULL, \
                                 question = {question}, \
                                 summary = {next_summary}, \
                                 revision = {next_revision}, \
                                 updated_at = {updated_at} \
                             WHERE id = {row_id} AND status = 'in_progress'"
                        )
                        .update()
                        .await?;
                        save_sequence_tx(tx, &project, last_number, next_revision).await?;
                        Ok(next_revision)
                    })
                    .await
                    .map_err(|_| AnnotationError::store("Could not save the annotation."))?;
                    let updated = Annotation::find(row_id)
                        .await
                        .map_err(|_| AnnotationError::store("Could not save the annotation."))?
                        .ok_or_else(|| AnnotationError::store("Could not save the annotation."))?;
                    Ok((updated, Some(next_revision)))
                },
            )
            .await?;

        if let Some(next_revision) = changed_revision {
            self.notify(project_id, next_revision);
        }
        Ok(row_to_json(&row))
    }

    /// `screenshotPath`: the screenshot file of an annotation that has one.
    pub async fn screenshot_path(
        &self,
        project_id: &str,
        id: String,
    ) -> Result<Option<PathBuf>, AnnotationError> {
        require_id(&id)?;
        self.require_project(project_id).await?;
        let (_, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir).await?;

        let project = project_id.to_owned();
        let annotation_id = id.clone();
        let has_screenshot = self
            .inner
            .app
            .scope(async || {
                Annotation::query()
                    .filter(
                        Annotation::project_id.eq(project)
                            & Annotation::annotation_id.eq(annotation_id),
                    )
                    .first()
                    .await
            })
            .await
            .map_err(|_| AnnotationError::store("Could not read the annotations."))?
            .is_some_and(|row| row.has_screenshot);

        if !has_screenshot {
            return Ok(None);
        }
        tokio::task::spawn_blocking(move || {
            SCREENSHOT_EXTENSIONS
                .iter()
                .map(|extension| screenshot_file(&dir, &id, extension))
                .find(|file| file.exists())
        })
        .await
        .map_err(|_| AnnotationError::store("Could not read the annotations."))
    }
}

impl AnnotationsPort for Annotations {
    fn list(&self, project_id: &str) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            Annotations::list(self, &project_id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn claim(
        &self,
        project_id: &str,
        id: Option<String>,
    ) -> BoxFuture<'_, Result<Option<Value>, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            Annotations::claim(self, &project_id, id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn screenshot_path(
        &self,
        project_id: &str,
        id: String,
    ) -> BoxFuture<'_, Result<Option<PathBuf>, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            Annotations::screenshot_path(self, &project_id, id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn complete(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            Annotations::complete(self, &project_id, id, summary)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn release(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
        question: bool,
    ) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            Annotations::release(self, &project_id, id, summary, question)
                .await
                .map_err(|e| e.to_string())
        })
    }
}

async fn load_sequence_tx(
    tx: &mut laravel::db::AnyTransaction<'_>,
    project_id: &str,
) -> Result<(i64, i64), laravel::Error> {
    let rows = laravel::db::query!(
        tx,
        "SELECT last_number, revision FROM annotation_project_sequences WHERE project_id = {project_id}"
    )
    .select()
    .await?;
    let Some(row) = rows.first() else {
        return Ok((0, 0));
    };
    let last_number = row.try_get::<i64>("last_number").unwrap_or(0);
    let revision = row.try_get::<i64>("revision").unwrap_or(0);
    Ok((last_number, revision))
}

async fn save_sequence_tx(
    tx: &mut laravel::db::AnyTransaction<'_>,
    project_id: &str,
    last_number: i64,
    revision: i64,
) -> Result<(), laravel::Error> {
    laravel::db::query!(
        tx,
        "INSERT INTO annotation_project_sequences (project_id, last_number, revision) \
         VALUES ({project_id}, {last_number}, {revision}) \
         ON CONFLICT(project_id) DO UPDATE SET \
           last_number = excluded.last_number, \
           revision = excluded.revision"
    )
    .insert()
    .await?;
    Ok(())
}

fn parse_disk_json(text: &str) -> Option<Value> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    serde_json::from_str(text)
        .ok()
        .or_else(|| serde_json::from_str(&replace_lone_surrogates(text)).ok())
}

fn replace_lone_surrogates(text: &str) -> String {
    fn escape_at(bytes: &[u8], i: usize) -> Option<u16> {
        let hex = bytes.get(i..i + 6)?;
        if hex[0] != b'\\' || hex[1] != b'u' {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(&hex[2..]).ok()?, 16).ok()
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut start, mut in_string) = (0, 0, false);
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                in_string = !in_string;
                i += 1;
            }
            b'\\' if in_string => {
                let Some(unit) = escape_at(bytes, i) else {
                    i += 2;
                    continue;
                };
                let high = (0xd800..0xdc00).contains(&unit);
                let low = (0xdc00..0xe000).contains(&unit);
                let paired = high
                    && escape_at(bytes, i + 6).is_some_and(|next| (0xdc00..0xe000).contains(&next));
                if paired {
                    i += 12;
                } else if high || low {
                    out.push_str(&text[start..i]);
                    out.push_str("\\ufffd");
                    i += 6;
                    start = i;
                } else {
                    i += 6;
                }
            }
            _ => i += 1,
        }
    }
    out.push_str(&text[start..]);
    out
}

#[cfg(test)]
mod tests;
