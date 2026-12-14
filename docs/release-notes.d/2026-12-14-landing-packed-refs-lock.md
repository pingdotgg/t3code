## 2026-12-14 — Landings wait out another checkout's packed-refs lock

- `node .github/scripts/landing-turn.cjs land` no longer fails with "Unable to create '.git/packed-refs.lock': File exists" when a git command in another worktree holds that lock while the landing deletes one of its temporary refs. Git now waits up to 30 seconds for the lock instead of one.
- If the lock is still held after that, the landing goes on and prints the temporary ref it could not delete, with the `git -C <worktree> update-ref -d` command that removes it. A worktree that still has that ref cannot be handed off until the ref is removed.
- Under the same lock, git exits successfully but leaves `REBASE_HEAD`, `CHERRY_PICK_HEAD` or `AUTO_MERGE` behind, which also kept the worktree from being handed off. The landing now deletes them, waiting for the lock in the same way, after its rebase onto main, after undoing that rebase, and after moving the worktree to a commit landed on another machine.
