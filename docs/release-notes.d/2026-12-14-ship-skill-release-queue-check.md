## 2026-12-14 — The ship skill confirms a queued worktree release with `release-queue`

- The ship skill's release step now has agents confirm a queued worktree release with `t3 thread release-queue --json`. It used to send them to look for a request file, but the server keeps release requests in its database.
