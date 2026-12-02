use std::{fs, path::PathBuf, process::Command};

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "conn-cli-bin-{label}-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_conn-server")
}

#[test]
fn leading_state_base_and_home_dir_flags_work_before_subcommand() {
    let state_dir = TempDir::new("leading-state");
    let base_dir = TempDir::new("leading-base");
    let home_dir = TempDir::new("leading-home");

    for (flag, dir) in [
        ("--state-dir", &state_dir.0),
        ("--base-dir", &base_dir.0),
        ("--home-dir", &home_dir.0),
    ] {
        let out = Command::new(bin())
            .args([
                flag,
                dir.to_str().expect("utf8 path"),
                "auth",
                "session",
                "list",
                "--json",
            ])
            .output()
            .expect("run conn-server");
        assert!(
            out.status.success(),
            "{flag} before subcommand failed (exit {:?}): stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert_eq!(stdout.trim(), "[]", "{flag} should print empty JSON array");
    }
}

#[test]
fn subcommand_help_works_on_readonly_state_dir_and_version_exits_0() {
    let ro_dir = TempDir::new("readonly");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&ro_dir.0, fs::Permissions::from_mode(0o555))
            .expect("make dir read-only");
    }

    let help = Command::new(bin())
        .args([
            "auth",
            "--help",
            "--state-dir",
            ro_dir.0.to_str().expect("utf8 path"),
        ])
        .output()
        .expect("run auth --help");
    assert!(
        help.status.success(),
        "auth --help on read-only state dir must exit 0, got {:?}: stderr={}",
        help.status.code(),
        String::from_utf8_lossy(&help.stderr)
    );
    assert!(
        !ro_dir.0.join("laravel-app.key").exists(),
        "auth --help must not create laravel-app.key"
    );

    let version = Command::new(bin())
        .args(["auth", "--version"])
        .output()
        .expect("run auth --version");
    assert!(
        version.status.success(),
        "auth --version must exit 0, got {:?}: stderr={}",
        version.status.code(),
        String::from_utf8_lossy(&version.stderr)
    );
    let stdout = String::from_utf8_lossy(&version.stdout);
    assert!(
        stdout.starts_with("conn-server "),
        "auth --version should print conn-server version, got: {stdout}"
    );
}
