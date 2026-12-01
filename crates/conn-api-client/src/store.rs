//! The API panel's saved requests, per project (persisted), and the last response per request
//! (this session only: bodies can be large).
//!
//! Port of Conn's `apps/web/src/api/apiRequestStore.ts`, plus the pure parts of
//! `ApiPanel.tsx` (selection, duplicate, building the request to send) and
//! `ApiRequestEditor.tsx` (header rows, bodyless methods).

use std::collections::hash_map::RandomState;
use std::collections::{BTreeMap, HashMap};
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use super::{ApiHeader, ApiRequest, ApiResponse};

/// The methods the method menu offers.
pub const API_METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/// The URL field's placeholder.
pub const URL_PLACEHOLDER: &str = "https://app.test/api/users";
/// The body field's placeholder.
pub const BODY_PLACEHOLDER: &str = "{\n  \"name\": \"value\"\n}";
/// Conn's `localStorage` key for the persisted store.
pub const STORAGE_KEY: &str = "t3code:api-requests:v1";
/// The persisted format's version.
pub const STORAGE_VERSION: u32 = 1;

/// A name/value row that can be switched off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiHeaderRow {
    pub id: String,
    pub name: String,
    pub value: String,
    pub enabled: bool,
}

impl ApiHeaderRow {
    /// An enabled row with a fresh id.
    pub fn new(name: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            id: new_row_id(),
            name: name.into(),
            value: value.into(),
            enabled: true,
        }
    }

    /// The empty row "Add header" appends.
    pub fn empty() -> Self {
        Self::new("", "")
    }

    /// Counts toward the Headers tab and is sent.
    pub fn is_active(&self) -> bool {
        self.enabled && !self.name.trim().is_empty()
    }
}

/// One saved request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiRequestDraft {
    pub id: String,
    pub method: String,
    pub url: String,
    pub headers: Vec<ApiHeaderRow>,
    pub body: String,
    /// The web API Client's body mode (`json`, `raw`, `form`, `none`); the native panel keeps it.
    #[serde(default, rename = "bodyMode", skip_serializing_if = "Option::is_none")]
    pub body_mode: Option<String>,
    /// The web API Client's query rows, disabled ones included (the URL holds only enabled ones).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Vec<ApiHeaderRow>>,
}

impl ApiRequestDraft {
    /// New requests ask for JSON and opt in to the toolbar header, so Laravel data comes back.
    /// The URL is the project's app URL with one trailing slash, or empty.
    pub fn new(base_url: Option<&str>) -> Self {
        let url = match base_url {
            Some(base) if !base.is_empty() => format!("{}/", base.trim_end_matches('/')),
            _ => String::new(),
        };
        Self {
            id: new_row_id(),
            method: "GET".to_owned(),
            url,
            headers: vec![
                ApiHeaderRow::new("Accept", "application/json"),
                ApiHeaderRow::new("X-Toolbar", "1"),
            ],
            body: String::new(),
            body_mode: None,
            params: None,
        }
    }

    /// `GET /api/users`: the method and the URL's path, for menus and tab titles.
    pub fn label(&self) -> String {
        api_request_label(&self.method, &self.url)
    }

    /// A copy with fresh ids, for "Duplicate".
    pub fn duplicate(&self) -> Self {
        Self {
            id: new_row_id(),
            headers: self
                .headers
                .iter()
                .map(|row| ApiHeaderRow {
                    id: new_row_id(),
                    ..row.clone()
                })
                .collect(),
            ..self.clone()
        }
    }

    /// The count on the Headers tab.
    pub fn enabled_header_count(&self) -> usize {
        self.headers.iter().filter(|row| row.is_active()).count()
    }

    /// GET and HEAD send no body; the Body tab says so.
    pub fn is_bodyless(&self) -> bool {
        self.method == "GET" || self.method == "HEAD"
    }

    /// The Body tab's text for a bodyless method.
    pub fn bodyless_notice(&self) -> String {
        format!("{} requests send no body.", self.method)
    }

    /// The Send button needs a URL.
    pub fn can_send(&self) -> bool {
        !self.url.trim().is_empty()
    }

    /// What the panel sends: trimmed URL, active headers only, no body when empty.
    pub fn to_request(&self) -> ApiRequest {
        ApiRequest {
            method: self.method.clone(),
            url: self.url.trim().to_owned(),
            headers: self
                .headers
                .iter()
                .filter(|row| row.is_active())
                .map(|row| ApiHeader::new(row.name.trim(), row.value.clone()))
                .collect::<Vec<_>>(),
            body: (!self.body.is_empty()).then(|| self.body.clone()),
            timeout_ms: None,
        }
        .with_body_mode(self.body_mode.as_deref(), self.is_bodyless())
    }
}

trait WithBodyMode {
    fn with_body_mode(self, mode: Option<&str>, bodyless: bool) -> Self;
}

impl WithBodyMode for ApiRequest {
    /// The web API Client's body modes, as its request builder applies them: `none` and bodyless
    /// methods send no body, `json`/`form` add their Content-Type unless a header sets one. A
    /// request saved with no mode (native, legacy) sends its body and headers as they are.
    fn with_body_mode(mut self, mode: Option<&str>, bodyless: bool) -> Self {
        let Some(mode) = mode else {
            return self;
        };
        if bodyless || mode == "none" {
            self.body = None;
            return self;
        }
        let content_type = match mode {
            "json" => "application/json",
            "form" => "application/x-www-form-urlencoded",
            _ => return self,
        };
        let has_type = self
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("content-type"));
        if self.body.is_some() && !has_type {
            self.headers
                .push(ApiHeader::new("Content-Type", content_type));
        }
        self
    }
}

/// `GET /api/users?page=2`: the method and the URL's path and query; the URL as typed when it
/// does not parse yet, and `New request` when it is empty.
pub fn api_request_label(method: &str, url: &str) -> String {
    let mut path = url.trim().to_owned();
    if let Ok(parsed) = url::Url::parse(&path) {
        path = match parsed.query() {
            Some(query) if !query.is_empty() => format!("{}?{query}", parsed.path()),
            _ => parsed.path().to_owned(),
        };
    }
    if path.is_empty() {
        path = "New request".to_owned();
    }
    format!("{method} {path}")
}

/// An 8-character base-36 id, like Conn's `newRowId`.
pub fn new_row_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    let mut value = hasher.finish();
    let mut id = String::with_capacity(8);
    for _ in 0..8 {
        let digit = u32::try_from(value % 36).unwrap_or_default();
        id.push(char::from_digit(digit, 36).unwrap_or('0'));
        value /= 36;
    }
    id
}

/// Changes to a request; `None` keeps the field. The id never changes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ApiRequestPatch {
    pub method: Option<String>,
    pub url: Option<String>,
    pub headers: Option<Vec<ApiHeaderRow>>,
    pub body: Option<String>,
}

/// One project's saved requests.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiProjectRequests {
    pub requests: Vec<ApiRequestDraft>,
    pub selected_id: Option<String>,
}

impl ApiProjectRequests {
    /// The selected request, else the first one.
    pub fn selected(&self) -> Option<&ApiRequestDraft> {
        self.selected_id
            .as_deref()
            .and_then(|id| self.requests.iter().find(|request| request.id == id))
            .or_else(|| self.requests.first())
    }
}

/// The last response for a request, and whether a send is running.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ApiResult {
    pub response: Option<ApiResponse>,
    pub sending: bool,
}

/// All projects' requests plus this session's results.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ApiRequestStore {
    /// Keyed by Conn's project key (such as `env:/repo`).
    pub by_project_key: BTreeMap<String, ApiProjectRequests>,
    /// Keyed by request id; never persisted.
    pub results: HashMap<String, ApiResult>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedState {
    #[serde(default)]
    by_project_key: BTreeMap<String, ApiProjectRequests>,
}

/// Zustand `persist`'s envelope, so Conn's stored value reads as is.
#[derive(Serialize, Deserialize)]
struct Persisted {
    state: PersistedState,
    #[serde(default)]
    version: u32,
}

impl ApiRequestStore {
    pub fn project(&self, project_key: &str) -> Option<&ApiProjectRequests> {
        self.by_project_key.get(project_key)
    }

    /// The request the panel shows: the selected one, else the first.
    pub fn selected(&self, project_key: &str) -> Option<&ApiRequestDraft> {
        self.project(project_key)?.selected()
    }

    pub fn result(&self, request_id: &str) -> Option<&ApiResult> {
        self.results.get(request_id)
    }

    /// Seeds a project that has no requests with a first one, as the panel does on open.
    pub fn ensure_request(&mut self, project_key: &str, base_url: Option<&str>) {
        let empty = self
            .project(project_key)
            .is_none_or(|project| project.requests.is_empty());
        if empty {
            self.add(project_key, ApiRequestDraft::new(base_url));
        }
    }

    /// Appends a request and selects it.
    pub fn add(&mut self, project_key: &str, request: ApiRequestDraft) {
        let project = self.project_mut(project_key);
        project.selected_id = Some(request.id.clone());
        project.requests.push(request);
    }

    pub fn change(&mut self, project_key: &str, id: &str, patch: ApiRequestPatch) {
        let project = self.project_mut(project_key);
        if let Some(request) = project.requests.iter_mut().find(|request| request.id == id) {
            if let Some(method) = patch.method {
                request.method = method;
            }
            if let Some(url) = patch.url {
                request.url = url;
            }
            if let Some(headers) = patch.headers {
                request.headers = headers;
            }
            if let Some(body) = patch.body {
                request.body = body;
            }
        }
    }

    pub fn select(&mut self, project_key: &str, id: &str) {
        self.project_mut(project_key).selected_id = Some(id.to_owned());
    }

    /// Removes a request and its result. When it was selected, its neighbour (the next one,
    /// else the previous) becomes selected.
    pub fn remove(&mut self, project_key: &str, id: &str) {
        self.results.remove(id);
        let project = self.project_mut(project_key);
        let index = project.requests.iter().position(|request| request.id == id);
        project.requests.retain(|request| request.id != id);
        if project.selected_id.as_deref() == Some(id) {
            let neighbour = index.and_then(|index| {
                let last = project.requests.len().checked_sub(1)?;
                project.requests.get(index.min(last))
            });
            project.selected_id = neighbour.map(|request| request.id.clone());
        }
    }

    pub fn set_result(&mut self, id: &str, result: ApiResult) {
        self.results.insert(id.to_owned(), result);
    }

    /// Marks the selected request as sending (keeping its last response) and returns its id
    /// and the request to send, or `None` when there is nothing to send or a send is running.
    pub fn begin_send(&mut self, project_key: &str) -> Option<(String, ApiRequest)> {
        let draft = self.selected(project_key)?;
        let (id, request) = (draft.id.clone(), draft.to_request());
        let previous = self.results.get(&id);
        if previous.is_some_and(|result| result.sending) {
            return None;
        }
        let response = previous.and_then(|result| result.response.clone());
        self.set_result(
            &id,
            ApiResult {
                response,
                sending: true,
            },
        );
        Some((id, request))
    }

    /// Stores a finished send's response.
    pub fn finish_send(&mut self, id: &str, response: ApiResponse) {
        self.set_result(
            id,
            ApiResult {
                response: Some(response),
                sending: false,
            },
        );
    }

    /// The persisted JSON (requests only), in Conn's `persist` envelope.
    pub fn to_persisted_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(&Persisted {
            state: PersistedState {
                by_project_key: self.by_project_key.clone(),
            },
            version: STORAGE_VERSION,
        })
    }

    /// Reads [`Self::to_persisted_json`] output (or Conn's stored value). Another version
    /// starts empty, as Conn has no migration for it.
    pub fn from_persisted_json(json: &str) -> Result<Self, serde_json::Error> {
        let persisted: Persisted = serde_json::from_str(json)?;
        if persisted.version != STORAGE_VERSION {
            return Ok(Self::default());
        }
        Ok(Self {
            by_project_key: persisted.state.by_project_key,
            results: HashMap::new(),
        })
    }

    fn project_mut(&mut self, project_key: &str) -> &mut ApiProjectRequests {
        self.by_project_key
            .entry(project_key.to_owned())
            .or_default()
    }
}

/// Where the desktop app keeps every project's saved requests.
pub fn default_store_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Application Support/conn-gpui/api-requests.json"))
}

/// Holds an exclusive advisory lock on `<file>.lock` across processes (each app process and
/// the web bridge) for one read or read-modify-replace of the store file.
fn lock_store(path: &Path) -> io::Result<std::fs::File> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_extension("json.lock"))?;
    lock.lock()?;
    Ok(lock)
}

fn read_store_file(path: &Path) -> io::Result<Option<ApiRequestStore>> {
    match std::fs::read_to_string(path) {
        Ok(json) => ApiRequestStore::from_persisted_json(&json)
            .map(Some)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Reads the whole store file; a missing or unreadable file reads as empty.
pub fn load_store_file(path: &Path) -> ApiRequestStore {
    let Ok(_lock) = lock_store(path) else {
        return ApiRequestStore::default();
    };
    read_store_file(path).ok().flatten().unwrap_or_default()
}

/// One project's saved requests from the store file.
pub fn read_project_from_file(path: &Path, project_key: &str) -> Option<ApiProjectRequests> {
    load_store_file(path).by_project_key.remove(project_key)
}

/// Three-way merge by request id: `mine` is the writer's copy, `base` what it last read, and
/// `current` what the file holds now. Requests the writer left as they were in `base` take
/// `current`'s version (another surface's edit or delete); the writer's own edits, adds and
/// deletes win; requests another surface added stay.
#[must_use]
pub fn merge_project(
    base: Option<&ApiProjectRequests>,
    current: Option<&ApiProjectRequests>,
    mine: ApiProjectRequests,
) -> ApiProjectRequests {
    let find = |project: Option<&ApiProjectRequests>, id: &str| {
        project.and_then(|p| p.requests.iter().find(|r| r.id == id).cloned())
    };
    let mut requests = Vec::new();
    for request in &mine.requests {
        let untouched = find(base, &request.id).is_some_and(|b| b == *request);
        if untouched {
            if let Some(theirs) = find(current, &request.id) {
                requests.push(theirs);
            }
        } else {
            requests.push(request.clone());
        }
    }
    if let Some(current) = current {
        for theirs in &current.requests {
            let known =
                mine.requests.iter().any(|r| r.id == theirs.id) || find(base, &theirs.id).is_some();
            if !known {
                requests.push(theirs.clone());
            }
        }
    }
    let has = |id: &Option<String>| {
        id.as_deref()
            .filter(|id| requests.iter().any(|r| r.id == *id))
            .map(str::to_owned)
    };
    // A selection the writer left as it was in `base` yields to another writer's.
    let mine_selected = base
        .is_none_or(|b| b.selected_id != mine.selected_id)
        .then(|| has(&mine.selected_id))
        .flatten();
    let selected_id = mine_selected
        .or_else(|| current.and_then(|c| has(&c.selected_id)))
        .or_else(|| has(&mine.selected_id))
        .or_else(|| requests.first().map(|r| r.id.clone()));
    ApiProjectRequests {
        requests,
        selected_id,
    }
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Merges `mine` into `project_key`'s requests (see [`merge_project`]) and atomically replaces
/// the file, under a cross-process lock; other projects are untouched and an unparsable file is
/// left alone. Returns what the file now holds for the project.
pub fn write_project_to_file(
    path: &Path,
    project_key: &str,
    base: Option<&ApiProjectRequests>,
    mine: ApiProjectRequests,
) -> io::Result<ApiProjectRequests> {
    let _lock = lock_store(path)?;
    let mut store = read_store_file(path)?.unwrap_or_default();
    let merged = merge_project(base, store.by_project_key.get(project_key), mine);
    store
        .by_project_key
        .insert(project_key.to_owned(), merged.clone());
    let json = store.to_persisted_json().map_err(io::Error::other)?;
    let tmp = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROJECT: &str = "env:/repo";

    #[test]
    fn starts_new_requests_at_the_app_url_asking_for_json_and_the_toolbar_header() {
        let request = ApiRequestDraft::new(Some("https://app.test"));
        assert_eq!(request.url, "https://app.test/", "app URL with a slash");
        assert_eq!(
            ApiRequestDraft::new(Some("https://app.test//")).url,
            "https://app.test/",
            "one trailing slash"
        );
        assert_eq!(ApiRequestDraft::new(None).url, "", "no app URL");
        assert_eq!(request.method, "GET", "GET");
        let headers: Vec<String> = request
            .headers
            .iter()
            .map(|row| format!("{}: {}", row.name, row.value))
            .collect();
        assert_eq!(
            headers,
            ["Accept: application/json", "X-Toolbar: 1"],
            "default headers"
        );
        assert!(request.headers.iter().all(|row| row.enabled), "enabled");
    }

    #[test]
    fn labels_a_request_by_method_and_path() {
        assert_eq!(
            api_request_label("POST", "https://app.test/api/users?page=2"),
            "POST /api/users?page=2",
            "path and query"
        );
        assert_eq!(api_request_label("GET", ""), "GET New request", "empty");
        assert_eq!(api_request_label("GET", " /api "), "GET /api", "typed path");
        assert_eq!(
            api_request_label("GET", "https://app.test/?"),
            "GET /",
            "empty query"
        );
    }

    #[test]
    fn selects_the_neighbour_when_the_selected_request_is_deleted() {
        let mut store = ApiRequestStore::default();
        let first = ApiRequestDraft::new(None);
        let second = ApiRequestDraft::new(None);
        store.add(PROJECT, first.clone());
        store.add(PROJECT, second.clone());
        store.set_result(&second.id, ApiResult::default());
        store.remove(PROJECT, &second.id);
        let project = store.project(PROJECT).expect("project exists");
        let ids: Vec<&str> = project.requests.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, [first.id.as_str()], "second removed");
        assert_eq!(
            project.selected_id.as_deref(),
            Some(first.id.as_str()),
            "neighbour"
        );
        assert!(store.result(&second.id).is_none(), "result removed");
    }

    #[test]
    fn removing_picks_the_next_request_and_keeps_other_selections() {
        let mut store = ApiRequestStore::default();
        let [a, b, c] = [(); 3].map(|()| ApiRequestDraft::new(None));
        for request in [&a, &b, &c] {
            store.add(PROJECT, request.clone());
        }
        store.select(PROJECT, &b.id);
        store.remove(PROJECT, &b.id);
        assert_eq!(
            store.selected(PROJECT).map(|r| &r.id),
            Some(&c.id),
            "next one"
        );
        store.remove(PROJECT, &a.id);
        assert_eq!(store.selected(PROJECT).map(|r| &r.id), Some(&c.id), "kept");
        store.remove(PROJECT, &c.id);
        assert_eq!(
            store.project(PROJECT).and_then(|p| p.selected_id.clone()),
            None,
            "none"
        );
    }

    #[test]
    fn changes_keep_the_id_and_unset_fields() {
        let mut store = ApiRequestStore::default();
        store.ensure_request(PROJECT, Some("https://app.test"));
        store.ensure_request(PROJECT, Some("https://other.test"));
        let id = store
            .selected(PROJECT)
            .map(|r| r.id.clone())
            .expect("seeded");
        store.change(
            PROJECT,
            &id,
            ApiRequestPatch {
                method: Some("POST".to_owned()),
                body: Some("{}".to_owned()),
                ..ApiRequestPatch::default()
            },
        );
        let request = store.selected(PROJECT).expect("selected");
        assert_eq!(
            store.project(PROJECT).map(|p| p.requests.len()),
            Some(1),
            "seeded once"
        );
        assert_eq!(
            (request.id.as_str(), request.method.as_str()),
            (id.as_str(), "POST"),
            "patched"
        );
        assert_eq!(request.url, "https://app.test/", "url kept");
    }

    #[test]
    fn falls_back_to_the_first_request_when_the_selection_is_gone() {
        let first = ApiRequestDraft::new(None);
        let project = ApiProjectRequests {
            requests: vec![first.clone()],
            selected_id: Some("missing".to_owned()),
        };
        assert_eq!(project.selected().map(|r| &r.id), Some(&first.id), "first");
    }

    #[test]
    fn builds_the_request_to_send_from_active_rows() {
        let mut draft = ApiRequestDraft::new(Some("https://app.test"));
        draft.url = "  https://app.test/api  ".to_owned();
        draft.headers.push(ApiHeaderRow {
            enabled: false,
            ..ApiHeaderRow::new("X-Off", "1")
        });
        draft.headers.push(ApiHeaderRow::new("  ", "blank"));
        draft.headers.push(ApiHeaderRow::new(" X-Pad ", " v "));
        let request = draft.to_request();
        assert_eq!(request.url, "https://app.test/api", "trimmed URL");
        let names: Vec<(&str, &str)> = request
            .headers
            .iter()
            .map(|h| (h.name.as_str(), h.value.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                ("Accept", "application/json"),
                ("X-Toolbar", "1"),
                ("X-Pad", " v ")
            ],
            "active rows, names trimmed"
        );
        assert_eq!(request.body, None, "empty body is null");
        assert_eq!(draft.enabled_header_count(), 3, "tab count");
        assert!(draft.is_bodyless(), "GET");
        assert_eq!(
            draft.bodyless_notice(),
            "GET requests send no body.",
            "notice"
        );
    }

    #[test]
    fn duplicates_with_fresh_ids() {
        let draft = ApiRequestDraft::new(Some("https://app.test"));
        let copy = draft.duplicate();
        assert_ne!(copy.id, draft.id, "new id");
        assert_ne!(copy.headers[0].id, draft.headers[0].id, "new row id");
        assert_eq!(
            (copy.url, copy.headers[0].name.clone()),
            (draft.url, draft.headers[0].name.clone()),
            "same content"
        );
    }

    #[test]
    fn begin_send_keeps_the_last_response_and_refuses_a_second_send() {
        let mut store = ApiRequestStore::default();
        store.ensure_request(PROJECT, Some("https://app.test"));
        let (id, request) = store.begin_send(PROJECT).expect("sends");
        assert_eq!(request.url, "https://app.test/", "request");
        assert!(store.begin_send(PROJECT).is_none(), "already sending");
        let response = ApiResponse::failure("https://app.test/", "x", 0.0);
        store.finish_send(&id, response.clone());
        assert!(store.begin_send(PROJECT).is_some(), "sends again");
        let result = store.result(&id).expect("result");
        assert!(result.sending, "sending");
        assert_eq!(
            result.response.as_ref(),
            Some(&response),
            "last response kept"
        );
    }

    #[test]
    fn persists_requests_but_not_results_in_conns_format() {
        let mut store = ApiRequestStore::default();
        store.ensure_request(PROJECT, Some("https://app.test"));
        let id = store
            .selected(PROJECT)
            .map(|r| r.id.clone())
            .expect("seeded");
        store.set_result(&id, ApiResult::default());
        let json = store.to_persisted_json().expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&json).expect("json");
        assert_eq!(value["version"], 1, "version");
        assert_eq!(
            value["state"]["byProjectKey"][PROJECT]["selectedId"],
            id.as_str(),
            "camelCase"
        );
        let restored = ApiRequestStore::from_persisted_json(&json).expect("reads");
        assert_eq!(restored.by_project_key, store.by_project_key, "round trip");
        assert!(restored.results.is_empty(), "results not persisted");
        let other = ApiRequestStore::from_persisted_json(
            r#"{"state":{"byProjectKey":{"a":{"requests":[],"selectedId":null}}},"version":2}"#,
        )
        .expect("reads");
        assert!(
            other.by_project_key.is_empty(),
            "unknown version starts empty"
        );
    }

    #[test]
    fn row_ids_are_eight_base36_characters_and_differ() {
        let id = new_row_id();
        assert_eq!(id.len(), 8, "length");
        assert!(
            id.chars()
                .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase()),
            "base 36"
        );
        assert_ne!(new_row_id(), new_row_id(), "unique");
    }

    #[test]
    fn writes_one_project_without_touching_the_others() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("nested/api-requests.json");
        assert!(
            read_project_from_file(&path, "a").is_none(),
            "missing file reads empty"
        );
        let mut store = ApiRequestStore::default();
        store.ensure_request("a", Some("https://a.test"));
        store.ensure_request("b", Some("https://b.test"));
        let b = store.project("b").cloned().expect("b");
        let mut a = store.project("a").cloned().expect("a");
        write_project_to_file(&path, "a", None, a.clone()).expect("write a");
        write_project_to_file(&path, "b", None, b.clone()).expect("write b");
        a.requests[0].url = "https://a.test/edited".to_owned();
        a.requests[0].body_mode = Some("form".to_owned());
        let mut off = ApiHeaderRow::new("page", "2");
        off.enabled = false;
        a.requests[0].params = Some(vec![off]);
        write_project_to_file(&path, "a", None, a.clone()).expect("rewrite a");
        assert_eq!(read_project_from_file(&path, "a"), Some(a), "a edited");
        assert_eq!(read_project_from_file(&path, "b"), Some(b), "b kept");

        std::fs::write(&path, "not json").expect("corrupt");
        assert!(
            write_project_to_file(&path, "a", None, ApiProjectRequests::default()).is_err(),
            "an unparsable file is not overwritten"
        );
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "not json");
    }

    #[test]
    fn body_modes_send_what_the_web_client_sends_and_legacy_records_stay_exact() {
        let mut draft = ApiRequestDraft::new(None);
        draft.method = "POST".to_owned();
        draft.headers.clear();
        draft.body = "a=1".to_owned();
        let sent = |d: &ApiRequestDraft| {
            let r = d.to_request();
            let types: Vec<String> = r
                .headers
                .iter()
                .filter(|h| h.name.eq_ignore_ascii_case("content-type"))
                .map(|h| h.value.clone())
                .collect();
            (r.body, types)
        };
        assert_eq!(sent(&draft), (Some("a=1".to_owned()), vec![]), "legacy");
        draft.body_mode = Some("raw".to_owned());
        assert_eq!(sent(&draft), (Some("a=1".to_owned()), vec![]), "raw");
        draft.body_mode = Some("none".to_owned());
        assert_eq!(sent(&draft), (None, vec![]), "none");
        draft.body_mode = Some("form".to_owned());
        assert_eq!(
            sent(&draft),
            (
                Some("a=1".to_owned()),
                vec!["application/x-www-form-urlencoded".to_owned()]
            )
        );
        draft.body_mode = Some("json".to_owned());
        draft
            .headers
            .push(ApiHeaderRow::new("content-type", "text/csv"));
        assert_eq!(
            sent(&draft),
            (Some("a=1".to_owned()), vec!["text/csv".to_owned()]),
            "an explicit header wins"
        );
        draft.method = "GET".to_owned();
        assert_eq!(sent(&draft).0, None, "bodyless with a mode");
    }

    fn project(requests: &[(&str, &str)]) -> ApiProjectRequests {
        ApiProjectRequests {
            requests: requests
                .iter()
                .map(|(id, url)| ApiRequestDraft {
                    id: (*id).to_owned(),
                    url: (*url).to_owned(),
                    headers: Vec::new(),
                    ..ApiRequestDraft::new(None)
                })
                .collect(),
            selected_id: Some(requests[0].0.to_owned()),
        }
    }

    #[test]
    fn a_stale_writer_keeps_other_requests_edits_and_adds() {
        let base = project(&[("r1", "u1"), ("r2", "u2"), ("r3", "u3")]);
        // Another surface edited r1, deleted r3 and added r4.
        let current = project(&[("r1", "u1-web"), ("r2", "u2"), ("r4", "u4")]);
        // This writer, from the stale base, edited r2 only.
        let mine = project(&[("r1", "u1"), ("r2", "u2-native"), ("r3", "u3")]);
        let merged = merge_project(Some(&base), Some(&current), mine);
        let urls: Vec<_> = merged.requests.iter().map(|r| r.url.as_str()).collect();
        assert_eq!(urls, ["u1-web", "u2-native", "u4"]);
        // The writer's own delete wins too.
        let mine = project(&[("r1", "u1"), ("r3", "u3")]);
        let merged = merge_project(Some(&base), Some(&current), mine);
        let urls: Vec<_> = merged.requests.iter().map(|r| r.url.as_str()).collect();
        assert_eq!(urls, ["u1-web", "u4"]);
    }

    /// One writer process for [`processes_writing_different_projects_lose_nothing`].
    #[test]
    fn store_writer_child() {
        let (Some(path), Some(key)) = (
            std::env::var_os("CONN_API_STORE_CHILD_PATH"),
            std::env::var("CONN_API_STORE_CHILD_KEY").ok(),
        ) else {
            return;
        };
        let path = PathBuf::from(path);
        for i in 0..40 {
            let mine = project(&[("r1", &format!("{key}-{i}"))]);
            let base = read_project_from_file(&path, &key);
            write_project_to_file(&path, &key, base.as_ref(), mine).expect("child write");
        }
    }

    #[test]
    fn processes_writing_different_projects_lose_nothing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("api-requests.json");
        let exe = std::env::current_exe().expect("test binary");
        let children: Vec<_> = (0..4)
            .map(|n| {
                std::process::Command::new(&exe)
                    .args([
                        "--exact",
                        "store::tests::store_writer_child",
                        "--test-threads=1",
                    ])
                    .env("CONN_API_STORE_CHILD_PATH", &path)
                    .env("CONN_API_STORE_CHILD_KEY", format!("p{n}"))
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .expect("spawn writer")
            })
            .collect();
        for mut child in children {
            assert!(child.wait().expect("wait").success(), "writer failed");
        }
        let store = load_store_file(&path);
        for n in 0..4 {
            let key = format!("p{n}");
            assert_eq!(
                store.project(&key).map(|p| p.requests[0].url.clone()),
                Some(format!("{key}-39")),
                "{key}"
            );
        }
        let stray: Vec<_> = std::fs::read_dir(dir.path())
            .expect("dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(stray.is_empty(), "no temp files left");
    }

    #[test]
    fn a_web_save_keeps_native_edits_to_legacy_rows_it_did_not_touch() {
        let parse = |json: &str| serde_json::from_str::<ApiProjectRequests>(json).expect("json");
        // The file as a native panel saved it: no web-only fields.
        let base = parse(
            r#"{"requests":[{"id":"r1","method":"GET","url":"u1","headers":[],"body":""},{"id":"r2","method":"POST","url":"u2","headers":[],"body":"{}"}],"selectedId":"r1"}"#,
        );
        // Meanwhile a native panel edited r1 and selected r2.
        let current = parse(
            r#"{"requests":[{"id":"r1","method":"GET","url":"u1-native","headers":[],"body":""},{"id":"r2","method":"POST","url":"u2","headers":[],"body":"{}"}],"selectedId":"r2"}"#,
        );
        // The web API Client's payload: r1 exactly as stored, r2 edited with its web fields.
        let mine = parse(
            r#"{"requests":[{"id":"r1","method":"GET","url":"u1","headers":[],"body":""},{"id":"r2","method":"POST","url":"u2","headers":[],"body":"{\"x\":1}","bodyMode":"json","params":[]}],"selectedId":"r1"}"#,
        );
        let merged = merge_project(Some(&base), Some(&current), mine);
        assert_eq!(merged.requests[0].url, "u1-native", "native edit kept");
        assert_eq!(
            merged.requests[0].body_mode, None,
            "legacy row keeps no mode"
        );
        assert_eq!(merged.requests[1].body, "{\"x\":1}", "web edit saved");
        assert_eq!(
            merged.selected_id.as_deref(),
            Some("r2"),
            "untouched selection yields"
        );
    }
}
