//! Multi-repository projects: the folders a project tracks besides its own, folder scans for
//! choosing them, task folders (a worktree thread's checkouts of several repositories) and
//! approvals of a project's `worktreeLayout` commands.
//!
//! Paths follow upstream's `path.resolve` semantics: stored paths are resolved lexically and
//! only containment checks that guard against symlinks read the real path.
use crate::{
    event_bus::{BusError, EventBus},
    event_store::Receipt,
    http_server::RpcFailure,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

pub const TRACKED_FOLDERS_MAX: usize = 128;
const FOLDER_NAME_MAX: usize = 128;
const LAYOUT_COMMAND_MAX: usize = 4096;
const PROJECT_FILE_NAME: &str = "t3.json";
const CODE_WORKSPACE_EXTENSION: &str = ".code-workspace";

pub fn handles(tag: &str) -> bool {
    matches!(
        tag,
        "workspace.listFolders"
            | "workspace.scanFolders"
            | "workspace.taskFolder"
            | "workspace.addTaskFolderRepository"
            | "workspace.layoutCommands"
            | "workspace.approveLayoutCommands"
    )
}

fn invalid() -> RpcFailure {
    RpcFailure::Die(json!({"name":"Error","message":"Invalid RPC payload"}))
}
fn folders_error(operation: &str, detail: impl Into<String>) -> RpcFailure {
    RpcFailure::Fail(
        json!({"_tag":"WorkspaceFoldersError","operation":operation,"detail":detail.into()}),
    )
}
fn task_folder_error(operation: &str, detail: impl Into<String>) -> RpcFailure {
    RpcFailure::Fail(json!({"_tag":"TaskFolderError","operation":operation,"detail":detail.into()}))
}
fn text_field<'a>(v: &'a Value, name: &str) -> Result<&'a str, RpcFailure> {
    v.get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)
}
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

// ---------------------------------------------------------------------------------------------
// Paths

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

fn expand_home(input: &str) -> PathBuf {
    match (input, home_dir()) {
        ("~", Some(home)) => home,
        (s, Some(home)) if s.starts_with("~/") => home.join(&s[2..]),
        (s, _) => PathBuf::from(s),
    }
}

/// Lexical `path.resolve`: relative paths join `base` (or the process directory), `.` and `..`
/// are folded, and nothing is read from disk.
pub(crate) fn resolve(base: Option<&Path>, target: &Path) -> PathBuf {
    let joined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        let base = base
            .map(Path::to_path_buf)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from("/"));
        base.join(target)
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if out.parent().is_some() {
                    out.pop();
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn resolve_str(target: &str) -> PathBuf {
    resolve(None, Path::new(target))
}

/// Whether `candidate` is `root` or inside it. Both must already be resolved.
fn within(candidate: &Path, root: &Path) -> bool {
    candidate.starts_with(root)
}

/// What a path resolves to on disk; the path itself when it cannot be resolved.
fn real_path(target: &Path) -> PathBuf {
    std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
}

/// The nearest real ancestor plus the missing rest, as Git and sandboxes resolve a path.
fn real_location(target: &Path) -> PathBuf {
    if let Ok(real) = std::fs::canonicalize(target) {
        return real;
    }
    match (target.parent(), target.file_name()) {
        (Some(parent), Some(name)) if parent != target => real_location(parent).join(name),
        _ => target.to_path_buf(),
    }
}

fn ancestors(target: &Path) -> Vec<PathBuf> {
    target.ancestors().map(Path::to_path_buf).collect()
}

// A repository is a folder with its own `.git`; a linked worktree or submodule keeps `.git` as a
// file and follows another repository.
fn is_repository(folder: &Path) -> bool {
    folder.join(".git").exists()
}
fn owns_history(folder: &Path) -> bool {
    folder.join(".git").is_dir()
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// What `ProjectTrackedFolder.name` allows: at most 128 UTF-16 units, trimmed.
fn bounded_name(name: &str) -> String {
    let mut out = String::new();
    let mut units = 0;
    for c in name.trim_start().chars() {
        units += c.len_utf16();
        if units > FOLDER_NAME_MAX {
            break;
        }
        out.push(c);
    }
    out.trim_end().to_owned()
}

fn base_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------------------------
// Tracked folders

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrackedFolder {
    pub path: String,
    pub name: String,
    /// The server found this repository inside the project folder; nobody added it.
    pub discovered: bool,
}

impl TrackedFolder {
    pub fn to_json(&self) -> Value {
        let mut value = json!({"path":self.path,"name":self.name});
        if self.discovered {
            value["discovered"] = json!(true);
        }
        value
    }
}

pub fn folders_json(folders: &[TrackedFolder]) -> Value {
    Value::Array(folders.iter().map(TrackedFolder::to_json).collect())
}

/// The list as `projection_projects.tracked_folders_json` stores it. Unreadable entries drop out.
pub fn parse_stored(text: &str) -> Vec<TrackedFolder> {
    serde_json::from_str::<Vec<Value>>(text)
        .unwrap_or_default()
        .iter()
        .filter_map(|entry| {
            Some(TrackedFolder {
                path: entry["path"].as_str()?.to_owned(),
                name: entry["name"].as_str()?.to_owned(),
                discovered: entry["discovered"] == true,
            })
        })
        .collect()
}

/// Folders a caller adds (`ProjectAddedFolders`): `discovered` is the server's to say, so it is
/// not read. `None` when the value does not match the schema.
fn added_folders(value: &Value) -> Option<Vec<TrackedFolder>> {
    let entries = value.as_array()?;
    if entries.len() > TRACKED_FOLDERS_MAX {
        return None;
    }
    entries
        .iter()
        .map(|entry| {
            let path = entry.get("path")?.as_str()?.trim();
            let name = entry.get("name")?.as_str()?.trim();
            (!path.is_empty() && !name.is_empty() && utf16_len(name) <= FOLDER_NAME_MAX).then(
                || TrackedFolder {
                    path: path.to_owned(),
                    name: name.to_owned(),
                    discovered: false,
                },
            )
        })
        .collect()
}

fn untrack_paths(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()?
        .iter()
        .map(|entry| {
            entry
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect()
}

/// Whether a project mutation's folder fields match their schemas.
pub fn valid_folder_fields(input: &Value) -> bool {
    ["trackedFolders", "trackFolders"]
        .iter()
        .all(|key| input.get(*key).is_none_or(|v| added_folders(v).is_some()))
        && input
            .get("untrackFolders")
            .is_none_or(|v| untrack_paths(v).is_some())
}

/// The found repositories, then the folders someone added. Someone chose the added ones, so the
/// found ones give way when both do not fit.
pub fn merge_project_folders(
    discovered: &[TrackedFolder],
    tracked: &[TrackedFolder],
) -> Vec<TrackedFolder> {
    let found: HashSet<&str> = discovered.iter().map(|f| f.path.as_str()).collect();
    let added: Vec<TrackedFolder> = tracked
        .iter()
        .filter(|f| !f.discovered && !found.contains(f.path.as_str()))
        .take(TRACKED_FOLDERS_MAX)
        .cloned()
        .collect();
    let room = TRACKED_FOLDERS_MAX - added.len();
    discovered.iter().take(room).cloned().chain(added).collect()
}

/// Every folder a project works in besides its own, read from disk each time so a clone or a
/// removal shows at once.
pub fn project_folders(workspace_root: &str, tracked: &[TrackedFolder]) -> Vec<TrackedFolder> {
    merge_project_folders(&discover_folders(workspace_root), tracked)
}

/// Checks and normalizes the folders a project will track. `known` are the ones it tracks now:
/// only a folder being added has to be on disk, since a tracked one may have gone missing.
pub fn normalize_tracked_folders(
    workspace_root: &Path,
    folders: &[TrackedFolder],
    known: &[TrackedFolder],
) -> Result<Vec<TrackedFolder>, String> {
    let mut normalized: Vec<TrackedFolder> = Vec::new();
    // The server finds the repositories inside the project folder itself; callers add the rest.
    for folder in folders.iter().filter(|f| !f.discovered) {
        if !Path::new(&folder.path).is_absolute() {
            return Err(format!(
                "Tracked folder '{}' must be an absolute path.",
                folder.path
            ));
        }
        let folder_path = resolve_str(&folder.path);
        if within(workspace_root, &folder_path) {
            return Err(if folder_path == workspace_root {
                "The project's own folder is always part of it; track other folders.".into()
            } else {
                format!(
                    "Tracked folder '{}' contains the project's own folder.",
                    folder_path.display()
                )
            });
        }
        let folder_path = path_string(&folder_path);
        if normalized.iter().any(|existing| existing.path == folder_path) {
            return Err(format!("Tracked folder '{folder_path}' is listed twice."));
        }
        normalized.push(TrackedFolder {
            path: folder_path,
            name: folder.name.clone(),
            discovered: false,
        });
    }
    if normalized.len() > TRACKED_FOLDERS_MAX {
        return Err(format!(
            "A project tracks at most {TRACKED_FOLDERS_MAX} added folders; {} were given.",
            normalized.len()
        ));
    }
    for folder in normalized
        .iter()
        .filter(|f| !known.iter().any(|existing| existing.path == f.path))
    {
        if !Path::new(&folder.path).is_dir() {
            return Err(format!("'{}' is not a folder on this machine.", folder.path));
        }
    }
    Ok(project_folders(
        &path_string(workspace_root),
        &normalized,
    ))
}

/// The list a `project.create` commits.
pub fn tracked_for_create(workspace_root: &str, input: &Value) -> Result<Vec<TrackedFolder>, String> {
    let requested = match input.get("trackedFolders") {
        None => vec![],
        Some(value) => added_folders(value).ok_or("Invalid tracked folders.")?,
    };
    normalize_tracked_folders(&resolve_str(workspace_root), &requested, &[])
}

/// The list a `project.update` commits, or `None` when it leaves the list alone. `trackedFolders`
/// replaces the list; `trackFolders`/`untrackFolders` edit the list as the server has it, so two
/// clients' edits do not undo each other. Moving the project re-checks the kept folders.
pub fn tracked_for_update(
    current_root: &str,
    current: &[TrackedFolder],
    root: &str,
    input: &Value,
) -> Result<Option<Vec<TrackedFolder>>, String> {
    let replaced = match input.get("trackedFolders") {
        None => None,
        Some(value) => Some(added_folders(value).ok_or("Invalid tracked folders.")?),
    };
    let untracked: HashSet<PathBuf> = match input.get("untrackFolders") {
        None => HashSet::new(),
        Some(value) => untrack_paths(value)
            .ok_or("Invalid untracked folders.")?
            .iter()
            .map(|entry| resolve_str(entry))
            .collect(),
    };
    let tracking = match input.get("trackFolders") {
        None => vec![],
        Some(value) => added_folders(value).ok_or("Invalid tracked folders.")?,
    };
    if replaced.is_none() && untracked.is_empty() && tracking.is_empty() && root == current_root {
        return Ok(None);
    }
    let listed = replaced.as_deref().unwrap_or(current);
    let mut kept: Vec<TrackedFolder> = listed
        .iter()
        .filter(|f| !f.discovered && !untracked.contains(&resolve_str(&f.path)))
        .cloned()
        .collect();
    let extra: Vec<TrackedFolder> = tracking
        .into_iter()
        .filter(|f| {
            !kept
                .iter()
                .any(|entry| resolve_str(&entry.path) == resolve_str(&f.path))
        })
        .collect();
    kept.extend(extra);
    normalize_tracked_folders(&resolve_str(root), &kept, current).map(Some)
}

pub enum ProjectUpdateError {
    Invalid(String),
    Bus(BusError),
}

/// `project.update` with its folder edits applied to the list as it is when the update commits.
/// The disk is read outside the write transaction; the transaction re-checks the row it was
/// computed from and the update is recomputed when another write landed in between.
pub fn dispatch_project_update(
    bus: &EventBus,
    command_id: &str,
    project_id: &str,
    input: &Value,
    now: &str,
) -> Result<Receipt, ProjectUpdateError> {
    let read_row = |db: &Connection| -> rusqlite::Result<Option<(String, String)>> {
        db.query_row(
            "SELECT workspace_root,tracked_folders_json FROM projection_projects WHERE project_id=?1 AND deleted_at IS NULL",
            [project_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
    };
    let mut base = input.clone();
    if let Some(object) = base.as_object_mut() {
        for key in ["trackedFolders", "trackFolders", "untrackFolders"] {
            object.remove(key);
        }
    }
    for _ in 0..4 {
        let current = bus
            .with_autocommit(read_row)
            .map_err(ProjectUpdateError::Bus)?
            .map_err(|e| ProjectUpdateError::Bus(e.into()))?;
        let mut payload = base.clone();
        if let Some((current_root, stored)) = &current {
            let root = payload
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or(current_root);
            if let Some(folders) =
                tracked_for_update(current_root, &parse_stored(stored), root, input)
                    .map_err(ProjectUpdateError::Invalid)?
            {
                payload["trackedFolders"] = folders_json(&folders);
            }
        }
        let moved = std::cell::Cell::new(false);
        let result =
            crate::project_update::dispatch_checked(bus, command_id, project_id, &payload, now, |tx| {
                if read_row(tx)? != current {
                    moved.set(true);
                    return Err(rusqlite::Error::InvalidQuery);
                }
                Ok(())
            });
        match result {
            Err(_) if moved.get() => continue,
            Err(error) => return Err(ProjectUpdateError::Bus(error)),
            Ok(receipt) => return Ok(receipt),
        }
    }
    Err(ProjectUpdateError::Invalid(
        "The project kept changing while it was updated. Try again.".into(),
    ))
}

// ---------------------------------------------------------------------------------------------
// Project file (`t3.json`)

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ProjectFile {
    pub ignore_repositories: Vec<String>,
    pub layout_create: Option<String>,
    pub layout_remove: Option<String>,
}

// The file's strings are checked before and after trimming, as its schema decodes them.
fn project_file_command(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    let trimmed = raw.trim();
    (!raw.is_empty()
        && utf16_len(raw) <= LAYOUT_COMMAND_MAX
        && !trimmed.is_empty()
        && utf16_len(trimmed) <= LAYOUT_COMMAND_MAX)
        .then(|| trimmed.to_owned())
}

/// The fields this module reads. A file whose `ignoreRepositories` or `worktreeLayout` does not
/// match the schema is not used at all, as a file that fails to decode is not.
pub fn parse_project_file(text: &str) -> Option<ProjectFile> {
    let value: Value = crate::lenient_json::parse(text.as_bytes()).ok()?;
    let object = value.as_object()?;
    let ignore_repositories = match object.get("ignoreRepositories") {
        None => vec![],
        Some(entries) => entries
            .as_array()?
            .iter()
            .map(|e| e.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()?,
    };
    let (layout_create, layout_remove) = match object.get("worktreeLayout") {
        None => (None, None),
        Some(layout) => {
            let layout = layout.as_object()?;
            let create = project_file_command(layout.get("create")?)?;
            let remove = match layout.get("remove") {
                None => None,
                Some(value) => Some(project_file_command(value)?),
            };
            (Some(create), remove)
        }
    };
    Some(ProjectFile {
        ignore_repositories,
        layout_create,
        layout_remove,
    })
}

pub fn read_project_file(project_root: &Path) -> Option<ProjectFile> {
    std::fs::read_to_string(project_root.join(PROJECT_FILE_NAME))
        .ok()
        .and_then(|text| parse_project_file(&text))
}

// ---------------------------------------------------------------------------------------------
// `.gitmodules`

/// Submodule paths a `.gitmodules` file declares, relative to its folder with `/` separators.
pub fn parse_gitmodules_paths(text: &str) -> Vec<String> {
    static SECTION: OnceLock<regex::Regex> = OnceLock::new();
    static ENTRY: OnceLock<regex::Regex> = OnceLock::new();
    static SUBMODULE: OnceLock<regex::Regex> = OnceLock::new();
    let section = SECTION.get_or_init(|| {
        regex::Regex::new(r#"(?s)^\s*\[((?:"(?:\\.|[^"\\])*"|[^\]"])*)\]"#).unwrap()
    });
    let entry =
        ENTRY.get_or_init(|| regex::Regex::new(r"(?is)^\s*([a-z][a-z0-9-]*)\s*=(.*)$").unwrap());
    let submodule =
        SUBMODULE.get_or_init(|| regex::Regex::new(r#"(?i)^submodule(?:\s+"|\.)"#).unwrap());
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut paths = Vec::new();
    let mut in_submodule = false;
    let mut line_index = 0;
    while line_index < lines.len() {
        // Git allows a key, or another section, on the same line after a section header.
        let mut rest: &str = lines[line_index];
        while let Some(header) = section.captures(rest) {
            in_submodule = submodule.is_match(header.get(1).map_or("", |m| m.as_str()));
            rest = &rest[header.get(0).unwrap().end()..];
        }
        let Some(found) = entry.captures(rest) else {
            line_index += 1;
            continue;
        };
        let key = found.get(1).map_or("", |m| m.as_str()).to_ascii_lowercase();
        // Git's value syntax: unquoted whitespace at either end is dropped, `#` or `;` outside
        // quotes starts a comment, and a backslash escapes a character or continues onto the
        // next line, so every key's value is read even though only `path` is kept.
        let mut raw: Vec<char> = found.get(2).map_or("", |m| m.as_str()).chars().collect();
        let mut value = String::new();
        let mut blank = String::new();
        let mut quoted = false;
        let mut index = 0;
        while index < raw.len() {
            let c = raw[index];
            if !quoted && matches!(c, ' ' | '\t' | '\r') {
                if !value.is_empty() {
                    blank.push(c);
                }
                index += 1;
                continue;
            }
            if !quoted && (c == '#' || c == ';') {
                break;
            }
            value.push_str(&blank);
            blank.clear();
            if c == '"' {
                quoted = !quoted;
            } else if c != '\\' {
                value.push(c);
            } else if index == raw.len() - 1 {
                line_index += 1;
                raw.extend(lines.get(line_index).copied().unwrap_or("").chars());
            } else {
                index += 1;
                match raw[index] {
                    'n' => value.push('\n'),
                    't' => value.push('\t'),
                    'b' => value.push('\u{8}'),
                    other => value.push(other),
                }
            }
            index += 1;
        }
        let normalized = value.trim_end_matches('/');
        if in_submodule && key == "path" && !normalized.is_empty() {
            paths.push(normalized.to_owned());
        }
        line_index += 1;
    }
    paths
}

fn relative_slash(root: &Path, target: &Path) -> Option<String> {
    let relative = target.strip_prefix(root).ok()?;
    Some(
        relative
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

// ---------------------------------------------------------------------------------------------
// Scans

#[derive(Debug, Clone)]
pub struct ScannedFolder {
    pub path: PathBuf,
    pub name: String,
    pub is_git_repository: bool,
    pub source: &'static str,
}

#[derive(Debug)]
pub struct FolderScan {
    pub workspace_root: PathBuf,
    pub is_git_repository: bool,
    pub code_workspace_file: Option<PathBuf>,
    pub folders: Vec<ScannedFolder>,
}

impl FolderScan {
    fn to_json(&self) -> Value {
        json!({
            "workspaceRoot": path_string(&self.workspace_root),
            "isGitRepository": self.is_git_repository,
            "codeWorkspaceFile": self.code_workspace_file.as_deref().map(path_string),
            "folders": self.folders.iter().map(|f| json!({
                "path": path_string(&f.path),
                "name": f.name,
                "isGitRepository": f.is_git_repository,
                "source": f.source,
            })).collect::<Vec<_>>(),
        })
    }
}

fn sorted_names(folder: &Path) -> std::io::Result<Vec<String>> {
    let mut names: Vec<String> = std::fs::read_dir(folder)?
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    Ok(names)
}

fn listed_name(name: &str) -> bool {
    !name.starts_with('.') && name != "node_modules"
}

fn read_code_workspace_folders(root: &Path, file_name: &str) -> Option<Vec<(PathBuf, String)>> {
    let text = std::fs::read_to_string(root.join(file_name)).ok()?;
    let document: Value = crate::lenient_json::parse(text.as_bytes()).ok()?;
    let document = document.as_object()?;
    let folders = match document.get("folders") {
        None => return Some(vec![]),
        Some(folders) => folders.as_array()?,
    };
    // Decoded as a whole: a malformed entry makes the file unreadable.
    for folder in folders {
        let folder = folder.as_object()?;
        for key in ["path", "name"] {
            if folder.get(key).is_some_and(|v| !v.is_string()) {
                return None;
            }
        }
    }
    Some(
        folders
            .iter()
            .filter_map(|folder| {
                let folder_path = folder["path"].as_str()?.trim();
                if folder_path.is_empty() {
                    return None;
                }
                let resolved = resolve(Some(root), Path::new(folder_path));
                let named = bounded_name(folder["name"].as_str().unwrap_or("").trim());
                let name = if named.is_empty() {
                    bounded_name(&base_name(&resolved))
                } else {
                    named
                };
                Some((resolved, name))
            })
            .collect(),
    )
}

/// Finds the repositories under `workspace_root` and the folders its `.code-workspace` file lists.
pub fn scan_folders(workspace_root: &str, limit: usize) -> Result<FolderScan, String> {
    let root = resolve(None, &expand_home(workspace_root.trim()));
    let names = sorted_names(&root).map_err(|_| format!("Could not read {}.", root.display()))?;
    let code_workspace_file = names
        .iter()
        .find(|n| n.ends_with(CODE_WORKSPACE_EXTENSION))
        .cloned();
    let listed = code_workspace_file
        .as_deref()
        .and_then(|file| read_code_workspace_folders(&root, file));
    // A worktree of another repository is that repository's, so only folders with their own
    // history are offered. A plain child is looked into once: wrappers keep repositories under
    // folders such as `src` or `packages`.
    let mut children: Vec<(PathBuf, String)> = Vec::new();
    for name in names.iter().filter(|n| listed_name(n)) {
        let folder = root.join(name);
        if owns_history(&folder) {
            children.push((folder, bounded_name(name)));
            continue;
        }
        if is_repository(&folder) {
            continue;
        }
        for nested in sorted_names(&folder).unwrap_or_default() {
            let nested = folder.join(&nested);
            if listed_name(&base_name(&nested)) && owns_history(&nested) {
                let name = bounded_name(&base_name(&nested));
                children.push((nested, name));
            }
        }
    }
    let submodules: HashSet<String> = parse_gitmodules_paths(
        &std::fs::read_to_string(root.join(".gitmodules")).unwrap_or_default(),
    )
    .into_iter()
    .collect();
    let real_root = real_path(&root);
    let mut seen = HashSet::new();
    let mut folders = Vec::new();
    let candidates = listed
        .iter()
        .flatten()
        .map(|(p, n)| (p.clone(), n.clone(), "code-workspace"))
        .chain(children.into_iter().map(|(p, n)| (p, n, "child")));
    for (folder, name, source) in candidates {
        let real = real_path(&folder);
        // The scanned folder and its parents are never tracked, however a symlink names them.
        if seen.contains(&real) || within(&real_root, &real) {
            continue;
        }
        seen.insert(real);
        // Submodules follow their parent repository.
        if relative_slash(&root, &folder).is_some_and(|r| submodules.contains(&r)) {
            continue;
        }
        // Missing ones are dropped before the cap: dead entries must not hide the folders that exist.
        if !folder.exists() {
            continue;
        }
        folders.push(ScannedFolder {
            is_git_repository: is_repository(&folder),
            path: folder,
            name,
            source,
        });
    }
    folders.truncate(limit);
    Ok(FolderScan {
        is_git_repository: is_repository(&root),
        code_workspace_file: listed
            .as_ref()
            .and(code_workspace_file.as_deref())
            .map(|f| root.join(f)),
        workspace_root: root,
        folders,
    })
}

/// The repositories inside a project folder, read from disk: the ones a scan finds there, less
/// those the project's `t3.json` leaves out. A folder outside it is never found this way, since
/// tracking one grants agents a place they could not reach before.
pub fn discover_folders(workspace_root: &str) -> Vec<TrackedFolder> {
    let root = resolve(None, &expand_home(workspace_root.trim()));
    let ignored: Vec<PathBuf> = read_project_file(&root)
        .map(|file| file.ignore_repositories)
        .unwrap_or_default()
        .iter()
        .map(|entry| resolve(Some(&root), Path::new(entry)))
        .collect();
    // Everything the scan could find would be dropped, so skip the walk.
    if ignored.iter().any(|entry| within(&root, entry)) {
        return vec![];
    }
    let Ok(scan) = scan_folders(&path_string(&root), usize::MAX) else {
        return vec![];
    };
    let real_root = real_path(&root);
    scan.folders
        .into_iter()
        .filter(|folder| {
            folder.is_git_repository
                && !ignored.iter().any(|entry| within(&folder.path, entry))
                // A link to a repository elsewhere is not inside the project, whatever its name
                // says, and a worktree a workspace file lists follows another repository.
                && owns_history(&folder.path)
                && {
                    let real = real_path(&folder.path);
                    real != real_root && within(&real, &real_root)
                }
        })
        .map(|folder| TrackedFolder {
            path: path_string(&folder.path),
            name: folder.name,
            discovered: true,
        })
        .collect()
}

fn classify(folder: &TrackedFolder) -> Value {
    let path = Path::new(&folder.path);
    let state = if is_repository(path) {
        "git"
    } else if path.exists() {
        "plain"
    } else {
        "missing"
    };
    let mut value = folder.to_json();
    value["state"] = json!(state);
    value
}

// ---------------------------------------------------------------------------------------------
// Database reads

struct ProjectRow {
    workspace_root: String,
    tracked: Vec<TrackedFolder>,
}

fn read_project(bus: &EventBus, project_id: &str) -> Result<Option<ProjectRow>, String> {
    bus.with_autocommit(|db| {
        db.query_row(
            "SELECT workspace_root,tracked_folders_json FROM projection_projects WHERE project_id=?1 AND deleted_at IS NULL",
            [project_id],
            |r| {
                Ok(ProjectRow {
                    workspace_root: r.get(0)?,
                    tracked: parse_stored(&r.get::<_, String>(1)?),
                })
            },
        )
        .optional()
    })
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[derive(Clone, Debug, PartialEq)]
pub struct TaskFolderRepository {
    pub repository_path: String,
    pub worktree_path: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TaskFolder {
    pub root: String,
    pub project_id: String,
    pub project_root: String,
    pub anchor: String,
    pub project_path: String,
    pub project_is_worktree: bool,
    pub repositories: Vec<TaskFolderRepository>,
}

impl TaskFolder {
    pub fn to_json(&self) -> Value {
        json!({
            "root": self.root,
            "projectId": self.project_id,
            "projectRoot": self.project_root,
            "anchor": self.anchor,
            "projectPath": self.project_path,
            "projectIsWorktree": self.project_is_worktree,
            "repositories": self.repositories_json(),
        })
    }
    fn repositories_json(&self) -> Value {
        Value::Array(
            self.repositories
                .iter()
                .map(|r| json!({"repositoryPath":r.repository_path,"worktreePath":r.worktree_path,"name":r.name}))
                .collect(),
        )
    }
}

fn task_folder_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TaskFolder> {
    let repositories: Vec<Value> =
        serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default();
    Ok(TaskFolder {
        root: r.get(0)?,
        project_id: r.get(1)?,
        project_root: r.get(2)?,
        anchor: r.get(3)?,
        project_path: r.get(4)?,
        project_is_worktree: r.get::<_, i64>(5)? != 0,
        repositories: repositories
            .iter()
            .filter_map(|v| {
                Some(TaskFolderRepository {
                    repository_path: v["repositoryPath"].as_str()?.to_owned(),
                    worktree_path: v["worktreePath"].as_str()?.to_owned(),
                    name: v["name"].as_str()?.to_owned(),
                })
            })
            .collect(),
    })
}

/// The task folder that is, or contains, `target`. Both spellings on both sides: a worktrees
/// directory reached through a symlink is stored as named and as resolved, and a caller may
/// hold either.
pub fn find_task_folder(db: &Connection, target: &str) -> rusqlite::Result<Option<TaskFolder>> {
    if !Path::new(target).is_absolute() {
        return Ok(None);
    }
    let named = resolve_str(target);
    let mut candidates: Vec<String> = Vec::new();
    for candidate in ancestors(&named)
        .into_iter()
        .chain(ancestors(&real_location(&named)))
    {
        let candidate = path_string(&candidate);
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    let list = Value::Array(candidates.into_iter().map(Value::String).collect()).to_string();
    db.query_row(
        "SELECT root,project_id,project_root,anchor,project_path,project_is_worktree,repositories_json
         FROM task_folders
         WHERE root IN (SELECT value FROM json_each(?1)) OR real_root IN (SELECT value FROM json_each(?1))
         ORDER BY length(root) DESC LIMIT 1",
        [list],
        task_folder_row,
    )
    .optional()
}

pub fn put_task_folder(db: &Connection, folder: &TaskFolder, now: &str) -> rusqlite::Result<()> {
    let real_root = path_string(&real_location(Path::new(&folder.root)));
    db.execute(
        "INSERT INTO task_folders (root, real_root, project_id, project_root, anchor, project_path,
           project_is_worktree, repositories_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (root) DO UPDATE SET
           real_root = excluded.real_root,
           project_path = excluded.project_path,
           project_is_worktree = excluded.project_is_worktree,
           repositories_json = excluded.repositories_json",
        params![
            folder.root,
            real_root,
            folder.project_id,
            folder.project_root,
            folder.anchor,
            folder.project_path,
            folder.project_is_worktree as i64,
            folder.repositories_json().to_string(),
            now
        ],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Worktree layout approvals

/// What an approval is of: the text itself, so one changed character asks again.
fn command_hash(command: &str) -> String {
    format!("{:x}", Sha256::digest(command.as_bytes()))
}

fn layout_commands(bus: &EventBus, project_id: &str) -> Result<Value, RpcFailure> {
    let project = read_project(bus, project_id)
        .map_err(|e| task_folder_error("read", format!("Could not read the project: {e}")))?
        .ok_or_else(|| task_folder_error("read", format!("Project {project_id} was not found.")))?;
    let file = read_project_file(&resolve_str(&project.workspace_root)).unwrap_or_default();
    let declared = [("create", file.layout_create), ("remove", file.layout_remove)];
    let mut commands = Vec::new();
    for (kind, command) in declared {
        let Some(command) = command else { continue };
        let stored: Option<String> = bus
            .with_autocommit(|db| {
                db.query_row(
                    "SELECT command_hash FROM layout_command_approvals WHERE project_id=?1 AND kind=?2",
                    params![project_id, kind],
                    |r| r.get(0),
                )
                .optional()
            })
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| {
                task_folder_error("approve", "Could not read the worktree layout command approvals.")
            })?;
        let approved = stored.is_some_and(|hash| hash == command_hash(&command));
        commands.push(json!({"kind":kind,"command":command,"approved":approved}));
    }
    Ok(json!({ "commands": commands }))
}

fn approve_layout_commands(bus: &EventBus, payload: &Value) -> Result<Value, RpcFailure> {
    let project_id = text_field(payload, "projectId")?;
    let approvals = payload
        .get("approvals")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut parsed = Vec::new();
    for approval in approvals {
        let kind = approval
            .get("kind")
            .and_then(Value::as_str)
            .filter(|k| matches!(*k, "create" | "remove"))
            .ok_or_else(invalid)?;
        let command = match approval.get("command") {
            Some(Value::Null) => None,
            Some(Value::String(s)) if utf16_len(s) <= LAYOUT_COMMAND_MAX => Some(s.as_str()),
            _ => return Err(invalid()),
        };
        parsed.push((kind, command));
    }
    // Nothing is recorded for a project that does not exist.
    read_project(bus, project_id)
        .map_err(|e| task_folder_error("read", format!("Could not read the project: {e}")))?
        .ok_or_else(|| task_folder_error("read", format!("Project {project_id} was not found.")))?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let written = bus.with_autocommit(|db| -> rusqlite::Result<()> {
        for (kind, command) in &parsed {
            match command {
                None => {
                    db.execute(
                        "DELETE FROM layout_command_approvals WHERE project_id=?1 AND kind=?2",
                        params![project_id, kind],
                    )?;
                }
                Some(command) => {
                    db.execute(
                        "INSERT INTO layout_command_approvals (project_id, kind, command_hash, approved_at)
                         VALUES (?1, ?2, ?3, ?4)
                         ON CONFLICT (project_id, kind) DO UPDATE SET
                           command_hash = excluded.command_hash,
                           approved_at = excluded.approved_at",
                        params![project_id, kind, command_hash(command), now],
                    )?;
                }
            }
        }
        Ok(())
    });
    if !matches!(written, Ok(Ok(()))) {
        return Err(task_folder_error(
            "approve",
            "Could not read the worktree layout command approvals.",
        ));
    }
    layout_commands(bus, project_id)
}

// ---------------------------------------------------------------------------------------------
// Adding a repository to a task folder

fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0");
    match crate::vcs_worktree::run_command(&mut command, Duration::from_secs(300)) {
        Ok(output) if output.status.success() => {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        }
        Ok(output) => Err(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
        Err(error) => Err(error.to_string()),
    }
}

fn has_commit(cwd: &Path, reference: &str) -> bool {
    git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ],
    )
    .is_ok()
}

fn current_branch(cwd: &Path) -> Option<String> {
    git(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn valid_branch_name(name: &str) -> bool {
    !name.is_empty()
        && name != "HEAD"
        && !name.starts_with('-')
        && !name.contains("..")
        && !name.contains("@{")
        && !name
            .chars()
            .any(|c| c <= ' ' || c == '\x7f' || "~^:?*[\\".contains(c))
}

/// Where a new branch of `cwd` starts: its default branch, fetched first when new worktrees start
/// from the remote.
fn repository_start(cwd: &Path, start_from_origin: bool) -> (String, String) {
    let default_branch = git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--symbolic-full-name",
            "refs/remotes/origin/HEAD",
        ],
    )
    .ok()
    .and_then(|s| {
        s.trim()
            .strip_prefix("refs/remotes/origin/")
            .map(str::to_owned)
    })
    .filter(|s| !s.is_empty())
    .or_else(|| current_branch(cwd));
    let mut base = "HEAD".to_owned();
    if let Some(branch) = default_branch.filter(|b| valid_branch_name(b)) {
        if has_commit(cwd, &format!("refs/heads/{branch}")) {
            base = branch;
        } else if has_commit(cwd, &format!("refs/remotes/origin/{branch}")) {
            base = format!("origin/{branch}");
        }
    }
    if start_from_origin && base != "HEAD" {
        if let Some((commit, remote_ref)) = fetch_base_commit(cwd, &base) {
            return (commit, format!("refs/remotes/{remote_ref}"));
        }
    }
    (base.clone(), base)
}

/// Fetches the remote branch `base` follows and returns its commit, as upstream's
/// `fetchWorktreeBaseCommit` does. A missing remote branch leaves the local base in use.
fn fetch_base_commit(cwd: &Path, base: &str) -> Option<(String, String)> {
    let remotes: Vec<String> = git(cwd, &["remote"])
        .ok()?
        .lines()
        .map(str::to_owned)
        .collect();
    let tracking = git(
        cwd,
        &[
            "for-each-ref",
            "--format=%(refname)\t%(upstream:remotename)\t%(upstream:remoteref)",
            &format!("refs/heads/{base}"),
        ],
    )
    .ok()
    .and_then(|out| {
        out.lines()
            .map(|line| line.split('\t').map(str::to_owned).collect::<Vec<_>>())
            .find(|parts| parts.first().map(String::as_str) == Some(&format!("refs/heads/{base}")))
    });
    let (remote, branch) = match tracking {
        Some(parts) => {
            let remote = parts.get(1).cloned().unwrap_or_default();
            let merge = parts.get(2).cloned().unwrap_or_default();
            match merge.strip_prefix("refs/heads/") {
                Some(branch) if remotes.contains(&remote) => (remote, branch.to_owned()),
                _ => ("origin".to_owned(), base.to_owned()),
            }
        }
        None => {
            let mut sorted = remotes.clone();
            sorted.sort_by_key(|r| std::cmp::Reverse(r.len()));
            sorted
                .iter()
                .find_map(|r| {
                    base.strip_prefix(&format!("{r}/"))
                        .map(|b| (r.clone(), b.to_owned()))
                })
                .unwrap_or_else(|| ("origin".to_owned(), base.to_owned()))
        }
    };
    if !remotes.contains(&remote) || !valid_branch_name(&branch) {
        return None;
    }
    let remote_ref = format!("{remote}/{branch}");
    git(
        cwd,
        &[
            "fetch",
            "--quiet",
            "--no-tags",
            "--",
            &remote,
            &format!("+refs/heads/{branch}:refs/remotes/{remote_ref}"),
        ],
    )
    .ok()?;
    let commit = git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/remotes/{remote_ref}^{{commit}}"),
        ],
    )
    .ok()?;
    Some((commit.trim().to_owned(), remote_ref))
}

/// The repository that pins a submodule owns its checkout, so it never gets one of its own here.
fn is_submodule(folder: &Path) -> bool {
    let mut owner = folder.parent();
    while let Some(candidate) = owner {
        if candidate.parent().is_none() {
            break;
        }
        if is_repository(candidate) {
            let declared =
                std::fs::read_to_string(candidate.join(".gitmodules")).unwrap_or_default();
            return relative_slash(candidate, folder)
                .is_some_and(|r| parse_gitmodules_paths(&declared).contains(&r));
        }
        owner = candidate.parent();
    }
    false
}

fn occupied(target: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(target) else {
        return false;
    };
    if !meta.is_dir() {
        return true;
    }
    std::fs::read_dir(target).map_or(true, |mut entries| entries.next().is_some())
}

#[cfg(unix)]
fn symlink(source: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(source, link)
}
#[cfg(not(unix))]
fn symlink(_source: &Path, _link: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Linked task folders need symbolic links.",
    ))
}

/// Stands in for a folder that is not a repository: every entry links to the original, except
/// `skip`, which the caller fills in itself.
fn link_folder(source: &Path, target: &Path, skip: Option<&str>) -> std::io::Result<()> {
    std::fs::create_dir_all(target)?;
    for name in sorted_names(source)? {
        if name == ".git" || Some(name.as_str()) == skip {
            continue;
        }
        let link = target.join(&name);
        if std::fs::symlink_metadata(&link).is_ok() {
            continue;
        }
        symlink(&source.join(&name), &link)?;
    }
    Ok(())
}

/// Makes room for a worktree at `relative` inside a linked folder: a link on the way becomes a
/// real folder linking its other entries. Anything there that was not linked stays.
fn open_linked_path(source: &Path, target: &Path, relative: &Path) -> std::io::Result<bool> {
    let segments: Vec<String> = relative
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let mut source = source.to_path_buf();
    let mut target = target.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        source.push(segment);
        target.push(segment);
        let last = index + 1 == segments.len();
        match std::fs::read_link(&target) {
            Ok(link) => {
                let parent = target.parent().unwrap_or(Path::new("/"));
                if resolve(Some(parent), &link) != source {
                    return Ok(false);
                }
                std::fs::remove_file(&target)?;
                if !last {
                    link_folder(&source, &target, Some(&segments[index + 1]))?;
                }
            }
            Err(_) if !last => std::fs::create_dir_all(&target)?,
            Err(_) => {}
        }
    }
    Ok(true)
}

/// One change at a time per task folder: adds read the record, then write it back.
fn task_folder_lock(project_path: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    locks.retain(|_, lock| Arc::strong_count(lock) > 1);
    locks
        .entry(project_path.to_owned())
        .or_default()
        .clone()
}

fn failure_detail(error: &RpcFailure) -> String {
    match error {
        RpcFailure::Fail(v) | RpcFailure::Die(v) => v["detail"]
            .as_str()
            .or_else(|| v["message"].as_str())
            .unwrap_or("Git failed")
            .to_owned(),
    }
}

/// Whether new worktrees of `project_id` start from the remote's copy of the base branch.
fn starts_from_origin(settings: &Value, project_id: &str) -> bool {
    settings["projectSettingsOverrides"][project_id]["newWorktreesStartFromOrigin"]
        .as_bool()
        .or_else(|| settings["newWorktreesStartFromOrigin"].as_bool())
        .unwrap_or(false)
}

pub fn add_repository(
    bus: &EventBus,
    payload: &Value,
    settings: &Value,
    submodules: Option<&str>,
) -> Result<Value, RpcFailure> {
    const OP: &str = "add-repository";
    let thread_id = text_field(payload, "threadId")?;
    let requested = text_field(payload, "repositoryPath")?;
    let refuse = |detail: String| task_folder_error(OP, detail);
    let thread: Option<String> = bus
        .with_autocommit(|db| {
            db.query_row(
                "SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id=?1 AND deleted_at IS NULL",
                [thread_id],
                |r| r.get(0),
            )
            .optional()
        })
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| refuse("Could not read the thread.".into()))?;
    let thread: Value = thread
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null);
    let (Some(worktree_path), Some(recorded_branch), Some(project_id)) = (
        thread["worktreePath"].as_str(),
        thread["branch"].as_str(),
        thread["projectId"].as_str(),
    ) else {
        return Err(refuse("This thread does not work in a worktree.".into()));
    };
    let start_from_origin = starts_from_origin(settings, project_id);
    let read_task_folder = |target: &str| -> Result<TaskFolder, RpcFailure> {
        bus.with_autocommit(|db| find_task_folder(db, target))
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| task_folder_error("read", "Could not read task folders."))?
            .ok_or_else(|| refuse(format!("\"{target}\" is not inside a task folder.")))
    };
    let found = read_task_folder(worktree_path)?;
    let lock = task_folder_lock(&path_string(&resolve_str(&found.project_path)));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    // Read again under the lock: another add may have landed.
    let task_folder = read_task_folder(&found.root)?;
    // The thread's record lags a rename of its branch, so a checkout says which one it is.
    let checked_out = if task_folder.project_is_worktree {
        Some(task_folder.project_path.clone())
    } else {
        task_folder.repositories.first().map(|r| r.worktree_path.clone())
    };
    let branch = checked_out
        .and_then(|path| current_branch(Path::new(&path)))
        .unwrap_or_else(|| recorded_branch.to_owned());
    if !valid_branch_name(&branch) {
        return Err(refuse(format!("\"{branch}\" is not a branch a worktree can use.")));
    }
    let project = read_project(bus, &task_folder.project_id)
        .map_err(|e| task_folder_error(OP, format!("Could not read the project: {e}")))?
        .ok_or_else(|| refuse(format!("Project {} was not found.", task_folder.project_id)))?;
    let repository_path = resolve_str(requested);
    let Some(folder) = project_folders(&project.workspace_root, &project.tracked)
        .into_iter()
        .find(|candidate| resolve_str(&candidate.path) == repository_path)
    else {
        return Err(refuse(format!(
            "\"{requested}\" is not a tracked folder of the project."
        )));
    };
    if !is_repository(&repository_path) {
        return Err(refuse(format!("\"{requested}\" is not a Git repository.")));
    }
    if is_submodule(&repository_path) {
        return Err(refuse(format!(
            "{} is a submodule, so it comes with its repository.",
            folder.name
        )));
    }
    let repository = path_string(&repository_path);
    if task_folder
        .repositories
        .iter()
        .any(|entry| entry.repository_path == repository)
    {
        return Err(refuse(format!(
            "{} already has a worktree in this thread.",
            folder.name
        )));
    }
    let anchor = resolve_str(&task_folder.anchor);
    if !within(&repository_path, &anchor) {
        return Err(refuse(format!(
            "{} lies outside the folders this thread's worktree was laid out for. Start a new worktree thread to include it.",
            folder.name
        )));
    }
    let relative = repository_path
        .strip_prefix(&anchor)
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let worktree = resolve_str(&task_folder.root).join(&relative);
    let project_root = resolve_str(&task_folder.project_root);
    let inside_linked_project = !task_folder.project_is_worktree
        && within(&repository_path, &project_root)
        && repository_path != project_root;
    let was_linked = inside_linked_project && std::fs::read_link(&worktree).is_ok();
    let opened = if inside_linked_project {
        let relative = repository_path
            .strip_prefix(&project_root)
            .map(Path::to_path_buf)
            .unwrap_or_default();
        open_linked_path(
            &project_root,
            &resolve_str(&task_folder.project_path),
            &relative,
        )
        .map_err(|e| task_folder_error(OP, format!("Could not prepare the folder: {e}")))?
    } else {
        true
    };
    if !opened || occupied(&worktree) {
        return Err(refuse(format!(
            "{} already holds files, so no worktree can go there.",
            worktree.display()
        )));
    }
    // The link the worktree took the place of comes back when the worktree does not stay.
    let relink = || {
        if was_linked {
            let _ = std::fs::remove_dir(&worktree);
            let _ = symlink(&repository_path, &worktree);
        }
    };
    let existing = git(
        &repository_path,
        &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")],
    )
    .is_ok();
    let created = (|| -> Result<(), String> {
        if let Some(parent) = worktree.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if existing {
            // The thread's branch is already there, so it is checked out, not started again.
            crate::vcs_worktree::create_worktree_at(
                &repository,
                &branch,
                None,
                None,
                &worktree,
                submodules,
            )
        } else {
            let (start, base) = repository_start(&repository_path, start_from_origin);
            crate::vcs_worktree::create_worktree_at(
                &repository,
                &start,
                Some(&branch),
                Some(&base),
                &worktree,
                submodules,
            )
        }
        .map_err(|e| failure_detail(&e))
    })();
    if let Err(detail) = created {
        relink();
        return Err(task_folder_error(
            OP,
            format!("Could not create the {} worktree: {detail}", folder.name),
        ));
    }
    let mut updated = task_folder.clone();
    updated.repositories.push(TaskFolderRepository {
        repository_path: repository.clone(),
        worktree_path: path_string(&worktree),
        name: folder.name.clone(),
    });
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let stored = bus.with_autocommit(|db| put_task_folder(db, &updated, &now));
    if !matches!(stored, Ok(Ok(()))) {
        let worktree_str = path_string(&worktree);
        let _ = git(
            &repository_path,
            &["worktree", "remove", "--force", "--", &worktree_str],
        );
        if !existing {
            let _ = git(&repository_path, &["branch", "-D", "--", &branch]);
        }
        relink();
        return Err(task_folder_error("read", "Could not read task folders."));
    }
    Ok(updated.to_json())
}

// ---------------------------------------------------------------------------------------------
// Dispatch

/// Runs one `workspace.*` folder method. Blocking: call from a blocking worker.
pub fn dispatch(
    tag: &str,
    payload: &Value,
    bus: &EventBus,
    settings: &Value,
    submodules: Option<&str>,
) -> Result<Value, RpcFailure> {
    match tag {
        "workspace.listFolders" => {
            let project_id = text_field(payload, "projectId")?;
            let project = read_project(bus, project_id)
                .map_err(|_| folders_error("list", "Failed to read project."))?
                .ok_or_else(|| {
                    folders_error("list", format!("Project {project_id} was not found."))
                })?;
            let folders = project_folders(&project.workspace_root, &project.tracked);
            Ok(json!({"folders": folders.iter().map(classify).collect::<Vec<_>>()}))
        }
        "workspace.scanFolders" => {
            let root = text_field(payload, "workspaceRoot")?;
            if !expand_home(root).is_absolute() {
                return Err(folders_error("scan", format!("Could not read {root}.")));
            }
            scan_folders(root, TRACKED_FOLDERS_MAX)
                .map(|scan| scan.to_json())
                .map_err(|detail| folders_error("scan", detail))
        }
        "workspace.taskFolder" => {
            let target = text_field(payload, "worktreePath")?;
            let found = bus
                .with_autocommit(|db| find_task_folder(db, target))
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| task_folder_error("read", "Could not read task folders."))?;
            Ok(json!({"taskFolder": found.map(|f| f.to_json())}))
        }
        "workspace.addTaskFolderRepository" => add_repository(bus, payload, settings, submodules),
        "workspace.layoutCommands" => layout_commands(bus, text_field(payload, "projectId")?),
        "workspace.approveLayoutCommands" => approve_layout_commands(bus, payload),
        _ => Err(RpcFailure::Die(
            json!({"name":"Error","message":"RPC method is not implemented"}),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn bus() -> EventBus {
        let mut db = Connection::open_in_memory().unwrap();
        crate::migrations::run_ported_migrations(&mut db).unwrap();
        EventBus::new(db, 16)
    }
    fn temp(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(dir).unwrap()
    }
    fn s(path: &Path) -> String {
        path_string(path)
    }
    fn folder(path: &str) -> Value {
        json!({"path": path, "name": "Folder"})
    }
    fn run_git(cwd: &Path, args: &[&str]) {
        let out = Command::new("git").args(args).current_dir(cwd).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
    fn init_repo(path: &Path) {
        fs::create_dir_all(path).unwrap();
        run_git(path, &["init", "-q", "-b", "main"]);
        run_git(path, &["config", "user.email", "test@example.com"]);
        run_git(path, &["config", "user.name", "Test"]);
        fs::write(path.join("file"), "x").unwrap();
        run_git(path, &["add", "file"]);
        run_git(path, &["commit", "-q", "-m", "initial"]);
    }
    fn wire(error: RpcFailure) -> Value {
        match error {
            RpcFailure::Fail(v) | RpcFailure::Die(v) => v,
        }
    }
    fn create(bus: &EventBus, id: &str, root: &Path, input: &Value) -> Result<(), String> {
        let tracked = tracked_for_create(&s(root), input)?;
        let result = crate::project_sink::create_project_ordered_with_folders(
            bus,
            crate::project_commands::CreateProject {
                command_id: &format!("create:{id}:{}", uuid::Uuid::new_v4()),
                project_id: id,
                title: "Tracked",
                workspace_root: &s(root),
                scripts: None,
            },
            &tracked.iter().map(TrackedFolder::to_json).collect::<Vec<_>>(),
            &uuid::Uuid::new_v4().to_string(),
            "2026-01-01T00:00:00.000Z",
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(result.receipt.status, "accepted");
        Ok(())
    }
    fn update(bus: &EventBus, id: &str, change: Value) -> Result<Value, String> {
        let receipt = dispatch_project_update(
            bus,
            &format!("update:{}", uuid::Uuid::new_v4()),
            id,
            &change,
            "2026-01-02T00:00:00.000Z",
        )
        .map_err(|e| match e {
            ProjectUpdateError::Invalid(message) => message,
            ProjectUpdateError::Bus(e) => e.to_string(),
        })?;
        if receipt.status != "accepted" {
            return Err(receipt.error.unwrap_or_default());
        }
        Ok(stored(bus, id))
    }
    fn stored(bus: &EventBus, id: &str) -> Value {
        bus.with_autocommit(|db| crate::mcp_projects::read_including_deleted(db, id))
            .unwrap()
            .unwrap()["trackedFolders"]
            .clone()
    }
    fn last_payload(bus: &EventBus, event_type: &str) -> Value {
        let text: String = bus
            .with_autocommit(|db| {
                db.query_row(
                    "SELECT payload_json FROM orchestration_events WHERE event_type=?1 ORDER BY sequence DESC LIMIT 1",
                    [event_type],
                    |r| r.get(0),
                )
            })
            .unwrap()
            .unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn keeps_a_valid_tracked_folder_list_and_refuses_the_others() {
        let work = temp("project-tracked");
        fs::create_dir_all(work.join("app/packages/web")).unwrap();
        fs::create_dir_all(work.join("api")).unwrap();
        fs::write(work.join("notes.txt"), "not a folder\n").unwrap();
        let w = s(&work);
        let too_many: Vec<Value> = (0..129).map(|i| folder(&format!("/work/other/{i}"))).collect();
        let invalid: Vec<(&str, Value)> = vec![
            ("relative", json!([folder("sibling")])),
            ("own-folder", json!([folder(&format!("{w}/app/"))])),
            ("parent", json!([folder(&w)])),
            ("duplicate", json!([folder(&format!("{w}/api")), folder(&format!("{w}/api/"))])),
            ("too-many", Value::Array(too_many)),
            ("missing", json!([folder(&format!("{w}/gone"))])),
            ("file", json!([folder(&format!("{w}/notes.txt"))])),
        ];
        let bus = bus();
        let root = work.join("app");
        for (key, folders) in &invalid {
            assert!(
                create(&bus, "p", &root, &json!({ "trackedFolders": folders })).is_err(),
                "create {key}"
            );
        }
        let tracked = json!([folder(&format!("{w}/api")), folder(&format!("{w}/app/packages/web"))]);
        create(&bus, "p", &root, &json!({"trackedFolders":[folder(&format!("{w}/api/")), tracked[1]]})).unwrap();
        assert_eq!(stored(&bus, "p"), tracked);
        // The created event carries the list.
        assert_eq!(last_payload(&bus, "project.created")["trackedFolders"], tracked);

        for (key, folders) in &invalid {
            assert!(update(&bus, "p", json!({ "trackedFolders": folders })).is_err(), "update {key}");
        }
        // The kept list is checked against the new folder, and stays as it was when refused.
        assert!(update(&bus, "p", json!({"workspaceRoot": format!("{w}/api")})).is_err());
        assert_eq!(update(&bus, "p", json!({"title":"Renamed"})).unwrap(), tracked);
        // One folder out or in applies to the list the project has, not to one a client read.
        assert_eq!(
            update(&bus, "p", json!({"untrackFolders":[format!("{w}/api/")]})).unwrap(),
            json!([tracked[1]])
        );
        assert_eq!(
            update(&bus, "p", json!({ "trackFolders": tracked })).unwrap(),
            json!([tracked[1], tracked[0]])
        );
        update(&bus, "p", json!({ "trackedFolders": tracked })).unwrap();
        // A folder already tracked may go missing; only one being added has to be there.
        fs::remove_dir_all(work.join("api")).unwrap();
        assert_eq!(update(&bus, "p", json!({ "trackedFolders": tracked })).unwrap(), tracked);
        assert_eq!(update(&bus, "p", json!({"trackedFolders":[]})).unwrap(), json!([]));
        // The meta update event carries the list, even an empty one.
        assert_eq!(last_payload(&bus, "project.meta-updated")["trackedFolders"], json!([]));

        // A moved project lists the repositories of the folder it moved to, without being told.
        let moved = temp("project-moved");
        fs::create_dir_all(moved.join("web/.git")).unwrap();
        assert_eq!(
            update(&bus, "p", json!({"workspaceRoot": s(&moved)})).unwrap(),
            json!([{"path": s(&moved.join("web")), "name": "web", "discovered": true}])
        );
        // An update that names no folders leaves the event without the field.
        update(&bus, "p", json!({"title":"Again"})).unwrap();
        assert!(last_payload(&bus, "project.meta-updated").get("trackedFolders").is_none());
        let _ = fs::remove_dir_all(work);
        let _ = fs::remove_dir_all(moved);
    }

    #[test]
    fn created_event_omits_an_empty_list_and_projects_report_one() {
        let work = temp("project-plain");
        let bus = bus();
        create(&bus, "p", &work, &json!({})).unwrap();
        assert!(last_payload(&bus, "project.created").get("trackedFolders").is_none());
        assert_eq!(stored(&bus, "p"), json!([]));
        let _ = fs::remove_dir_all(work);
    }

    #[test]
    fn validates_folder_fields() {
        assert!(valid_folder_fields(&json!({"trackedFolders":[folder("/a")],"untrackFolders":["/b"]})));
        assert!(!valid_folder_fields(&json!({"trackedFolders":[{"path":"/a","name":" "}]})));
        assert!(!valid_folder_fields(&json!({"trackFolders":[{"path":"/a"}]})));
        assert!(!valid_folder_fields(&json!({"untrackFolders":[""]})));
        assert!(!valid_folder_fields(&json!({"trackedFolders":[{"path":"/a","name":"x".repeat(129)}]})));
        assert!(crate::project_update::validate(&json!({"trackFolders":[folder("/a")]})));
        assert!(!crate::project_update::validate(&json!({"trackFolders":"nope"})));
    }

    #[test]
    fn reads_the_project_file_fields_it_uses() {
        let file = parse_project_file(
            r#"{ // comment
              "ignoreRepositories": ["vendor/big"],
              "worktreeLayout": {"create": "  make layout  ", "remove": "make clean"},
            }"#,
        )
        .unwrap();
        assert_eq!(file.ignore_repositories, vec!["vendor/big"]);
        assert_eq!(file.layout_create.as_deref(), Some("make layout"));
        assert_eq!(file.layout_remove.as_deref(), Some("make clean"));
        // A layout without `create`, or a command over the limit, makes the file unusable.
        assert_eq!(parse_project_file(r#"{"worktreeLayout":{"remove":"x"},"ignoreRepositories":["a"]}"#), None);
        let long = "x".repeat(4097);
        assert_eq!(parse_project_file(&json!({"worktreeLayout":{"create":long}}).to_string()), None);
        assert_eq!(parse_project_file(r#"{"worktreeLayout":{"create":"   "}}"#), None);
        assert_eq!(parse_project_file(r#"{"ignoreRepositories":"a"}"#), None);
        assert_eq!(parse_project_file("{}"), Some(ProjectFile::default()));
    }

    #[test]
    fn parses_gitmodules_paths() {
        let text = "[submodule \"a\"]\n\tpath = libs/a/\n\turl = x\n[core]\n\tpath = no\n[submodule \"b\"] path = \"libs/b c\" ; note\n[submodule \"c\"]\n path = long\\\nname\n[Submodule.d]\n\tPATH = d # comment\n";
        assert_eq!(parse_gitmodules_paths(text), vec!["libs/a", "libs/b c", "longname", "d"]);
    }

    #[test]
    fn scans_and_discovers_repositories() {
        let work = temp("workspace-scan");
        fs::create_dir_all(work.join("api/.git")).unwrap();
        fs::create_dir_all(work.join("packages/web/.git")).unwrap();
        fs::create_dir_all(work.join("packages/plain")).unwrap();
        fs::create_dir_all(work.join("node_modules/dep/.git")).unwrap();
        fs::create_dir_all(work.join("vendor/big/.git")).unwrap();
        fs::create_dir_all(work.join("sub/.git")).unwrap();
        fs::create_dir_all(work.join("linked")).unwrap();
        fs::write(work.join("linked/.git"), "gitdir: /elsewhere").unwrap();
        fs::write(work.join(".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n").unwrap();
        let outside = temp("workspace-outside");
        fs::create_dir_all(outside.join(".git")).unwrap();
        fs::write(
            work.join("all.code-workspace"),
            json!({"folders":[{"path":"."},{"path":s(&outside),"name":"Outside"},{"path":"missing"}]}).to_string(),
        )
        .unwrap();
        let scan = scan_folders(&s(&work), TRACKED_FOLDERS_MAX).unwrap();
        let listed: Vec<(String, &str, bool)> = scan
            .folders
            .iter()
            .map(|f| (s(&f.path), f.source, f.is_git_repository))
            .collect();
        assert_eq!(
            listed,
            vec![
                (s(&outside), "code-workspace", true),
                (s(&work.join("api")), "child", true),
                (s(&work.join("packages/web")), "child", true),
                (s(&work.join("vendor/big")), "child", true),
            ]
        );
        assert_eq!(scan.folders[0].name, "Outside");
        assert_eq!(scan.code_workspace_file, Some(work.join("all.code-workspace")));
        assert!(!scan.is_git_repository);
        // Discovery keeps the repositories inside the folder and honours `ignoreRepositories`.
        fs::write(work.join("t3.json"), r#"{"ignoreRepositories":["vendor"]}"#).unwrap();
        let found: Vec<String> = discover_folders(&s(&work)).into_iter().map(|f| f.path).collect();
        assert_eq!(found, vec![s(&work.join("api")), s(&work.join("packages/web"))]);
        // Ignoring the project folder itself finds nothing.
        fs::write(work.join("t3.json"), r#"{"ignoreRepositories":["."]}"#).unwrap();
        assert!(discover_folders(&s(&work)).is_empty());
        assert!(scan_folders(&s(&work.join("nope")), 8).is_err());
        let _ = fs::remove_dir_all(work);
        let _ = fs::remove_dir_all(outside);
    }

    #[test]
    fn lists_and_scans_folders_over_rpc() {
        let work = temp("workspace-list");
        fs::create_dir_all(work.join("api/.git")).unwrap();
        let extra = temp("workspace-extra");
        let bus = bus();
        create(&bus, "p", &work, &json!({"trackedFolders":[{"path":s(&extra),"name":"Extra"}]})).unwrap();
        fs::remove_dir_all(&extra).unwrap();
        let call = |tag: &str, payload: Value| dispatch(tag, &payload, &bus, &json!({}), None).map_err(wire);
        assert_eq!(
            call("workspace.listFolders", json!({"projectId":"p"})).unwrap(),
            json!({"folders":[
                {"path":s(&work.join("api")),"name":"api","discovered":true,"state":"git"},
                {"path":s(&extra),"name":"Extra","state":"missing"},
            ]})
        );
        assert_eq!(
            call("workspace.listFolders", json!({"projectId":"nope"})).unwrap_err(),
            json!({"_tag":"WorkspaceFoldersError","operation":"list","detail":"Project nope was not found."})
        );
        assert_eq!(call("workspace.scanFolders", json!({"workspaceRoot":"relative"})).unwrap_err()["operation"], "scan");
        let scanned = call("workspace.scanFolders", json!({"workspaceRoot":s(&work)})).unwrap();
        assert_eq!(scanned["folders"][0]["name"], "api");
        assert_eq!(scanned["codeWorkspaceFile"], Value::Null);
        assert_eq!(scanned["workspaceRoot"], s(&work));
        assert!(call("workspace.listFolders", json!({})).is_err());
        let _ = fs::remove_dir_all(work);
    }

    #[test]
    fn approves_layout_commands_by_their_exact_text() {
        let work = temp("workspace-layout");
        let bus = bus();
        create(&bus, "p", &work, &json!({})).unwrap();
        let call = |tag: &str, payload: Value| dispatch(tag, &payload, &bus, &json!({}), None).map_err(wire);
        assert_eq!(call("workspace.layoutCommands", json!({"projectId":"p"})).unwrap(), json!({"commands":[]}));
        fs::write(work.join("t3.json"), r#"{"worktreeLayout":{"create":" ./layout.sh ","remove":"./down.sh"}}"#).unwrap();
        assert_eq!(
            call("workspace.layoutCommands", json!({"projectId":"p"})).unwrap(),
            json!({"commands":[
                {"kind":"create","command":"./layout.sh","approved":false},
                {"kind":"remove","command":"./down.sh","approved":false},
            ]})
        );
        let approved = call(
            "workspace.approveLayoutCommands",
            json!({"projectId":"p","approvals":[{"kind":"create","command":"./layout.sh"},{"kind":"remove","command":"./other.sh"}]}),
        )
        .unwrap();
        assert_eq!(approved["commands"][0]["approved"], true);
        assert_eq!(approved["commands"][1]["approved"], false);
        // A file that changed since is not approved unseen.
        fs::write(work.join("t3.json"), r#"{"worktreeLayout":{"create":"./layout.sh --all"}}"#).unwrap();
        assert_eq!(call("workspace.layoutCommands", json!({"projectId":"p"})).unwrap()["commands"][0]["approved"], false);
        fs::write(work.join("t3.json"), r#"{"worktreeLayout":{"create":"./layout.sh"}}"#).unwrap();
        assert_eq!(call("workspace.layoutCommands", json!({"projectId":"p"})).unwrap()["commands"][0]["approved"], true);
        // Null withdraws.
        let withdrawn = call("workspace.approveLayoutCommands", json!({"projectId":"p","approvals":[{"kind":"create","command":null}]})).unwrap();
        assert_eq!(withdrawn["commands"][0]["approved"], false);
        assert_eq!(
            call("workspace.layoutCommands", json!({"projectId":"nope"})).unwrap_err(),
            json!({"_tag":"TaskFolderError","operation":"read","detail":"Project nope was not found."})
        );
        assert!(call("workspace.approveLayoutCommands", json!({"projectId":"p","approvals":[{"kind":"other","command":"x"}]})).is_err());
        assert!(call("workspace.approveLayoutCommands", json!({"projectId":"p","approvals":[{"kind":"create"}]})).is_err());
        let long = "x".repeat(4097);
        assert!(call("workspace.approveLayoutCommands", json!({"projectId":"p","approvals":[{"kind":"create","command":long}]})).is_err());
        let _ = fs::remove_dir_all(work);
    }

    #[cfg(unix)]
    #[test]
    fn finds_a_task_folder_by_either_spelling() {
        let work = temp("workspace-task");
        let root = work.join("tasks/feature");
        fs::create_dir_all(root.join("app/src")).unwrap();
        std::os::unix::fs::symlink(work.join("tasks"), work.join("alias")).unwrap();
        let bus = bus();
        let folder = TaskFolder {
            root: s(&work.join("alias/feature")),
            project_id: "p".into(),
            project_root: "/projects/app".into(),
            anchor: "/projects".into(),
            project_path: s(&work.join("alias/feature/app")),
            project_is_worktree: true,
            repositories: vec![TaskFolderRepository {
                repository_path: "/projects/lib".into(),
                worktree_path: s(&work.join("alias/feature/lib")),
                name: "lib".into(),
            }],
        };
        bus.with_autocommit(|db| put_task_folder(db, &folder, "now")).unwrap().unwrap();
        let call = |payload: Value| dispatch("workspace.taskFolder", &payload, &bus, &json!({}), None).map_err(wire);
        for target in [root.join("app/src"), work.join("alias/feature/app"), work.join("alias/feature/missing/deeper")] {
            assert_eq!(
                call(json!({"worktreePath":s(&target)})).unwrap(),
                json!({"taskFolder": folder.to_json()}),
                "{}",
                target.display()
            );
        }
        assert_eq!(call(json!({"worktreePath":s(&work)})).unwrap(), json!({"taskFolder": null}));
        assert_eq!(call(json!({"worktreePath":"relative/path"})).unwrap(), json!({"taskFolder": null}));
        let _ = fs::remove_dir_all(work);
    }

    #[test]
    fn adds_a_tracked_repository_to_a_task_folder() {
        let work = temp("workspace-add");
        let project = work.join("projects/app");
        let lib = work.join("projects/lib");
        let elsewhere = work.join("elsewhere/tool");
        init_repo(&project);
        init_repo(&lib);
        init_repo(&elsewhere);
        let bus = bus();
        create(&bus, "p", &project, &json!({"trackedFolders":[
            {"path":s(&lib),"name":"lib"},
            {"path":s(&elsewhere),"name":"tool"},
        ]}))
        .unwrap();
        let task_root = work.join("worktrees/feature");
        let project_path = task_root.join("app");
        fs::create_dir_all(&task_root).unwrap();
        run_git(&project, &["worktree", "add", "-q", "-b", "feature", "--", &s(&project_path)]);
        let folder = TaskFolder {
            root: s(&task_root),
            project_id: "p".into(),
            project_root: s(&project),
            anchor: s(&work.join("projects")),
            project_path: s(&project_path),
            project_is_worktree: true,
            repositories: vec![],
        };
        bus.with_autocommit(|db| {
            put_task_folder(db, &folder, "now").unwrap();
            for (id, payload) in [
                ("t", json!({"projectId":"p","worktreePath":s(&project_path),"branch":"feature"})),
                ("local", json!({"projectId":"p","worktreePath":null,"branch":null})),
            ] {
                db.execute(
                    "INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES (?1,'p','t','codex','full-access','default','x','x',?2)",
                    params![id, payload.to_string()],
                )
                .unwrap();
            }
        })
        .unwrap();
        let call = |payload: Value| {
            dispatch("workspace.addTaskFolderRepository", &payload, &bus, &json!({}), None).map_err(wire)
        };
        let added = call(json!({"threadId":"t","repositoryPath":s(&lib)})).unwrap();
        let worktree = task_root.join("lib");
        assert_eq!(
            added["repositories"],
            json!([{"repositoryPath":s(&lib),"worktreePath":s(&worktree),"name":"lib"}])
        );
        assert_eq!(current_branch(&worktree).as_deref(), Some("feature"));
        // The record persisted, so the next read sees the repository.
        let found = bus.with_autocommit(|db| find_task_folder(db, &s(&worktree))).unwrap().unwrap().unwrap();
        assert_eq!(found.repositories.len(), 1);
        let refused = |payload: Value| {
            let error = call(payload).unwrap_err();
            assert_eq!(error["_tag"], "TaskFolderError");
            assert_eq!(error["operation"], "add-repository");
            error["detail"].as_str().unwrap().to_owned()
        };
        assert_eq!(refused(json!({"threadId":"t","repositoryPath":s(&lib)})), "lib already has a worktree in this thread.");
        assert!(refused(json!({"threadId":"t","repositoryPath":s(&elsewhere)})).contains("lies outside the folders"));
        assert!(refused(json!({"threadId":"t","repositoryPath":"/not/tracked"})).contains("is not a tracked folder"));
        assert_eq!(refused(json!({"threadId":"local","repositoryPath":s(&lib)})), "This thread does not work in a worktree.");
        assert!(call(json!({"threadId":"t"})).is_err());
        // A branch the repository already has is checked out, not started again.
        let pinned = work.join("projects/pinned");
        init_repo(&pinned);
        run_git(&pinned, &["branch", "feature"]);
        let feature_head = git(&pinned, &["rev-parse", "feature"]).unwrap();
        fs::write(pinned.join("later"), "y").unwrap();
        run_git(&pinned, &["add", "later"]);
        run_git(&pinned, &["commit", "-q", "-m", "later"]);
        update(&bus, "p", json!({"trackFolders":[{"path":s(&pinned),"name":"pinned"}]})).unwrap();
        call(json!({"threadId":"t","repositoryPath":s(&pinned)})).unwrap();
        let checkout = task_root.join("pinned");
        assert_eq!(current_branch(&checkout).as_deref(), Some("feature"));
        assert_eq!(git(&checkout, &["rev-parse", "HEAD"]).unwrap(), feature_head);
        let _ = fs::remove_dir_all(work);
    }

    #[cfg(unix)]
    #[test]
    fn adds_a_repository_inside_a_linked_project_folder() {
        let work = temp("workspace-linked");
        let project = work.join("app");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("README"), "readme").unwrap();
        let core = project.join("libs/core");
        let util = project.join("libs/util");
        init_repo(&core);
        init_repo(&util);
        fs::create_dir_all(project.join("libs/docs")).unwrap();
        let bus = bus();
        create(&bus, "p", &project, &json!({})).unwrap();
        // The project folder is not a repository: its task folder links to its entries.
        let task_root = work.join("worktrees/feature");
        fs::create_dir_all(&task_root).unwrap();
        for name in ["README", "libs"] {
            std::os::unix::fs::symlink(project.join(name), task_root.join(name)).unwrap();
        }
        let folder = TaskFolder {
            root: s(&task_root),
            project_id: "p".into(),
            project_root: s(&project),
            anchor: s(&project),
            project_path: s(&task_root),
            project_is_worktree: false,
            repositories: vec![],
        };
        bus.with_autocommit(|db| {
            put_task_folder(db, &folder, "now").unwrap();
            db.execute(
                "INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) VALUES ('t','p','t','codex','full-access','default','x','x',?1)",
                [json!({"projectId":"p","worktreePath":s(&task_root),"branch":"feature"}).to_string()],
            )
            .unwrap();
        })
        .unwrap();
        let call = |payload: Value| {
            dispatch("workspace.addTaskFolderRepository", &payload, &bus, &json!({}), None).map_err(wire)
        };
        call(json!({"threadId":"t","repositoryPath":s(&core)})).unwrap();
        // The link on the way became a real folder that links its other entries.
        let libs = task_root.join("libs");
        assert!(fs::symlink_metadata(&libs).unwrap().is_dir());
        assert_eq!(fs::read_link(libs.join("util")).unwrap(), util);
        assert_eq!(fs::read_link(libs.join("docs")).unwrap(), project.join("libs/docs"));
        assert_eq!(fs::read_link(task_root.join("README")).unwrap(), project.join("README"));
        assert_eq!(current_branch(&libs.join("core")).as_deref(), Some("feature"));
        // A worktree Git refuses leaves the link it replaced in place.
        run_git(&util, &["checkout", "-q", "-b", "feature"]);
        let error = call(json!({"threadId":"t","repositoryPath":s(&util)})).unwrap_err();
        assert!(error["detail"].as_str().unwrap().starts_with("Could not create the util worktree"), "{error}");
        assert_eq!(fs::read_link(libs.join("util")).unwrap(), util);
        let found = bus.with_autocommit(|db| find_task_folder(db, &s(&task_root))).unwrap().unwrap().unwrap();
        assert_eq!(found.repositories.len(), 1);
        let _ = fs::remove_dir_all(work);
    }

    #[test]
    fn starts_a_new_branch_from_the_fetched_remote_base() {
        let work = temp("workspace-origin");
        let upstream = work.join("upstream");
        init_repo(&upstream);
        let clone = work.join("clone");
        run_git(&work, &["clone", "-q", "--", &s(&upstream), &s(&clone)]);
        fs::write(upstream.join("ahead"), "z").unwrap();
        run_git(&upstream, &["add", "ahead"]);
        run_git(&upstream, &["commit", "-q", "-m", "ahead"]);
        let remote_head = git(&upstream, &["rev-parse", "HEAD"]).unwrap();
        let (start, base) = repository_start(&clone, true);
        assert_eq!(format!("{start}\n"), remote_head);
        assert_eq!(base, "refs/remotes/origin/main");
        assert_eq!(repository_start(&clone, false), ("main".to_owned(), "main".to_owned()));
        let _ = fs::remove_dir_all(work);
    }

    #[test]
    fn merges_found_before_added_within_the_limit() {
        let found: Vec<TrackedFolder> = (0..TRACKED_FOLDERS_MAX)
            .map(|i| TrackedFolder { path: format!("/p/{i}"), name: format!("{i}"), discovered: true })
            .collect();
        let added = vec![
            TrackedFolder { path: "/x".into(), name: "x".into(), discovered: false },
            TrackedFolder { path: "/p/0".into(), name: "dup".into(), discovered: false },
        ];
        let merged = merge_project_folders(&found, &added);
        assert_eq!(merged.len(), TRACKED_FOLDERS_MAX);
        assert_eq!(merged.last().unwrap().path, "/x");
        assert_eq!(merged[0].path, "/p/0");
        assert!(merged[0].discovered);
    }
}
