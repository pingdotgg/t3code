## 2026-12-14 — New worktree threads no longer fail setup while their branch is renamed

- A new worktree thread no longer fails with "Workspace preparation failed during run setup script: Setup script exited with 1." when its setup script ran Git while the thread's generated branch name was being applied. The setup script now starts once the branch has its final name.
- Branch naming still runs alongside fetch and checkout. When naming takes longer than checkout, the setup script now waits for it.
