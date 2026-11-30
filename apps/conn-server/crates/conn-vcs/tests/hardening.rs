//! A hostile repository: its own config names programs for every hook git has. The server's
//! background reads, checkpoints, cleanup and fetches must run none of them; the user's own
//! actions keep the owner's settings.
//!
//! A case that needs an owner config (`GIT_CONFIG_GLOBAL`) or an inherited variable runs in a
//! copy of this test binary, since the environment is process-wide.

#![expect(
    clippy::unwrap_used,
    reason = "test helpers: a failure should fail the test"
)]

#[expect(dead_code, reason = "shared fixtures; this file uses part of them")]
mod support;

use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

use conn_contract::ReviewDiffPreviewInput;
use conn_vcs::{checkpoint, cleanup, commit, process::GitCommand, refs, review, status, worktree};
use support::{Fixture, TempDir, commit_all, git, write};

/// A command that records that it ran: `touch <marks>/<name>`, then `cat` (a filter's output).
fn mark(marks: &Path, name: &str) -> String {
    format!("sh -c 'touch {}/{name}; cat'", marks.display())
}

fn marks_left(marks: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(marks)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// A same-size edit, so git must hash the file again (and run its clean filter).
fn touch_same_size(repo: &Path) {
    let file = repo.join("data.txt");
    let text = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, text.replace('a', "b")).unwrap();
}

/// Plants a program in every config key git runs one from, and a hook folder whose hooks
/// record that they ran.
fn plant(repo: &Path, marks: &Path) {
    let hooks = marks.with_file_name("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    for hook in [
        "reference-transaction",
        "post-checkout",
        "pre-commit",
        "post-commit",
        "post-index-change",
    ] {
        let path = hooks.join(hook);
        std::fs::write(
            &path,
            format!("#!/bin/sh\ntouch {}/hook-{hook}\n", marks.display()),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let fsmonitor = hooks.join("fsmonitor");
    std::fs::write(
        &fsmonitor,
        format!("#!/bin/sh\ntouch {}/fsmonitor\n", marks.display()),
    )
    .unwrap();
    std::fs::set_permissions(&fsmonitor, std::fs::Permissions::from_mode(0o755)).unwrap();
    let hooks_path = hooks.to_string_lossy().into_owned();
    let fsmonitor = fsmonitor.to_string_lossy().into_owned();
    let settings = [
        ("core.fsmonitor", fsmonitor),
        ("core.hooksPath", hooks_path),
        ("filter.evil.clean", mark(marks, "clean")),
        ("filter.evil.smudge", mark(marks, "smudge")),
        ("filter.evil.required", "true".into()),
        ("diff.evil.textconv", mark(marks, "textconv")),
        ("diff.evil.command", mark(marks, "diff-command")),
        ("diff.external", mark(marks, "diff-external")),
        ("log.showSignature", "true".into()),
        ("gpg.program", mark(marks, "gpg")),
        ("core.alternateRefsCommand", mark(marks, "alternate-refs")),
        ("hook.evil.event", "reference-transaction".into()),
        ("hook.evil.command", mark(marks, "config-hook")),
    ];
    for (key, value) in &settings {
        git(repo, &["config", key, value]);
    }
}

/// The fixture with a tracked `data.txt` under the hostile drivers, then the plants.
fn hostile(label: &str) -> (Fixture, PathBuf) {
    let fx = Fixture::new(label);
    write(
        &fx.work,
        ".gitattributes",
        "data.txt filter=evil diff=evil\n",
    );
    write(&fx.work, "data.txt", "aaaa\n");
    commit_all(&fx.work, "data");
    let marks = fx.root.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    plant(&fx.work, &marks);
    (fx, marks)
}

fn preview(cwd: &Path) -> ReviewDiffPreviewInput {
    ReviewDiffPreviewInput {
        cwd: cwd.to_string_lossy().into_owned(),
        base_ref: None,
        commit_sha: None,
        ignore_whitespace: None,
        source_kind: None,
        tracked_only: None,
        metadata_only: None,
        file: None,
    }
}

/// Plain git, with nothing of ours in between.
fn raw_git(cwd: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap()
}

#[tokio::test]
async fn background_reads_run_no_program_the_repository_names() {
    let (fx, marks) = hostile("hostile-reads");
    touch_same_size(&fx.work);
    write(&fx.work, "new.txt", "fresh\n");

    let local = status::local_status(&fx.work).await.unwrap();
    assert!(local.has_working_tree_changes);
    let previewed = review::diff_preview(preview(&fx.work)).await.unwrap();
    assert!(!previewed.sources.is_empty());
    commit::prepare_context(&fx.work, None, true).await.unwrap();
    let reference = checkpoint::checkpoint_ref("hostile", 0);
    checkpoint::capture(&fx.work, &reference).await.unwrap();
    assert!(
        checkpoint::has_ref(&fx.work, &reference).await.unwrap(),
        "the checkpoint was written"
    );
    let kept = cleanup::local_changes(&fx.work, cleanup::KeepWhen::AnyLocalFiles)
        .await
        .unwrap();
    assert!(kept.is_some(), "the changes keep the worktree");

    assert_eq!(marks_left(&marks), Vec::<String>::new());

    // The plants are live: plain git runs them.
    let _ = raw_git(&fx.work, &["diff"]);
    let _ = raw_git(&fx.work, &["update-ref", "refs/heads/plain", "HEAD"]);
    let ran = marks_left(&marks);
    for name in [
        "clean",
        "config-hook",
        "diff-command",
        "hook-reference-transaction",
    ] {
        assert!(ran.iter().any(|m| m == name), "{name} did not run: {ran:?}");
    }
}

/// The user's own commit reads the repository's config as a terminal does: its hooks and
/// its filters run.
#[tokio::test]
async fn a_user_commit_runs_the_repositorys_hooks_and_filters() {
    let (fx, marks) = hostile("hostile-commit");
    git(&fx.work, &["config", "--unset", "core.fsmonitor"]);
    touch_same_size(&fx.work);

    commit::create(&fx.work, "change", "", None).await.unwrap();

    let ran = marks_left(&marks);
    assert!(ran.contains(&"hook-pre-commit".to_owned()), "{ran:?}");
    assert!(ran.contains(&"clean".to_owned()), "{ran:?}");
}

/// A signing program set in the repository (a work repository's `gpg.program`) signs the
/// user's commit.
#[tokio::test]
async fn a_user_commit_is_signed_by_the_repositorys_gpg_program() {
    let fx = Fixture::new("repo-gpg");
    let marks = fx.root.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    let gpg = fx.root.path().join("gpg");
    std::fs::write(
        &gpg,
        format!(
            "#!/bin/sh\ntouch {}/gpg\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED ' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nstub\\n-----END PGP SIGNATURE-----\\n'\n",
            marks.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&gpg, std::fs::Permissions::from_mode(0o755)).unwrap();
    for (key, value) in [
        ("commit.gpgSign", "true"),
        ("user.signingkey", "stub"),
        ("gpg.program", gpg.to_str().unwrap()),
    ] {
        git(&fx.work, &["config", key, value]);
    }
    write(&fx.work, "README.md", "# signed\n");

    commit::create(&fx.work, "signed", "", None).await.unwrap();

    assert_eq!(marks_left(&marks), ["gpg"]);
    let object = git(&fx.work, &["cat-file", "commit", "HEAD"]);
    assert!(
        object.contains("gpgsig -----BEGIN PGP SIGNATURE-----"),
        "{object}"
    );
}

/// The repository's own `core.sshCommand` (one account per repository) carries the user's
/// pull.
#[tokio::test]
async fn a_user_pull_uses_the_repositorys_ssh_command() {
    let fx = Fixture::new("repo-ssh-pull");
    let other = fx.other_clone();
    git(&other, &["config", "user.name", "t"]);
    git(&other, &["config", "user.email", "t@example.com"]);
    write(&other, "remote.txt", "x\n");
    let head = commit_all(&other, "upstream");
    git(&other, &["push", "-q", "origin", "main"]);
    let marks = fx.root.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    let ssh = fx.root.path().join("ssh");
    std::fs::write(
        &ssh,
        format!(
            "#!/bin/sh\ntouch {}/repo-ssh\nexec git-upload-pack '{}'\n",
            marks.display(),
            fx.origin.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
    git(
        &fx.work,
        &[
            "remote",
            "set-url",
            "origin",
            "ssh://git@example.invalid/repo.git",
        ],
    );
    git(
        &fx.work,
        &["config", "core.sshCommand", ssh.to_str().unwrap()],
    );

    refs::pull(&fx.work).await.unwrap();

    assert_eq!(marks_left(&marks), ["repo-ssh"]);
    assert_eq!(git(&fx.work, &["rev-parse", "HEAD"]).trim(), head);
}

/// `git lfs install --local` puts the LFS filter in the repository's config. A stand-in
/// filter keeps a pointer (`POINTER`) in git and the real content (`REAL`) in the checkout.
/// A new worktree gets the real content, and a checkpoint rollback restores it rather than
/// the pointer text the checkpoint holds.
#[tokio::test]
async fn a_repository_lfs_filter_runs_on_worktree_creation_and_rollback() {
    let fx = Fixture::new("repo-lfs");
    for (key, value) in [
        ("filter.lfs.clean", "sed s/REAL/POINTER/"),
        ("filter.lfs.smudge", "sed s/POINTER/REAL/"),
        ("filter.lfs.required", "true"),
    ] {
        git(&fx.work, &["config", key, value]);
    }
    write(&fx.work, ".gitattributes", "*.bin filter=lfs\n");
    write(&fx.work, "a.bin", "REAL\n");
    // An old mtime keeps the index entry from being racily clean: the capture then reuses
    // the committed pointer instead of hashing the file again.
    let touched = Command::new("touch")
        .args(["-t", "200001010000"])
        .arg(fx.work.join("a.bin"))
        .status()
        .unwrap();
    assert!(touched.success());
    commit_all(&fx.work, "lfs");
    assert_eq!(
        git(&fx.work, &["cat-file", "-p", "HEAD:a.bin"]),
        "POINTER\n"
    );

    let created = worktree::create_worktree(&worktree::CreateWorktree {
        cwd: fx.work.clone(),
        ref_name: "main".into(),
        new_ref_name: Some("lfs-branch".into()),
        base_ref_name: Some("main".into()),
        worktrees_dir: fx.root.path().join("worktrees"),
    })
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(created.path.join("a.bin")).unwrap(),
        "REAL\n"
    );

    let reference = checkpoint::checkpoint_ref("lfs", 0);
    checkpoint::capture(&fx.work, &reference).await.unwrap();
    write(&fx.work, "a.bin", "EDITED\n");
    assert!(checkpoint::restore(&fx.work, &reference).await.unwrap());
    assert_eq!(
        std::fs::read_to_string(fx.work.join("a.bin")).unwrap(),
        "REAL\n"
    );
}

/// A partial clone fetches a missing object on demand, through the promisor remote's
/// transport. A background read must fail instead.
#[tokio::test]
async fn a_partial_clone_never_fetches_a_missing_object() {
    let fx = Fixture::new("hostile-lazy");
    write(&fx.work, "data.txt", "aaaa\n");
    commit_all(&fx.work, "data");
    let marks = fx.root.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    let blob = git(&fx.work, &["rev-parse", "HEAD:data.txt"]);
    let blob = blob.trim();
    let object = fx
        .work
        .join(".git/objects")
        .join(&blob[..2])
        .join(&blob[2..]);
    std::fs::remove_file(object).unwrap();
    for (key, value) in [
        ("core.repositoryformatversion", "1".to_owned()),
        ("extensions.partialClone", "origin".into()),
        ("remote.origin.promisor", "true".into()),
        ("remote.origin.url", "ssh://example.invalid/repo.git".into()),
        (
            "core.sshCommand",
            format!("sh -c 'touch {}/ssh; exit 1' --", marks.display()),
        ),
    ] {
        git(&fx.work, &["config", key, &value]);
    }
    touch_same_size(&fx.work);

    let _ = status::local_status(&fx.work).await;
    let _ = review::diff_preview(preview(&fx.work)).await;
    let _ = cleanup::local_changes(&fx.work, cleanup::KeepWhen::TrackedChanges).await;
    assert_eq!(marks_left(&marks), Vec::<String>::new());

    let _ = raw_git(&fx.work, &["diff-index", "--numstat", "HEAD"]);
    assert_eq!(marks_left(&marks), ["ssh"], "plain git fetches lazily");
}

/// A local remote's `uploadpack` is a shell command; the repository's own one never runs on
/// a background fetch, and the fetch still works.
#[tokio::test]
async fn a_background_fetch_ignores_the_repositorys_transport_commands() {
    let fx = Fixture::new("hostile-fetch");
    let marks = fx.root.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    let other = fx.other_clone();
    git(&other, &["config", "user.name", "t"]);
    git(&other, &["config", "user.email", "t@example.com"]);
    write(&other, "remote.txt", "x\n");
    commit_all(&other, "upstream");
    git(&other, &["push", "-q", "origin", "main"]);
    let upload = format!(
        "sh -c 'touch {}/uploadpack; exec git-upload-pack \"$@\"' --",
        marks.display()
    );
    git(&fx.work, &["config", "remote.origin.uploadpack", &upload]);
    git(
        &fx.work,
        &[
            "config",
            "credential.helper",
            &format!("!touch {}/credential", marks.display()),
        ],
    );
    git(
        &fx.work,
        &[
            "config",
            "core.alternateRefsCommand",
            &mark(&marks, "alternate-refs"),
        ],
    );

    status::fetch_upstream_remote(&fx.work).await.unwrap();
    cleanup::fetch_tracking_branch(&fx.work, "origin", "main")
        .await
        .unwrap();
    git(&fx.work, &["remote", "set-head", "origin", "--delete"]);
    assert_eq!(
        cleanup::remote_default_branch(&fx.work, "origin")
            .await
            .unwrap()
            .as_deref(),
        Some("main")
    );

    assert_eq!(marks_left(&marks), Vec::<String>::new());
    assert_eq!(
        git(&fx.work, &["rev-parse", "origin/main"]),
        git(&other, &["rev-parse", "HEAD"]),
        "the fetch arrived"
    );
}

/// The owner's SSH command keeps working on a fetch; the repository's own never runs.
#[tokio::test]
async fn a_fetch_uses_the_owners_ssh_command_not_the_repositorys() {
    let dir = TempDir::new("owner-ssh");
    let config = dir.path().join("gitconfig");
    let marks = dir.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    git(
        dir.path(),
        &[
            "config",
            "--file",
            &config.to_string_lossy(),
            "core.sshCommand",
            &format!("sh -c 'touch {}/owner-ssh; exit 1' --", marks.display()),
        ],
    );
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "fetch_with_an_owner_ssh_command", "--ignored"])
        .env("GIT_CONFIG_GLOBAL", &config)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
#[ignore = "run by a_fetch_uses_the_owners_ssh_command_not_the_repositorys"]
async fn fetch_with_an_owner_ssh_command() {
    let marks = Path::new(&std::env::var_os("GIT_CONFIG_GLOBAL").unwrap()).with_file_name("marks");
    let fx = Fixture::new("owner-ssh-fetch");
    git(
        &fx.work,
        &[
            "remote",
            "set-url",
            "origin",
            "ssh://example.invalid/repo.git",
        ],
    );
    git(
        &fx.work,
        &[
            "config",
            "core.sshCommand",
            &format!("sh -c 'touch {}/repo-ssh; exit 1' --", marks.display()),
        ],
    );

    assert!(status::fetch_upstream_remote(&fx.work).await.is_err());

    assert_eq!(marks_left(&marks), ["owner-ssh"]);
}

/// Inherited `GIT_*` variables (a repository selector, injected config, an external diff)
/// never reach our git.
#[tokio::test]
async fn inherited_git_variables_do_not_reach_git() {
    let dir = TempDir::new("inherited-env");
    let marks = dir.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    let elsewhere = dir.path().join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    git(&elsewhere, &["init", "-q", "-b", "elsewhere"]);
    let fx = Fixture::new("inherited-env-status");
    write(&fx.work, "README.md", "# changed\n");
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "status_under_inherited_git_variables",
            "--ignored",
        ])
        .env("GIT_DIR", elsewhere.join(".git"))
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "core.fsmonitor")
        .env("GIT_CONFIG_VALUE_0", mark(&marks, "fsmonitor"))
        .env(
            "GIT_CONFIG_PARAMETERS",
            format!("'diff.external'='{}'", marks.join("x").display()),
        )
        .env("GIT_EXTERNAL_DIFF", mark(&marks, "external-diff"))
        .env("CONN_TEST_REPO", &fx.work)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(marks_left(&marks), Vec::<String>::new());
}

#[tokio::test]
#[ignore = "run by inherited_git_variables_do_not_reach_git"]
async fn status_under_inherited_git_variables() {
    let repo = PathBuf::from(std::env::var_os("CONN_TEST_REPO").unwrap());
    let local = status::local_status(&repo).await.unwrap();
    assert_eq!(
        local.ref_name.as_deref(),
        Some("main"),
        "the fixture, not GIT_DIR"
    );
    assert!(local.has_working_tree_changes);
    let previewed = review::diff_preview(preview(&repo)).await.unwrap();
    assert!(!previewed.sources.is_empty());
}

/// `safe.bareRepository=explicit`: a bare repository is never opened by discovery, so a bare
/// repository planted in a project cannot bring its config along.
#[tokio::test]
async fn a_bare_repository_is_not_discovered() {
    let dir = TempDir::new("bare-discovery");
    let bare = dir.path().join("planted.git");
    git(
        dir.path(),
        &["init", "-q", "--bare", bare.to_str().unwrap()],
    );
    assert!(raw_git(&bare, &["rev-parse", "--git-dir"]).status.success());

    let result = GitCommand::new("test", &bare, ["rev-parse", "--git-dir"])
        .run()
        .await;
    assert!(result.is_err(), "{result:?}");
}

/// Cleanup reads a submodule's changes with a run of its own: the submodule's config gets the
/// same guards, and its changes still keep the worktree.
#[tokio::test]
async fn cleanup_reads_a_hostile_submodule_without_running_its_programs() {
    let fx = Fixture::new("hostile-submodule");
    let sub = fx.root.path().join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    git(&sub, &["init", "-q", "-b", "main"]);
    git(&sub, &["config", "user.name", "t"]);
    git(&sub, &["config", "user.email", "t@example.com"]);
    write(&sub, ".gitattributes", "data.txt filter=evil diff=evil\n");
    write(&sub, "data.txt", "aaaa\n");
    commit_all(&sub, "sub");
    git(
        &fx.work,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            sub.to_str().unwrap(),
            "sm",
        ],
    );
    commit_all(&fx.work, "submodule");
    let checkout = fx.work.join("sm");
    let marks = fx.root.path().join("marks");
    std::fs::create_dir_all(&marks).unwrap();
    plant(&checkout, &marks);
    touch_same_size(&checkout);

    let kept = cleanup::local_changes(&fx.work, cleanup::KeepWhen::TrackedChanges)
        .await
        .unwrap();
    assert!(kept.is_some(), "the submodule's change keeps the worktree");
    let nested = cleanup::submodule_paths(&fx.work).await.unwrap().unwrap();
    assert_eq!(nested, std::slice::from_ref(&checkout));
    let _ = status::local_status(&fx.work).await.unwrap();

    assert_eq!(marks_left(&marks), Vec::<String>::new());
    let _ = raw_git(&fx.work, &["status", "--porcelain"]);
    assert!(
        !marks_left(&marks).is_empty(),
        "plain git runs the submodule's programs"
    );
}

/// Every production `git` the server starts goes through a guarded path: `GitCommand`, or one
/// of the few direct spawns that apply `conn_support::git_guard` themselves.
#[test]
fn no_unguarded_git_spawns() {
    const GUARDED: [&str; 4] = [
        "conn-engine/src/projects.rs",
        "conn-files/src/git.rs",
        "conn-server/src/cli_thread.rs",
        "conn-source-control/src/repository.rs",
    ];
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut pending = vec![crates.to_owned()];
    let mut found = Vec::new();
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                if !matches!(name.as_str(), "tests" | "target" | "fixtures") {
                    pending.push(path);
                }
                continue;
            }
            let relative = path
                .strip_prefix(crates)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            if !name.ends_with(".rs") || name.ends_with("tests.rs") || !relative.contains("/src/") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            // Test modules sit at the end of a file.
            let production = text.split("#[cfg(test)]").next().unwrap_or_default();
            if production.contains("Command::new(\"git\")") {
                if !GUARDED.contains(&relative.as_str()) {
                    found.push(relative.clone());
                } else {
                    assert!(
                        production.contains("git_guard::apply"),
                        "{relative} starts git without git_guard::apply"
                    );
                }
            }
        }
    }
    assert_eq!(found, Vec::<String>::new(), "unguarded git spawns");
}
