## 2026-12-14 — Worktree release accepts finished nested native subagents

- `t3 thread release-worktree` and storage cleanup no longer refuse a checkout with "A thread sharing this checkout has no run to release." when it was shared with a finished native subagent started inside another native subagent, such as a Workflow critic in a brainstorm. Such a subagent releases under its parent's run once it and every native subagent above it have finished.
- A nested subagent that is still running, or whose parent has a run of its own the subagent did not record, still holds the checkout.
