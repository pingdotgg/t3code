//! Manifest schema, scanner, and dynamic Orbit panel merger for Conn web-panel add-ons.
//!
//! Local add-ons live under `~/.conn/panels/<dir>/` (or `$CONN_PANELS_DIR/<dir>/`) and declare a
//! `conn-panel.json` manifest describing their identity, UI metadata, optional static `entry`,
//! optional `devUrl` or remote `url`, bridge capabilities, and agent tool schemas. Dynamic Orbit
//! panels discovered from `GET /api/v1/conn/panels` (or `CONN_ORBIT_PANEL_URL`) merge seamlessly
//! into the same list, with local `~/.conn/panels/<id>` overrides taking precedence.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};

use conn_desktop::orbit::{OrbitPanelDescriptor, OrbitPanelPlatform};
use serde::{Deserialize, Serialize};
use url::Host;

/// Environment variable overriding the default `~/.conn/panels` scan root.
pub(crate) const PANELS_DIR_ENV: &str = "CONN_PANELS_DIR";

/// Optional environment variable exposing an Orbit remote panel immediately for local testing,
/// even before Orbit Gateway deploys `GET /api/v1/conn/panels`.
pub(crate) const ORBIT_PANEL_URL_ENV: &str = "CONN_ORBIT_PANEL_URL";

/// Manifest filename expected inside each add-on folder.
pub(crate) const MANIFEST_FILENAME: &str = "conn-panel.json";

/// The API Client add-on (`apps/conn-gpui/panels/api`) that `scripts/bundle-app.sh` ships in the app bundle.
pub(crate) const API_CLIENT_ADDON_ID: &str = "api-addon";

/// The panel id agents used for the API Client before it shipped as `api-addon`.
pub(crate) const LEGACY_API_PANEL_ID: &str = "api";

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

/// On-disk `conn-panel.json` manifest for an installable or remote web-panel add-on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PanelAddonManifest {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) icon: Option<String>,
    #[serde(default)]
    pub(crate) needs_project: bool,
    #[serde(default)]
    pub(crate) entry: Option<String>,
    #[serde(default)]
    pub(crate) url: Option<String>,
    /// Optional active preview/feature-instance route URL overriding `url` without losing it.
    #[serde(default)]
    pub(crate) preview_url: Option<String>,
    /// Optional Orbit Project slug backing this panel (e.g. `"orbit-panel"`).
    #[serde(default)]
    pub(crate) orbit_project: Option<String>,
    #[serde(default)]
    pub(crate) dev_url: Option<String>,
    #[serde(default)]
    pub(crate) capabilities: Vec<String>,
    #[serde(default)]
    pub(crate) tools: Vec<PanelAddonTool>,
}

/// A validated, discovered web-panel add-on (local or Orbit-hosted) ready to be offered in the
/// surface picker and mounted.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PanelAddon {
    pub(crate) manifest: PanelAddonManifest,
    /// Canonical root directory of this add-on on disk (`None` for remote/Orbit panels).
    pub(crate) root_dir: Option<PathBuf>,
    /// Validated relative entry path normalized with forward slashes (e.g. `"dist/index.html"`),
    /// or `None` when the panel loads solely from `devUrl` or `url`.
    pub(crate) entry_rel_path: Option<String>,
    /// Advertised by Orbit rather than installed locally. A synced panel holds no bridge grant
    /// unless the user configured its URL locally (`CONN_ORBIT_PANEL_URL`).
    pub(crate) synced: bool,
    /// Ships in the app bundle's `Resources/panels`, the lowest-priority source.
    pub(crate) bundled: bool,
}

impl PanelAddon {
    /// Returns the embedded superheroicon or brand asset path for this add-on.
    #[must_use]
    pub(crate) fn icon_path(&self) -> &'static str {
        addon_icon_path(self.manifest.icon.as_deref())
    }

    /// Returns `CONN_WEB_PANEL_<UPPER_ID>_URL` if set and non-empty in the environment.
    #[must_use]
    pub(crate) fn env_url_override(&self) -> Option<String> {
        let own = env_url_override_for_id(&self.manifest.id);
        // The bundled API Client stands in for API everywhere, so it carries API's dev URL too.
        #[cfg(feature = "panel-api")]
        if own.is_none() && self.bundled && self.manifest.id == API_CLIENT_ADDON_ID {
            return super::web_panel::configured_api_panel_url();
        }
        own
    }

    /// Returns the panel's canonical default URL (`manifest.devUrl`, else `manifest.url`),
    /// unaffected by active `previewUrl` overrides.
    #[must_use]
    pub(crate) fn default_url(&self) -> Option<String> {
        self.manifest
            .dev_url
            .clone()
            .or_else(|| self.manifest.url.clone())
    }

    /// Returns the active preview/feature-instance route URL when set and distinct from the
    /// panel's canonical default URL.
    #[must_use]
    pub(crate) fn preview_url(&self) -> Option<&str> {
        let preview = self
            .manifest
            .preview_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let default = self.default_url();
        if default.as_deref() == Some(preview) {
            return None;
        }
        Some(preview)
    }

    /// Returns the backing Orbit Project slug when configured (e.g. `"orbit-panel"`).
    #[must_use]
    pub(crate) fn orbit_project(&self) -> Option<&str> {
        self.manifest
            .orbit_project
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    /// Whether a mounted host for `self` can keep serving `next`: same page, same files and the
    /// same effective bridge grant. The grant also follows the configured origin, so a revoked or
    /// added capability, or a new configured origin, remounts the panel and its script policy
    /// never disagrees with the bridge it runs with.
    #[must_use]
    pub(crate) fn same_host(&self, next: &Self) -> bool {
        self.external_url() == next.external_url()
            && self.bridge_capabilities() == next.bridge_capabilities()
            && self.root_dir == next.root_dir
            && self.entry_rel_path == next.entry_rel_path
    }

    /// The URL the user configured for this panel on this Mac: `CONN_WEB_PANEL_<UPPER_ID>_URL`, else
    /// `manifest.devUrl`, else `manifest.url`. `None` means the bundled `entry` is served by the
    /// local bridge. Routes (`previewUrl` from `panel_set_route`, the header switcher, the profile
    /// or the manifest) never count as configured.
    #[must_use]
    pub(crate) fn configured_url(&self) -> Option<String> {
        self.env_url_override().or_else(|| self.default_url())
    }

    /// The declared bridge capabilities this panel may use at its active URL. They hold only at
    /// the origin of [`Self::configured_url`]: a route to any other origin, loopback included,
    /// loads without a bridge, and a route back to the configured origin gets it again.
    #[must_use]
    pub(crate) fn bridge_capabilities(&self) -> Vec<String> {
        if self.manifest.capabilities.is_empty() {
            return Vec::new();
        }
        let at_configured_origin = match (self.external_url(), self.configured_url()) {
            (None, None) => true,
            (Some(active), Some(configured)) => origin_of_url(&active).is_some_and(|origin| {
                origin_of_url(&configured).as_deref() == Some(origin.as_str())
            }),
            _ => false,
        };
        if at_configured_origin {
            self.manifest.capabilities.clone()
        } else {
            Vec::new()
        }
    }

    /// What agents may do on this panel's desktop tabs. A panel whose bridge grants any
    /// capability (`api.send`, `orbit.gateway`, ...) runs no agent scripts: a script could read
    /// the bridge token and act as this Mac. Every panel stays on `origin`, and its answers never
    /// carry the bridge credentials of its address.
    #[must_use]
    pub(crate) fn preview_policy(&self, origin: Option<String>) -> conn_preview_driver::PagePolicy {
        let config = super::web_panel::WebPanelConfig::for_addon(self);
        conn_preview_driver::PagePolicy {
            scripts: config.bridge_config().capabilities.is_empty(),
            origin,
            name: format!("the {} (panel) tab", self.manifest.name),
            private_params: super::web_panel::bridge_url_params(),
        }
    }

    /// Returns the active external URL (`CONN_WEB_PANEL_<UPPER_ID>_URL`, else `manifest.previewUrl`,
    /// else `manifest.devUrl`, else `manifest.url`), or `None` when the add-on should be served
    /// from `WebBridge`'s loopback static file server.
    #[must_use]
    pub(crate) fn external_url(&self) -> Option<String> {
        self.env_url_override()
            .or_else(|| self.manifest.preview_url.clone())
            .or_else(|| self.manifest.dev_url.clone())
            .or_else(|| self.manifest.url.clone())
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

/// Validates an Orbit Project slug against `^[a-z0-9][a-z0-9-]{0,99}$`.
#[must_use]
pub(crate) fn is_valid_orbit_project_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 100 {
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

fn is_loopback_host(host: Option<Host<&str>>) -> bool {
    match host {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
        Some(Host::Ipv6(ip)) => ip == Ipv6Addr::LOCALHOST,
        None => false,
    }
}

fn has_domain_suffix(host: Option<Host<&str>>, suffix: &str) -> bool {
    let Some(Host::Domain(domain)) = host else {
        return false;
    };
    let lower = domain.trim_end_matches('.').to_ascii_lowercase();
    lower.len() > suffix.len() && lower.ends_with(suffix) && !lower.starts_with('.')
}

/// True when `raw` is a loopback `http://` or `https://` URL (`127.0.0.1`, `localhost`, or
/// `[::1]`) with no embedded credentials.
#[must_use]
pub(crate) fn is_loopback_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    is_loopback_host(parsed.host())
}

/// True when `raw` is an Orbit-hosted HTTPS panel URL (`https://*.orbit` or `https://*.test`)
/// with no embedded credentials.
#[must_use]
pub(crate) fn is_orbit_hosted_panel_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    has_domain_suffix(parsed.host(), ".orbit") || has_domain_suffix(parsed.host(), ".test")
}

/// Returns the ASCII serialized `Origin` (e.g. `"https://orbit-panel.test"`) for an HTTP(S) URL.
#[must_use]
pub(crate) fn origin_of_url(raw: &str) -> Option<String> {
    let origin = url::Url::parse(raw.trim()).ok()?.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

/// Validates a loopback-only `devUrl`: must be an HTTP loopback URL (`127.0.0.1`, `localhost`, or
/// `[::1]`) with no embedded credentials.
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "kept as a strict loopback helper alongside is_valid_dev_url"
    )
)]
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
    is_loopback_host(parsed.host())
}

/// Validates a manifest `devUrl`: allows HTTP loopback (`127.0.0.1`, `localhost`, `[::1]`) plus
/// local Orbit/Laravel dev hosts (`http(s)://*.test` and `https://*.orbit`), with no embedded
/// credentials.
#[must_use]
pub(crate) fn is_valid_dev_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.scheme() {
        "http" => is_loopback_host(parsed.host()) || has_domain_suffix(parsed.host(), ".test"),
        "https" => {
            has_domain_suffix(parsed.host(), ".test") || has_domain_suffix(parsed.host(), ".orbit")
        }
        _ => false,
    }
}

/// Validates a remote panel `url` (manifest `url`, Orbit-advertised `url`, or
/// `CONN_ORBIT_PANEL_URL`): allows `https://...` (including `.orbit`, `.test`, or standard HTTPS
/// domains) and loopback `http://127.0.0.1:...` / `http://localhost:...` / `http://[::1]:...`,
/// rejecting `javascript:`, `file:`, `data:`, embedded credentials, and non-loopback plain
/// `http://`.
#[must_use]
pub(crate) fn is_valid_panel_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.scheme() {
        "https" => parsed.host().is_some(),
        "http" => is_loopback_host(parsed.host()),
        _ => false,
    }
}

/// Maps a friendly manifest icon name to a Conn embedded superheroicon or brand asset path.
#[must_use]
pub(crate) fn addon_icon_path(icon: Option<&str>) -> &'static str {
    let Some(raw) = icon else {
        return DEFAULT_ADDON_ICON;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "globe" | "web" => "superhero/globe.svg",
        "orbit" => "brand/orbit.svg",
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
        "radar" => "superhero/radar.svg",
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
        } else if !is_valid_dev_url(&trimmed) {
            return Err(format!(
                "add-on `{}` devUrl `{trimmed}` must be an http:// loopback, http(s)://*.test, or https://*.orbit URL",
                manifest.id
            ));
        } else {
            *dev_url = trimmed;
        }
    }

    if let Some(panel_url) = manifest.url.as_mut() {
        let trimmed = panel_url.trim().to_owned();
        if trimmed.is_empty() {
            manifest.url = None;
        } else if !is_valid_panel_url(&trimmed) {
            return Err(format!(
                "add-on `{}` url `{trimmed}` must be an https:// or loopback http:// URL",
                manifest.id
            ));
        } else {
            *panel_url = trimmed;
        }
    }

    if let Some(preview_url) = manifest.preview_url.as_mut() {
        let trimmed = preview_url.trim().to_owned();
        if trimmed.is_empty() {
            manifest.preview_url = None;
        } else if !is_valid_panel_url(&trimmed) {
            return Err(format!(
                "add-on `{}` previewUrl `{trimmed}` must be an https:// or loopback http:// URL",
                manifest.id
            ));
        } else {
            *preview_url = trimmed;
        }
    }

    if let Some(orbit_project) = manifest.orbit_project.as_mut() {
        let trimmed = orbit_project.trim().to_owned();
        if trimmed.is_empty() {
            manifest.orbit_project = None;
        } else if !is_valid_orbit_project_slug(&trimmed) {
            return Err(format!(
                "add-on `{}` orbitProject `{trimmed}` must be a lowercase slug",
                manifest.id
            ));
        } else {
            *orbit_project = trimmed;
        }
    }

    if let Some(entry) = manifest.entry.as_mut() {
        let trimmed = entry.trim().to_owned();
        if trimmed.is_empty() {
            manifest.entry = None;
        } else {
            *entry = trimmed;
        }
    }

    if manifest.entry.is_none()
        && manifest.dev_url.is_none()
        && manifest.url.is_none()
        && manifest.preview_url.is_none()
    {
        return Err(format!(
            "add-on `{}` must declare at least one of `entry`, `devUrl`, or `url`",
            manifest.id
        ));
    }

    let allow_missing_entry = manifest.dev_url.is_some()
        || manifest.url.is_some()
        || manifest.preview_url.is_some()
        || env_url_override_for_id(&manifest.id).is_some();
    let entry_rel_path = match manifest.entry.as_deref() {
        Some(raw_entry) => Some(validate_entry_path(
            &canonical_root,
            raw_entry,
            allow_missing_entry,
        )?),
        None => None,
    };

    Ok(PanelAddon {
        manifest,
        root_dir: Some(canonical_root),
        entry_rel_path,
        synced: false,
        bundled: false,
    })
}

#[cfg(test)]
std::thread_local! {
    static TEST_PANELS_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
    static TEST_BUNDLED_PANELS_DIR: std::cell::RefCell<Option<Option<PathBuf>>> =
        const { std::cell::RefCell::new(None) };
    static TEST_ORBIT_PANEL_URL: std::cell::RefCell<Option<Option<String>>> =
        const { std::cell::RefCell::new(None) };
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

/// Thread-local override for [`bundled_panels_dir`] in tests.
#[cfg(test)]
pub(crate) struct TestBundledPanelsDirGuard {
    previous: Option<Option<PathBuf>>,
}

#[cfg(test)]
impl Drop for TestBundledPanelsDirGuard {
    fn drop(&mut self) {
        let previous = self.previous.take();
        TEST_BUNDLED_PANELS_DIR.with(|slot| *slot.borrow_mut() = previous);
    }
}

#[cfg(test)]
pub(crate) fn set_test_bundled_panels_dir(dir: Option<PathBuf>) -> TestBundledPanelsDirGuard {
    let previous = TEST_BUNDLED_PANELS_DIR.with(|slot| slot.borrow_mut().replace(dir));
    TestBundledPanelsDirGuard { previous }
}

/// Thread-local override for [`configured_orbit_panel_url`] in tests so parallel tests never race
/// on process-wide `CONN_ORBIT_PANEL_URL`.
#[cfg(test)]
pub(crate) struct TestOrbitPanelUrlGuard {
    previous: Option<Option<String>>,
}

#[cfg(test)]
impl Drop for TestOrbitPanelUrlGuard {
    fn drop(&mut self) {
        let previous = self.previous.take();
        TEST_ORBIT_PANEL_URL.with(|slot| *slot.borrow_mut() = previous);
    }
}

#[cfg(test)]
pub(crate) fn set_test_orbit_panel_url(url: Option<String>) -> TestOrbitPanelUrlGuard {
    let previous = TEST_ORBIT_PANEL_URL.with(|slot| slot.borrow_mut().replace(url));
    TestOrbitPanelUrlGuard { previous }
}

/// Returns the validated `CONN_ORBIT_PANEL_URL` override when set and valid.
#[must_use]
pub(crate) fn configured_orbit_panel_url() -> Option<String> {
    let raw = {
        #[cfg(test)]
        if let Some(overridden) = TEST_ORBIT_PANEL_URL.with(|slot| slot.borrow().clone()) {
            overridden
        } else {
            std::env::var(ORBIT_PANEL_URL_ENV).ok()
        }
        #[cfg(not(test))]
        {
            std::env::var(ORBIT_PANEL_URL_ENV).ok()
        }
    };
    let trimmed = raw?.trim().to_owned();
    if trimmed.is_empty() {
        return None;
    }
    if !is_valid_panel_url(&trimmed) {
        log::warn!(
            "ignoring invalid {ORBIT_PANEL_URL_ENV} `{trimmed}` (expected https:// or loopback http://)"
        );
        return None;
    }
    Some(trimmed)
}

/// Validates and converts an Orbit-advertised [`OrbitPanelDescriptor`] into a [`PanelAddon`].
///
/// Remote Orbit panels never receive local [`WebBridge`](super::web_bridge::WebBridge)
/// capabilities.
pub(crate) fn addon_from_orbit_panel(
    descriptor: &OrbitPanelDescriptor,
) -> Result<PanelAddon, String> {
    let id = descriptor.id.trim();
    if !is_valid_addon_id(id) {
        return Err(format!(
            "invalid Orbit panel id `{id}` (expected ^[a-z0-9][a-z0-9-]{{0,47}}$)"
        ));
    }
    let name = descriptor.name.trim();
    if name.is_empty() {
        return Err(format!("Orbit panel `{id}` has an empty name"));
    }
    let url = descriptor.url.trim();
    if !is_valid_panel_url(url) {
        return Err(format!(
            "Orbit panel `{id}` url `{url}` must be an https:// or loopback http:// URL"
        ));
    }
    let preview_url = descriptor
        .preview_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != url)
        .and_then(|candidate| {
            if is_valid_panel_url(candidate) {
                Some(candidate.to_owned())
            } else {
                log::warn!("ignoring invalid Orbit panel `{id}` previewUrl `{candidate}`");
                None
            }
        });
    let orbit_project = descriptor
        .orbit_project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|slug| {
            if is_valid_orbit_project_slug(slug) {
                Some(slug.to_owned())
            } else {
                log::warn!("ignoring invalid Orbit panel `{id}` orbitProject `{slug}`");
                None
            }
        });
    let icon = descriptor
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let tools = descriptor
        .tools
        .iter()
        .filter_map(|tool| {
            let tool_name = tool.name.trim();
            if tool_name.is_empty() {
                return None;
            }
            Some(PanelAddonTool {
                name: tool_name.to_owned(),
                description: tool.description.trim().to_owned(),
                input_schema: tool.input_schema.clone(),
            })
        })
        .collect();

    // The profile cannot grant bridge capabilities (#543): any writer of the profile could
    // otherwise hand this Mac's Gateway authority to any page. `descriptor.capabilities` is ignored;
    // only a URL configured on this Mac gets a grant (see `merge_addons`).
    Ok(PanelAddon {
        manifest: PanelAddonManifest {
            id: id.to_owned(),
            name: name.to_owned(),
            icon,
            needs_project: descriptor.needs_project,
            entry: None,
            url: Some(url.to_owned()),
            preview_url,
            orbit_project,
            dev_url: None,
            capabilities: Vec::new(),
            tools,
        },
        root_dir: None,
        entry_rel_path: None,
        synced: true,
        bundled: false,
    })
}

/// Merges local `~/.conn/panels/` add-ons with dynamic Orbit-advertised panels (plus any
/// `CONN_ORBIT_PANEL_URL` override).
///
/// Local `~/.conn/panels/<id>` manifests take precedence over Orbit panels with the same `id` so
/// developers can run a local fork seamlessly.
#[must_use]
pub(crate) fn merge_addons(
    local: Vec<PanelAddon>,
    orbit_panels: &[OrbitPanelDescriptor],
) -> Vec<PanelAddon> {
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut merged: Vec<PanelAddon> = Vec::with_capacity(local.len() + orbit_panels.len() + 1);
    for addon in local {
        if seen_ids.insert(addon.manifest.id.clone()) {
            merged.push(addon);
        }
    }

    let mut effective_orbit: Vec<OrbitPanelDescriptor> = orbit_panels
        .iter()
        .filter(|panel| panel.supports_platform(OrbitPanelPlatform::Desktop))
        .cloned()
        .collect();
    let env_orbit_url = configured_orbit_panel_url();
    if let Some(override_url) = env_orbit_url.clone() {
        if let Some(existing) = effective_orbit.iter_mut().find(|p| p.id.trim() == "orbit") {
            existing.url = override_url;
        } else {
            effective_orbit.push(OrbitPanelDescriptor {
                id: "orbit".to_owned(),
                name: "Orbit".to_owned(),
                icon: Some("orbit".to_owned()),
                url: override_url,
                preview_url: None,
                orbit_project: None,
                needs_project: false,
                platforms: Vec::new(),
                capabilities: Vec::new(),
                tools: Vec::new(),
            });
        }
    }

    for descriptor in &effective_orbit {
        match addon_from_orbit_panel(descriptor) {
            Ok(mut addon) => {
                if !seen_ids.insert(addon.manifest.id.clone()) {
                    continue;
                }
                // `CONN_ORBIT_PANEL_URL` is set by the user on this Mac, so that URL (and only its
                // origin, see `PanelAddon::bridge_capabilities`) gets the scoped Gateway bridge.
                if addon.manifest.id == "orbit"
                    && env_orbit_url.is_some()
                    && addon.manifest.url == env_orbit_url
                {
                    addon.manifest.capabilities =
                        vec![super::web_bridge::CAPABILITY_ORBIT_GATEWAY.to_owned()];
                }
                merged.push(addon);
            }
            Err(err) => {
                log::warn!("skipping invalid Orbit panel descriptor: {err}");
            }
        }
    }

    merged.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    merged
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

/// The app bundle's panels folder: `<App>.app/Contents/Resources/panels` beside
/// `Contents/MacOS/<exe>`, where `scripts/bundle-app.sh` stages the built API Client.
#[must_use]
pub(crate) fn bundled_panels_dir() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(dir) = TEST_BUNDLED_PANELS_DIR.with(|slot| slot.borrow().clone()) {
        return dir;
    }
    let exe = std::env::current_exe().ok()?;
    bundled_panels_dir_for_exe(&exe)
}

/// [`bundled_panels_dir`] for the executable at `exe`, when that folder exists.
#[must_use]
pub(crate) fn bundled_panels_dir_for_exe(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?.parent()?.join("Resources").join("panels");
    dir.is_dir().then_some(dir)
}

/// Adds bundled add-ons whose id no user-local, `CONN_PANELS_DIR` or Orbit profile panel already
/// claims, so those overrides always win over what ships in the app.
#[must_use]
pub(crate) fn merge_bundled_addons(
    mut merged: Vec<PanelAddon>,
    bundled: Vec<PanelAddon>,
) -> Vec<PanelAddon> {
    let mut seen: HashSet<String> = merged.iter().map(|a| a.manifest.id.clone()).collect();
    let before = merged.len();
    merged.extend(
        bundled
            .into_iter()
            .filter(|addon| seen.insert(addon.manifest.id.clone())),
    );
    if merged.len() != before {
        merged.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    }
    merged
}

fn scan_bundled_addons() -> Vec<PanelAddon> {
    let mut addons = bundled_panels_dir()
        .map(|dir| scan_addons_in(&dir))
        .unwrap_or_default();
    for addon in &mut addons {
        addon.bundled = true;
    }
    addons
}

/// Maps an agent's legacy `api` panel id to the API Client add-on unless a panel claims `api`.
#[must_use]
pub(crate) fn resolve_addon_id<'a>(id: &'a str, addons: &[PanelAddon]) -> &'a str {
    let has = |wanted: &str| addons.iter().any(|a| a.manifest.id == wanted);
    if id == LEGACY_API_PANEL_ID && !has(LEGACY_API_PANEL_ID) && has(API_CLIENT_ADDON_ID) {
        API_CLIENT_ADDON_ID
    } else {
        id
    }
}

/// The add-on an agent's panel `id` reaches, through the legacy `api` alias.
#[must_use]
pub(crate) fn find_addon<'a>(id: &str, addons: &'a [PanelAddon]) -> Option<&'a PanelAddon> {
    let id = resolve_addon_id(id, addons);
    addons.iter().find(|addon| addon.manifest.id == id)
}

/// Whether a cached lookup must be rescanned before it is trusted: a miss, a tool the panel does not
/// declare, or the bundled fallback answering, which a newly installed panel would outrank.
#[must_use]
pub(crate) fn addon_lookup_may_be_stale(
    found: Option<&PanelAddon>,
    tool_name: Option<&str>,
) -> bool {
    found.is_none_or(|addon| {
        addon.bundled
            || tool_name.is_some_and(|tool| !addon.manifest.tools.iter().any(|t| t.name == tool))
    })
}

/// Whether `id` names the opt-in `CONN_WEB_PANEL_API_URL` panel: the legacy `api` id with no API
/// Client add-on to carry that URL.
#[must_use]
pub(crate) fn routes_to_configured_web_api(id: &str, addons: &[PanelAddon]) -> bool {
    #[cfg(feature = "panel-api")]
    {
        resolve_addon_id(id, addons) == LEGACY_API_PANEL_ID
            && super::web_panel::configured_api_panel_url().is_some()
    }
    #[cfg(not(feature = "panel-api"))]
    {
        let _ = (id, addons);
        false
    }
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

/// Applies runtime per-panel route overrides onto merged add-ons.
///
/// - `Some(url)` sets `manifest.preview_url` (unless it matches `default_url()`, which clears it).
/// - `None` clears `manifest.preview_url` back to the canonical default URL immediately.
pub(crate) fn apply_route_overrides(
    addons: &mut [PanelAddon],
    overrides: &HashMap<String, Option<String>>,
) {
    if overrides.is_empty() {
        return;
    }
    for addon in addons {
        let Some(entry) = overrides.get(&addon.manifest.id) else {
            continue;
        };
        match entry {
            Some(url) if is_valid_panel_url(url) => {
                // A route never carries the bridge grant to its origin; see
                // `PanelAddon::bridge_capabilities`.
                let trimmed = url.trim().to_owned();
                if addon.default_url().as_deref() == Some(trimmed.as_str()) {
                    addon.manifest.preview_url = None;
                } else {
                    addon.manifest.preview_url = Some(trimmed);
                }
            }
            Some(_) => {}
            None => {
                addon.manifest.preview_url = None;
            }
        }
    }
}

/// Live-scans installed web-panel add-ons from `CONN_PANELS_DIR` or `~/.conn/panels`, merges
/// any Orbit-discovered panels (plus `CONN_ORBIT_PANEL_URL` when configured) and the app
/// bundle's own panels, and applies runtime route overrides.
#[must_use]
pub(crate) fn load_addons_with_orbit_and_overrides(
    orbit_panels: &[OrbitPanelDescriptor],
    route_overrides: &HashMap<String, Option<String>>,
) -> Vec<PanelAddon> {
    let mut merged = load_addons_with_orbit(orbit_panels);
    apply_route_overrides(&mut merged, route_overrides);
    merged
}

/// Live-scans installed web-panel add-ons from `CONN_PANELS_DIR` or `~/.conn/panels`, merges
/// Orbit-discovered panels (plus `CONN_ORBIT_PANEL_URL`), then the app bundle's own panels.
#[must_use]
pub(crate) fn load_addons_with_orbit(orbit_panels: &[OrbitPanelDescriptor]) -> Vec<PanelAddon> {
    merge_bundled_addons(
        merge_addons(scan_default_addons(), orbit_panels),
        scan_bundled_addons(),
    )
}

/// [`load_addons_with_orbit`] without Orbit profile panels.
#[must_use]
pub(crate) fn load_addons() -> Vec<PanelAddon> {
    load_addons_with_orbit(&[])
}

/// One panel's entry in the `panel_list_tools` catalog returned to agents.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PanelToolCatalogEntry {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) needs_project: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) default_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) preview_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) orbit_project: Option<String>,
    pub(crate) tools: Vec<PanelAddonTool>,
}

/// Canonical manifest for the built-in web API panel (`apps/conn-gpui/panels/api/conn-panel.json`).
#[cfg(feature = "panel-api")]
const BUILTIN_WEB_API_MANIFEST_JSON: &str = include_str!("../../../../panels/api/conn-panel.json");

/// Returns the tool catalog entry for the opt-in `CONN_WEB_PANEL_API_URL` panel (`id: "api"`).
#[cfg(feature = "panel-api")]
#[must_use]
pub(crate) fn builtin_web_api_catalog_entry() -> PanelToolCatalogEntry {
    let url = super::web_panel::configured_api_panel_url();
    match serde_json::from_str::<PanelAddonManifest>(BUILTIN_WEB_API_MANIFEST_JSON) {
        Ok(manifest) => PanelToolCatalogEntry {
            id: "api".to_owned(),
            name: manifest.name,
            needs_project: manifest.needs_project,
            url: url.clone(),
            default_url: url,
            preview_url: None,
            orbit_project: manifest.orbit_project,
            tools: manifest.tools,
        },
        Err(err) => {
            log::warn!("failed to parse built-in web API panel manifest: {err}");
            PanelToolCatalogEntry {
                id: "api".to_owned(),
                name: "API Client".to_owned(),
                needs_project: false,
                url: url.clone(),
                default_url: url,
                preview_url: None,
                orbit_project: None,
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
            url: addon.external_url(),
            default_url: addon.default_url(),
            preview_url: addon.preview_url().map(str::to_owned),
            orbit_project: addon.orbit_project().map(str::to_owned),
            tools: addon.manifest.tools.clone(),
        });
    }
    if let Some(filter) = filter_id {
        let filter = if include_web_api {
            filter
        } else {
            resolve_addon_id(filter, addons)
        };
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

    /// Manifests as installed on a Mac (`~/.conn/panels/<id>/conn-panel.json`), loaded the way
    /// the app loads them.
    fn installed_addon(id: &str, manifest: &str) -> (TempDir, PanelAddon) {
        let dir = TempDir::new().expect("temp dir");
        let addon_dir = dir.path().join(id);
        write_file(&addon_dir.join(MANIFEST_FILENAME), manifest);
        write_file(&addon_dir.join("dist/index.html"), "<!doctype html>");
        let addon = load_addon_dir(&addon_dir).expect("the manifest loads");
        (dir, addon)
    }

    /// Any capability on a panel's bridge stops agent scripts on its desktop tabs: a script
    /// could read the bridge token from the page and use it as this Mac.
    #[test]
    fn a_panel_whose_bridge_grants_any_capability_runs_no_agent_scripts() {
        for (id, manifest, scripts) in [
            (
                "api-addon",
                include_str!("fixtures/api-addon/conn-panel.json"),
                false,
            ),
            (
                "orbit",
                include_str!("fixtures/orbit/conn-panel.json"),
                false,
            ),
            (
                "radar",
                include_str!("fixtures/radar/conn-panel.json"),
                true,
            ),
        ] {
            let (_dir, addon) = installed_addon(id, manifest);
            let policy = addon.preview_policy(None);
            assert_eq!(policy.scripts, scripts, "{id}");
            assert_eq!(policy.private_params, ["bridge", "token"], "{id}");
        }
        let (_dir, api) = installed_addon(
            "api-addon",
            include_str!("fixtures/api-addon/conn-panel.json"),
        );
        assert_eq!(api.manifest.capabilities, ["api.send"]);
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
            Some("orbit"),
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
            Some("radar"),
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
        assert_eq!(addons[0].entry_rel_path.as_deref(), Some("dist/index.html"));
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
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../panels/api/conn-panel.json");
        let raw = fs::read_to_string(&manifest_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", manifest_path.display()));
        let manifest: PanelAddonManifest = serde_json::from_str(&raw)
            .unwrap_or_else(|err| panic!("invalid JSON in {}: {err}", manifest_path.display()));
        assert!(is_valid_addon_id(&manifest.id));
        assert!(!manifest.name.trim().is_empty());
        assert_eq!(manifest.entry.as_deref(), Some("dist/index.html"));
        assert!(manifest.capabilities.iter().any(|c| c == "api.send"));
        assert!(
            manifest.tools.iter().any(|t| t.name == "api_request"),
            "canonical API manifest must declare api_request tool"
        );
    }

    fn stage_bundled_api_client(resources: &Path) -> PathBuf {
        let panels = resources.join("panels");
        let dir = panels.join(API_CLIENT_ADDON_ID);
        let canonical = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../panels/api");
        let manifest = fs::read_to_string(canonical.join(MANIFEST_FILENAME)).expect("manifest");
        write_file(&dir.join(MANIFEST_FILENAME), &manifest);
        write_file(&dir.join("dist/index.html"), "<!doctype html>");
        panels
    }

    #[test]
    fn bundled_panels_dir_sits_in_the_app_bundle_resources() {
        let temp = TempDir::new().expect("tempdir");
        let contents = temp.path().join("Conn GPUI.app/Contents");
        let exe = contents.join("MacOS/conn-app");
        assert_eq!(
            bundled_panels_dir_for_exe(&exe),
            None,
            "no Resources/panels yet"
        );
        let panels = stage_bundled_api_client(&contents.join("Resources"));
        assert_eq!(bundled_panels_dir_for_exe(&exe), Some(panels));
    }

    #[test]
    fn clean_profile_resolves_the_bundled_api_client_without_localhost() {
        let temp = TempDir::new().expect("tempdir");
        let _user = set_test_panels_dir(temp.path().join("empty-profile"));
        let bundled = stage_bundled_api_client(&temp.path().join("Resources"));
        let _bundled = set_test_bundled_panels_dir(Some(bundled.clone()));
        let _orbit = set_test_orbit_panel_url(None);

        let addons = load_addons_with_orbit(&[]);
        assert_eq!(addons.len(), 1);
        let api = &addons[0];
        assert_eq!(api.manifest.id, API_CLIENT_ADDON_ID);
        assert_eq!(api.manifest.name, "API Client");
        assert!(!api.manifest.needs_project, "opens in projectless threads");
        assert_eq!(
            api.external_url(),
            None,
            "served from the bundle, not a dev URL"
        );
        // The loader canonicalizes roots (macOS temp dirs sit behind `/var` -> `/private/var`).
        let bundled_root = fs::canonicalize(bundled.join(API_CLIENT_ADDON_ID)).expect("root");
        assert_eq!(api.root_dir.as_deref(), Some(bundled_root.as_path()));
        assert_eq!(api.entry_rel_path.as_deref(), Some("dist/index.html"));

        assert_eq!(
            resolve_addon_id(LEGACY_API_PANEL_ID, &addons),
            API_CLIENT_ADDON_ID
        );
        let catalog = build_tool_catalog(&addons, false, Some(LEGACY_API_PANEL_ID));
        assert_eq!(catalog.len(), 1, "agents' `api` id lists the API Client");
        assert_eq!(catalog[0].id, API_CLIENT_ADDON_ID);
        assert_eq!(catalog[0].url, None);
        assert!(catalog[0].tools.iter().any(|t| t.name == "api_request"));
        #[cfg(feature = "panel-api")]
        assert!(
            super::super::web_panel::WebPanelConfig::for_addon(api)
                .bridge_config()
                .requests_store
                .is_some(),
            "the bundled API Client reaches the saved requests"
        );
    }

    #[test]
    fn user_and_profile_panels_override_the_bundled_api_client() {
        let temp = TempDir::new().expect("tempdir");
        let user = temp.path().join("profile");
        write_file(
            &user.join("my-api/conn-panel.json"),
            r#"{ "id": "api-addon", "name": "My API", "devUrl": "http://127.0.0.1:5181" }"#,
        );
        let _user = set_test_panels_dir(user);
        let bundled = stage_bundled_api_client(&temp.path().join("Resources"));
        let _bundled = set_test_bundled_panels_dir(Some(bundled));
        let _orbit = set_test_orbit_panel_url(None);

        let addons = load_addons_with_orbit(&[]);
        assert_eq!(addons.len(), 1, "one API Client, the user's");
        assert_eq!(addons[0].manifest.name, "My API");
        assert_eq!(
            addons[0].external_url().as_deref(),
            Some("http://127.0.0.1:5181")
        );

        // An Orbit profile panel with the same id also outranks what ships in the app.
        let mut profile = gateway_panel("https://api.orbit", None);
        profile.id = API_CLIENT_ADDON_ID.to_owned();
        let merged =
            merge_bundled_addons(merge_addons(Vec::new(), &[profile]), scan_bundled_addons());
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].manifest.url.as_deref(), Some("https://api.orbit"));
        // Overrides keep working but never reach the saved requests.
        for addon in [&addons[0], &merged[0]] {
            let config = super::super::web_panel::WebPanelConfig::for_addon(addon);
            assert!(
                config.bridge_config().requests_store.is_none(),
                "{}",
                addon.manifest.name
            );
        }

        // A panel that already answers to `api` keeps that id for agents.
        let mut legacy_api = local_panel(None, &["api.send"]);
        legacy_api.manifest.id = LEGACY_API_PANEL_ID.to_owned();
        let both = merge_bundled_addons(vec![legacy_api], scan_bundled_addons());
        assert_eq!(
            resolve_addon_id(LEGACY_API_PANEL_ID, &both),
            LEGACY_API_PANEL_ID
        );
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn the_api_dev_url_alias_and_new_installs_reach_one_api_client() {
        let temp = TempDir::new().expect("tempdir");
        let user = temp.path().join("profile");
        let _user = set_test_panels_dir(user.clone());
        let bundled = stage_bundled_api_client(&temp.path().join("Resources"));
        let _bundled = set_test_bundled_panels_dir(Some(bundled));
        let _orbit = set_test_orbit_panel_url(None);
        let _api_url =
            super::super::web_panel::set_test_api_panel_url(Some("http://127.0.0.1:5181".into()));

        // The API dev URL points the one bundled API Client at the dev server for every entry.
        let addons = load_addons_with_orbit(&[]);
        let api = find_addon(LEGACY_API_PANEL_ID, &addons).expect("api alias");
        assert_eq!(api.manifest.id, API_CLIENT_ADDON_ID);
        assert!(
            !api.manifest.needs_project,
            "projectless threads reach it too"
        );
        assert_eq!(api.external_url().as_deref(), Some("http://127.0.0.1:5181"));
        assert!(!routes_to_configured_web_api(LEGACY_API_PANEL_ID, &addons));
        let catalog = build_tool_catalog(&addons, false, Some(LEGACY_API_PANEL_ID));
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog[0].id, API_CLIENT_ADDON_ID);
        assert!(
            routes_to_configured_web_api(LEGACY_API_PANEL_ID, &[]),
            "without the bundle the dev URL keeps the native web panel"
        );

        // The bundled fallback never answers from cache alone, so a panel installed after startup
        // wins on the first direct call by either id, and keeps its own URL.
        assert!(addon_lookup_may_be_stale(Some(api), Some("api_request")));
        write_file(
            &user.join("mine/conn-panel.json"),
            r#"{ "id": "api-addon", "name": "My API", "devUrl": "http://127.0.0.1:5199",
                 "tools": [{ "name": "my_tool", "description": "Mine",
                             "inputSchema": { "type": "object" } }] }"#,
        );
        let rescanned = load_addons_with_orbit(&[]);
        for id in [LEGACY_API_PANEL_ID, API_CLIENT_ADDON_ID] {
            let mine = find_addon(id, &rescanned).expect("installed");
            assert_eq!(mine.manifest.name, "My API", "{id}");
            assert_eq!(
                mine.external_url().as_deref(),
                Some("http://127.0.0.1:5199")
            );
            assert!(
                !addon_lookup_may_be_stale(Some(mine), Some("my_tool")),
                "{id}"
            );
            assert!(
                addon_lookup_may_be_stale(Some(mine), Some("unknown")),
                "{id}"
            );
        }
        assert!(addon_lookup_may_be_stale(None, None));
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

    #[test]
    fn panel_url_validation_accepts_https_and_loopback_and_rejects_unsafe() {
        assert!(is_valid_panel_url("https://orbit.test"));
        assert!(is_valid_panel_url("https://console.orbit/dashboard"));
        assert!(is_valid_panel_url("https://panel.example.com:8443/app"));
        assert!(is_valid_panel_url("http://127.0.0.1:5181"));
        assert!(is_valid_panel_url("http://localhost:3000/panel"));
        assert!(is_valid_panel_url("http://[::1]:8080"));

        assert!(!is_valid_panel_url("http://example.com"));
        assert!(!is_valid_panel_url("http://orbit.test"));
        assert!(!is_valid_panel_url("http://console.orbit"));
        assert!(!is_valid_panel_url("file:///etc/passwd"));
        assert!(!is_valid_panel_url("javascript:alert(1)"));
        assert!(!is_valid_panel_url("data:text/html,<h1>hi</h1>"));
        assert!(!is_valid_panel_url("https://user:pass@orbit.test"));
        assert!(!is_valid_panel_url("ftp://example.com"));
    }

    #[test]
    fn dev_url_validation_allows_loopback_dot_test_and_https_dot_orbit() {
        assert!(is_valid_dev_url("http://127.0.0.1:5181"));
        assert!(is_valid_dev_url("http://localhost:5181"));
        assert!(is_valid_dev_url("http://[::1]:5181"));
        assert!(is_valid_dev_url("http://orbit.test"));
        assert!(is_valid_dev_url("https://orbit.test"));
        assert!(is_valid_dev_url("https://app.orbit.test/panels"));
        assert!(is_valid_dev_url("https://console.orbit"));

        assert!(!is_valid_dev_url("https://evil.example.com"));
        assert!(!is_valid_dev_url("http://console.orbit"));
        assert!(!is_valid_dev_url("http://example.com:5181"));
        assert!(!is_valid_dev_url("https://.test"));
        assert!(!is_valid_dev_url("https://.orbit"));
        assert!(!is_valid_dev_url("https://user:pass@orbit.test"));
        assert!(!is_valid_dev_url("file:///etc/passwd"));
        assert!(!is_valid_dev_url("javascript:alert(1)"));
    }

    #[test]
    fn scan_addons_supports_url_only_and_orbit_dev_url_and_requires_source() {
        let temp = TempDir::new().expect("tempdir");

        // Valid URL-only manifest (no entry)
        let url_only = temp.path().join("remote-orbit");
        write_file(
            &url_only.join(MANIFEST_FILENAME),
            r#"{
                "id": "remote-orbit",
                "name": "Remote Orbit",
                "icon": "orbit",
                "url": "https://orbit.test"
            }"#,
        );

        // Valid devUrl-only manifest targeting https://*.orbit
        let orbit_dev = temp.path().join("orbit-dev");
        write_file(
            &orbit_dev.join(MANIFEST_FILENAME),
            r#"{
                "id": "orbit-dev",
                "name": "Orbit Dev",
                "icon": "server",
                "devUrl": "https://console.orbit"
            }"#,
        );

        // Invalid: none of entry, devUrl, or url
        let empty_source = temp.path().join("no-source");
        write_file(
            &empty_source.join(MANIFEST_FILENAME),
            r#"{
                "id": "no-source",
                "name": "No Source"
            }"#,
        );

        // Invalid: non-loopback plain http:// url
        let bad_url = temp.path().join("bad-url");
        write_file(
            &bad_url.join(MANIFEST_FILENAME),
            r#"{
                "id": "bad-url",
                "name": "Bad URL",
                "url": "http://example.com"
            }"#,
        );

        let addons = scan_addons_in(temp.path());
        assert_eq!(addons.len(), 2, "only the two valid URL manifests load");
        assert_eq!(addons[0].manifest.id, "orbit-dev");
        assert_eq!(addons[0].icon_path(), "superhero/server.svg");
        assert_eq!(
            addons[0].external_url().as_deref(),
            Some("https://console.orbit")
        );
        assert_eq!(addons[0].entry_rel_path, None);

        assert_eq!(addons[1].manifest.id, "remote-orbit");
        assert_eq!(addons[1].icon_path(), "brand/orbit.svg");
        assert_eq!(
            addons[1].external_url().as_deref(),
            Some("https://orbit.test")
        );
        assert_eq!(addons[1].entry_rel_path, None);
    }

    fn gateway_panel(url: &str, preview: Option<&str>) -> OrbitPanelDescriptor {
        OrbitPanelDescriptor {
            id: "orbit".to_owned(),
            name: "Orbit".to_owned(),
            icon: None,
            url: url.to_owned(),
            preview_url: preview.map(str::to_owned),
            orbit_project: None,
            needs_project: false,
            platforms: Vec::new(),
            capabilities: vec![super::super::web_bridge::CAPABILITY_ORBIT_GATEWAY.to_owned()],
            tools: Vec::new(),
        }
    }

    fn local_panel(url: Option<&str>, capabilities: &[&str]) -> PanelAddon {
        PanelAddon {
            manifest: PanelAddonManifest {
                id: "orbit".to_owned(),
                name: "Orbit".to_owned(),
                icon: None,
                needs_project: false,
                entry: url.is_none().then(|| "dist/index.html".to_owned()),
                url: url.map(str::to_owned),
                preview_url: None,
                orbit_project: Some("orbit-panel".to_owned()),
                dev_url: None,
                capabilities: capabilities.iter().map(|cap| (*cap).to_owned()).collect(),
                tools: Vec::new(),
            },
            root_dir: url.is_none().then(|| PathBuf::from("/tmp/orbit-addon")),
            entry_rel_path: url.is_none().then(|| "dist/index.html".to_owned()),
            synced: false,
            bundled: false,
        }
    }

    /// Routes `addon` the way `panel_set_route` does and returns the bridge it would mount with.
    fn routed(
        addon: &PanelAddon,
        route: Option<&str>,
    ) -> (PanelAddon, super::super::web_panel::WebPanelConfig) {
        let mut addons = vec![addon.clone()];
        let overrides = HashMap::from([(addon.manifest.id.clone(), route.map(str::to_owned))]);
        apply_route_overrides(&mut addons, &overrides);
        let addon = addons.remove(0);
        let config = super::super::web_panel::WebPanelConfig::for_addon(&addon);
        (addon, config)
    }

    fn bridge_caps(config: &super::super::web_panel::WebPanelConfig) -> HashSet<String> {
        match &config.external_url {
            Some(url) => config.effective_capabilities(url),
            None => config.capabilities.iter().cloned().collect(),
        }
    }

    #[test]
    fn profile_synced_panels_get_no_bridge() {
        let _env_guard = set_test_orbit_panel_url(None);
        for (url, preview) in [
            ("https://orbit.test", None),
            (
                "https://orbit.test",
                Some("https://feature.orbit-panel.test"),
            ),
            ("https://gateway.orbit", None),
            ("http://127.0.0.1:5173", None),
        ] {
            let addon = addon_from_orbit_panel(&gateway_panel(url, preview)).expect("valid panel");
            assert!(addon.synced);
            assert!(
                addon.manifest.capabilities.is_empty(),
                "{url}: the profile cannot grant orbit.gateway"
            );
            let config = super::super::web_panel::WebPanelConfig::for_addon(&addon);
            assert!(!config.needs_bridge(), "{url}: no bridge");
            assert!(config.remote_bridge_origin().is_none());
            assert!(config.bridge_config().allowed_origins.is_empty());
            let (_, attach) = config.resolve_target_url(Some(("http://127.0.0.1:1", "tok")));
            assert!(!attach, "{url}: no credentials");
        }

        let merged = merge_addons(Vec::new(), &[gateway_panel("https://orbit.test", None)]);
        assert!(merged[0].manifest.capabilities.is_empty());
        assert!(merged[0].bridge_capabilities().is_empty());
    }

    #[test]
    fn locally_configured_panel_keeps_its_bridge_only_at_its_configured_origin() {
        let gateway = super::super::web_bridge::CAPABILITY_ORBIT_GATEWAY;
        let local = local_panel(Some("https://orbit-panel.test"), &[gateway, "api.send"]);

        // Configured origin: the scoped Gateway bridge, never api.send.
        let (_, config) = routed(&local, None);
        assert!(config.needs_bridge());
        assert_eq!(
            config.remote_bridge_origin().as_deref(),
            Some("https://orbit-panel.test")
        );
        assert_eq!(bridge_caps(&config), HashSet::from([gateway.to_owned()]));

        // An agent's `panel_set_route` to another origin: the page loads, the bridge stays home.
        for route in [
            "https://other.project.test",
            "https://feature.orbit-panel.test",
            "https://orbit-panel.test:8443",
            "https://gateway.orbit",
            "http://127.0.0.1:5173",
            "http://localhost:4173/app",
        ] {
            let (addon, config) = routed(&local, Some(route));
            assert_eq!(
                addon.external_url().as_deref(),
                Some(route),
                "{route} loads"
            );
            assert!(addon.bridge_capabilities().is_empty(), "{route}: no grant");
            assert!(!config.needs_bridge(), "{route}: no bridge");
            assert!(bridge_caps(&config).is_empty(), "{route}: no capability");
            assert!(
                config.remote_bridge_origin().is_none(),
                "{route}: no origin"
            );
            assert!(
                config.bridge_config().allowed_origins.is_empty(),
                "{route}: no CORS origin"
            );
            let (target, attach) = config.resolve_target_url(Some(("http://127.0.0.1:1", "tok")));
            assert!(!attach, "{route}: no setBridge");
            assert!(!target.contains("token="), "{route}: no token in the URL");
        }

        // A route back to the configured origin (any path) restores the bridge, as does a reset.
        for route in [
            Some("https://orbit-panel.test"),
            Some("https://orbit-panel.test/x"),
            None,
        ] {
            let (_, config) = routed(&local, route);
            assert!(config.needs_bridge(), "{route:?}: bridge restored");
            assert_eq!(bridge_caps(&config), HashSet::from([gateway.to_owned()]));
        }
    }

    #[test]
    fn loopback_routes_do_not_escalate_to_declared_capabilities() {
        let gateway = super::super::web_bridge::CAPABILITY_ORBIT_GATEWAY;

        // A loopback URL the user configured keeps everything it declares, at that origin only.
        let dev = local_panel(Some("http://127.0.0.1:5181"), &["api.send", gateway]);
        assert_eq!(
            bridge_caps(&routed(&dev, None).1),
            HashSet::from(["api.send".to_owned(), gateway.to_owned()])
        );
        let (_, other_port) = routed(&dev, Some("http://127.0.0.1:5182"));
        assert!(bridge_caps(&other_port).is_empty());
        assert!(!other_port.needs_bridge());

        // A bundled panel routed to loopback loses api.send instead of handing it to that page.
        let bundled = local_panel(None, &["api.send"]);
        assert!(routed(&bundled, None).1.needs_bridge());
        let (_, routed_cfg) = routed(&bundled, Some("http://127.0.0.1:5173"));
        assert!(bridge_caps(&routed_cfg).is_empty());
        let (target, attach) = routed_cfg.resolve_target_url(Some(("http://127.0.0.1:1", "tok")));
        assert!(!attach);
        assert_eq!(target, "http://127.0.0.1:5173");

        // An https panel routed to loopback gets nothing either.
        let hosted = local_panel(Some("https://orbit-panel.test"), &[gateway, "api.send"]);
        assert!(bridge_caps(&routed(&hosted, Some("http://localhost:5173")).1).is_empty());
    }

    #[test]
    fn env_configured_orbit_panel_holds_the_bridge_only_at_its_env_url() {
        let gateway = super::super::web_bridge::CAPABILITY_ORBIT_GATEWAY;
        let env_url = "https://panel-dev.orbit-panel.test:5173";
        let _env_guard = set_test_orbit_panel_url(Some(env_url.to_owned()));

        // No profile panel: the synthetic env panel gets the scoped bridge.
        let merged = merge_addons(Vec::new(), &[]);
        assert_eq!(merged[0].bridge_capabilities(), vec![gateway.to_owned()]);

        // The profile's panel takes the env URL, but its own grant and route don't count.
        let merged = merge_addons(
            Vec::new(),
            &[gateway_panel(
                "https://orbit.test",
                Some("https://feature.orbit-panel.test"),
            )],
        );
        let orbit = &merged[0];
        assert_eq!(orbit.configured_url().as_deref(), Some(env_url));
        assert_eq!(
            orbit.external_url().as_deref(),
            Some("https://feature.orbit-panel.test")
        );
        assert!(
            orbit.bridge_capabilities().is_empty(),
            "profile route: no bridge"
        );
        let (_, home) = routed(orbit, None);
        assert_eq!(bridge_caps(&home), HashSet::from([gateway.to_owned()]));
        let (_, away) = routed(orbit, Some("https://other.project.test"));
        assert!(bridge_caps(&away).is_empty(), "agent route: no bridge");
    }

    #[test]
    fn a_route_change_remounts_the_panel() {
        let gateway = super::super::web_bridge::CAPABILITY_ORBIT_GATEWAY;
        let local = local_panel(Some("https://orbit-panel.test"), &[gateway]);
        let (away, _) = routed(&local, Some("https://other.project.test"));
        let (home, _) = routed(&away, None);
        assert!(
            !local.same_host(&away),
            "a new origin remounts without the bridge"
        );
        assert!(local.same_host(&home));
        let mut revoked = local.clone();
        revoked.manifest.capabilities.clear();
        assert!(
            !local.same_host(&revoked),
            "a revoked grant remounts the panel"
        );

        // A rescan moves the configured origin while the panel stays on its route: the grant
        // goes, so the panel remounts, and its script policy follows the new bridge.
        let mut routed_home = local;
        routed_home.manifest.preview_url = Some("https://orbit-panel.test/route".to_owned());
        let mut moved = routed_home.clone();
        moved.manifest.url = Some("https://moved.orbit-panel.test".to_owned());
        assert_eq!(routed_home.external_url(), moved.external_url());
        assert_eq!(routed_home.bridge_capabilities(), vec![gateway.to_owned()]);
        assert!(moved.bridge_capabilities().is_empty());
        assert!(
            !routed_home.same_host(&moved),
            "a new configured origin remounts the panel"
        );
        assert!(!routed_home.preview_policy(None).scripts);
        assert!(moved.preview_policy(None).scripts);
    }

    #[test]
    fn merge_addons_combines_orbit_panels_with_local_override_and_env_override() {
        let _env_guard = set_test_orbit_panel_url(None);
        let temp = TempDir::new().expect("tempdir");

        // Local fork overriding `orbit` + another local add-on `notes`
        let notes_dir = temp.path().join("notes");
        write_file(&notes_dir.join("dist/index.html"), "<!doctype html>");
        write_file(
            &notes_dir.join(MANIFEST_FILENAME),
            r#"{ "id": "notes", "name": "Notes", "entry": "dist/index.html" }"#,
        );
        let local_only_notes = scan_addons_in(temp.path());

        let remote_panels = vec![
            OrbitPanelDescriptor {
                id: "orbit".to_owned(),
                name: "Orbit".to_owned(),
                icon: Some("server".to_owned()),
                url: "https://orbit.test".to_owned(),
                preview_url: None,
                orbit_project: Some("orbit-panel".to_owned()),
                needs_project: false,
                platforms: vec![OrbitPanelPlatform::Desktop, OrbitPanelPlatform::Mobile],
                capabilities: Vec::new(),
                tools: vec![conn_desktop::orbit::OrbitPanelTool {
                    name: "orbit_navigate".to_owned(),
                    description: "Navigate Orbit".to_owned(),
                    input_schema: serde_json::json!({ "type": "object" }),
                }],
            },
            OrbitPanelDescriptor {
                id: "phone-only".to_owned(),
                name: "Phone Only".to_owned(),
                icon: Some("phone".to_owned()),
                url: "https://mobile.orbit".to_owned(),
                preview_url: None,
                orbit_project: None,
                needs_project: false,
                platforms: vec![OrbitPanelPlatform::Mobile],
                capabilities: Vec::new(),
                tools: Vec::new(),
            },
            OrbitPanelDescriptor {
                id: "bad-remote".to_owned(),
                name: "Unsafe".to_owned(),
                icon: None,
                url: "javascript:alert(1)".to_owned(),
                preview_url: None,
                orbit_project: None,
                needs_project: false,
                platforms: Vec::new(),
                capabilities: Vec::new(),
                tools: Vec::new(),
            },
        ];

        // 1. Without a local `orbit` fork, the Orbit-advertised panel merges cleanly.
        let merged = merge_addons(local_only_notes, &remote_panels);
        assert_eq!(
            merged.len(),
            2,
            "valid Orbit panel merges alongside local notes"
        );
        let orbit = merged
            .iter()
            .find(|a| a.manifest.id == "orbit")
            .expect("orbit panel present");
        assert_eq!(orbit.manifest.name, "Orbit");
        assert_eq!(orbit.external_url().as_deref(), Some("https://orbit.test"));
        assert_eq!(orbit.root_dir, None);
        assert!(orbit.manifest.capabilities.is_empty());
        assert_eq!(orbit.manifest.tools.len(), 1);
        assert_eq!(orbit.manifest.tools[0].name, "orbit_navigate");

        // 2. Adding a local `~/.conn/panels/orbit` overrides the remote Orbit panel.
        let local_orbit_dir = temp.path().join("orbit");
        write_file(&local_orbit_dir.join("dist/index.html"), "<!doctype html>");
        write_file(
            &local_orbit_dir.join(MANIFEST_FILENAME),
            r#"{
                "id": "orbit",
                "name": "Orbit Local Fork",
                "icon": "orbit",
                "entry": "dist/index.html",
                "devUrl": "http://127.0.0.1:5190"
            }"#,
        );
        let local_with_override = scan_addons_in(temp.path());
        let overridden = merge_addons(local_with_override, &remote_panels);
        let orbit_local = overridden
            .iter()
            .find(|a| a.manifest.id == "orbit")
            .expect("local orbit fork present");
        assert_eq!(orbit_local.manifest.name, "Orbit Local Fork");
        assert_eq!(
            orbit_local.external_url().as_deref(),
            Some("http://127.0.0.1:5190")
        );
        assert!(orbit_local.root_dir.is_some());

        // 3. CONN_ORBIT_PANEL_URL exposes the orbit panel even with an empty remote list.
        let _orbit_url_guard = set_test_orbit_panel_url(Some("https://orbit.test".to_owned()));
        let env_merged = merge_addons(Vec::new(), &[]);
        assert_eq!(env_merged.len(), 1);
        assert_eq!(env_merged[0].manifest.id, "orbit");
        assert_eq!(env_merged[0].manifest.name, "Orbit");
        assert_eq!(env_merged[0].icon_path(), "brand/orbit.svg");
        assert_eq!(
            env_merged[0].external_url().as_deref(),
            Some("https://orbit.test")
        );

        // 4. CONN_ORBIT_PANEL_URL overrides URL while keeping Orbit-advertised tools.
        let env_overridden = merge_addons(Vec::new(), &remote_panels);
        assert_eq!(env_overridden.len(), 1);
        assert_eq!(
            env_overridden[0].external_url().as_deref(),
            Some("https://orbit.test")
        );
        assert_eq!(env_overridden[0].manifest.tools.len(), 1);
        assert_eq!(env_overridden[0].manifest.tools[0].name, "orbit_navigate");
    }
}
