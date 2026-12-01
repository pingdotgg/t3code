//! Short `git` calls that classify files: `ls-files`, `check-ignore` and `worktree list`. Blocking; each call
//! gets one helper thread that feeds stdin and kills git at its deadline, so a stuck git ends.

use conn_support::git_guard;
use std::{
    io::{Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(crate) struct Output {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    /// Stdout went past `max_output` and git was stopped.
    pub truncated: bool,
}

/// Only commands that read the index, refs and ignore rules: none starts a program the
/// repository's config names, so the guards need no config listing.
fn command(cwd: &Path, args: &[&str], stdin: bool) -> std::io::Result<Child> {
    let mut command = Command::new("git");
    command
        .args(["-c", "core.quotePath=false"])
        .args(args)
        .current_dir(cwd)
        .envs(conn_support::login_env::vars());
    git_guard::apply(&mut command, git_guard::Trust::Background, false, &[]);
    command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(if stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
}

/// Runs git and collects stdout, up to `max_output` bytes.
pub(crate) fn run(
    cwd: &Path,
    args: &[&str],
    stdin: Option<Vec<u8>>,
    max_output: usize,
    timeout: Duration,
) -> Option<Output> {
    let mut stdout = Vec::new();
    let mut truncated = false;
    let code = stream(cwd, args, stdin, timeout, &mut |reader| {
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let n = reader.read(&mut chunk).ok()?;
            if n == 0 {
                return Some(());
            }
            if stdout.len() + n > max_output {
                truncated = true;
                return None;
            }
            stdout.extend_from_slice(&chunk[..n]);
        }
    })?;
    Some(Output {
        code,
        stdout,
        truncated,
    })
}

/// `read` returns `None` to stop early; git is then killed. The outer `None` means git did
/// not start; the inner one that it did not finish on its own.
fn stream(
    cwd: &Path,
    args: &[&str],
    stdin: Option<Vec<u8>>,
    timeout: Duration,
    read: &mut dyn FnMut(&mut dyn Read) -> Option<()>,
) -> Option<Option<i32>> {
    let mut child = command(cwd, args, stdin.is_some()).ok()?;
    let mut out = child.stdout.take()?;
    let input = child.stdin.take();
    let deadline = Instant::now() + timeout;
    let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
    let watchdog = thread::spawn(move || {
        if let (Some(mut pipe), Some(bytes)) = (input, stdin) {
            let _ = pipe.write_all(&bytes);
        }
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                return status.code();
            }
            let stopped = stop_rx.try_recv().is_ok();
            if stopped || Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            thread::sleep(Duration::from_millis(5));
        }
    });
    let finished = read(&mut out).is_some();
    if !finished {
        let _ = stop_tx.send(());
    }
    drop(out);
    let code = watchdog.join().ok()?;
    Some(if finished { code } else { None })
}

/// The checkouts `git worktree list` names under `cwd`'s repository, the main one included.
/// A `prunable` record is left out: its folder is gone, and another checkout may sit there.
pub(crate) fn worktrees(cwd: &Path) -> Vec<String> {
    let list = |args: &[&str]| {
        let mut all = vec!["worktree", "list", "--porcelain"];
        all.extend_from_slice(args);
        run(cwd, &all, None, 1024 * 1024, Duration::from_secs(5))
            .filter(|o| o.code == Some(0) && !o.truncated)
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
    };
    // Only NUL framing keeps a newline in a path. Git before 2.36 rejects `-z`.
    let Some(listed) = list(&["-z"]).or_else(|| list(&[]).map(|s| s.replace('\n', "\0"))) else {
        return Vec::new();
    };
    listed
        .split("\0\0")
        .filter_map(|record| {
            let mut fields = record.split('\0');
            let path = fields.clone().find_map(|f| f.strip_prefix("worktree "))?;
            (!fields.any(|f| f.starts_with("prunable"))).then(|| path.to_owned())
        })
        .collect()
}
