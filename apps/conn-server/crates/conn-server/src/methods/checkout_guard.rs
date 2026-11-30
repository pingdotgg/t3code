//! Refuses a ref switch in a checkout while a thread works in it (T3 `sharedCheckoutGuard.ts`):
//! switching a shared checkout's ref moves every thread working in it, mid-turn included.

use std::{collections::HashSet, path::Path, sync::Arc};

use conn_contract::{GitCommandError, VcsPullError, lit};
use conn_engine::{Engine, WorkingThread};

use crate::table::Failure;

/// Threads with an active run whose working directory is one of `checkout_paths`.
fn busy_threads<'a>(
    checkout_paths: &[String],
    project_ids: &HashSet<String>,
    threads: &'a [WorkingThread],
) -> Vec<&'a WorkingThread> {
    threads
        .iter()
        .filter(|thread| match &thread.worktree_path {
            None => project_ids.contains(&thread.project_id),
            Some(path) => checkout_paths.contains(path),
        })
        .collect()
}

fn describe_busy_checkout(titles: &[&str]) -> String {
    let quoted: Vec<String> = titles.iter().map(|title| format!("'{title}'")).collect();
    let names = match quoted.as_slice() {
        [first, second, rest @ ..] if !rest.is_empty() => {
            format!("{first}, {second} and {} more", rest.len())
        }
        _ => quoted.join(" and "),
    };
    let (verb, pronoun) = if quoted.len() == 1 {
        ("is", "it")
    } else {
        ("are", "them")
    };
    format!(
        "{names} {verb} still working in this checkout. Wait for {pronoun} to finish, or use a worktree for a separate branch."
    )
}

async fn repository_root(cwd: &str) -> Option<String> {
    conn_vcs::repo::toplevel(Path::new(cwd))
        .await
        .ok()
        .flatten()
        .map(|root| root.to_string_lossy().into_owned())
}

/// Fails with a `GitCommandError` naming the threads that work in `cwd`'s checkout. Each lookup
/// fails open, so a store or git hiccup never blocks a switch.
pub(super) async fn assert_checkout_idle(
    engine: Option<&Arc<dyn Engine>>,
    operation: &str,
    cwd: &str,
) -> Result<(), Failure> {
    let Some(engine) = engine else {
        return Ok(());
    };
    // `git checkout` from a subdirectory moves the whole checkout; records may hold either
    // spelling.
    let root = repository_root(cwd).await;
    let mut checkout_paths = vec![cwd.to_owned()];
    if let Some(root) = &root
        && root != cwd
    {
        checkout_paths.push(root.clone());
    }
    let projects = engine.projects_snapshot().await.unwrap_or_default();
    let mut project_ids = HashSet::new();
    for project in &projects {
        let (Some(id), Some(workspace_root)) =
            (project["id"].as_str(), project["workspaceRoot"].as_str())
        else {
            continue;
        };
        if checkout_paths.iter().any(|path| path == workspace_root) {
            project_ids.insert(id.to_owned());
            continue;
        }
        // A project rooted inside the checkout shares it, as a monorepo package does, unless
        // it is its own repository nested there.
        if let Some(root) = &root
            && workspace_root.starts_with(&format!("{root}/"))
            && repository_root(workspace_root).await.as_ref() == Some(root)
        {
            project_ids.insert(id.to_owned());
        }
    }
    let threads = engine.working_threads().await.unwrap_or_default();
    let mut seen = HashSet::new();
    let titles: Vec<&str> = busy_threads(&checkout_paths, &project_ids, &threads)
        .into_iter()
        .filter(|thread| seen.insert(thread.id.as_str()))
        .map(|thread| thread.title.as_str())
        .collect();
    if titles.is_empty() {
        return Ok(());
    }
    Err(Failure::fail(&VcsPullError::GitCommandError(
        GitCommandError {
            tag: lit::GitCommandError,
            operation: operation.to_owned(),
            command: "git checkout".into(),
            cwd: cwd.to_owned(),
            argument_count: None,
            exit_code: None,
            stdout_length: None,
            stderr_length: None,
            output_length: None,
            reason: None,
            detail: describe_busy_checkout(&titles),
            cause: None,
        },
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(title: &str, project: &str, worktree: Option<&str>) -> WorkingThread {
        WorkingThread {
            id: title.into(),
            title: title.into(),
            project_id: project.into(),
            worktree_path: worktree.map(str::to_owned),
        }
    }

    #[test]
    fn local_threads_match_by_project_and_worktree_threads_by_path() {
        let threads = [
            thread("local", "a", None),
            thread("same worktree", "b", Some("/worktrees/a")),
            thread("other worktree", "a", Some("/worktrees/b")),
            thread("other project", "c", None),
        ];
        let titles = |paths: &[&str], projects: &[&str]| -> Vec<String> {
            let paths: Vec<String> = paths.iter().map(|p| (*p).to_owned()).collect();
            let projects = projects.iter().map(|p| (*p).to_owned()).collect();
            busy_threads(&paths, &projects, &threads)
                .into_iter()
                .map(|t| t.title.clone())
                .collect()
        };
        assert_eq!(titles(&["/repo"], &["a"]), ["local"]);
        assert_eq!(titles(&["/worktrees/a"], &[]), ["same worktree"]);
    }

    #[test]
    fn the_refusal_names_up_to_two_threads() {
        assert_eq!(
            describe_busy_checkout(&["A"]),
            "'A' is still working in this checkout. Wait for it to finish, or use a worktree for a separate branch."
        );
        assert_eq!(
            describe_busy_checkout(&["A", "B"]),
            "'A' and 'B' are still working in this checkout. Wait for them to finish, or use a worktree for a separate branch."
        );
        assert_eq!(
            describe_busy_checkout(&["A", "B", "C", "D"]),
            "'A', 'B' and 2 more are still working in this checkout. Wait for them to finish, or use a worktree for a separate branch."
        );
    }

    /// Projects and working threads for the guard; every other read is unused.
    struct Working {
        projects: Vec<serde_json::Value>,
        threads: Vec<WorkingThread>,
    }

    impl Engine for Working {
        fn dispatch(
            &self,
            _: conn_contract::Command,
        ) -> conn_engine::BoxFuture<
            '_,
            Result<
                conn_contract::DispatchCommandResult,
                conn_engine::EngineError<conn_contract::DispatchCommandError>,
            >,
        > {
            Box::pin(async { Err(conn_engine::EngineError::Internal("not called".into())) })
        }
        fn subscribe_shell(
            &self,
            _: conn_contract::SubscribeShellInput,
        ) -> conn_engine::BoxFuture<
            '_,
            Result<
                conn_engine::Subscription<
                    conn_contract::ShellStreamItem,
                    conn_contract::GetShellSnapshotError,
                >,
                conn_engine::EngineError<conn_contract::GetShellSnapshotError>,
            >,
        > {
            Box::pin(async { Err(conn_engine::EngineError::Internal("not called".into())) })
        }
        fn subscribe_thread(
            &self,
            _: conn_contract::SubscribeThreadInput,
        ) -> conn_engine::BoxFuture<
            '_,
            Result<
                conn_engine::Subscription<
                    conn_contract::ThreadStreamItem,
                    conn_contract::GetThreadProjectionError,
                >,
                conn_engine::EngineError<conn_contract::GetThreadProjectionError>,
            >,
        > {
            Box::pin(async { Err(conn_engine::EngineError::Internal("not called".into())) })
        }
        fn projects_snapshot(
            &self,
        ) -> conn_engine::BoxFuture<
            '_,
            Result<
                Vec<serde_json::Value>,
                conn_engine::EngineError<conn_contract::GetShellSnapshotError>,
            >,
        > {
            let projects = self.projects.clone();
            Box::pin(async move { Ok(projects) })
        }
        fn working_threads(
            &self,
        ) -> conn_engine::BoxFuture<'_, Result<Vec<WorkingThread>, String>> {
            let threads = self.threads.clone();
            Box::pin(async move { Ok(threads) })
        }
    }

    fn git(cwd: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    async fn call(
        table: &crate::table::MethodTable,
        tag: &str,
        input: serde_json::Value,
    ) -> Result<serde_json::Value, Failure> {
        let Some(crate::table::Handler::Unary(call)) = table.get(tag) else {
            panic!("{tag} is not a unary method")
        };
        call(crate::table::CallContext::default(), input).await
    }

    fn refusal(result: Result<serde_json::Value, Failure>) -> String {
        match result {
            Err(Failure::Fail(error)) => {
                assert_eq!(error["_tag"], "GitCommandError", "{error}");
                assert_eq!(error["command"], "git checkout", "{error}");
                error["detail"].as_str().unwrap().to_owned()
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    /// A repository with a monorepo package and its own child repository nested in it.
    fn repository() -> (std::path::PathBuf, String) {
        let root =
            std::env::temp_dir().join(format!("conn-checkout-guard-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("packages/app")).unwrap();
        std::fs::create_dir_all(root.join("child")).unwrap();
        let root = std::fs::canonicalize(&root).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("src/a.txt"), "a\n").unwrap();
        std::fs::write(root.join("packages/app/b.txt"), "b\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "init"]);
        git(&root, &["branch", "other"]);
        git(&root.join("child"), &["init", "-q", "-b", "main"]);
        let text = root.to_string_lossy().into_owned();
        (root, text)
    }

    fn projects(root: &str) -> Vec<serde_json::Value> {
        vec![
            serde_json::json!({"id": "repo", "workspaceRoot": root}),
            serde_json::json!({"id": "nested", "workspaceRoot": format!("{root}/packages/app")}),
            serde_json::json!({"id": "child", "workspaceRoot": format!("{root}/child")}),
            serde_json::json!({"id": "other", "workspaceRoot": "/elsewhere"}),
        ]
    }

    fn table(engine: Working) -> crate::table::MethodTable {
        let deps = super::super::Deps {
            engine: Some(Arc::new(engine)),
            ..Default::default()
        };
        let mut table = crate::table::MethodTable::new();
        super::super::vcs::register(&mut table, &deps);
        super::super::git::register(&mut table, &deps);
        table
    }

    #[tokio::test(flavor = "current_thread")]
    async fn ref_switches_wait_for_threads_working_in_the_checkout() {
        let (dir, root) = repository();
        let table = table(Working {
            projects: projects(&root),
            threads: vec![
                // Archived or not, the store hands over every thread with an active run.
                thread("nested running", "nested", None),
                thread("archived running", "repo", None),
                thread("other running", "other", None),
                thread("child repository running", "child", None),
                thread("worktree running", "repo", Some("/worktrees/a")),
            ],
        });
        let sub = format!("{root}/src");

        let detail = refusal(
            call(
                &table,
                "vcs.switchRef",
                serde_json::json!({"cwd": sub, "refName": "other"}),
            )
            .await,
        );
        assert_eq!(
            detail,
            "'nested running' and 'archived running' are still working in this checkout. Wait for them to finish, or use a worktree for a separate branch."
        );
        refusal(
            call(
                &table,
                "vcs.createRef",
                serde_json::json!({"cwd": root, "refName": "new", "switchRef": true}),
            )
            .await,
        );
        refusal(
            call(
                &table,
                "git.preparePullRequestThread",
                serde_json::json!({"cwd": root, "reference": "1", "mode": "local"}),
            )
            .await,
        );
        // Nothing moved: HEAD still names main.
        let head = conn_vcs::repo::current_branch(&dir).await.unwrap();
        assert_eq!(head.as_deref(), Some("main"));

        // A ref created without a switch moves no thread.
        call(
            &table,
            "vcs.createRef",
            serde_json::json!({"cwd": root, "refName": "kept"}),
        )
        .await
        .unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_checkout_without_working_threads_switches() {
        let (dir, root) = repository();
        let table = table(Working {
            projects: projects(&root),
            threads: vec![
                thread("other running", "other", None),
                thread("child repository running", "child", None),
                thread("worktree running", "repo", Some("/worktrees/a")),
            ],
        });
        call(
            &table,
            "vcs.switchRef",
            serde_json::json!({"cwd": root, "refName": "other"}),
        )
        .await
        .unwrap();
        let head = conn_vcs::repo::current_branch(&dir).await.unwrap();
        assert_eq!(head.as_deref(), Some("other"));
        // The worktree thread's own checkout is busy, though.
        let detail = refusal(
            assert_checkout_idle(
                Some(
                    &(Arc::new(Working {
                        projects: vec![],
                        threads: vec![thread("worktree running", "repo", Some("/worktrees/a"))],
                    }) as Arc<dyn Engine>),
                ),
                "test",
                "/worktrees/a",
            )
            .await
            .map(|()| serde_json::Value::Null),
        );
        assert!(
            detail.starts_with("'worktree running' is still working"),
            "{detail}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
