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
use laravel::time::Timestamp;
use serde_json::{Map, Value, json};
use tokio::sync::{Mutex, broadcast, mpsc};

use crate::{
    events::AnnotationChanged, laravel_app::AppHandle, models::Annotation, services::clock::Clock,
};

mod record;

/// The most annotations one project keeps.
pub const MAX_PER_PROJECT: usize = 1_000;
const SCREENSHOT_EXTENSIONS: [&str; 3] = ["jpg", "png", "webp"];
const LEGACY_SCREENSHOT_SWEEP_EXTENSIONS: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "svg"];
const SCREENSHOTS_SUBDIR: &str = "screenshots";
const SCREENSHOT_LOCK_FILE: &str = "annotations.screenshots.lock";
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

fn write_versioned_screenshot(
    dir: &Path,
    id: &str,
    extension: &str,
    bytes: &[u8],
) -> io::Result<(String, PathBuf)> {
    write_versioned_screenshot_with_sync(dir, id, extension, bytes, |path| {
        #[cfg(unix)]
        {
            std::fs::File::open(path)?.sync_all()?;
        }
        #[cfg(not(unix))]
        let _ = path;
        Ok(())
    })
}

fn write_versioned_screenshot_with_sync(
    dir: &Path,
    id: &str,
    extension: &str,
    bytes: &[u8],
    mut sync_dir: impl FnMut(&Path) -> io::Result<()>,
) -> io::Result<(String, PathBuf)> {
    use std::io::Write as _;

    let nonce = conn_support::uuid_v4();
    let rel = format!("{SCREENSHOTS_SUBDIR}/{nonce}/{id}.{extension}");
    let annotations_root = dir.parent();
    let state_dir = annotations_root.and_then(Path::parent);
    let screenshots_root = dir.join(SCREENSHOTS_SUBDIR);
    let version_dir = screenshots_root.join(&nonce);
    std::fs::create_dir_all(&version_dir)?;
    let target = version_dir.join(format!("{id}.{extension}"));

    let write_res = (|| -> io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o644);
        }
        let mut file = options.open(&target)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        sync_dir(&version_dir)?;
        sync_dir(&screenshots_root)?;
        // Existing ancestors may remain after a failed sync, so retries must sync them too.
        sync_dir(dir)?;
        if let Some(annotations_root) = annotations_root {
            sync_dir(annotations_root)?;
        }
        if let Some(state_dir) = state_dir {
            sync_dir(state_dir)?;
        }
        Ok(())
    })();

    if let Err(error) = write_res {
        let _ = std::fs::remove_file(&target);
        let _ = std::fs::remove_dir(&version_dir);
        return Err(error);
    }

    Ok((rel, target))
}

/// Exclusive advisory `flock` guard serializing screenshot publication and orphan sweeps across
/// processes.
struct ScreenshotFileLockGuard(
    #[expect(
        dead_code,
        reason = "holds the OS file descriptor open for the duration of the flock"
    )]
    std::fs::File,
);

fn acquire_screenshot_file_lock(lock_path: &Path) -> io::Result<ScreenshotFileLockGuard> {
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let file = options.open(lock_path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        rustix::fs::flock(&file, rustix::fs::FlockOperation::LockExclusive)
            .map_err(io::Error::from)?;
    }
    Ok(ScreenshotFileLockGuard(file))
}

fn resolve_versioned_screenshot(dir: &Path, rel: &str) -> Option<PathBuf> {
    let mut parts = Path::new(rel).components();
    let first = parts.next()?;
    let second = parts.next()?;
    let third = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    match (first, second, third) {
        (
            std::path::Component::Normal(root),
            std::path::Component::Normal(_),
            std::path::Component::Normal(_),
        ) if root == SCREENSHOTS_SUBDIR => Some(dir.join(rel)),
        _ => None,
    }
}

fn remove_versioned_screenshot(dir: &Path, rel: &str) {
    if let Some(path) = resolve_versioned_screenshot(dir, rel) {
        let _ = std::fs::remove_file(&path);
        if let Some(parent) = path.parent() {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

fn legacy_image_stem(file_name: &str) -> Option<&str> {
    let (stem, ext) = file_name.rsplit_once('.')?;
    if !is_annotation_id(stem) {
        return None;
    }
    LEGACY_SCREENSHOT_SWEEP_EXTENSIONS
        .iter()
        .any(|allowed| ext.eq_ignore_ascii_case(allowed))
        .then_some(stem)
}

fn legacy_json_stem(file_name: &str) -> Option<&str> {
    let (stem, ext) = file_name.rsplit_once('.')?;
    if file_name.starts_with('_') || !is_annotation_id(stem) {
        return None;
    }
    ext.eq_ignore_ascii_case("json").then_some(stem)
}

fn dir_has_sweep_candidates(dir: &Path) -> bool {
    if dir.join(SCREENSHOTS_SUBDIR).try_exists().unwrap_or(false) {
        return true;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        if !entry.file_type().ok().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if legacy_image_stem(&name).is_some() {
            return true;
        }
    }
    false
}

struct LegacyImportState {
    imported_items: HashSet<String>,
    imported_projects: HashSet<String>,
    live_rows: HashSet<(String, String)>,
    tombstones: HashSet<(String, String)>,
}

impl LegacyImportState {
    fn is_imported(&self, project_id: &str, annotation_id: &str) -> bool {
        self.imported_items
            .contains(&legacy_item_marker(project_id, annotation_id))
            || self
                .imported_projects
                .contains(&legacy_project_marker(project_id))
            || self
                .live_rows
                .contains(&(project_id.to_owned(), annotation_id.to_owned()))
            || self
                .tombstones
                .contains(&(project_id.to_owned(), annotation_id.to_owned()))
    }
}

async fn load_legacy_import_state_with_live_rows(
    live_rows: HashSet<(String, String)>,
) -> laravel::Result<LegacyImportState> {
    let tombstone_rows =
        laravel::db::query!("SELECT project_id, annotation_id FROM annotation_tombstones")
            .select()
            .await?;
    let mut tombstones = HashSet::with_capacity(tombstone_rows.len());
    for row in tombstone_rows {
        let project = row.try_get::<String>("project_id")?;
        let annotation_id = row.try_get::<String>("annotation_id")?;
        tombstones.insert((project, annotation_id));
    }

    let import_rows = laravel::db::query!(
        "SELECT source FROM legacy_imports \
         WHERE source LIKE 'annotation_item:%' OR source LIKE 'annotations:%'"
    )
    .select()
    .await?;
    let mut imported_items = HashSet::new();
    let mut imported_projects = HashSet::new();
    for row in import_rows {
        let source = row.try_get::<String>("source")?;
        if source.starts_with("annotation_item:") {
            imported_items.insert(source);
        } else if source.starts_with("annotations:") {
            imported_projects.insert(source);
        }
    }

    Ok(LegacyImportState {
        imported_items,
        imported_projects,
        live_rows,
        tombstones,
    })
}

fn legacy_json_is_imported(path: &Path, stem: &str, import_state: &LegacyImportState) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let Some(Value::Object(raw)) = parse_disk_json(&text) else {
        return false;
    };
    let Some(raw_id) = raw.get("id").and_then(Value::as_str) else {
        return false;
    };
    if !raw_id.eq_ignore_ascii_case(stem) {
        return false;
    }
    let Ok(decoded) = record::decode(raw) else {
        return false;
    };
    let Some(project_id) = decoded.get("projectId").and_then(Value::as_str) else {
        return false;
    };
    let Some(id) = decoded.get("id").and_then(Value::as_str) else {
        return false;
    };
    import_state.is_imported(project_id, id)
}

/// Scans `dir` for legacy `<id>.json` files (optionally restricted to lowercase stems in
/// `filter_stems_lower`) whose annotation has NOT been imported yet according to `import_state`.
/// Shared by both startup orphan sweeps and post-checkpoint screenshot retirements so neither can
/// unlink a legacy image still needed by an unimported JSON record.
fn collect_unimported_legacy_json_stems(
    dir: &Path,
    import_state: &LegacyImportState,
    filter_stems_lower: Option<&HashSet<String>>,
) -> io::Result<HashSet<String>> {
    let mut unimported_json_stems = HashSet::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(stem) = legacy_json_stem(&name) {
            let stem_lower = stem.to_ascii_lowercase();
            if filter_stems_lower.is_some_and(|filter| !filter.contains(&stem_lower)) {
                continue;
            }
            if !legacy_json_is_imported(&entry.path(), stem, import_state) {
                unimported_json_stems.insert(stem_lower);
            }
        }
    }
    Ok(unimported_json_stems)
}

struct OrphanSweepContext {
    live_files: HashSet<String>,
    live_legacy_ids_lower: HashSet<String>,
    import_state: LegacyImportState,
}

fn cleanup_orphaned_screenshots(dir: &Path, ctx: &OrphanSweepContext) {
    let screenshots_root = dir.join(SCREENSHOTS_SUBDIR);
    if let Ok(entries) = std::fs::read_dir(&screenshots_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let nonce = entry.file_name().to_string_lossy().into_owned();
            let prefix_lower = format!("{SCREENSHOTS_SUBDIR}/{nonce}/").to_ascii_lowercase();
            let referenced = ctx
                .live_files
                .iter()
                .any(|rel| rel.to_ascii_lowercase().starts_with(&prefix_lower));
            if !referenced {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut legacy_images = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().ok().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(stem) = legacy_image_stem(&name) {
            let stem_lower = stem.to_ascii_lowercase();
            if !ctx.live_legacy_ids_lower.contains(&stem_lower) {
                legacy_images.push((entry.path(), stem_lower));
            }
        }
    }
    if legacy_images.is_empty() {
        return;
    }

    let candidate_stems: HashSet<String> = legacy_images
        .iter()
        .map(|(_, stem_lower)| stem_lower.clone())
        .collect();
    let Ok(unimported_json_stems) =
        collect_unimported_legacy_json_stems(dir, &ctx.import_state, Some(&candidate_stems))
    else {
        return;
    };

    for (path, stem_lower) in legacy_images {
        if !unimported_json_stems.contains(&stem_lower) {
            let _ = std::fs::remove_file(&path);
        }
    }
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

fn legacy_project_marker(project_id: &str) -> String {
    format!("annotations:{project_id}")
}

/// Per-record legacy import marker outside the `annotations:` namespace, length-prefixed by
/// `project_id.len()` so neither `annotations:<project_id>` nor any `(project_id, annotation_id)`
/// pair containing colons can ever collide.
fn legacy_item_marker(project_id: &str, annotation_id: &str) -> String {
    format!(
        "annotation_item:{}:{project_id}:{annotation_id}",
        project_id.len()
    )
}

#[cfg(test)]
struct SweepBlockingHook(Box<dyn FnOnce() + Send>);

#[cfg(test)]
impl std::fmt::Debug for SweepBlockingHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SweepBlockingHook")
    }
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
    screenshot_lock_path: PathBuf,
    clock: Arc<dyn Clock>,
    projects: Arc<dyn ProjectLookup>,
    /// Per-project mutex serializing writes and one-shot legacy imports.
    locks: StdMutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Process-wide mutex serializing versioned screenshot publication against orphan sweeps
    /// and legacy screenshot retirements (complemented by cross-process advisory flock on
    /// `screenshot_lock_path`). Wrapped in `Arc` so owned guards can move into `spawn_blocking`
    /// workers and remain held even if an async caller is cancelled.
    screenshot_lock: Arc<Mutex<()>>,
    /// Projects whose one-shot legacy import check already ran in this process.
    imported: StdMutex<HashSet<String>>,
    /// Sanitized project directories whose startup orphan screenshot sweep already ran in this
    /// store instance (tracked independently of `legacy_imports`).
    swept_dirs: StdMutex<HashSet<PathBuf>>,
    /// Broadcast channel for live annotation change notifications.
    changes: broadcast::Sender<AnnotationChanged>,
    /// Test-only: simulate an error occurring right after `create` commits in SQLite.
    #[cfg(test)]
    fail_after_create_commit: std::sync::atomic::AtomicBool,
    /// Test-only: hook executed inside the blocking orphan-sweep worker while holding locks.
    #[cfg(test)]
    sweep_blocking_hook: StdMutex<Option<SweepBlockingHook>>,
    /// Test-only: hook executed inside the blocking screenshot-retirement worker while holding locks.
    #[cfg(test)]
    retire_blocking_hook: StdMutex<Option<SweepBlockingHook>>,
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
                screenshot_lock_path: state_dir.join(SCREENSHOT_LOCK_FILE),
                clock,
                projects,
                locks: StdMutex::new(HashMap::new()),
                screenshot_lock: Arc::new(Mutex::new(())),
                imported: StdMutex::new(HashSet::new()),
                swept_dirs: StdMutex::new(HashSet::new()),
                changes,
                #[cfg(test)]
                fail_after_create_commit: std::sync::atomic::AtomicBool::new(false),
                #[cfg(test)]
                sweep_blocking_hook: StdMutex::new(None),
                #[cfg(test)]
                retire_blocking_hook: StdMutex::new(None),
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

    fn is_dir_swept(&self, dir: &Path) -> bool {
        let swept = match self.inner.swept_dirs.lock() {
            Ok(swept) => swept,
            Err(poisoned) => poisoned.into_inner(),
        };
        swept.contains(dir)
    }

    fn mark_dir_swept(&self, dir: &Path) {
        let mut swept = match self.inner.swept_dirs.lock() {
            Ok(swept) => swept,
            Err(poisoned) => poisoned.into_inner(),
        };
        swept.insert(dir.to_path_buf());
    }

    /// Runs a one-shot per-store-instance orphan screenshot sweep for `dir`, completely
    /// independent of `legacy_imports`, serialized against concurrent screenshot publication via
    /// both `screenshot_lock` and cross-process advisory `flock`, and querying ALL live
    /// `screenshot_file` references across ALL projects so colliding sanitized directories
    /// (e.g. `proj:one` and `proj_one`) can never delete each other's live screenshots.
    ///
    /// Both the owned `screenshot_lock` guard and the `flock` guard are moved into the blocking
    /// sweep worker so cancelling the async caller cannot drop either lock while unlinks are
    /// still in progress.
    async fn ensure_screenshots_swept(&self, dir_name: &str, dir: &Path) {
        if self.is_dir_swept(dir) {
            return;
        }
        let shot_guard = Arc::clone(&self.inner.screenshot_lock).lock_owned().await;
        if self.is_dir_swept(dir) {
            return;
        }

        let dir_check = dir.to_path_buf();
        let has_candidates =
            tokio::task::spawn_blocking(move || dir_has_sweep_candidates(&dir_check))
                .await
                .unwrap_or(false);
        if !has_candidates {
            self.mark_dir_swept(dir);
            return;
        }

        let lock_path = self.inner.screenshot_lock_path.clone();
        let Ok(Ok(file_lock)) =
            tokio::task::spawn_blocking(move || acquire_screenshot_file_lock(&lock_path)).await
        else {
            return;
        };

        // Ensure WAL is durably flushed before removing any unreferenced screenshot directories or
        // legacy image files so an uncheckpointed replacement/removal commit cannot lose a live
        // screenshot prematurely.
        match self.inner.app.durable_checkpoint().await {
            Ok(true) => {}
            Ok(false) | Err(_) => return,
        }

        let target_dir = dir_name.to_owned();
        let ctx = match self
            .inner
            .app
            .scope(async || -> laravel::Result<OrphanSweepContext> {
                let annotation_rows = laravel::db::query!(
                    "SELECT project_id, annotation_id, has_screenshot, screenshot_file \
                     FROM annotations"
                )
                .select()
                .await?;
                let mut live_files = HashSet::new();
                let mut live_legacy_ids_lower = HashSet::new();
                let mut live_rows = HashSet::with_capacity(annotation_rows.len());
                for row in annotation_rows {
                    let project = row.try_get::<String>("project_id")?;
                    let annotation_id = row.try_get::<String>("annotation_id")?;
                    let has_screenshot = row.try_get::<bool>("has_screenshot")?;
                    let screenshot_file = row.try_get::<Option<String>>("screenshot_file")?;
                    if let Some(rel) = screenshot_file {
                        live_files.insert(rel);
                    } else if has_screenshot
                        && folder_name(&project).eq_ignore_ascii_case(&target_dir)
                    {
                        live_legacy_ids_lower.insert(annotation_id.to_ascii_lowercase());
                    }
                    live_rows.insert((project, annotation_id));
                }

                let import_state = load_legacy_import_state_with_live_rows(live_rows).await?;

                Ok(OrphanSweepContext {
                    live_files,
                    live_legacy_ids_lower,
                    import_state,
                })
            })
            .await
        {
            Ok(ctx) => ctx,
            Err(_) => return,
        };

        let inner = Arc::clone(&self.inner);
        let dir_for_cleanup = dir.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || {
            let _shot_guard = shot_guard;
            let _file_lock = file_lock;
            #[cfg(test)]
            if let Some(hook) = inner
                .sweep_blocking_hook
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                (hook.0)();
            }
            cleanup_orphaned_screenshots(&dir_for_cleanup, &ctx);
            match inner.swept_dirs.lock() {
                Ok(mut swept) => {
                    swept.insert(dir_for_cleanup);
                }
                Err(poisoned) => {
                    poisoned.into_inner().insert(dir_for_cleanup);
                }
            }
            drop(_file_lock);
            drop(_shot_guard);
        })
        .await;
    }

    /// Retires superseded or removed screenshots AFTER a durable WAL checkpoint, holding both
    /// `screenshot_lock` and cross-process `flock` across the SQLite cross-project legacy check
    /// and the blocking unlink worker (moving both guards into `spawn_blocking` so cancellation
    /// never releases locks while files are being removed).
    ///
    /// Legacy `<dir>/<id>.<ext>` files are unlinked ONLY when zero live annotations across ALL
    /// projects with the same sanitized directory (matched case-insensitively on both folder name
    /// and annotation id) still reference that legacy path AND no unimported `<id>.json` file in
    /// `dir` (matched case-insensitively on `<id>`) still belongs to an unimported project.
    async fn retire_screenshots_after_checkpoint(
        &self,
        dir_name: &str,
        dir: &Path,
        versioned_files: Vec<String>,
        legacy_ids: Vec<String>,
    ) {
        if versioned_files.is_empty() && legacy_ids.is_empty() {
            return;
        }
        let shot_guard = Arc::clone(&self.inner.screenshot_lock).lock_owned().await;
        let lock_path = self.inner.screenshot_lock_path.clone();
        let Ok(Ok(file_lock)) =
            tokio::task::spawn_blocking(move || acquire_screenshot_file_lock(&lock_path)).await
        else {
            return;
        };

        let (safe_legacy_ids, import_state) = if legacy_ids.is_empty() {
            (Vec::new(), None)
        } else {
            let target_dir = dir_name.to_owned();
            let check_result = self
                .inner
                .app
                .scope(
                    async || -> laravel::Result<(Vec<String>, Option<LegacyImportState>)> {
                        let annotation_rows = laravel::db::query!(
                            "SELECT project_id, annotation_id, has_screenshot, screenshot_file \
                             FROM annotations"
                        )
                        .select()
                        .await?;
                        let mut live_legacy_ids_lower = HashSet::new();
                        let mut live_rows = HashSet::with_capacity(annotation_rows.len());
                        for row in annotation_rows {
                            let project = row.try_get::<String>("project_id")?;
                            let annotation_id = row.try_get::<String>("annotation_id")?;
                            let has_screenshot = row.try_get::<bool>("has_screenshot")?;
                            let screenshot_file =
                                row.try_get::<Option<String>>("screenshot_file")?;
                            if has_screenshot
                                && screenshot_file.is_none()
                                && folder_name(&project).eq_ignore_ascii_case(&target_dir)
                            {
                                live_legacy_ids_lower.insert(annotation_id.to_ascii_lowercase());
                            }
                            live_rows.insert((project, annotation_id));
                        }
                        let candidates: Vec<String> = legacy_ids
                            .iter()
                            .filter(|id| !live_legacy_ids_lower.contains(&id.to_ascii_lowercase()))
                            .cloned()
                            .collect();
                        if candidates.is_empty() {
                            return Ok((Vec::new(), None));
                        }
                        let state = load_legacy_import_state_with_live_rows(live_rows).await?;
                        Ok((candidates, Some(state)))
                    },
                )
                .await;
            check_result.unwrap_or_default()
        };

        if versioned_files.is_empty() && safe_legacy_ids.is_empty() {
            let _ = tokio::task::spawn_blocking(move || {
                drop(file_lock);
                drop(shot_guard);
            })
            .await;
            return;
        }

        #[cfg(test)]
        let inner = Arc::clone(&self.inner);
        let dir_owned = dir.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || {
            let _shot_guard = shot_guard;
            let _file_lock = file_lock;
            #[cfg(test)]
            if let Some(hook) = inner
                .retire_blocking_hook
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                (hook.0)();
            }
            for rel in &versioned_files {
                remove_versioned_screenshot(&dir_owned, rel);
            }
            if let Some(import_state) = import_state.as_ref()
                && !safe_legacy_ids.is_empty()
            {
                let target_stems: HashSet<String> = safe_legacy_ids
                    .iter()
                    .map(|id| id.to_ascii_lowercase())
                    .collect();
                if let Ok(unimported_stems) = collect_unimported_legacy_json_stems(
                    &dir_owned,
                    import_state,
                    Some(&target_stems),
                ) {
                    for id in &safe_legacy_ids {
                        if !unimported_stems.contains(&id.to_ascii_lowercase()) {
                            remove_screenshots(&dir_owned, id, None);
                        }
                    }
                }
            }
            drop(_file_lock);
            drop(_shot_guard);
        })
        .await;
    }

    /// Runs one-shot legacy import for `project_id` and startup orphan screenshot recovery for
    /// `dir` while the caller holds `project_lock`.
    ///
    /// Lock order across the entire module is strictly:
    /// `project_lock` -> `screenshot_lock` -> `flock` -> SQLite transaction.
    async fn ensure_imported_locked(
        &self,
        project_id: &str,
        dir_name: &str,
        dir: &Path,
    ) -> Result<(), AnnotationError> {
        if self.is_imported_cached(project_id) {
            self.ensure_screenshots_swept(dir_name, dir).await;
            return Ok(());
        }
        let source = legacy_project_marker(project_id);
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
            self.ensure_screenshots_swept(dir_name, dir).await;
            return Ok(());
        }

        let dir_owned = dir.to_path_buf();
        let legacy = tokio::task::spawn_blocking(move || load_legacy_project(&dir_owned))
            .await
            .map_err(|_| AnnotationError::store("Could not read the annotations."))?
            .map_err(AnnotationError::store_io("Could not read the annotations."))?;

        let now_ms = self.inner.clock.now_ms();
        let project = project_id.to_owned();
        let source = legacy_project_marker(project_id);
        let complete = legacy.as_ref().is_none_or(|data| data.rejected_count == 0);

        // Serialize legacy annotation import against screenshot retirements and orphan sweeps
        // (preserving strict `screenshot_lock` -> `flock` -> SQLite write lock order) so a
        // concurrent retirement cannot check SQLite, miss a newly imported legacy screenshot
        // reference, and unlink the live legacy file.
        let shot_locks = if legacy.as_ref().is_some_and(|data| !data.records.is_empty()) {
            let mem_guard = Arc::clone(&self.inner.screenshot_lock).lock_owned().await;
            let lock_path = self.inner.screenshot_lock_path.clone();
            let file_guard =
                tokio::task::spawn_blocking(move || acquire_screenshot_file_lock(&lock_path))
                    .await
                    .map_err(|_| AnnotationError::store("Could not read the annotations."))?
                    .map_err(AnnotationError::store_io("Could not read the annotations."))?;
            Some((file_guard, mem_guard))
        } else {
            None
        };

        self.inner
            .app
            .scope(async || -> Result<(), AnnotationError> {
                laravel::db::transaction(async |tx| {
                    acquire_write_lock_tx(tx, &project).await?;
                    let already = !laravel::db::query!(
                        tx,
                        "SELECT source FROM legacy_imports WHERE source = {source} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    if !already {
                        if let Some(data) = legacy {
                            for id in data.deleted {
                                let item_marker = legacy_item_marker(&project, &id);
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO annotation_tombstones (project_id, annotation_id) VALUES ({project}, {id})"
                                )
                                .insert()
                                .await?;
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({item_marker}, {now_ms})"
                                )
                                .insert()
                                .await?;
                            }
                            let ts = Timestamp::now();
                            for rec in data.records {
                                let annotation_id = rec
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned();
                                let item_marker = legacy_item_marker(&project, &annotation_id);
                                let already_exists = !laravel::db::query!(
                                    tx,
                                    "SELECT 1 FROM annotations WHERE project_id = {project} AND annotation_id = {annotation_id} LIMIT 1"
                                )
                                .select()
                                .await?
                                .is_empty();
                                let tombstoned = !laravel::db::query!(
                                    tx,
                                    "SELECT 1 FROM annotation_tombstones WHERE project_id = {project} AND annotation_id = {annotation_id} LIMIT 1"
                                )
                                .select()
                                .await?
                                .is_empty();
                                let previously_imported = !laravel::db::query!(
                                    tx,
                                    "SELECT 1 FROM legacy_imports WHERE source = {item_marker} LIMIT 1"
                                )
                                .select()
                                .await?
                                .is_empty();
                                if already_exists || tombstoned {
                                    if !previously_imported {
                                        laravel::db::query!(
                                            tx,
                                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({item_marker}, {now_ms})"
                                        )
                                        .insert()
                                        .await?;
                                    }
                                    continue;
                                }
                                if previously_imported {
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
                                let screenshot_file: Option<String> = None;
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
                                laravel::db::query!(
                                    tx,
                                    "INSERT INTO annotations ( \
                                        project_id, annotation_id, number, revision, status, comment, \
                                        summary, question, has_screenshot, screenshot_file, created_at_iso, \
                                        claimed_at_iso, completed_at_iso, payload_json, \
                                        created_at, updated_at \
                                     ) VALUES ( \
                                        {project}, {annotation_id}, {number}, {revision}, {status}, {comment}, \
                                        {summary}, {question}, {has_screenshot}, {screenshot_file}, {created_at_iso}, \
                                        {claimed_at_iso}, {completed_at_iso}, {payload_json}, \
                                        {ts}, {ts} \
                                     )"
                                )
                                .insert()
                                .await?;
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({item_marker}, {now_ms})"
                                )
                                .insert()
                                .await?;
                            }
                            let last_number = data.last_number;
                            let revision = data.revision;
                            laravel::db::query!(
                                tx,
                                "INSERT INTO annotation_project_sequences (project_id, last_number, revision) \
                                 VALUES ({project}, {last_number}, {revision}) \
                                 ON CONFLICT(project_id) DO UPDATE SET \
                                   last_number = MAX(last_number, excluded.last_number), \
                                   revision = MAX(revision, excluded.revision)"
                            )
                            .insert()
                            .await?;
                        }
                        if complete {
                            laravel::db::query!(
                                tx,
                                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({source}, {now_ms})"
                            )
                            .insert()
                            .await?;
                        }
                    }
                    Ok(())
                })
                .await
                .map_err(|_| AnnotationError::store("Could not read the annotations."))?;
                Ok(())
            })
            .await?;

        drop(shot_locks);
        self.ensure_screenshots_swept(dir_name, dir).await;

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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;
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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;

        let now_iso = self.now_iso();
        let payload_json = extract_extra_payload(fields);
        let project = project_id.to_owned();

        // Fast pre-check before touching disk so tombstoned or over-cap requests fail without
        // writing any screenshot file. All invariants are re-verified inside the write-locked
        // transaction below.
        self.inner
            .app
            .scope(async || -> Result<(), AnnotationError> {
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
                let exists = !laravel::db::query!(
                    "SELECT 1 FROM annotations \
                     WHERE project_id = {project} AND annotation_id = {id} LIMIT 1"
                )
                .select()
                .await
                .map_err(|_| AnnotationError::store("Could not read the annotations."))?
                .is_empty();
                if !exists {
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
                Ok(())
            })
            .await?;

        // Serialize screenshot publication against startup orphan recovery sweeps across both
        // tasks and processes so no sweep can observe a staged nonce directory before commit.
        let _shot_locks = if image.is_some() {
            let mem_guard = Arc::clone(&self.inner.screenshot_lock).lock_owned().await;
            let lock_path = self.inner.screenshot_lock_path.clone();
            let file_guard =
                tokio::task::spawn_blocking(move || acquire_screenshot_file_lock(&lock_path))
                    .await
                    .map_err(|_| AnnotationError::store("Could not save the screenshot."))?
                    .map_err(AnnotationError::store_io("Could not save the screenshot."))?;
            Some((file_guard, mem_guard))
        } else {
            None
        };

        // Publish and fsync an immutable versioned screenshot file BEFORE committing its
        // reference in SQLite so publication failure aborts cleanly without mutating the DB or
        // overwriting an existing screenshot.
        let published_image: Option<(String, PathBuf)> = if let Some(image) = image {
            let dir_owned = dir.clone();
            let id_owned = id.clone();
            let extension = image.extension;
            let bytes = image.bytes;
            let published = tokio::task::spawn_blocking(move || {
                write_versioned_screenshot(&dir_owned, &id_owned, extension, &bytes)
            })
            .await
            .map_err(|_| AnnotationError::store("Could not save the screenshot."))?
            .map_err(AnnotationError::store_io("Could not save the screenshot."))?;
            Some(published)
        } else {
            None
        };
        let new_screenshot_rel = published_image.as_ref().map(|(rel, _)| rel.clone());

        struct CreateCommit {
            next_revision: i64,
            old_screenshot_file: Option<String>,
            had_legacy_screenshot: bool,
        }

        let committed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let committed_in_scope = Arc::clone(&committed);
        let tx_result = self
            .inner
            .app
            .scope(async || -> Result<CreateCommit, AnnotationError> {
                let mut domain_error: Option<AnnotationError> = None;
                let tx_outcome = laravel::db::transaction(async |tx| {
                    // Acquire SQLite's RESERVED write lock BEFORE any decision-making reads.
                    acquire_write_lock_tx(tx, &project).await?;
                    let tombstoned = !laravel::db::query!(
                        tx,
                        "SELECT 1 FROM annotation_tombstones \
                         WHERE project_id = {project} AND annotation_id = {id} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    if tombstoned {
                        domain_error = Some(AnnotationError::Removed { id: id.clone() });
                        return Err(laravel::Error::msg("annotation_removed"));
                    }

                    let existing_row = laravel::db::query!(
                        tx,
                        "SELECT id, number, has_screenshot, screenshot_file FROM annotations \
                         WHERE project_id = {project} AND annotation_id = {id} LIMIT 1"
                    )
                    .select()
                    .await?
                    .into_iter()
                    .next();

                    let existing = match existing_row {
                        Some(row) => Some((
                            row.try_get::<i64>("id")?,
                            row.try_get::<i64>("number")?,
                            row.try_get::<bool>("has_screenshot")?,
                            row.try_get::<Option<String>>("screenshot_file")?,
                        )),
                        None => None,
                    };

                    if existing.is_none() {
                        let rows = laravel::db::query!(
                            tx,
                            "SELECT COUNT(*) AS count FROM annotations WHERE project_id = {project}"
                        )
                        .select()
                        .await?;
                        let count = rows
                            .first()
                            .and_then(|row| row.try_get::<i64>("count").ok())
                            .unwrap_or(0);
                        if usize::try_from(count).unwrap_or(usize::MAX) >= MAX_PER_PROJECT {
                            domain_error = Some(AnnotationError::invalid(
                                "This project has 1000 annotations. Remove some first.",
                            ));
                            return Err(laravel::Error::msg("annotation_capacity"));
                        }
                    }

                    let (last_number, revision) = load_sequence_tx(tx, &project).await?;
                    let next_revision = revision + 1;
                    let has_screenshot = new_screenshot_rel.is_some()
                        || existing.as_ref().is_some_and(|(_, _, has, _)| *has);
                    let next_screenshot_file = new_screenshot_rel.clone().or_else(|| {
                        existing
                            .as_ref()
                            .and_then(|(_, _, _, existing_file)| existing_file.clone())
                    });
                    let old_screenshot_file = if new_screenshot_rel.is_some() {
                        existing
                            .as_ref()
                            .and_then(|(_, _, _, existing_file)| existing_file.clone())
                    } else {
                        None
                    };
                    let had_legacy_screenshot = new_screenshot_rel.is_some()
                        && existing
                            .as_ref()
                            .is_some_and(|(_, _, has, existing_file)| {
                                *has && existing_file.is_none()
                            });
                    let updated_at = Timestamp::now();
                    if let Some((row_id, existing_number, _, _)) = existing {
                        laravel::db::query!(
                            tx,
                            "UPDATE annotations \
                             SET comment = {comment}, \
                                 has_screenshot = {has_screenshot}, \
                                 screenshot_file = {next_screenshot_file}, \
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
                            last_number.max(existing_number),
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
                                summary, question, has_screenshot, screenshot_file, created_at_iso, \
                                claimed_at_iso, completed_at_iso, payload_json, \
                                created_at, updated_at \
                             ) VALUES ( \
                                {project}, {id}, {number}, {next_revision}, {status}, {comment}, \
                                {summary}, {question}, {has_screenshot}, {next_screenshot_file}, {now_iso}, \
                                {claimed_at_iso}, {completed_at_iso}, {payload_json}, \
                                {created_at}, {updated_at} \
                             )"
                        )
                        .insert()
                        .await?;
                        save_sequence_tx(tx, &project, number, next_revision).await?;
                    }
                    Ok(CreateCommit {
                        next_revision,
                        old_screenshot_file,
                        had_legacy_screenshot,
                    })
                })
                .await;

                if let Some(err) = domain_error {
                    return Err(err);
                }
                let commit = tx_outcome
                    .map_err(|_| AnnotationError::store("Could not save the annotation."))?;
                committed_in_scope.store(true, std::sync::atomic::Ordering::Release);
                #[cfg(test)]
                if self
                    .inner
                    .fail_after_create_commit
                    .swap(false, std::sync::atomic::Ordering::AcqRel)
                {
                    return Err(AnnotationError::store("Could not save the annotation."));
                }
                Ok(commit)
            })
            .await;

        let commit = match tx_result {
            Ok(result) => result,
            Err(error) => {
                // Only roll back the staged screenshot when the SQLite transaction did NOT commit.
                if !committed.load(std::sync::atomic::Ordering::Acquire)
                    && let Some((rel, _)) = published_image
                {
                    let dir_owned = dir.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        remove_versioned_screenshot(&dir_owned, &rel);
                    })
                    .await;
                }
                return Err(error);
            }
        };
        drop(_shot_locks);

        if let Some((new_rel, _)) = published_image {
            let old_versioned: Vec<String> = commit
                .old_screenshot_file
                .into_iter()
                .filter(|old_rel| old_rel != &new_rel)
                .collect();
            let legacy_ids = if commit.had_legacy_screenshot {
                vec![id.clone()]
            } else {
                Vec::new()
            };
            if !old_versioned.is_empty() || !legacy_ids.is_empty() {
                match self.inner.app.durable_checkpoint().await {
                    Ok(true) => {
                        self.retire_screenshots_after_checkpoint(
                            &dir_name,
                            &dir,
                            old_versioned,
                            legacy_ids,
                        )
                        .await;
                    }
                    Ok(false) => {
                        eprintln!(
                            "annotations: WAL checkpoint busy; leaving superseded screenshot for startup orphan sweep"
                        );
                    }
                    Err(error) => {
                        eprintln!(
                            "annotations: WAL checkpoint failed ({error}); leaving superseded screenshot for startup orphan sweep"
                        );
                    }
                }
            }
        }

        self.notify(project_id, commit.next_revision);
        // A reload failure cannot roll back the committed row or its screenshot.
        let saved = self
            .inner
            .app
            .scope(async || {
                Annotation::query()
                    .filter(
                        Annotation::project_id.eq(project.clone())
                            & Annotation::annotation_id.eq(id.clone()),
                    )
                    .first()
                    .await
                    .map_err(|_| AnnotationError::store("Could not save the annotation."))?
                    .ok_or_else(|| AnnotationError::store("Could not save the annotation."))
            })
            .await?;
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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;

        struct RemoveOutcome {
            ids: Vec<String>,
            versioned_files: Vec<String>,
            legacy_ids: Vec<String>,
            next_revision: Option<i64>,
        }

        let project = project_id.to_owned();
        let outcome = self
            .inner
            .app
            .scope(async || -> Result<RemoveOutcome, AnnotationError> {
                laravel::db::transaction(async |tx| {
                    // Acquire SQLite's RESERVED write lock BEFORE reading candidate rows.
                    acquire_write_lock_tx(tx, &project).await?;
                    let rows = laravel::db::query!(
                        tx,
                        "SELECT annotation_id, status, has_screenshot, screenshot_file FROM annotations \
                         WHERE project_id = {project} ORDER BY number ASC"
                    )
                    .select()
                    .await?;
                    let mut loaded = Vec::with_capacity(rows.len());
                    for row in rows {
                        loaded.push((
                            row.try_get::<String>("annotation_id")?,
                            row.try_get::<String>("status")?,
                            row.try_get::<bool>("has_screenshot")?,
                            row.try_get::<Option<String>>("screenshot_file")?,
                        ));
                    }
                    let candidates: Vec<&(String, String, bool, Option<String>)> = match &ids {
                        None => loaded.iter().collect(),
                        Some(ids) => ids
                            .iter()
                            .filter(|id| is_annotation_id(id))
                            .filter_map(|id| loaded.iter().find(|r| r.0 == *id))
                            .collect(),
                    };
                    let mut removed = Vec::new();
                    let mut versioned_files = Vec::new();
                    let mut legacy_ids = Vec::new();
                    for (annotation_id, status, has_screenshot, screenshot_file) in candidates {
                        let matches_scope = match scope {
                            Some(AnnotationRemoveInputScope::Done) => status == "done",
                            Some(AnnotationRemoveInputScope::Idle) => status != "in_progress",
                            None => true,
                        };
                        if matches_scope {
                            removed.push(annotation_id.clone());
                            if let Some(rel) = screenshot_file {
                                versioned_files.push(rel.clone());
                            } else if *has_screenshot {
                                legacy_ids.push(annotation_id.clone());
                            }
                        }
                    }
                    if removed.is_empty() {
                        return Ok(RemoveOutcome {
                            ids: Vec::new(),
                            versioned_files: Vec::new(),
                            legacy_ids: Vec::new(),
                            next_revision: None,
                        });
                    }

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
                    Ok(RemoveOutcome {
                        ids: removed,
                        versioned_files,
                        legacy_ids,
                        next_revision: Some(next_revision),
                    })
                })
                .await
                .map_err(|_| AnnotationError::store("Could not remove the annotations."))
            })
            .await?;

        let RemoveOutcome {
            ids: removed,
            versioned_files,
            legacy_ids,
            next_revision,
        } = outcome;

        if let Some(next_revision) = next_revision {
            if !versioned_files.is_empty() || !legacy_ids.is_empty() {
                match self.inner.app.durable_checkpoint().await {
                    Ok(true) => {
                        self.retire_screenshots_after_checkpoint(
                            &dir_name,
                            &dir,
                            versioned_files,
                            legacy_ids,
                        )
                        .await;
                    }
                    Ok(false) => {
                        eprintln!(
                            "annotations: WAL checkpoint busy; leaving removed screenshot for startup orphan sweep"
                        );
                    }
                    Err(error) => {
                        eprintln!(
                            "annotations: WAL checkpoint failed ({error}); leaving removed screenshot for startup orphan sweep"
                        );
                    }
                }
            }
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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;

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
                            let mut domain_error: Option<AnnotationError> = None;
                            let tx_outcome = laravel::db::transaction(async |tx| {
                                acquire_write_lock_tx(tx, &project).await?;
                                let existing = laravel::db::query!(
                                    tx,
                                    "SELECT id, annotation_id, status FROM annotations \
                                     WHERE project_id = {project} AND annotation_id = {target_id} LIMIT 1"
                                )
                                .select()
                                .await?
                                .into_iter()
                                .next();
                                let Some(existing) = existing else {
                                    domain_error = Some(AnnotationError::NotFound {
                                        project_id: project.clone(),
                                        id: target_id.clone(),
                                    });
                                    return Err(laravel::Error::msg("annotation_not_found"));
                                };
                                let row_id: i64 = existing.try_get("id")?;
                                let annotation_id: String = existing.try_get("annotation_id")?;
                                let status: String = existing.try_get("status")?;
                                if status != "todo" {
                                    domain_error = Some(AnnotationError::Conflict {
                                        id: annotation_id,
                                        status,
                                        expected: "todo".to_owned(),
                                    });
                                    return Err(laravel::Error::msg("annotation_conflict"));
                                }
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
                                    domain_error = Some(AnnotationError::Conflict {
                                        id: annotation_id,
                                        status,
                                        expected: "todo".to_owned(),
                                    });
                                    return Err(laravel::Error::msg("annotation_conflict"));
                                }
                                save_sequence_tx(tx, &project, last_number, next_revision).await?;
                                Ok((row_id, next_revision))
                            })
                            .await;
                            if let Some(err) = domain_error {
                                return Err(err);
                            }
                            let (row_id, next_revision) = tx_outcome.map_err(|_| {
                                AnnotationError::store("Could not save the annotation.")
                            })?;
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
                            let claimed_row = laravel::db::transaction(async |tx| {
                                acquire_write_lock_tx(tx, &project).await?;
                                let candidate = laravel::db::query!(
                                    tx,
                                    "SELECT id FROM annotations \
                                     WHERE project_id = {project} \
                                       AND status = 'todo' \
                                       AND question = 0 \
                                     ORDER BY number ASC LIMIT 1"
                                )
                                .select()
                                .await?
                                .into_iter()
                                .next();
                                let Some(candidate) = candidate else {
                                    return Ok(None);
                                };
                                let row_id: i64 = candidate.try_get("id")?;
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
                                Ok(Some((row_id, next_revision)))
                            })
                            .await
                            .map_err(|_| {
                                AnnotationError::store("Could not save the annotation.")
                            })?;
                            let Some((row_id, next_revision)) = claimed_row else {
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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;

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
                    let updated_at = Timestamp::now();
                    let mut domain_error: Option<AnnotationError> = None;
                    let tx_outcome = laravel::db::transaction(async |tx| {
                        acquire_write_lock_tx(tx, &project).await?;
                        let current = laravel::db::query!(
                            tx,
                            "SELECT id, annotation_id, status, summary FROM annotations \
                             WHERE project_id = {project} AND annotation_id = {id} LIMIT 1"
                        )
                        .select()
                        .await?
                        .into_iter()
                        .next();
                        let Some(current) = current else {
                            domain_error = Some(AnnotationError::NotFound {
                                project_id: project.clone(),
                                id: id.clone(),
                            });
                            return Err(laravel::Error::msg("annotation_not_found"));
                        };
                        let row_id: i64 = current.try_get("id")?;
                        let annotation_id: String = current.try_get("annotation_id")?;
                        let status: String = current.try_get("status")?;
                        let existing_summary: Option<String> = current.try_get("summary")?;
                        if status == "done" {
                            return Ok((row_id, None));
                        }
                        if status != "in_progress" {
                            domain_error = Some(AnnotationError::Conflict {
                                id: annotation_id,
                                status,
                                expected: "in_progress".to_owned(),
                            });
                            return Err(laravel::Error::msg("annotation_conflict"));
                        }
                        let next_summary = trimmed_summary.clone().or(existing_summary);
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
                        Ok((row_id, Some(next_revision)))
                    })
                    .await;
                    if let Some(err) = domain_error {
                        return Err(err);
                    }
                    let (row_id, changed_revision) = tx_outcome
                        .map_err(|_| AnnotationError::store("Could not save the annotation."))?;
                    let updated = Annotation::find(row_id)
                        .await
                        .map_err(|_| AnnotationError::store("Could not save the annotation."))?
                        .ok_or_else(|| AnnotationError::store("Could not save the annotation."))?;
                    Ok((updated, changed_revision))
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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;

        let project = project_id.to_owned();
        let (row, changed_revision) = self
            .inner
            .app
            .scope(
                async || -> Result<(Annotation, Option<i64>), AnnotationError> {
                    let updated_at = Timestamp::now();
                    let mut domain_error: Option<AnnotationError> = None;
                    let tx_outcome = laravel::db::transaction(async |tx| {
                        acquire_write_lock_tx(tx, &project).await?;
                        let current = laravel::db::query!(
                            tx,
                            "SELECT id, annotation_id, status, summary FROM annotations \
                             WHERE project_id = {project} AND annotation_id = {id} LIMIT 1"
                        )
                        .select()
                        .await?
                        .into_iter()
                        .next();
                        let Some(current) = current else {
                            domain_error = Some(AnnotationError::NotFound {
                                project_id: project.clone(),
                                id: id.clone(),
                            });
                            return Err(laravel::Error::msg("annotation_not_found"));
                        };
                        let row_id: i64 = current.try_get("id")?;
                        let annotation_id: String = current.try_get("annotation_id")?;
                        let status: String = current.try_get("status")?;
                        let existing_summary: Option<String> = current.try_get("summary")?;
                        if status == "todo" {
                            return Ok((row_id, None));
                        }
                        if status != "in_progress" {
                            domain_error = Some(AnnotationError::Conflict {
                                id: annotation_id,
                                status,
                                expected: "in_progress".to_owned(),
                            });
                            return Err(laravel::Error::msg("annotation_conflict"));
                        }
                        let next_summary = text_summary.clone().or(existing_summary);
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
                        Ok((row_id, Some(next_revision)))
                    })
                    .await;
                    if let Some(err) = domain_error {
                        return Err(err);
                    }
                    let (row_id, changed_revision) = tx_outcome
                        .map_err(|_| AnnotationError::store("Could not save the annotation."))?;
                    let updated = Annotation::find(row_id)
                        .await
                        .map_err(|_| AnnotationError::store("Could not save the annotation."))?
                        .ok_or_else(|| AnnotationError::store("Could not save the annotation."))?;
                    Ok((updated, changed_revision))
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
        let (dir_name, dir) = self.directory(project_id)?;
        let lock = self.project_lock(project_id);
        let _guard = lock.lock().await;
        self.ensure_imported_locked(project_id, &dir_name, &dir)
            .await?;

        let project = project_id.to_owned();
        let annotation_id = id.clone();
        let row = self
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
            .map_err(|_| AnnotationError::store("Could not read the annotations."))?;

        let Some(row) = row.filter(|row| row.has_screenshot) else {
            return Ok(None);
        };
        let screenshot_rel = row.screenshot_file;
        tokio::task::spawn_blocking(move || {
            if let Some(rel) = screenshot_rel {
                return resolve_versioned_screenshot(&dir, &rel).filter(|file| file.exists());
            }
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
