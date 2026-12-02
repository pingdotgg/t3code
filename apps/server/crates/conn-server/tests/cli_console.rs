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

#[test]
fn leading_and_trailing_state_dir_token_only_outputs_exact_65_bytes() {
    let dir = TempDir::new("token-only");
    let dir_str = dir.0.to_str().expect("utf8 path");

    for args in [
        vec![
            "--state-dir",
            dir_str,
            "auth",
            "session",
            "issue",
            "--label",
            "Check",
            "--token-only",
        ],
        vec![
            "auth",
            "session",
            "issue",
            "--label",
            "Check",
            "--token-only",
            "--state-dir",
            dir_str,
        ],
    ] {
        let out = Command::new(bin())
            .args(&args)
            .output()
            .expect("run auth session issue --token-only");
        assert!(
            out.status.success(),
            "args {args:?} failed (exit {:?}): stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            out.stdout.len(),
            65,
            "expected exactly 65 bytes (<64-char-token>\\n) for {args:?}, got {} bytes: {:?}",
            out.stdout.len(),
            String::from_utf8_lossy(&out.stdout)
        );
        assert!(
            out.stdout.ends_with(b"\n"),
            "expected trailing newline for {args:?}"
        );
        let token = &out.stdout[..64];
        assert!(
            token.iter().all(|b| b.is_ascii_hexdigit()),
            "expected 64 hex chars for {args:?}, got {:?}",
            String::from_utf8_lossy(token)
        );
    }
}

#[test]
fn mixed_leading_and_trailing_state_dir_issues_credential_only_in_winning_directory() {
    let dir_a = TempDir::new("mixed-a");
    let dir_b = TempDir::new("mixed-b");
    let a_str = dir_a.0.to_str().expect("utf8 path a");
    let b_str = dir_b.0.to_str().expect("utf8 path b");

    let out = Command::new(bin())
        .args([
            "--state-dir",
            a_str,
            "auth",
            "session",
            "issue",
            "--state-dir",
            b_str,
            "--label",
            "TargetB",
            "--token-only",
        ])
        .output()
        .expect("run mixed --state-dir auth session issue");
    assert!(
        out.status.success(),
        "mixed --state-dir failed (exit {:?}): stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.stdout.len(), 65, "expected 64-char token + newline");

    // Credential MUST be present in B and NOT in A (and A must not have been initialized).
    assert!(
        !dir_a.0.join("app.sqlite").exists(),
        "losing state dir A must not have app.sqlite created"
    );
    let list_b = Command::new(bin())
        .args(["auth", "session", "list", "--state-dir", b_str, "--json"])
        .output()
        .expect("list sessions in B");
    assert!(list_b.status.success());
    let parsed_b: serde_json::Value =
        serde_json::from_slice(&list_b.stdout).expect("valid json from B");
    assert_eq!(
        parsed_b.as_array().map(Vec::len),
        Some(1),
        "winning state dir B must contain the issued session: {parsed_b}"
    );
    assert_eq!(parsed_b[0]["client"]["label"], "TargetB");

    let list_a = Command::new(bin())
        .args(["auth", "session", "list", "--state-dir", a_str, "--json"])
        .output()
        .expect("list sessions in A");
    assert!(list_a.status.success());
    assert_eq!(
        String::from_utf8_lossy(&list_a.stdout).trim(),
        "[]",
        "losing state dir A must have zero sessions"
    );
}

#[test]
fn missing_state_dir_value_before_separator_exits_2_without_initializing_later_dir() {
    let other_dir = TempDir::new("post-separator-other");
    let other_str = other_dir.0.to_str().expect("utf8 path");

    let out = Command::new(bin())
        .args([
            "auth",
            "session",
            "list",
            "--state-dir",
            "--",
            "--state-dir",
            other_str,
        ])
        .output()
        .expect("run conn-server with dangling --state-dir before --");

    assert_eq!(
        out.status.code(),
        Some(2),
        "missing value for --state-dir before -- must exit 2, got {:?}: stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        !other_dir.0.join("app.sqlite").exists(),
        "directory after `--` must NEVER have app.sqlite initialized"
    );
    assert!(
        !other_dir.0.join("laravel-app.key").exists(),
        "directory after `--` must NEVER have laravel-app.key initialized"
    );
}

#[test]
fn empty_dir_flag_values_and_serve_separator_exit_2_without_initializing_state() {
    let work_dir = TempDir::new("empty-dir-cwd");
    let post_sep_dir = TempDir::new("serve-post-sep");
    let post_sep_str = post_sep_dir.0.to_str().expect("utf8 path");

    let cases: &[Vec<&str>] = &[
        vec!["auth", "session", "list", "--base-dir="],
        vec!["auth", "session", "list", "--state-dir="],
        vec!["auth", "session", "list", "--home-dir="],
        vec!["auth", "session", "list", "--base-dir", ""],
        vec!["serve", "--state-dir", "--"],
        vec!["serve", "--state-dir", "--", "--state-dir", post_sep_str],
        vec!["serve", "--base-dir="],
        vec!["serve", "--state-dir="],
        vec!["serve", "--home-dir="],
    ];

    for args in cases {
        let out = Command::new(bin())
            .current_dir(&work_dir.0)
            .args(args)
            .output()
            .expect("run conn-server");
        assert_eq!(
            out.status.code(),
            Some(2),
            "args {args:?} must exit 2, got {:?}: stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
    }

    assert!(
        fs::read_dir(&work_dir.0)
            .expect("read work_dir")
            .next()
            .is_none(),
        "invalid directory flags must NEVER initialize any files or userdata/ in cwd"
    );
    assert!(
        !post_sep_dir.0.join("app.sqlite").exists()
            && !post_sep_dir.0.join("laravel-app.key").exists()
            && !post_sep_dir.0.join("server-owner.sqlite").exists(),
        "serve --state-dir -- must NEVER initialize any state past `--`"
    );
}

#[test]
fn malformed_args_before_version_and_dangling_value_options_exit_2_without_initializing_state() {
    let state_dir = TempDir::new("dangling-opt-state");
    let work_dir = TempDir::new("dangling-opt-cwd");
    let state_str = state_dir.0.to_str().expect("utf8 path");

    // 1. `auth --state-dir= --version` must exit 2 instead of printing version and exiting 0.
    let bad_version = Command::new(bin())
        .current_dir(&work_dir.0)
        .args(["auth", "--state-dir=", "--version"])
        .output()
        .expect("run auth --state-dir= --version");
    assert_eq!(
        bad_version.status.code(),
        Some(2),
        "auth --state-dir= --version must exit 2, got {:?}: stdout={} stderr={}",
        bad_version.status.code(),
        String::from_utf8_lossy(&bad_version.stdout),
        String::from_utf8_lossy(&bad_version.stderr),
    );
    assert!(
        bad_version.stdout.is_empty(),
        "auth --state-dir= --version must not print version to stdout"
    );

    // 2. Top-level `--version` continues to succeed.
    let top_version = Command::new(bin())
        .args(["--version"])
        .output()
        .expect("run --version");
    assert!(
        top_version.status.success(),
        "top-level --version must still exit 0"
    );

    // 3. Value-taking console options missing their value before `--` or at end-of-args MUST exit
    //    2 BEFORE initializing AppHandle (no laravel-app.key or app.sqlite created).
    let dangling_cases: &[Vec<&str>] = &[
        vec!["auth", "session", "issue", "--label", "--"],
        vec![
            "auth",
            "session",
            "issue",
            "--state-dir",
            state_str,
            "--label",
            "--",
        ],
        vec![
            "auth",
            "session",
            "issue",
            "--state-dir",
            state_str,
            "--label",
        ],
        vec![
            "project",
            "add",
            "/tmp/p",
            "--state-dir",
            state_str,
            "--title",
            "--",
        ],
        vec![
            "thread",
            "list",
            "--state-dir",
            state_str,
            "--project",
            "--",
        ],
        vec!["auth", "--label", "--", "--version"],
    ];
    for args in dangling_cases {
        let out = Command::new(bin())
            .current_dir(&work_dir.0)
            .args(args)
            .output()
            .expect("run conn-server");
        assert_eq!(
            out.status.code(),
            Some(2),
            "args {args:?} must exit 2, got {:?}: stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr),
        );
    }

    assert!(
        !state_dir.0.join("laravel-app.key").exists() && !state_dir.0.join("app.sqlite").exists(),
        "dangling value-taking console options must NEVER create laravel-app.key or app.sqlite in state_dir"
    );
    assert!(
        fs::read_dir(&work_dir.0)
            .expect("read work_dir")
            .next()
            .is_none(),
        "dangling value-taking console options must NEVER initialize files in cwd"
    );
}
