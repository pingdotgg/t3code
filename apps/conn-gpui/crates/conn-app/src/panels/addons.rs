//! Manifest schema and scanner for installable Conn web-panel add-ons.
//!
//! Each add-on lives in its own folder under `~/.conn/panels/<dir>/` (or `$CONN_PANELS_DIR/<dir>/`)
//! and declares a `conn-panel.json` manifest describing its identity, UI metadata, entry HTML
//! file, optional loopback `devUrl`, bridge capabilities, and agent tool schemas.

use std::collections::HashSet;
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use url::Host;

/// Environment variable overriding the default `~/.conn/panels` scan root.
pub(crate) const PANELS_DIR_ENV: &str = "CONN_PANELS_DIR";

/// Manifest filename expected inside each add-on folder.
pub(crate) const MANIFEST_FILENAME: &str = "conn-panel.json";

/// Default superheroicon used when an add-on omits `icon` or names an unknown icon.
pub(crate) const DEFAULT_ADDON_ICON: &str = "superhero/apps.svg";

/// Tool schema exposed by a web-panel add-on for live agent dispatch (`handleToolCall`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PanelAddonTool {
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) description: String,
    #[serde(default)]
    pub(crate) input_schema: serde_json::Value,
}

/// On-disk `conn-panel.json` manifest for an installable web-panel add-on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PanelAddonManifest {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) icon: Option<String>,
    #[serde(default)]
    pub(crate) needs_project: bool,
    pub(crate) entry: String,
    #[serde(default)]
    pub(crate) dev_url: Option<String>,
    #[serde(default)]
    pub(crate) capabilities: Vec<String>,
    #[serde(default)]
    pub(crate) tools: Vec<PanelAddonTool>,
}

/// A validated, discovered web-panel add-on ready to be offered in the surface picker and mounted.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PanelAddon {
    pub(crate) manifest: PanelAddonManifest,
    /// Canonical root directory of this add-on on disk.
    pub(crate) root_dir: PathBuf,
    /// Validated relative entry path normalized with forward slashes (e.g. `"dist/index.html"`).
    pub(crate) entry_rel_path: String,
}

impl PanelAddon {
    /// Returns the embedded superheroicon asset path for this add-on.
    #[must_use]
    pub(crate) fn icon_path(&self) -> &'static str {
        addon_icon_path(self.manifest.icon.as_deref())
    }

    /// Returns `CONN_WEB_PANEL_<UPPER_ID>_URL` if set and non-empty in the environment.
    #[must_use]
    pub(crate) fn env_url_override(&self) -> Option<String> {
        env_url_override_for_id(&self.manifest.id)
    }

    /// Returns the external URL override (`CONN_WEB_PANEL_<UPPER_ID>_URL`, else `manifest.devUrl`),
    /// or `None` when the add-on should be served from `WebBridge`'s loopback static file server.
    #[must_use]
    pub(crate) fn external_url(&self) -> Option<String> {
        self.env_url_override()
            .or_else(|| self.manifest.dev_url.clone())
    }
}

/// Returns the environment variable name for overriding an add-on's URL:
/// `CONN_WEB_PANEL_<UPPER_ID>_URL` (with `-` replaced by `_`).
#[must_use]
pub(crate) fn env_url_var_name(id: &str) -> String {
    let upper: String = id
        .chars()
        .map(|ch| {
            if ch == '-' {
                '_'
            } else {
                ch.to_ascii_uppercase()
            }
        })
        .collect();
    format!("CONN_WEB_PANEL_{upper}_URL")
}

/// Reads `CONN_WEB_PANEL_<UPPER_ID>_URL` when set and non-empty.
#[must_use]
pub(crate) fn env_url_override_for_id(id: &str) -> Option<String> {
    let var = env_url_var_name(id);
    std::env::var(&var)
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|trimmed| !trimmed.is_empty())
}

/// Validates an add-on `id` against `^[a-z0-9][a-z0-9-]{0,47}$`.
#[must_use]
pub(crate) fn is_valid_addon_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 48 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Validates a `devUrl`: must be an HTTP loopback URL (`127.0.0.1`, `localhost`, or `[::1]`)
/// with no embedded credentials.
#[must_use]
pub(crate) fn is_valid_loopback_dev_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
        Some(Host::Ipv6(ip)) => ip == Ipv6Addr::LOCALHOST,
        None => false,
    }
}

/// Maps a friendly manifest icon name to a Conn embedded superheroicon asset path.
#[must_use]
pub(crate) fn addon_icon_path(icon: Option<&str>) -> &'static str {
    let Some(raw) = icon else {
        return DEFAULT_ADDON_ICON;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "globe" | "web" => "superhero/globe.svg",
        "plug" | "plugin" | "connector" => "superhero/plug.svg",
        "webhook" | "api" => "superhero/webhook.svg",
        "database" | "db" => "superhero/database.svg",
        "code" | "file-code" => "superhero/code.svg",
        "sparkles" | "ai" => "superhero/ai.svg",
        "layers" => "superhero/layers.svg",
        "puzzle" | "apps" | "blocks" => "superhero/apps.svg",
        "package" | "box" => "superhero/package.svg",
        "terminal" => "superhero/terminal-window.svg",
        "files" | "folder" => "superhero/files.svg",
        "file" => "superhero/file.svg",
        "chart" | "analytics" => "superhero/chart.svg",
        "activity" | "metrics" => "superhero/activity.svg",
        "server" => "superhero/server.svg",
        "cloud" => "superhero/cloud.svg",
        "rocket" => "superhero/rocket.svg",
        "tool" | "wrench" => "superhero/tool.svg",
        "settings" => "superhero/settings.svg",
        "search" => "superhero/search.svg",
        "book" | "docs" => "superhero/book.svg",
        "bot" | "agent" => "superhero/agent.svg",
        "workflow" => "superhero/workflow.svg",
        "table" => "superhero/table.svg",
        "bug" | "debug" => "superhero/debug.svg",
        "flask" | "tests" => "superhero/tests.svg",
        "shield" => "superhero/shield.svg",
        "key" => "superhero/key.svg",
        "lock" => "superhero/lock.svg",
        "mail" => "superhero/mail.svg",
        "link" => "superhero/link.svg",
        "checklist" | "tasks" => "superhero/checklist.svg",
        "phone" | "device" => "superhero/phone.svg",
        _ => DEFAULT_ADDON_ICON,
    }
}

/// Validates and normalizes `entry` as a relative path strictly contained inside `canonical_root`.
///
/// Rejects absolute paths, `..`, backslashes, NUL bytes, and symlinks resolving outside
/// `canonical_root`. When `allow_missing` is `false`, the resolved entry must also exist on disk
/// as a regular file.
fn validate_entry_path(
    canonical_root: &Path,
    raw_entry: &str,
    allow_missing: bool,
) -> Result<String, String> {
    let trimmed = raw_entry.trim();
    if trimmed.is_empty() {
        return Err("entry path must not be empty".to_owned());
    }
    if trimmed.contains('\0') || trimmed.contains('\\') {
        return Err(format!(
            "entry path `{trimmed}` contains illegal characters"
        ));
    }
    let rel = Path::new(trimmed);
    if rel.is_absolute() {
        return Err(format!("entry path `{trimmed}` must be relative"));
    }

    let mut segments: Vec<String> = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(part) => {
                let s = part
                    .to_str()
                    .ok_or_else(|| format!("entry path `{trimmed}` is not valid UTF-8"))?;
                segments.push(s.to_owned());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "entry path `{trimmed}` must stay inside the add-on folder"
                ));
            }
        }
    }

    if segments.is_empty() {
        return Err("entry path must reference a file".to_owned());
    }

    let normalized = segments.join("/");
    let joined = canonical_root.join(&normalized);

    if joined.exists() || joined.symlink_metadata().is_ok() {
        let canonical_entry = fs::canonicalize(&joined)
            .map_err(|err| format!("cannot resolve entry `{normalized}`: {err}"))?;
        if !canonical_entry.starts_with(canonical_root) {
            return Err(format!(
                "entry `{normalized}` resolves outside the add-on folder"
            ));
        }
        let meta = fs::metadata(&canonical_entry)
            .map_err(|err| format!("cannot stat entry `{normalized}`: {err}"))?;
        if !meta.is_file() {
            return Err(format!("entry `{normalized}` is not a regular file"));
        }
    } else {
        // Ensure no existing ancestor symlink escapes `canonical_root`.
        let mut cursor = canonical_root.to_path_buf();
        for segment in &segments {
            cursor.push(segment);
            if cursor.exists() || cursor.symlink_metadata().is_ok() {
                let canonical_ancestor = fs::canonicalize(&cursor)
                    .map_err(|err| format!("cannot resolve ancestor for `{normalized}`: {err}"))?;
                if !canonical_ancestor.starts_with(canonical_root) {
                    return Err(format!(
                        "entry `{normalized}` traverses a symlink outside the add-on folder"
                    ));
                }
            } else {
                break;
            }
        }
        if !allow_missing {
            return Err(format!(
                "entry `{normalized}` does not exist under {}",
                canonical_root.display()
            ));
        }
    }

    Ok(normalized)
}

/// Loads and validates one add-on directory containing `conn-panel.json`.
pub(crate) fn load_addon_dir(addon_dir: &Path) -> Result<PanelAddon, String> {
    let canonical_root = fs::canonicalize(addon_dir)
        .map_err(|err| format!("cannot canonicalize {}: {err}", addon_dir.display()))?;
    let manifest_path = canonical_root.join(MANIFEST_FILENAME);
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|err| format!("cannot read {}: {err}", manifest_path.display()))?;
    let mut manifest: PanelAddonManifest = serde_json::from_str(&raw)
        .map_err(|err| format!("invalid JSON in {}: {err}", manifest_path.display()))?;

    if !is_valid_addon_id(&manifest.id) {
        return Err(format!(
            "invalid add-on id `{}` (expected ^[a-z0-9][a-z0-9-]{{0,47}}$)",
            manifest.id
        ));
    }
    let trimmed_name = manifest.name.trim();
    if trimmed_name.is_empty() {
        return Err(format!("add-on `{}` has an empty name", manifest.id));
    }
    manifest.name = trimmed_name.to_owned();

    if let Some(dev_url) = manifest.dev_url.as_mut() {
        let trimmed = dev_url.trim().to_owned();
        if trimmed.is_empty() {
            manifest.dev_url = None;
        } else if !is_valid_loopback_dev_url(&trimmed) {
            return Err(format!(
                "add-on `{}` devUrl `{trimmed}` must be an http:// loopback URL",
                manifest.id
            ));
        } else {
            *dev_url = trimmed;
        }
    }

    let allow_missing_entry =
        manifest.dev_url.is_some() || env_url_override_for_id(&manifest.id).is_some();
    let entry_rel_path =
        validate_entry_path(&canonical_root, &manifest.entry, allow_missing_entry)?;

    Ok(PanelAddon {
        manifest,
        root_dir: canonical_root,
        entry_rel_path,
    })
}

#[cfg(test)]
std::thread_local! {
    static TEST_PANELS_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Thread-local override for [`default_panels_dir`] in tests so parallel tests never race on
/// process-wide `CONN_PANELS_DIR`.
#[cfg(test)]
pub(crate) struct TestPanelsDirGuard {
    previous: Option<PathBuf>,
}

#[cfg(test)]
impl Drop for TestPanelsDirGuard {
    fn drop(&mut self) {
        let previous = self.previous.take();
        TEST_PANELS_DIR.with(|slot| *slot.borrow_mut() = previous);
    }
}

#[cfg(test)]
pub(crate) fn set_test_panels_dir(dir: PathBuf) -> TestPanelsDirGuard {
    let previous = TEST_PANELS_DIR.with(|slot| slot.borrow_mut().replace(dir));
    TestPanelsDirGuard { previous }
}

/// Resolves the panels directory from `CONN_PANELS_DIR` or `~/.conn/panels`.
#[must_use]
pub(crate) fn default_panels_dir() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(dir) = TEST_PANELS_DIR.with(|slot| slot.borrow().clone()) {
        return Some(dir);
    }
    if let Ok(raw) = std::env::var(PANELS_DIR_ENV) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".conn").join("panels"))
}

/// Scans `panels_dir/*/conn-panel.json`, logging and skipping invalid manifests cleanly.
#[must_use]
pub(crate) fn scan_addons_in(panels_dir: &Path) -> Vec<PanelAddon> {
    let entries = match fs::read_dir(panels_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(err) => {
            log::warn!(
                "could not read panel add-ons directory {}: {err}",
                panels_dir.display()
            );
            return Vec::new();
        }
    };

    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && path.join(MANIFEST_FILENAME).is_file())
        .collect();
    subdirs.sort();

    let mut seen_ids = HashSet::new();
    let mut loaded = Vec::new();
    for dir in subdirs {
        match load_addon_dir(&dir) {
            Ok(addon) => {
                if !seen_ids.insert(addon.manifest.id.clone()) {
                    log::warn!(
                        "skipping duplicate panel add-on id `{}` in {}",
                        addon.manifest.id,
                        dir.display()
                    );
                    continue;
                }
                loaded.push(addon);
            }
            Err(err) => {
                log::warn!("skipping invalid panel add-on in {}: {err}", dir.display());
            }
        }
    }
    loaded.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    loaded
}

/// Scans the configured default panels directory (`CONN_PANELS_DIR` or `~/.conn/panels`).
#[must_use]
pub(crate) fn scan_default_addons() -> Vec<PanelAddon> {
    default_panels_dir()
        .map(|dir| scan_addons_in(&dir))
        .unwrap_or_default()
}

/// Live-scans installed web-panel add-ons from `CONN_PANELS_DIR` or `~/.conn/panels`.
#[must_use]
pub(crate) fn load_addons() -> Vec<PanelAddon> {
    scan_default_addons()
}

/// One panel's entry in the `panel_list_tools` catalog returned to agents.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PanelToolCatalogEntry {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) needs_project: bool,
    pub(crate) tools: Vec<PanelAddonTool>,
}

/// Canonical manifest for the built-in web API panel (`apps/panels/api/conn-panel.json`).
#[cfg(feature = "panel-api")]
const BUILTIN_WEB_API_MANIFEST_JSON: &str =
    include_str!("../../../../../panels/api/conn-panel.json");

/// Returns the tool catalog entry for the opt-in `CONN_WEB_PANEL_API_URL` panel (`id: "api"`).
#[cfg(feature = "panel-api")]
#[must_use]
pub(crate) fn builtin_web_api_catalog_entry() -> PanelToolCatalogEntry {
    match serde_json::from_str::<PanelAddonManifest>(BUILTIN_WEB_API_MANIFEST_JSON) {
        Ok(manifest) => PanelToolCatalogEntry {
            id: "api".to_owned(),
            name: manifest.name,
            needs_project: manifest.needs_project,
            tools: manifest.tools,
        },
        Err(err) => {
            log::warn!("failed to parse built-in web API panel manifest: {err}");
            PanelToolCatalogEntry {
                id: "api".to_owned(),
                name: "API Client".to_owned(),
                needs_project: false,
                tools: Vec::new(),
            }
        }
    }
}

/// Builds the live tool catalog from discovered add-ons plus the opt-in `CONN_WEB_PANEL_API_URL`
/// `"api"` web panel when active, optionally filtered to one `panel_id`.
#[must_use]
pub(crate) fn build_tool_catalog(
    addons: &[PanelAddon],
    include_web_api: bool,
    filter_id: Option<&str>,
) -> Vec<PanelToolCatalogEntry> {
    let mut entries = Vec::new();
    #[cfg(feature = "panel-api")]
    if include_web_api {
        entries.push(builtin_web_api_catalog_entry());
    }
    #[cfg(not(feature = "panel-api"))]
    let _ = include_web_api;

    for addon in addons {
        if include_web_api && addon.manifest.id == "api" {
            continue;
        }
        entries.push(PanelToolCatalogEntry {
            id: addon.manifest.id.clone(),
            name: addon.manifest.name.clone(),
            needs_project: addon.manifest.needs_project,
            tools: addon.manifest.tools.clone(),
        });
    }
    if let Some(filter) = filter_id {
        entries.retain(|entry| entry.id == filter);
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::AssetSource as _;
    use tempfile::TempDir;

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(path, content).expect("write file");
    }

    #[test]
    fn addon_id_validation_matches_regex() {
        assert!(is_valid_addon_id("a"));
        assert!(is_valid_addon_id("api-addon"));
        assert!(is_valid_addon_id("panel-123"));
        assert!(is_valid_addon_id(&"a".repeat(48)));

        assert!(!is_valid_addon_id(""));
        assert!(!is_valid_addon_id("-leading-dash"));
        assert!(!is_valid_addon_id("UpperCase"));
        assert!(!is_valid_addon_id("under_score"));
        assert!(!is_valid_addon_id("has space"));
        assert!(!is_valid_addon_id("a/b"));
        assert!(!is_valid_addon_id(&"a".repeat(49)));
    }

    #[test]
    fn loopback_dev_url_validation_accepts_only_local_http() {
        assert!(is_valid_loopback_dev_url("http://127.0.0.1:5181"));
        assert!(is_valid_loopback_dev_url("http://localhost:5181/panel"));
        assert!(is_valid_loopback_dev_url("http://[::1]:5181"));
        assert!(is_valid_loopback_dev_url("http://localhost"));

        assert!(!is_valid_loopback_dev_url("https://localhost:5181"));
        assert!(!is_valid_loopback_dev_url("http://example.com:5181"));
        assert!(!is_valid_loopback_dev_url("http://localhost.evil.com:5181"));
        assert!(!is_valid_loopback_dev_url(
            "http://user:pass@localhost:5181"
        ));
        assert!(!is_valid_loopback_dev_url("file:///etc/passwd"));
        assert!(!is_valid_loopback_dev_url("javascript:alert(1)"));
    }

    #[test]
    fn env_url_var_name_uppercases_and_converts_dashes() {
        assert_eq!(
            env_url_var_name("api-addon"),
            "CONN_WEB_PANEL_API_ADDON_URL"
        );
        assert_eq!(env_url_var_name("notes"), "CONN_WEB_PANEL_NOTES_URL");
    }

    #[test]
    fn mapped_addon_icons_all_exist_in_embedded_assets() {
        let assets = crate::superhero::AppAssets;
        for name in [
            None,
            Some("globe"),
            Some("plug"),
            Some("webhook"),
            Some("database"),
            Some("code"),
            Some("sparkles"),
            Some("layers"),
            Some("puzzle"),
            Some("package"),
            Some("terminal"),
            Some("files"),
            Some("chart"),
            Some("activity"),
            Some("server"),
            Some("cloud"),
            Some("rocket"),
            Some("tool"),
            Some("settings"),
            Some("search"),
            Some("book"),
            Some("bot"),
            Some("workflow"),
            Some("table"),
            Some("bug"),
            Some("flask"),
            Some("shield"),
            Some("key"),
            Some("lock"),
            Some("mail"),
            Some("link"),
            Some("checklist"),
            Some("phone"),
            Some("nonexistent-fallback"),
        ] {
            let path = addon_icon_path(name);
            let loaded = assets.load(path).expect("asset load should not fail");
            assert!(
                loaded.is_some(),
                "addon icon `{name:?}` mapped to `{path}` which is missing from embedded assets"
            );
        }
    }

    #[test]
    fn scan_addons_ignores_missing_directory() {
        let temp = TempDir::new().expect("tempdir");
        let missing = temp.path().join("does-not-exist");
        assert!(scan_addons_in(&missing).is_empty());
    }

    #[test]
    fn scan_addons_loads_valid_manifests_and_skips_invalid_ones() {
        let temp = TempDir::new().expect("tempdir");

        // Valid offline add-on
        let valid_dir = temp.path().join("api-addon");
        write_file(&valid_dir.join("dist/index.html"), "<!doctype html>");
        write_file(
            &valid_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "api-addon",
                "name": "API Client",
                "icon": "plug",
                "needsProject": false,
                "entry": "dist/index.html",
                "capabilities": ["api.send"],
                "tools": [
                    {
                        "name": "api_request",
                        "description": "Send an HTTP request",
                        "inputSchema": { "type": "object" }
                    }
                ]
            }"#,
        );

        // Valid devUrl add-on (entry file not yet built)
        let dev_dir = temp.path().join("dev-panel");
        write_file(
            &dev_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "dev-panel",
                "name": "Dev Panel",
                "icon": "sparkles",
                "needsProject": true,
                "entry": "dist/index.html",
                "devUrl": "http://127.0.0.1:5199"
            }"#,
        );

        // Invalid: traversal in entry
        let traversal_dir = temp.path().join("evil-traversal");
        write_file(
            &traversal_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "evil-traversal",
                "name": "Evil",
                "entry": "../secret.html"
            }"#,
        );

        // Invalid: remote devUrl
        let remote_dir = temp.path().join("evil-devurl");
        write_file(&remote_dir.join("index.html"), "<html></html>");
        write_file(
            &remote_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "evil-devurl",
                "name": "Evil Remote",
                "entry": "index.html",
                "devUrl": "https://evil.example.com"
            }"#,
        );

        // Invalid: bad id
        let bad_id_dir = temp.path().join("bad-id");
        write_file(&bad_id_dir.join("index.html"), "<html></html>");
        write_file(
            &bad_id_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "Bad_ID!",
                "name": "Bad ID",
                "entry": "index.html"
            }"#,
        );

        // Invalid: malformed JSON
        let bad_json_dir = temp.path().join("bad-json");
        write_file(&bad_json_dir.join(MANIFEST_FILENAME), "{ not json");

        let addons = scan_addons_in(temp.path());
        assert_eq!(addons.len(), 2, "only the two valid add-ons should load");
        assert_eq!(addons[0].manifest.id, "api-addon");
        assert_eq!(addons[0].manifest.name, "API Client");
        assert_eq!(addons[0].icon_path(), "superhero/plug.svg");
        assert!(!addons[0].manifest.needs_project);
        assert_eq!(addons[0].entry_rel_path, "dist/index.html");
        assert_eq!(addons[0].manifest.capabilities, vec!["api.send"]);
        assert_eq!(addons[0].manifest.tools.len(), 1);
        assert_eq!(addons[0].manifest.tools[0].name, "api_request");

        assert_eq!(addons[1].manifest.id, "dev-panel");
        assert_eq!(addons[1].icon_path(), "superhero/ai.svg");
        assert!(addons[1].manifest.needs_project);
        assert_eq!(
            addons[1].manifest.dev_url.as_deref(),
            Some("http://127.0.0.1:5199")
        );
    }

    #[cfg(unix)]
    #[test]
    fn scan_addons_rejects_symlink_escaping_addon_root() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().expect("tempdir");
        let outside = temp.path().join("outside-secret.html");
        write_file(&outside, "secret");

        let addon_dir = temp.path().join("panels").join("escaped");
        fs::create_dir_all(&addon_dir).expect("create addon dir");
        symlink(&outside, addon_dir.join("index.html")).expect("create escaping symlink");
        write_file(
            &addon_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "escaped",
                "name": "Escaped",
                "entry": "index.html"
            }"#,
        );

        let addons = scan_addons_in(&temp.path().join("panels"));
        assert!(
            addons.is_empty(),
            "symlink escaping add-on root must be rejected"
        );
    }

    #[test]
    fn canonical_api_panel_manifest_is_valid() {
        let manifest_path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../panels/api/conn-panel.json");
        let raw = fs::read_to_string(&manifest_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", manifest_path.display()));
        let manifest: PanelAddonManifest = serde_json::from_str(&raw)
            .unwrap_or_else(|err| panic!("invalid JSON in {}: {err}", manifest_path.display()));
        assert!(is_valid_addon_id(&manifest.id));
        assert!(!manifest.name.trim().is_empty());
        assert_eq!(manifest.entry, "dist/index.html");
        assert!(manifest.capabilities.iter().any(|c| c == "api.send"));
        assert!(
            manifest.tools.iter().any(|t| t.name == "api_request"),
            "canonical API manifest must declare api_request tool"
        );
    }

    #[test]
    fn build_tool_catalog_merges_addons_web_api_and_filters() {
        let temp = TempDir::new().expect("tempdir");
        let notes_dir = temp.path().join("notes");
        write_file(&notes_dir.join("dist/index.html"), "<!doctype html>");
        write_file(
            &notes_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "notes",
                "name": "Notes",
                "needsProject": true,
                "entry": "dist/index.html",
                "tools": [
                    {
                        "name": "notes_add",
                        "description": "Add a note",
                        "inputSchema": { "type": "object", "required": ["text"] }
                    }
                ]
            }"#,
        );
        let addons = scan_addons_in(temp.path());

        let without_api = build_tool_catalog(&addons, false, None);
        assert_eq!(without_api.len(), 1, "only discovered add-ons included");
        assert_eq!(without_api[0].id, "notes", "notes add-on id preserved");
        assert!(without_api[0].needs_project, "needsProject preserved");
        assert_eq!(
            without_api[0].tools[0].name, "notes_add",
            "tool schema preserved"
        );

        #[cfg(feature = "panel-api")]
        {
            let with_api = build_tool_catalog(&addons, true, None);
            assert_eq!(
                with_api.len(),
                2,
                "built-in web API entry included alongside add-ons"
            );
            assert_eq!(with_api[0].id, "api", "web API entry uses id api");
            assert!(
                with_api[0].tools.iter().any(|t| t.name == "api_request"),
                "web API entry exposes api_request schema"
            );
            let only_api = build_tool_catalog(&addons, true, Some("api"));
            assert_eq!(only_api.len(), 1, "panelId filter narrows catalog");
            assert_eq!(only_api[0].id, "api", "filtered entry matches api");
        }
    }
}
