## 2026-12-14 — Worktrees start on a slow network

- A new worktree based on `origin/HEAD` no longer fails when the remote takes too long to say which branch is its default. Worktree setup now uses the default branch your last fetch recorded, as it already did when fetching that branch takes too long. Each time it does, the server log gets a warning naming the remote and the local ref it used. Without such a local record, setup still fails with the timeout message.
