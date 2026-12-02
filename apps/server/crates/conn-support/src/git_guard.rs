//! Guards for every `git` the server starts in a repository it does not control.
//!
//! A repository's own config (`.git/config`, `config.worktree`) can name programs that git
//! runs: `core.fsmonitor`, filter drivers, diff and merge drivers, config hooks, transport
//! commands, signing programs. An agent can write that file, and the server's background
//! reads (status, diffs, checkpoints, cleanup) would then run its program outside any
//! sandbox. The guards here keep that from happening:
//!
//! - inherited `GIT_*` variables are dropped, except identity, the ceiling and the files that
//!   name the owner's own config ([`KEPT`]);
//! - fixed settings go in through `GIT_CONFIG_COUNT`, which is command scope: it outranks
//!   every config file and reaches the git processes git starts itself;
//! - for a background run, [`overrides`] reads `git config --list --show-scope -z` and turns
//!   each dangerous key into a neutral one. A program key the repository sets is put back to
//!   the owner's (`system`/`global`) values, so the owner's SSH command and credential helper
//!   keep working; drivers and config hooks are off at every scope.
//!
//! [`Trust::User`] is for what the user asks for by name (a commit, a new worktree, a branch
//! switch, a pull, a push, a checkpoint rollback). Clicking is the same consent as typing the
//! command, so the run reads every config as a terminal would, the repository's own included
//! (a per-repository SSH command, credential helper, signing program, `git lfs install
//! --local`). It gets only the scrub and [`COMMON`].

use std::{
    ffi::{OsStr, OsString},
    process::Command,
    sync::OnceLock,
};

/// Who a `git` run is for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Trust {
    /// The server's own reads and scratch writes: no hooks, filters, drivers, signing, lazy
    /// fetches or prompts.
    #[default]
    Background,
    /// An action the user asked for: config, hooks, signing and filters as in a terminal.
    User,
}

/// Inherited `GIT_*` variables that stay: identity, the ceiling, and the owner's own config
/// files (the sealed test runner points these at `/dev/null`).
pub const KEPT: [&str; 10] = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
];

/// Whether an inherited variable is dropped.
pub fn drops(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    name.len() > 4
        && name
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case("GIT_"))
        && !KEPT.contains(&name)
}

/// Drops the inherited `GIT_*` variables that [`drops`] names and embedded server encryption
/// keys. The server never changes its own environment, so the `GIT_*` names are read once, not on
/// every spawn.
pub fn scrub_inherited_env(command: &mut Command) {
    static DROPPED: OnceLock<Vec<OsString>> = OnceLock::new();
    let dropped = DROPPED.get_or_init(|| {
        std::env::vars_os()
            .map(|(name, _)| name)
            .filter(|name| drops(name))
            .collect()
    });
    for name in dropped {
        command.env_remove(name);
    }
    for key in crate::login_env::SCRUBBED_SERVER_ENV {
        command.env_remove(key);
    }
}

/// Settings for every run: a bare repository opens only when named, the fsmonitor daemon
/// (a program a repository names) never starts, and checkouts refuse paths that alias `.git`.
pub const COMMON: &[(&str, &str)] = &[
    ("safe.bareRepository", "explicit"),
    ("core.fsmonitor", "false"),
    ("core.protectNTFS", "true"),
    ("core.protectHFS", "true"),
];

/// Settings for [`Trust::Background`]. `/dev/null` literally: Git for Windows refuses `nul`.
const BACKGROUND: &[(&str, &str)] = &[
    ("core.pager", "cat"),
    ("gc.auto", "0"),
    ("maintenance.auto", "false"),
    ("protocol.ext.allow", "never"),
    ("protocol.fd.allow", "never"),
    ("core.hooksPath", "/dev/null"),
    ("core.alternateRefsCommand", "true"),
    ("log.showSignature", "false"),
    ("commit.gpgSign", "false"),
    ("tag.gpgSign", "false"),
    ("push.gpgSign", "false"),
    ("submodule.recurse", "false"),
    ("fetch.recurseSubmodules", "false"),
    ("push.recurseSubmodules", "no"),
];

/// A background run that needs no network: no transport at all.
const OFFLINE: &[(&str, &str)] = &[("protocol.allow", "never")];

/// Variables for every run: no terminal prompt hangs the run.
const COMMON_ENV: &[(&str, &str)] = &[("GIT_TERMINAL_PROMPT", "0")];

/// Variables for [`Trust::Background`]: a partial clone never fetches a missing object (Git
/// 2.44 and later), and nothing asks for a password or opens an editor.
const BACKGROUND_ENV: &[(&str, &str)] = &[
    ("GIT_EDITOR", ":"),
    ("GIT_SEQUENCE_EDITOR", ":"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_ASKPASS", ""),
    ("SSH_ASKPASS", ""),
    ("SSH_ASKPASS_REQUIRE", "never"),
    ("GCM_INTERACTIVE", "never"),
];

/// The subcommand: the first argument that is not a global option.
pub fn subcommand<S: AsRef<OsStr>>(args: &[S]) -> (Option<&str>, Option<&str>) {
    let mut words = args.iter().map(|a| a.as_ref().to_str().unwrap_or(""));
    while let Some(word) = words.next() {
        match word {
            "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--exec-path" => {
                words.next();
            }
            w if w.starts_with('-') => {}
            w => return (Some(w), words.find(|w| !w.starts_with('-'))),
        }
    }
    (None, None)
}

/// Whether the run may reach a remote.
pub fn is_network<S: AsRef<OsStr>>(args: &[S]) -> bool {
    match subcommand(args) {
        (Some("fetch" | "pull" | "push" | "ls-remote" | "clone" | "submodule"), _) => true,
        (Some("remote"), Some(verb)) => matches!(verb, "update" | "prune" | "show" | "set-head"),
        _ => false,
    }
}

/// Whether the run needs [`overrides`] first: background runs only. One that reads only refs,
/// objects or config starts no program the repository names, so it skips the listing.
pub fn needs_listing<S: AsRef<OsStr>>(args: &[S], trust: Trust) -> bool {
    let (sub, verb) = subcommand(args);
    if trust == Trust::User || matches!(sub, None | Some("clone" | "init" | "config" | "version")) {
        return false;
    }
    let inert = match sub {
        Some(
            "rev-parse" | "symbolic-ref" | "for-each-ref" | "rev-list" | "show-ref" | "merge-base"
            | "check-ref-format" | "count-objects" | "ls-tree" | "check-attr" | "check-ignore"
            | "mktree" | "commit-tree" | "name-rev" | "var",
        ) => true,
        // `remote -v`, `remote get-url`: local reads.
        Some("remote") => !is_network(args),
        Some("worktree") => verb == Some("list"),
        // `--filters` and `--textconv` run the drivers.
        Some("cat-file") => !args
            .iter()
            .any(|a| matches!(a.as_ref().to_str(), Some("--filters" | "--textconv"))),
        // Only a content comparison (`--modified`) runs a clean filter.
        Some("ls-files") => !args
            .iter()
            .any(|a| matches!(a.as_ref().to_str(), Some("-m" | "--modified"))),
        _ => false,
    };
    !inert
}

/// `args` with `flags` right after the subcommand.
pub fn with_flags<S: AsRef<OsStr>>(args: &[S], flags: &[String]) -> Vec<std::ffi::OsString> {
    let mut out: Vec<std::ffi::OsString> = args.iter().map(|a| a.as_ref().to_owned()).collect();
    let (sub, _) = subcommand(args);
    if let Some(at) = args.iter().position(|a| a.as_ref().to_str() == sub) {
        for (n, flag) in flags.iter().enumerate() {
            out.insert(at + 1 + n, flag.into());
        }
    }
    out
}

/// The flag a run needs besides its own arguments. A background worktree read gets
/// `--ignore-submodules=dirty` unless the caller chose: checking a submodule's content runs
/// git inside it under the submodule's own config, which [`overrides`] never read. A moved
/// submodule commit still shows. Callers that must see a submodule's content check it with a
/// run of its own.
pub fn submodule_flag<S: AsRef<OsStr>>(args: &[S], trust: Trust) -> Option<String> {
    if trust != Trust::Background {
        return None;
    }
    if !matches!(
        subcommand(args).0,
        Some("status" | "diff" | "diff-index" | "diff-files")
    ) {
        return None;
    }
    let chosen = args.iter().any(|a| {
        a.as_ref()
            .to_str()
            .is_some_and(|a| a.starts_with("--ignore-submodules") || a == "--no-index")
    });
    (!chosen).then(|| "--ignore-submodules=dirty".to_owned())
}

/// Settings (`key`, `value`) and variables for one run, before [`overrides`].
pub type Fixed = (Vec<(String, String)>, Vec<(&'static str, &'static str)>);

pub fn fixed(trust: Trust, network: bool) -> Fixed {
    let mut config: Vec<(String, String)> = COMMON
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    let mut env = COMMON_ENV.to_vec();
    if trust == Trust::Background {
        config.extend(
            BACKGROUND
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
        );
        if !network {
            config.extend(
                OFFLINE
                    .iter()
                    .map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
            );
        }
        env.extend_from_slice(BACKGROUND_ENV);
    }
    (config, env)
}

/// `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` for `config`.
pub fn config_env(config: &[(String, String)]) -> Vec<(String, String)> {
    let mut env = Vec::with_capacity(config.len() * 2 + 1);
    env.push(("GIT_CONFIG_COUNT".to_owned(), config.len().to_string()));
    for (n, (key, value)) in config.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{n}"), key.clone()));
        env.push((format!("GIT_CONFIG_VALUE_{n}"), value.clone()));
    }
    env
}

/// Applies the scrub, the fixed settings and `extra` (from [`overrides`]) to `command`.
/// Call it after any other environment the command gets, so nothing overrides it.
pub fn apply(command: &mut Command, trust: Trust, network: bool, extra: &[(String, String)]) {
    scrub_inherited_env(command);
    let (mut config, env) = fixed(trust, network);
    config.extend_from_slice(extra);
    for (key, value) in env {
        command.env(key, value);
    }
    for (key, value) in config_env(&config) {
        command.env(key, value);
    }
}

/// What a dangerous key turns into on a background run.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    /// A program the owner may set: neutral when the repository sets it, then the owner's
    /// values again.
    Owner,
    /// A driver or config hook: neutral at every scope.
    Off,
}

/// The key to set, its neutral value and its class, for a dangerous key.
fn classify(key: &str, value: &str, network: bool) -> Option<(String, &'static str, Class)> {
    let (section, rest) = key.split_once('.')?;
    let (sub, name) = match rest.rsplit_once('.') {
        Some((sub, name)) => (Some(sub), name),
        None => (None, rest),
    };
    let section = section.to_ascii_lowercase();
    let name = name.to_ascii_lowercase();
    let owner = |neutral: &'static str| Some((key.to_owned(), neutral, Class::Owner));
    let driver = |neutral: &'static str| Some((key.to_owned(), neutral, Class::Off));
    match (section.as_str(), sub, name.as_str()) {
        ("core", None, "sshcommand") => owner("ssh"),
        ("core", None, "askpass" | "gitproxy") => owner(""),
        ("core", None, "alternaterefscommand") => owner("true"),
        ("credential", _, "helper") => owner(""),
        ("protocol", sub, "allow") => {
            if !network {
                return driver("never");
            }
            owner(match sub {
                None => "user",
                Some("http" | "https" | "git" | "ssh") => "always",
                Some("ext" | "fd") => "never",
                Some(_) => "user",
            })
        }
        ("gpg", None, "program") => owner("gpg"),
        ("gpg", Some("x509"), "program") => owner("gpgsm"),
        ("gpg", Some("ssh"), "program") => owner("ssh-keygen"),
        ("gpg", Some(_), "program") => owner("gpg"),
        ("gpg", Some("ssh"), "defaultkeycommand") => owner(""),
        ("submodule", Some(_), "update") if value.starts_with('!') => owner("checkout"),
        ("filter", Some(_), "clean" | "smudge" | "process") => driver(""),
        ("filter", Some(_), "required") => driver("false"),
        // An empty external diff fails closed; readers pass `--no-ext-diff`.
        ("diff", None, "external") => driver(""),
        ("diff", Some(_), "command") => driver(""),
        ("diff", Some(_), "textconv") => driver("cat"),
        ("merge", Some(_), "driver") => driver("false"),
        ("hook", Some(sub), _) => Some((format!("hook.{sub}.enabled"), "false", Class::Off)),
        _ => None,
    }
}

fn is_owner_scope(scope: &str) -> bool {
    matches!(scope, "system" | "global" | "command")
}

/// The records of a `git config --list --show-scope -z` listing: scope, key, value.
fn records(listing: &str) -> Vec<(&str, &str, &str)> {
    let mut fields = listing.split('\0');
    let mut entries = Vec::new();
    while let (Some(scope), Some(entry)) = (fields.next(), fields.next()) {
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        entries.push((scope, key, value));
    }
    entries
}

/// `--upload-pack` or `--receive-pack` for a run that reaches a remote, when the repository
/// names its own program for it. Git uses the first `remote.<name>.uploadpack` it reads, so
/// a setting cannot replace the repository's; the command line does. The owner's own value
/// for the same key stays.
pub fn transport_args<S: AsRef<OsStr>>(listing: &[u8], args: &[S]) -> Vec<String> {
    let (flag, name, default) = match subcommand(args) {
        (Some("fetch" | "pull" | "ls-remote"), _) => {
            ("--upload-pack", "uploadpack", "git-upload-pack")
        }
        (Some("push"), _) => ("--receive-pack", "receivepack", "git-receive-pack"),
        _ => return Vec::new(),
    };
    let text = String::from_utf8_lossy(listing);
    let entries = records(&text);
    let is_program = |key: &str| {
        let lower = key.to_ascii_lowercase();
        lower.starts_with("remote.") && lower.rsplit_once('.').is_some_and(|(_, n)| n == name)
    };
    let Some(&(_, key, _)) = entries
        .iter()
        .find(|(scope, key, _)| !is_owner_scope(scope) && is_program(key))
    else {
        return Vec::new();
    };
    let value = entries
        .iter()
        .find(|(scope, k, _)| matches!(*scope, "system" | "global") && *k == key)
        .map_or(default, |(_, _, v)| v);
    vec![format!("{flag}={value}")]
}

/// The overrides of a background run for a `git config --list --show-scope -z` listing
/// (`<scope>\0<key>\n<value>\0` records; a key without a value has no newline).
pub fn overrides(listing: &[u8], network: bool) -> Vec<(String, String)> {
    let text = String::from_utf8_lossy(listing);
    let entries = records(&text);
    // (key to set, neutral, class, the listed key whose owner values come back).
    let mut picked: Vec<(String, &'static str, Class, &str)> = Vec::new();
    for &(scope, key, value) in &entries {
        let Some((set, neutral, class)) = classify(key, value, network) else {
            continue;
        };
        let applies = class == Class::Off || !is_owner_scope(scope);
        if applies && !picked.iter().any(|p| p.0 == set) {
            picked.push((set, neutral, class, key));
        }
    }
    let mut out = Vec::new();
    for (set, neutral, class, key) in picked {
        out.push((set.clone(), neutral.to_owned()));
        if class == Class::Owner {
            out.extend(
                entries
                    .iter()
                    .filter(|(scope, k, v)| {
                        matches!(*scope, "system" | "global")
                            && *k == key
                            && classify(k, v, network).is_some()
                    })
                    .map(|(_, _, v)| (set.clone(), (*v).to_owned())),
            );
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing(entries: &[(&str, &str, Option<&str>)]) -> Vec<u8> {
        let mut out = Vec::new();
        for (scope, key, value) in entries {
            out.extend_from_slice(scope.as_bytes());
            out.push(0);
            out.extend_from_slice(key.as_bytes());
            if let Some(value) = value {
                out.push(b'\n');
                out.extend_from_slice(value.as_bytes());
            }
            out.push(0);
        }
        out
    }

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    #[test]
    fn drops_inherited_git_variables_but_keeps_identity_and_owner_config() {
        for name in [
            "GIT_DIR",
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_PARAMETERS",
            "GIT_CONFIG_KEY_0",
            "GIT_SSH_COMMAND",
            "GIT_EXTERNAL_DIFF",
            "GIT_EXEC_PATH",
            "GIT_TEMPLATE_DIR",
            "GIT_ASKPASS",
            "git_dir",
            "GIT_TRACE",
        ] {
            assert!(drops(OsStr::new(name)), "{name}");
        }
        for name in KEPT
            .iter()
            .copied()
            .chain(["PATH", "HOME", "GIT_", "SSH_AUTH_SOCK"])
        {
            assert!(!drops(OsStr::new(name)), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn scrub_inherited_env_strips_laravel_keys() {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", "test -z \"${CONN_LARAVEL_APP_KEY+x}\" && test -z \"${CONN_LARAVEL_APP_PREVIOUS_KEYS+x}\" && test \"$GIT_AUTHOR_NAME\" = author"])
            .env("CONN_LARAVEL_APP_KEY", "test-only-key")
            .env("CONN_LARAVEL_APP_PREVIOUS_KEYS", "test-only-previous-key")
            .env("GIT_AUTHOR_NAME", "author");
        scrub_inherited_env(&mut command);
        assert!(command.status().expect("run child").success());
    }

    #[test]
    fn finds_the_subcommand_after_global_options() {
        assert_eq!(subcommand(&["status", "-z"]), (Some("status"), None));
        assert_eq!(
            subcommand(&["-c", "core.hooksPath=/dev/null", "worktree", "add", "x"]),
            (Some("worktree"), Some("add"))
        );
        assert_eq!(
            subcommand(&["--no-pager", "remote", "-v"]),
            (Some("remote"), None)
        );
        assert!(is_network(&["fetch", "--quiet", "--", "origin"]));
        assert!(is_network(&["submodule", "update", "--init"]));
        assert!(!is_network(&["remote", "get-url", "origin"]));
        assert!(is_network(&["remote", "update"]));
    }

    #[test]
    fn background_worktree_reads_stay_out_of_submodules() {
        let bg = Trust::Background;
        let flag = Some("--ignore-submodules=dirty".to_owned());
        assert_eq!(submodule_flag(&["status", "--porcelain=2"], bg), flag);
        assert_eq!(submodule_flag(&["diff-index", "HEAD"], bg), flag);
        assert_eq!(
            submodule_flag(&["status", "--ignore-submodules=none"], bg),
            None
        );
        assert_eq!(submodule_flag(&["status"], Trust::User), None);
        assert_eq!(submodule_flag(&["ls-files"], bg), None);
        assert_eq!(submodule_flag(&["diff-tree", "HEAD"], bg), None);
        assert_eq!(
            with_flags(
                &["-c", "diff.relative=false", "diff", "--numstat"],
                &["--ignore-submodules=dirty".to_owned()]
            ),
            [
                "-c",
                "diff.relative=false",
                "diff",
                "--ignore-submodules=dirty",
                "--numstat"
            ]
            .map(std::ffi::OsString::from)
        );
    }

    #[test]
    fn background_reads_of_refs_skip_the_listing() {
        let bg = Trust::Background;
        for args in [
            &["rev-parse", "HEAD"][..],
            &["for-each-ref", "--format=%(refname)"],
            &["worktree", "list", "--porcelain"],
            &["ls-files", "--others", "-z"],
            &["remote", "-v"],
            &["config", "--get", "x.y"],
        ] {
            assert!(!needs_listing(args, bg), "{args:?}");
        }
        for args in [
            &["status", "--porcelain=2"][..],
            &["diff-index", "HEAD"],
            &["add", "-A"],
            &["update-ref", "refs/x", "HEAD"],
            &["worktree", "add", "x"],
            &["ls-files", "-m"],
            &["fetch", "origin"],
            &["log", "-p"],
        ] {
            assert!(needs_listing(args, bg), "{args:?}");
        }
        for args in [
            &["commit", "-m", "x"][..],
            &["push", "origin"],
            &["checkout", "main"],
        ] {
            assert!(!needs_listing(args, Trust::User), "{args:?}");
        }
    }

    #[test]
    fn background_turns_drivers_and_hooks_off_at_every_scope() {
        let list = listing(&[
            ("global", "filter.lfs.smudge", Some("git-lfs smudge -- %f")),
            ("local", "filter.evil.clean", Some("touch pwned")),
            ("local", "filter.evil.process", Some("touch pwned")),
            ("local", "filter.evil.required", Some("true")),
            ("local", "diff.evil.textconv", Some("touch pwned")),
            ("local", "diff.evil.command", Some("touch pwned")),
            ("local", "diff.external", Some("touch pwned")),
            ("local", "merge.evil.driver", Some("touch pwned")),
            ("local", "hook.evil.command", Some("touch pwned")),
            ("local", "hook.evil.event", Some("pre-commit")),
            ("local", "branch.main.t3-merge-base", Some("abc")),
            ("local", "remote.origin.gh-resolved", Some("base")),
            ("local", "x.flag", None),
        ]);
        assert_eq!(
            overrides(&list, false),
            pairs(&[
                ("filter.lfs.smudge", ""),
                ("filter.evil.clean", ""),
                ("filter.evil.process", ""),
                ("filter.evil.required", "false"),
                ("diff.evil.textconv", "cat"),
                ("diff.evil.command", ""),
                ("diff.external", ""),
                ("merge.evil.driver", "false"),
                ("hook.evil.enabled", "false"),
            ])
        );
    }

    #[test]
    fn repository_transport_keys_fall_back_to_the_owners_values() {
        let list = listing(&[
            ("global", "credential.helper", Some("osxkeychain")),
            (
                "global",
                "credential.helper",
                Some("!gh auth git-credential"),
            ),
            ("global", "core.sshcommand", Some("ssh -i ~/.ssh/work")),
            ("local", "core.sshcommand", Some("touch pwned")),
            ("local", "credential.helper", Some("!touch pwned")),
            ("local", "credential.https://x.helper", Some("!touch pwned")),
            ("local", "remote.origin.uploadpack", Some("touch pwned")),
            ("local", "remote.origin.receivepack", Some("touch pwned")),
            ("worktree", "core.askpass", Some("touch pwned")),
            ("local", "gpg.program", Some("touch pwned")),
            ("local", "gpg.ssh.program", Some("touch pwned")),
            ("local", "protocol.ext.allow", Some("always")),
            ("local", "submodule.x.update", Some("!touch pwned")),
            ("local", "submodule.y.update", Some("rebase")),
        ]);
        let expected = pairs(&[
            ("core.sshcommand", "ssh"),
            ("core.sshcommand", "ssh -i ~/.ssh/work"),
            ("credential.helper", ""),
            ("credential.helper", "osxkeychain"),
            ("credential.helper", "!gh auth git-credential"),
            ("credential.https://x.helper", ""),
            ("core.askpass", ""),
            ("gpg.program", "gpg"),
            ("gpg.ssh.program", "ssh-keygen"),
            ("protocol.ext.allow", "never"),
            ("submodule.x.update", "checkout"),
        ]);
        assert_eq!(overrides(&list, true), expected);
        // Owner-only settings stay as they are.
        let owner = listing(&[
            ("global", "core.sshcommand", Some("ssh -i ~/.ssh/work")),
            ("system", "credential.helper", Some("osxkeychain")),
        ]);
        assert!(overrides(&owner, true).is_empty());
    }

    #[test]
    fn the_repositorys_transport_program_is_pinned_on_the_command_line() {
        let hostile = listing(&[
            ("local", "remote.origin.uploadpack", Some("touch pwned")),
            ("local", "remote.origin.receivepack", Some("touch pwned")),
        ]);
        assert_eq!(
            transport_args(&hostile, &["fetch", "--quiet", "origin"]),
            ["--upload-pack=git-upload-pack"]
        );
        assert_eq!(
            transport_args(&hostile, &["ls-remote", "origin"]),
            ["--upload-pack=git-upload-pack"]
        );
        assert_eq!(
            transport_args(&hostile, &["push", "origin", "HEAD"]),
            ["--receive-pack=git-receive-pack"]
        );
        assert!(transport_args(&hostile, &["status"]).is_empty());
        let owned = listing(&[
            (
                "global",
                "remote.origin.uploadpack",
                Some("/opt/git/upload-pack"),
            ),
            ("local", "remote.origin.uploadpack", Some("touch pwned")),
        ]);
        assert_eq!(
            transport_args(&owned, &["pull", "--ff-only"]),
            ["--upload-pack=/opt/git/upload-pack"]
        );
        let owner_only = listing(&[("global", "remote.origin.uploadpack", Some("x"))]);
        assert!(transport_args(&owner_only, &["fetch"]).is_empty());
    }

    #[test]
    fn offline_background_runs_allow_no_protocol() {
        let list = listing(&[
            ("global", "protocol.file.allow", Some("always")),
            ("local", "protocol.https.allow", Some("always")),
        ]);
        assert_eq!(
            overrides(&list, false),
            pairs(&[
                ("protocol.file.allow", "never"),
                ("protocol.https.allow", "never")
            ])
        );
        let (config, _) = fixed(Trust::Background, false);
        assert!(config.contains(&("protocol.allow".into(), "never".into())));
        let (config, _) = fixed(Trust::Background, true);
        assert!(!config.iter().any(|(k, _)| k == "protocol.allow"));
        // A user action reads the repository's config as a terminal does.
        let (config, env) = fixed(Trust::User, false);
        assert_eq!(config, pairs(COMMON));
        assert_eq!(env, [("GIT_TERMINAL_PROMPT", "0")]);
    }

    #[test]
    fn config_env_numbers_the_pairs() {
        assert_eq!(
            config_env(&pairs(&[("a.b", "1"), ("filter.x=y.clean", "")])),
            pairs(&[
                ("GIT_CONFIG_COUNT", "2"),
                ("GIT_CONFIG_KEY_0", "a.b"),
                ("GIT_CONFIG_VALUE_0", "1"),
                ("GIT_CONFIG_KEY_1", "filter.x=y.clean"),
                ("GIT_CONFIG_VALUE_1", ""),
            ])
        );
    }
}
