//! Where `conn-gpui` keeps its small preference files, and how it writes them.

use std::path::{Path, PathBuf};

/// A preference file beside the other `conn-gpui` files: under `CONN_GPUI_CONFIG_DIR`, else in
/// Application Support. Tests keep nothing on disk.
#[must_use]
pub fn settings_path(filename: &str) -> Option<PathBuf> {
    if crate::in_test() {
        return None;
    }
    if let Some(dir) = std::env::var_os("CONN_GPUI_CONFIG_DIR") {
        return Some(PathBuf::from(dir).join(filename));
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    Some(
        home.join("Library/Application Support/conn-gpui")
            .join(filename),
    )
}

/// Writes `json` to `path` through a temporary file, readable by the user only (some files hold
/// unsent prompts).
pub fn write_private_file(path: &Path, json: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)
}
