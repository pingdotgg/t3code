use std::{path::PathBuf, process::ExitCode, sync::Arc};

use conn_provider::Provider;
use conn_provider_claude::{ClaudeConfig, ClaudeProvider, HelperCommand};
use conn_server::serve::{ServeOptions, serve_with_instances};

fn main() -> ExitCode {
    // T3's binMain dispatches the bridge before loading the server CLI.
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("acp-mcp-bridge")) {
        std::process::exit(conn_server::acp_mcp_bridge::main());
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("acp-mcp-call")) {
        let args = std::env::args_os()
            .skip(2)
            .map(|s| s.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        std::process::exit(conn_server::cli::acp_mcp_call(&args));
    }
    // Antigravity's `BROWSER`: reports a sign-in URL instead of opening a browser.
    if std::env::args_os().nth(1).as_deref()
        == Some(std::ffi::OsStr::new(conn_provider_acp::BROWSER_SUBCOMMAND))
    {
        let args: Vec<String> = std::env::args_os()
            .skip(2)
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        std::process::exit(conn_provider_acp::browser_main(&args));
    }

    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if should_dispatch_laravel_console(&raw_args) {
        if has_flag_before_separator(&raw_args, &["--version", "-V"]) {
            println!(
                "conn-server {} (T3 server {} contract, contract digest {})",
                env!("CARGO_PKG_VERSION"),
                conn_server::environment::CONTRACT_SERVER_VERSION,
                conn_contract::contract_digest()
                    .get(..12)
                    .unwrap_or_default()
            );
            return ExitCode::SUCCESS;
        }
        let (app, resolved_state_dir) = if has_flag_before_separator(&raw_args, &["--help", "-h"]) {
            match conn_server::laravel_app::build_cli_application_ephemeral() {
                Ok(app) => (app, None),
                Err(error) => {
                    eprintln!("conn-server: {error}");
                    return ExitCode::FAILURE;
                }
            }
        } else {
            let state_dir = match prescan_state_dir(&raw_args) {
                Ok(dir) => dir,
                Err(PrescanError::Usage(error)) => {
                    eprintln!("{error}");
                    return ExitCode::from(2);
                }
                Err(PrescanError::Resolve(error)) => {
                    eprintln!("{error}");
                    return ExitCode::FAILURE;
                }
            };
            match conn_server::laravel_app::build_cli_application(&state_dir) {
                Ok(app) => (app, Some(state_dir)),
                Err(error) => {
                    eprintln!("conn-server: {error}");
                    return ExitCode::FAILURE;
                }
            }
        };
        if let Some(normalized) = normalize_console_args(&raw_args, resolved_state_dir.as_deref()) {
            return run_normalized_console(app, normalized);
        }
        return app.run();
    }

    run_server();
    ExitCode::SUCCESS
}

/// Conn's console subcommands handled by the embedded Laravel console kernel.
const CONN_CONSOLE_COMMANDS: &[&str] = &["pair", "auth", "project", "thread", "environment"];

/// CLI flags that consume the immediately following argument as their value.
fn takes_value(flag: &str) -> bool {
    matches!(
        flag,
        "--state-dir"
            | "--base-dir"
            | "--home-dir"
            | "--label"
            | "--subject"
            | "--ttl"
            | "--scope"
            | "--scopes"
            | "--base-url"
            | "--title"
            | "--access"
            | "--gateway-url"
            | "--project"
            | "--provider"
            | "--model"
            | "--worktree"
            | "--branch"
            | "--messages"
    )
}

/// Splits raw CLI arguments once at the first `--` separator so flag inspection NEVER crosses `--`
/// and no value-taking flag can consume `--` as its value.
fn split_before_separator(raw: &[String]) -> (&[String], &[String]) {
    let sep = raw.iter().position(|a| a == "--").unwrap_or(raw.len());
    (&raw[..sep], &raw[sep..])
}

/// Returns true when any of `flags` appears as a flag (not a flag value) before `--`.
fn has_flag_before_separator(raw: &[String], flags: &[&str]) -> bool {
    let (before_sep, _) = split_before_separator(raw);
    let mut iter = before_sep.iter();
    while let Some(arg) = iter.next() {
        if flags.contains(&arg.as_str()) {
            return true;
        }
        if !arg.contains('=') && takes_value(arg) {
            let _ = iter.next();
        }
    }
    false
}

fn is_state_dir_eq_flag(arg: &str) -> bool {
    arg.starts_with("--state-dir=")
        || arg.starts_with("--base-dir=")
        || arg.starts_with("--home-dir=")
}

fn is_state_dir_bare_flag(arg: &str) -> bool {
    matches!(arg, "--state-dir" | "--base-dir" | "--home-dir")
}

/// Normalizes leading options and canonicalizes state-directory flags for a Conn console command.
///
/// - Reorders leading options before a Conn console subcommand after the subcommand arguments
///   (before `--`) so Laravel's `default_to_serve` heuristic never mistakes them for `serve`
///   flags and clap accepts subcommand-specific leading flags.
/// - When `resolved_state_dir` is `Some(winner)`, strips ALL complete `--state-dir`,
///   `--base-dir`, and `--home-dir` occurrences (both leading and trailing, before `--`,
///   honoring value-taking flags) and appends a single canonical `--state-dir <winner>` before
///   `--`, guaranteeing `main.rs` and the console command always target the exact same instance.
fn normalize_console_args(
    raw: &[String],
    resolved_state_dir: Option<&std::path::Path>,
) -> Option<Vec<String>> {
    let (before_sep, after_sep) = split_before_separator(raw);

    let mut leading = Vec::new();
    let mut had_leading_options = false;
    let mut stripped_state_flags = 0usize;
    let mut has_dangling_state_flag = false;

    let mut index = 0;
    while index < before_sep.len() {
        let arg = &before_sep[index];
        if !arg.starts_with('-') {
            break;
        }
        had_leading_options = true;
        if resolved_state_dir.is_some() {
            if is_state_dir_eq_flag(arg) {
                stripped_state_flags += 1;
                index += 1;
                continue;
            }
            if is_state_dir_bare_flag(arg) {
                if index + 1 < before_sep.len() {
                    stripped_state_flags += 1;
                    index += 2;
                } else {
                    has_dangling_state_flag = true;
                    leading.push(arg.clone());
                    index += 1;
                }
                continue;
            }
        }
        leading.push(arg.clone());
        if !arg.contains('=') && takes_value(arg) {
            if let Some(value) = before_sep.get(index + 1) {
                leading.push(value.clone());
                index += 2;
            } else {
                index += 1;
            }
        } else {
            index += 1;
        }
    }

    if index >= before_sep.len() {
        return None;
    }

    let mut trailing = Vec::with_capacity(before_sep.len() - index);
    while index < before_sep.len() {
        let arg = &before_sep[index];
        if resolved_state_dir.is_some() {
            if is_state_dir_eq_flag(arg) {
                stripped_state_flags += 1;
                index += 1;
                continue;
            }
            if is_state_dir_bare_flag(arg) {
                if index + 1 < before_sep.len() {
                    stripped_state_flags += 1;
                    index += 2;
                } else {
                    has_dangling_state_flag = true;
                    trailing.push(arg.clone());
                    index += 1;
                }
                continue;
            }
        }
        trailing.push(arg.clone());
        if !arg.contains('=') && takes_value(arg) {
            if let Some(value) = before_sep.get(index + 1) {
                trailing.push(value.clone());
                index += 2;
            } else {
                index += 1;
            }
        } else {
            index += 1;
        }
    }

    if !had_leading_options && stripped_state_flags == 0 {
        return None;
    }

    let mut normalized = Vec::with_capacity(raw.len() + 2);
    normalized.extend(trailing);
    normalized.extend(leading);
    if let Some(winner) = resolved_state_dir
        && !has_dangling_state_flag
    {
        let winner_str = winner.to_string_lossy().into_owned();
        if winner_str.starts_with('-') {
            normalized.push(format!("--state-dir={winner_str}"));
        } else {
            normalized.push("--state-dir".to_owned());
            normalized.push(winner_str);
        }
    }
    normalized.extend_from_slice(after_sep);
    Some(normalized)
}

/// Runs a normalized CLI invocation through the Laravel console kernel and forwards stdout/stderr.
///
/// `laravel-rust 0.1.4` keeps `Application::run_with` private and does not expose a non-testing
/// custom-argv runner or binary-name setter, so leading-option invocations run through
/// `MakesConsoleRequests::command_args`. None of Conn's console commands use interactive Laravel
/// prompts (and `thread` reads stdin/writes stdout directly), so buffering is safe here.
fn run_normalized_console(app: laravel::Application, args: Vec<String>) -> ExitCode {
    use std::io::Write as _;

    use laravel::testing::MakesConsoleRequests as _;

    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("conn-server: cannot start the runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    let result = runtime.block_on(async { app.command_args(args).await });
    if !result.output().is_empty() {
        let _ = std::io::stdout().write_all(result.output().as_bytes());
        let _ = std::io::stdout().flush();
    }
    if !result.error_output().is_empty() {
        let _ = std::io::stderr().write_all(result.error_output().as_bytes());
        let _ = std::io::stderr().flush();
    }
    ExitCode::from(result.exit_code())
}

#[derive(Debug, PartialEq, Eq)]
enum PrescanError {
    /// Missing value for a state-dir option (CLI usage error -> exit code 2).
    Usage(String),
    /// Could not resolve the resulting state directory path.
    Resolve(String),
}

/// Returns true ONLY when the command line targets one of Conn's known console subcommands
/// (`pair`, `auth`, `project`, `thread`, `environment`), while keeping `serve`/`start`,
/// `--help`/`-h`/`help`, `--version`, paths containing `:`, and unknown commands off Laravel.
fn should_dispatch_laravel_console(raw: &[String]) -> bool {
    let (before_sep, _) = split_before_separator(raw);
    let mut iter = before_sep.iter();
    while let Some(arg) = iter.next() {
        if arg.starts_with('-') {
            if !arg.contains('=') && takes_value(arg) {
                let _ = iter.next();
            }
            continue;
        }
        return CONN_CONSOLE_COMMANDS.contains(&arg.as_str());
    }
    false
}

fn validate_state_dir_value(flag: &str, value: &str) -> Result<PathBuf, PrescanError> {
    if value.trim().is_empty() || value == "--" {
        return Err(PrescanError::Usage(format!(
            "error: a non-empty value is required for '{flag} <PATH>'"
        )));
    }
    Ok(PathBuf::from(value))
}

/// Pre-scans raw CLI arguments (strictly before the first `--`) for `--state-dir`, `--base-dir`,
/// and `--home-dir` before booting the Laravel CLI application. Repeated flags take the last value
/// in original argument order (`--base-dir` and `--home-dir` share one alias slot; `--state-dir`
/// overrides `--base-dir`/`--home-dir`). A missing, empty, or `--` value (at end-of-args, via
/// `=`, or immediately before `--`) returns [`PrescanError::Usage`] so no directory is ever
/// initialized.
fn prescan_state_dir(raw: &[String]) -> Result<PathBuf, PrescanError> {
    let (before_sep, _) = split_before_separator(raw);
    let mut state_dir = None;
    let mut base_dir = None;
    let mut iter = before_sep.iter();
    while let Some(arg) = iter.next() {
        if let Some(value) = arg.strip_prefix("--state-dir=") {
            state_dir = Some(validate_state_dir_value("--state-dir", value)?);
        } else if arg == "--state-dir" {
            let Some(value) = iter.next() else {
                return Err(PrescanError::Usage(
                    "error: a value is required for '--state-dir <PATH>' but none was supplied"
                        .to_owned(),
                ));
            };
            state_dir = Some(validate_state_dir_value("--state-dir", value)?);
        } else if let Some((flag, value)) = arg
            .strip_prefix("--base-dir=")
            .map(|v| ("--base-dir", v))
            .or_else(|| arg.strip_prefix("--home-dir=").map(|v| ("--home-dir", v)))
        {
            base_dir = Some(validate_state_dir_value(flag, value)?);
        } else if arg == "--base-dir" || arg == "--home-dir" {
            let Some(value) = iter.next() else {
                return Err(PrescanError::Usage(format!(
                    "error: a value is required for '{arg} <PATH>' but none was supplied"
                )));
            };
            base_dir = Some(validate_state_dir_value(arg, value)?);
        } else if !arg.contains('=') && takes_value(arg) {
            let _ = iter.next();
        }
    }
    conn_server::home::resolve_state_dir(state_dir, base_dir).map_err(PrescanError::Resolve)
}

fn run_server() {
    // One thread: a container serves a handful of clients, and each worker thread costs
    // stack and allocator arenas.
    let runtime = conn_server::serve::or_exit(
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build(),
        "cannot start the runtime",
    );
    // Runs and exits for every command but `serve`. For `serve`: SIGHUP asks for a reload
    // (`reload.rs`), and its default action stops the process. A handler stays for the life
    // of the process, so registering it before the bootstrap read covers all of startup.
    let options = ServeOptions::from_args_with(|| {
        let _runtime = runtime.enter();
        let _handler =
            conn_server::serve::or_exit(conn_server::reload::hangup(), "cannot handle SIGHUP");
    });
    // `fixPath`: the login shell's PATH for every child and every program lookup, read before
    // the providers are detected (Codex looks for its binary on that PATH). Blocking is fine:
    // the runtime runs nothing yet.
    conn_support::login_env::hydrate();
    let mut claude = ClaudeConfig {
        // `conn-files` stores attachments here; the CLI may read them.
        attachments_dir: Some(options.state_dir.join("attachments")),
        // T3 runs its Claude status probe in its state folder.
        status_cwd: Some(options.state_dir.clone()),
        // Checks turn the probe off, so they never run this machine's `claude`.
        status_probe: std::env::var_os("CONN_CLAUDE_STATUS_PROBE").is_none_or(|v| v != "off"),
        model_manifest: options.model_manifest.clone(),
        // The engine closes idle sessions (`--session-idle-timeout`), one rule for all.
        idle_timeout: None,
        // T3's text after the runtime instructions when the session has `conn`.
        mcp_instructions: Some(format!(
            "{}{}",
            conn_mcp::AGENT_INSTRUCTIONS,
            conn_mcp::CLAUDE_INSTRUCTIONS
        )),
        device_instructions: Some(conn_mcp::DEVICE_INSTRUCTIONS.to_owned()),
        ..ClaudeConfig::default()
    };
    if let Some(helper) = &options.sdk_host {
        claude.helper = HelperCommand::from_path(helper);
    }
    let codex = conn_provider_codex::CodexConfig {
        // The same store Claude reads; Codex gets a path line per attachment and the images.
        attachments_dir: Some(options.state_dir.join("attachments")),
        // Checks turn the probe off, so they never run this machine's `codex`.
        status_probe: std::env::var_os("CONN_CODEX_STATUS_PROBE").is_none_or(|v| v != "off"),
        // T3 probes Codex in the server's working folder (`process.cwd()`).
        status_cwd: std::env::current_dir().ok(),
        model_manifest: options.model_manifest.clone(),
        ..Default::default()
    };
    // One SDK host process for every Claude instance (it runs only while a query is open).
    let claude_host = conn_provider_claude::helper::claude_host(
        claude.helper.clone(),
        conn_provider_claude::DRIVER,
    );
    let antigravity = conn_provider_acp::AntigravityConfig {
        state_dir: options.state_dir.clone(),
        attachments_dir: Some(options.state_dir.join("attachments")),
        self_command: None,
        model_manifest: options.model_manifest.clone(),
        status_notifier: options.status_notifier.clone(),
        tool_results: Some(options.mcp_tool_results.clone()),
    };
    let grok = conn_provider_acp::AcpConfig {
        workspace_cwd: Some(options.cwd.clone()),
        attachments_dir: Some(options.state_dir.join("attachments")),
        tool_results: Some(options.mcp_tool_results.clone()),
        ..Default::default()
    };
    let instances = Arc::new(conn_server::instances::Instances::new(
        &[
            conn_provider_claude::DRIVER,
            conn_provider_codex::DRIVER,
            conn_provider_acp::ANTIGRAVITY.driver,
            conn_provider_acp::GROK.driver,
        ],
        Arc::new(
            move |id: &str, driver: &str, entry: Option<&serde_json::Value>| {
                let provider: Arc<dyn Provider> = if driver == conn_provider_acp::ANTIGRAVITY.driver
                {
                    Arc::new(conn_provider_acp::AntigravityProvider::for_instance(
                        id.into(),
                        antigravity.clone(),
                        entry,
                    ))
                } else if driver == conn_provider_acp::GROK.driver {
                    Arc::new(conn_provider_acp::AcpProvider::with_settings(
                        id.into(),
                        &conn_provider_acp::GROK,
                        grok.clone(),
                        conn_provider_acp::GrokSettings::from_instance(entry),
                    ))
                } else if driver == conn_provider_claude::DRIVER {
                    Arc::new(ClaudeProvider::for_instance(
                        id.into(),
                        claude.clone(),
                        entry,
                        &claude_host,
                    ))
                } else {
                    Arc::new(conn_provider_codex::CodexProvider::for_instance(
                        id.into(),
                        codex.clone(),
                        entry,
                    ))
                };
                Some(provider)
            },
        ),
    ));
    runtime.block_on(serve_with_instances(options, vec![], Some(instances)));
    // Dropping the tasks drops provider children, which kills them (`kill_on_drop`).
    runtime.shutdown_timeout(std::time::Duration::from_secs(2));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|i| (*i).to_owned()).collect()
    }

    #[test]
    fn dispatch_only_allows_known_conn_console_commands() {
        for cmd in ["pair", "auth", "project", "thread", "environment"] {
            assert!(
                should_dispatch_laravel_console(&s(&[cmd])),
                "{cmd} must dispatch to Laravel console"
            );
        }
        // Reject Laravel internal commands and colon-containing paths.
        for rejected in [
            "migrate",
            "migrate:fresh",
            "db:seed",
            "queue:work",
            "key:generate",
            "list",
            "about",
            "./dir:with-colon",
            "serve",
        ] {
            assert!(
                !should_dispatch_laravel_console(&s(&[rejected])),
                "{rejected} must NOT dispatch to Laravel console"
            );
        }
        // Leading options before a known subcommand still dispatch.
        assert!(should_dispatch_laravel_console(&s(&[
            "--access",
            "full-access",
            "environment",
            "link-orbit",
            "env-1",
        ])));
        // Args after `--` are never inspected.
        assert!(!should_dispatch_laravel_console(&s(&["--", "auth"])));
    }

    #[test]
    fn flag_scan_honors_separator_and_ignores_flag_values() {
        assert!(!has_flag_before_separator(
            &s(&["auth", "session", "issue", "--label", "-h"]),
            &["--help", "-h"]
        ));
        assert!(!has_flag_before_separator(
            &s(&["project", "add", "/tmp/p", "--title", "-V"]),
            &["--version", "-V"]
        ));
        assert!(!has_flag_before_separator(
            &s(&["thread", "send", "t1", "--", "-h"]),
            &["--help", "-h"]
        ));
        assert!(has_flag_before_separator(
            &s(&["auth", "--help"]),
            &["--help", "-h"]
        ));
    }

    #[test]
    fn prescan_state_dir_honors_separator_and_takes_last_repeated_value() {
        let dir = prescan_state_dir(&s(&[
            "--state-dir",
            "/tmp/first",
            "--state-dir",
            "/tmp/second",
            "auth",
            "session",
            "list",
            "--",
            "--state-dir",
            "/tmp/ignored",
        ]))
        .expect("prescan");
        assert_eq!(dir, PathBuf::from("/tmp/second"));
    }

    #[test]
    fn normalize_console_args_preserves_separator_and_canonicalizes_mixed_state_dirs() {
        let normalized = normalize_console_args(
            &s(&[
                "--access",
                "full-access",
                "environment",
                "link-orbit",
                "env-1",
            ]),
            None,
        )
        .expect("should normalize");
        assert_eq!(
            normalized,
            s(&[
                "environment",
                "link-orbit",
                "env-1",
                "--access",
                "full-access"
            ])
        );

        let with_sep = normalize_console_args(
            &s(&["--state-dir", "/tmp/s", "thread", "send", "t1", "--", "-h"]),
            Some(std::path::Path::new("/tmp/s")),
        )
        .expect("should normalize with separator");
        assert_eq!(
            with_sep,
            s(&["thread", "send", "t1", "--state-dir", "/tmp/s", "--", "-h"])
        );

        // Mixed leading + trailing --state-dir must keep the single last-wins directory (B)
        // and honor value-taking flags such as `--label --state-dir`.
        let mixed_raw = s(&[
            "--state-dir",
            "/tmp/a",
            "auth",
            "session",
            "issue",
            "--label",
            "--state-dir",
            "--state-dir",
            "/tmp/b",
            "--token-only",
        ]);
        let winner = prescan_state_dir(&mixed_raw).expect("prescan mixed");
        assert_eq!(winner, PathBuf::from("/tmp/b"));
        let mixed_norm = normalize_console_args(&mixed_raw, Some(&winner))
            .expect("should canonicalize mixed state-dir");
        assert_eq!(
            mixed_norm,
            s(&[
                "auth",
                "session",
                "issue",
                "--label",
                "--state-dir",
                "--token-only",
                "--state-dir",
                "/tmp/b",
            ])
        );

        // Mixed --base-dir and --home-dir resolve last-wins in original order.
        let alias_raw = s(&[
            "--base-dir",
            "/tmp/base-a",
            "auth",
            "session",
            "list",
            "--home-dir",
            "/tmp/home-b",
        ]);
        let alias_winner = prescan_state_dir(&alias_raw).expect("prescan base/home");
        assert_eq!(alias_winner, PathBuf::from("/tmp/home-b/userdata"));
        let alias_norm = normalize_console_args(&alias_raw, Some(&alias_winner))
            .expect("should canonicalize base/home");
        assert_eq!(
            alias_norm,
            s(&[
                "auth",
                "session",
                "list",
                "--state-dir",
                "/tmp/home-b/userdata",
            ])
        );
    }

    #[test]
    fn missing_option_value_never_consumes_separator_or_crosses_past_it() {
        let err = prescan_state_dir(&s(&[
            "auth",
            "session",
            "list",
            "--state-dir",
            "--",
            "--state-dir",
            "/tmp/other",
        ]))
        .expect_err("missing value before `--` must error");
        assert!(matches!(err, PrescanError::Usage(_)));

        let err_end = prescan_state_dir(&s(&["auth", "session", "list", "--base-dir"]))
            .expect_err("missing value at end of args must error");
        assert!(matches!(err_end, PrescanError::Usage(_)));

        assert!(
            !has_flag_before_separator(
                &s(&["auth", "session", "list", "--label", "--", "--help"]),
                &["--help", "-h"]
            ),
            "value-taking flag before `--` must not consume `--` and treat post-`--` args as flags"
        );
        assert!(
            !should_dispatch_laravel_console(&s(&["--label", "--", "auth"])),
            "value-taking flag before `--` must not consume `--` and dispatch post-`--` command"
        );
    }

    #[test]
    fn prescan_rejects_empty_and_separator_state_dir_values_as_usage_errors() {
        for case in [
            vec!["auth", "session", "list", "--state-dir="],
            vec!["auth", "session", "list", "--base-dir="],
            vec!["auth", "session", "list", "--home-dir="],
            vec!["auth", "session", "list", "--state-dir", ""],
            vec!["auth", "session", "list", "--base-dir", "   "],
            vec!["auth", "session", "list", "--state-dir=--"],
            vec!["auth", "session", "list", "--base-dir=--"],
            vec!["auth", "session", "list", "--home-dir=--"],
            vec!["auth", "session", "list", "--base-dir", "--"],
            vec!["auth", "session", "list", "--home-dir", "--"],
        ] {
            let err = prescan_state_dir(&s(&case))
                .expect_err(&format!("expected usage error for {case:?}"));
            assert!(
                matches!(err, PrescanError::Usage(_)),
                "expected PrescanError::Usage for {case:?}, got {err:?}"
            );
        }
    }
}
