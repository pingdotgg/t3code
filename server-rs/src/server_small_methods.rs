//! Small environment RPCs: linked-environment names and the runtime modes a provider
//! instance's own settings forbid in a folder. (`server.getSettings` is served straight
//! from the settings snapshot in application.rs.)
use crate::http_server::RpcFailure;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

pub fn handles(tag: &str) -> bool {
    matches!(
        tag,
        "server.getSettings" | "server.getProviderRuntimeModeLimits" | "peerLinks.names"
    )
}

fn invalid() -> RpcFailure {
    RpcFailure::Die(json!({"name":"Error","message":"Invalid RPC payload"}))
}

/// Names only: unlike `peerLinks.list` this never probes a peer, so it stays instant.
/// Expired links are left out because a thread link into one can no longer be read.
pub fn peer_link_names(db: &Mutex<rusqlite::Connection>) -> Result<Value, RpcFailure> {
    let storage = || {
        RpcFailure::Fail(json!({
            "_tag":"PeerLinkError","reason":"storage",
            "message":"Linked environments could not be read or saved here. The server log has details.",
        }))
    };
    let conn = db.lock().map_err(|_| storage())?;
    let mut statement = conn
        .prepare("SELECT environment_id,label,expires_at,linked_at,fenced FROM peer_environment_links ORDER BY label,environment_id")
        .map_err(|_| storage())?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(|_| storage())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| storage())?;
    let now = chrono::Utc::now();
    let mut links = Vec::new();
    for (id, label, expires_at, linked_at, fenced) in rows {
        // The same expiry rule `peerLinks.list` reports.
        let expiry = if fenced == 1 { expires_at } else { linked_at };
        let expired = chrono::DateTime::parse_from_rfc3339(&expiry).map_err(|_| storage())? <= now;
        if !expired {
            links.push(json!({"environmentId":id,"label":label}));
        }
    }
    Ok(json!({"links":links}))
}

/// What one Claude settings file says about auto mode. `None` means the file's shape is one
/// Claude's own schema would reject, which makes the whole answer "no limit known".
fn auto_disabled(settings: &Value) -> Option<bool> {
    let disables = |value: Option<&Value>| match value {
        None | Some(Value::Bool(false)) => Some(false),
        Some(Value::String(text)) if text == "disable" => Some(true),
        _ => None,
    };
    let top = disables(settings.get("disableAutoMode"))?;
    let nested = match settings.get("permissions") {
        None => false,
        Some(permissions @ Value::Object(_)) => {
            // Bypass is validated too, as upstream's decoder rejects a bad value there.
            disables(permissions.get("disableBypassPermissionsMode"))?;
            disables(permissions.get("disableAutoMode"))?
        }
        Some(_) => return None,
    };
    Some(top || nested)
}

/// A file that does not exist is an empty source; one that cannot be read or parsed is an error.
fn read_source(path: &Path) -> Result<Value, ()> {
    match std::fs::metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(_) => return Err(()),
        Ok(meta) if meta.len() > 1_048_576 => return Err(()),
        Ok(_) => {}
    }
    let bytes = std::fs::read(path).map_err(|_| ())?;
    let value: Value = crate::lenient_json::parse(&bytes).map_err(|_| ())?;
    if value.is_object() {
        Ok(value)
    } else {
        Err(())
    }
}

fn managed_directory() -> PathBuf {
    if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/ClaudeCode")
    } else {
        PathBuf::from("/etc/claude-code")
    }
}

fn managed_files(directory: &Path) -> Vec<PathBuf> {
    let mut files = vec![directory.join("managed-settings.json")];
    let mut drop_ins: Vec<PathBuf> = std::fs::read_dir(directory.join("managed-settings.d"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| !name.starts_with('.') && name.ends_with(".json"))
        })
        .map(|entry| entry.path())
        .collect();
    drop_ins.sort();
    files.extend(drop_ins);
    files
}

/// `--settings <json|file>` from the instance's launch arguments; a person's own, like user settings.
fn launch_settings(launch_args: &str, cwd: &Path) -> Result<Vec<Value>, ()> {
    let Some(args) = shlex::split(launch_args) else {
        return Ok(Vec::new());
    };
    let mut found = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = args[index]
            .split_once('=')
            .map_or((args[index].as_str(), None), |(a, b)| (a, Some(b)));
        if flag == "--settings" {
            let value = match inline {
                Some(value) => Some(value.to_owned()),
                None => {
                    index += 1;
                    args.get(index).cloned()
                }
            };
            if let Some(value) = value {
                if value.trim_start().starts_with('{') {
                    found.push(
                        crate::lenient_json::parse::<Value>(value.as_bytes()).map_err(|_| ())?,
                    );
                } else {
                    found.push(read_source(&cwd.join(&value))?);
                }
            }
        }
        index += 1;
    }
    Ok(found)
}

fn claude_home(config: &Value) -> Option<PathBuf> {
    config["homePath"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .and_then(|path| crate::provider::instance::home_path(path).ok())
        .or_else(|| {
            std::env::var_os("CLAUDE_CONFIG_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude")))
}

fn gather_sources(
    config: &Value,
    cwd: &Path,
    managed_dir: &Path,
    home: &Path,
) -> Result<Vec<(&'static str, Value)>, ()> {
    let mut sources: Vec<(&'static str, Value)> = Vec::new();
    for file in managed_files(managed_dir) {
        sources.push(("managed-settings", read_source(&file)?));
    }
    sources.push((
        "managed-settings",
        read_source(&home.join("remote-settings.json"))?,
    ));
    sources.push(("user-settings", read_source(&home.join("settings.json"))?));
    sources.push((
        "project-settings",
        read_source(&cwd.join(".claude/settings.json"))?,
    ));
    sources.push((
        "project-settings",
        read_source(&cwd.join(".claude/settings.local.json"))?,
    ));
    if let Some(args) = config["launchArgs"].as_str() {
        for value in launch_settings(args, cwd)? {
            sources.push(("user-settings", value));
        }
    }
    Ok(sources)
}

/// Which settings turn Claude's auto mode off for `cwd`, from the files alone. A setting cannot
/// say what Claude decides at start-up, so a mode reported available can still be refused.
/// Unreadable settings report no limit; the thread's own notice covers a refused mode.
pub fn claude_auto_disabled_by(
    config: &Value,
    cwd: &Path,
    managed_dir: &Path,
) -> Option<&'static str> {
    let home = claude_home(config)?;
    let sources = gather_sources(config, cwd, managed_dir, &home).ok()?;
    let mut reasons = Vec::new();
    for (reason, value) in &sources {
        if auto_disabled(value)? {
            reasons.push(*reason);
        }
    }
    // The broadest setting wins when several turn it off.
    ["managed-settings", "user-settings", "project-settings"]
        .into_iter()
        .find(|reason| reasons.contains(reason))
}

pub fn runtime_mode_limits(settings: &Value, payload: &Value) -> Result<Value, RpcFailure> {
    let text = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let (instance_id, cwd) = match (text("instanceId"), text("cwd")) {
        (Some(instance), Some(cwd)) => (instance, cwd),
        _ => return Err(invalid()),
    };
    let entry = settings["providerInstances"].get(instance_id);
    let driver = entry
        .and_then(|entry| entry["driver"].as_str())
        .unwrap_or(instance_id);
    // Only Claude's settings can forbid a mode today; other drivers report no limit.
    let limit = if driver == "claudeAgent" {
        let config = entry.map_or(json!({}), |entry| entry["config"].clone());
        claude_auto_disabled_by(&config, Path::new(cwd), &managed_directory())
    } else {
        None
    };
    let limits: Vec<Value> = limit
        .map(|reason| json!({"mode":"auto","reason":reason}))
        .into_iter()
        .collect();
    Ok(json!({"limits":limits}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn fixture() -> (PathBuf, PathBuf, PathBuf, PathBuf, Value) {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "r3-mode-limits-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        let cwd = root.join("project");
        let managed = root.join("managed");
        std::fs::create_dir_all(&cwd).unwrap();
        let config = json!({"homePath": home.to_string_lossy()});
        (root, home, cwd, managed, config)
    }

    #[test]
    fn no_settings_means_no_limit() {
        let (root, _home, cwd, managed, config) = fixture();
        assert_eq!(claude_auto_disabled_by(&config, &cwd, &managed), None);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn names_the_broadest_source_that_disables_auto() {
        let (root, home, cwd, managed, config) = fixture();
        write(
            &cwd.join(".claude/settings.json"),
            r#"{"permissions":{"disableAutoMode":"disable"}}"#,
        );
        assert_eq!(
            claude_auto_disabled_by(&config, &cwd, &managed),
            Some("project-settings")
        );
        write(&home.join("settings.json"), r#"{"disableAutoMode":"disable"}"#);
        assert_eq!(
            claude_auto_disabled_by(&config, &cwd, &managed),
            Some("user-settings")
        );
        write(
            &managed.join("managed-settings.d/10.json"),
            r#"{"disableAutoMode":"disable"}"#,
        );
        assert_eq!(
            claude_auto_disabled_by(&config, &cwd, &managed),
            Some("managed-settings")
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn remote_settings_count_as_managed_and_launch_args_as_user() {
        let (root, home, cwd, managed, mut config) = fixture();
        config["launchArgs"] = json!(r#"--settings '{"disableAutoMode":"disable"}'"#);
        assert_eq!(
            claude_auto_disabled_by(&config, &cwd, &managed),
            Some("user-settings")
        );
        write(
            &home.join("remote-settings.json"),
            r#"{"disableAutoMode":"disable"}"#,
        );
        assert_eq!(
            claude_auto_disabled_by(&config, &cwd, &managed),
            Some("managed-settings")
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn false_and_unreadable_settings_report_no_limit() {
        let (root, home, cwd, managed, config) = fixture();
        write(&home.join("settings.json"), r#"{"disableAutoMode":false}"#);
        assert_eq!(claude_auto_disabled_by(&config, &cwd, &managed), None);
        write(
            &cwd.join(".claude/settings.json"),
            r#"{"disableAutoMode":"disable"}"#,
        );
        write(&home.join("settings.json"), r#"{"disableAutoMode":true}"#);
        assert_eq!(claude_auto_disabled_by(&config, &cwd, &managed), None);
        write(&home.join("settings.json"), "not json");
        assert_eq!(claude_auto_disabled_by(&config, &cwd, &managed), None);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn limits_response_shape_and_driver_gate() {
        let (root, _home, cwd, _managed, config) = fixture();
        write(
            &cwd.join(".claude/settings.json"),
            r#"{"disableAutoMode":"disable"}"#,
        );
        let settings = json!({"providerInstances":{
            "claude":{"driver":"claudeAgent","config":config},
            "codex":{"driver":"codex","config":{}},
        }});
        let payload = json!({"instanceId":"claude","cwd":cwd.to_string_lossy()});
        let limits = runtime_mode_limits(&settings, &payload).ok().unwrap();
        // A real managed policy on this machine can outrank the project file.
        assert_eq!(limits["limits"][0]["mode"], "auto");
        let other = json!({"instanceId":"codex","cwd":cwd.to_string_lossy()});
        assert_eq!(
            runtime_mode_limits(&settings, &other).ok().unwrap(),
            json!({"limits":[]})
        );
        assert!(
            runtime_mode_limits(&settings, &json!({"instanceId":"claude","cwd":"  "})).is_err()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn names_skip_expired_links_without_probing() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE peer_environment_links(environment_id TEXT, label TEXT, expires_at TEXT, linked_at TEXT, fenced INTEGER);
            INSERT INTO peer_environment_links VALUES('a','Alpha','2999-01-01T00:00:00Z','2020-01-01T00:00:00Z',1);
            INSERT INTO peer_environment_links VALUES('b','Beta','2000-01-01T00:00:00Z','2020-01-01T00:00:00Z',1);
            INSERT INTO peer_environment_links VALUES('c','Gamma','2000-01-01T00:00:00Z','2999-01-01T00:00:00Z',0);",
        )
        .unwrap();
        let result = peer_link_names(&Mutex::new(db)).ok().unwrap();
        assert_eq!(
            result,
            json!({"links":[{"environmentId":"a","label":"Alpha"},{"environmentId":"c","label":"Gamma"}]})
        );
    }
}
