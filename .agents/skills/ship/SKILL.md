---
name: ship
description: Finish a T3.CodeShip branch end to end without a PR. Commit the work, land it on main under the landing turn (`vp run check:changed` runs before the wait), confirm it landed, verify the requested delivery, then release its disposable worktree and retire its topic branch. Use for "commit, push, merge to main", "ship it", "land this", "merge and delete the branch", "finish this branch" or "/ship", and when a task in this repository is done (AGENTS.md, "Ship finished work"). Not for when the developer asked for a PR or review first, or asked only to commit.
---

# Ship

Invoking `/ship` is the developer's go-ahead to commit and push to the default branch, and so is finishing a task in this repository ([AGENTS.md, "Ship finished work"](../../../AGENTS.md#ship-finished-work)). Do not ask again.
`$ARGUMENTS` may carry a commit title or a branch to land on. Default to the remote's default branch.

On a resumed handoff with a confirmed landing SHA, start at step 6. Use the recorded results to identify the next outstanding check. For a completed handoff from the primary checkout with no owned topic checkout or ref left to retire, call `t3_thread_organize` with `{"action":"settle"}` before the final report only when the user explicitly asked to settle/close the thread or the thread was started by an agent/automation (`createdBy !== "user"`).

## 1. Orient

- `git status --short --untracked-files=all`, `git branch --show-current`, `git worktree list`, `git remote -v`.
- Default branch: `git symbolic-ref --short refs/remotes/origin/HEAD`, falling back to `main`.
- The first `git worktree list` entry is the main checkout. Note whether you are in a separate worktree.
- Fetch origin. If the tree is clean and `git merge-base --is-ancestor HEAD origin/<default>` succeeds, go directly to step 6 with the delivered SHA. This also covers a clean default branch at its remote tip.
- Otherwise, stage and land the outstanding work in steps 2–5. Identify any disposable topic branch owned by this shipment separately from the primary checkout and default branch.

## 2. Stage deliberately

- Read the diff. Stage paths by name, never `git add -A`.
- Leave out plans, scratch files, screenshots, logs, `.env`, `.t3/`, and secrets. Move untracked files you cannot place out of the worktree, to your scratchpad, and name them in your report. The push gate accepts only the tree `check:changed` checked, and that tree includes untracked files.
- Add a release note fragment, `docs/release-notes.d/<YYYY-MM-DD>-<slug>.md` (`## YYYY-MM-DD — Title`, then user-facing bullets), even for docs or maintenance. Leave `docs/release-notes.md` unchanged. See [Release notes](../../../docs/operations/release.md#release-notes-for-every-shipment).

## 3. Pre-check

- For code changes, run the harness's pre-commit step (such as `/simplify`) first when it has one. Skip it when only docs or tests changed.
- Before you land, run `vp test run <files>` on the test files you touched and those beside the source files you changed, and `vp run typecheck` in each package you touched (`node --test <file>` for `.github/scripts/*.test.cjs`). When you added, removed or stopped using an export or a file, also run `vp run knip:check`: an unused export fails `land` otherwise. `land` is not the first test run: its `check:changed` takes a check slot every other lander waits for. Don't run `vp run check:changed` yourself first: `land` runs it and does not reuse yours.
- Fix what they find before you commit. The check that counts runs in step 5.

## 4. Commit

- Conventional title in plain language (`fix(web): new threads no longer spike CPU`). In the body, give the problem in a sentence or two, then the fix.
- End with the attribution trailer the harness gives. Pass the message through a heredoc.

## 5. Land

Main grants its landing turn in arrival order, so a pass of `vp run check:changed` covers the tree that is pushed against the commit main is at when it lands. Run the landing with `t3_command_run` (`timeoutMinutes: 720`; it may wait for the turn behind other landers):

`node .github/scripts/landing-turn.cjs land`

A branch behind main is rebased onto it first, and the landing then starts again from the rebased tree, so it waits with the rebased copy of the script, which holds main's changes to it. It runs `vp run check:changed` against main before the wait, in a private checkout of the commit so nothing in your worktree can reach it, like any other run, then takes the turn (a lease on `refs/heads/landing-lease/main` on origin, which it renews while it holds it), pushes `HEAD` to `main` as a fast-forward and gives the turn back in the same atomic push. When main moved during the wait, it rebases and runs the checks again under the turn first, where they get the next free check slot ahead of other runs. A pass records the tree it checked, uncommitted and untracked files included, so `land` refuses to start in a worktree with anything uncommitted or untracked. Main refuses a push from anyone who does not hold the turn, or for a tree no `check:changed` pass covers (`.vite-hooks/pre-push`), so never push to main any other way, never pass `--no-verify`, and never use `--force` or `--force-with-lease`.

- A check that fails ends the landing with exit status 1, before it waits or with the turn released: fix the cause, commit, and land again.
- `release-notes-failed`: the commit fails the release notes check, as when it lacks its fragment or edits `docs/release-notes.md`, so `land` stopped before it queued; `reason` names the problem. Fix it as step 2 says, commit and land again.
- `format-failed`: a file the branch changes is not formatted, which a conflict resolved by hand often leaves, so `land` stopped before it queued: run `vp fmt` on the named files, commit and land again.
- `check-backoff`: `check:changed` already failed steps twice on this code, so `land` refuses to check it a third time and names each failed run and its steps. Reproduce the named steps with targeted runs, fix them and commit; changed code resets the count, a reworded commit or a rebase onto the same main does not.
- `sync-lease`: the upstream sync is resolving files your change touches, or holds main against every push, until `expiresAt`, so `land` pushed nothing. Do not work around it: end your turn and land again after that time (a thread-bound `schedule_task` brings you back). The sync may release it sooner.
- A rebase that conflicts stops the landing, before it waits, while it waits (main is probed every 30 s) or with the turn released, and prints `{"status":"conflict","files":[...]}` naming the conflicting files, a remote landing's too: resolve them, then land again.
- `head-moved`: the checkout moved to another commit while the landing ran, so it pushed nothing: land again from the commit you mean to land. A landing owns its checkout until it ends, so nothing else switches, commits or edits there meanwhile.
- `lost-turn`: the landing could not renew its lease in time, as when the machine slept, and another lander took it, so it pushed nothing: land again.
- If a fallback lease release cannot be confirmed after retries, the command exits nonzero while still printing any landed commit (`releaseConfirmed: false`). Confirm that commit on `origin/main`; once confirmed, no retry is needed and the lease lapses within ten minutes.
- A fetch or push of main that stops answering ends the landing after ten minutes, with the turn released. A push whose answer was lost counts as landed when main holds its commit. `git push failed, and whether it landed is unknown`: fetch main; if `git merge-base --is-ancestor HEAD origin/main` succeeds, it landed, otherwise land again.
- Branch protection that refuses the push: stop and offer a PR instead.
- Optional SSH remote offload: pass `--remote <host[,...]>`, set `T3_LANDING_REMOTE_HOST`, or configure `git config --local t3.landingRemoteHost <host>` (override with `--local`); self-host targets land locally, but a landing host that fails its probe refuses the landing (`remote-refused` with a `remoteFallback` reason and the fix on stderr) instead of landing here; fix the reason, or land here on purpose with `land --local`. The remote landing runs detached on the host, so a dropped SSH session does not end it: the lander reconnects and follows it. `remote-disconnected` means the lander could not reach the run again for about a quarter of an hour, or the run died without an exit code. Its outcome is then unknown. The remote run rebases before it pushes, so compare patches, not commits: fetch main and land again only if `git cherry origin/main HEAD` still lists a commit with `+`.
- `remote-failed`: the remote landing ended without a result line. Read its output for the cause and fix that first; landing the same commit again unchanged repeats it.
- Confirm with `git fetch origin && git merge-base --is-ancestor HEAD origin/<default>`.

## 6. Verify the requested delivery

Use the SHA printed by the landing turn, or the previously confirmed SHA when resuming. Reconcile the developer's original request with the results for that commit. A request to verify a release or installed package stays open until the published artifact and its requested behavior have been checked. Retain the checkout and verifier until the check finishes. Record the SHA, hosted run and artifact identifiers. Preserve any unique local inputs in a durable location before a long idle wait so the verifier can resume even if storage cleanup runs.

Main's push also runs `check:changed` on Windows on GitHub ([windows-check-fork.yml](../../../.github/workflows/windows-check-fork.yml)), the only check a change landed from macOS or Linux gets there. Wait for it with `t3_command_run` (`timeoutMinutes: 420`; a large push can take a few hours):

`node .github/scripts/windows-check.cjs <landed commit>`

Exit status 3 means the commit is on main but that check did not pass or could not be read: read `status`, `reason`, `failures` and the run at `url`. Fix a failure in code or tests your change touched, commit, and land again. Name any other failure, or a run that never started or finished, as a follow-up in your report with its `url`.

- If a hosted run is active, start an awaited check, such as `gh run watch <run-id> --repo <owner/repo> --exit-status` in `t3_command_run`. Its completion wakes this thread. Resume the requested verification on that wake, including after a timeout.
- If an external dependency prevents verification and there is no running check to await, call `t3_thread_organize` with `{"action":"unsettle"}` on the current thread, even when it already appears active. Without this override it can settle during an idle wait. Use an existing retry for this delivery or register a one-time `schedule_task` with `bindToCurrentThread: true` at the next useful retry time. Copy the landed commit SHA or release tag from the handoff into the retry prompt. Identify what to verify in that installed artifact and where the verifier or evidence lives. Read the saved task before yielding. Check its prompt for that same SHA or tag, its owning thread ID, its enabled state and its next run time. Correct the saved task if any of these is missing. Recheck on wake and renew the active state and retry while the dependency is pending. A turn start clears the earlier active override.
- With every requested result verified, go to step 7 if there is an owned disposable checkout or topic branch to retire. Go straight to step 8 from a clean primary default checkout only when this shipment has no owned topic checkout or ref left to retire.

## 7. Release the topic checkout

Preserve the full delivery ref and verify that it contains the delivered tip. Keep primary, reusable and shared checkouts. Stop only the processes this task started and remove its disposable scratch data once all verification has finished.

- For a CodeShip-managed checkout, read the owning thread's registered path and finishing run ID. The release worker checks the worktree’s `HEAD`, `ORIG_HEAD`, every entry in `FETCH_HEAD`, and both commit IDs from each entry in the HEAD reflog. Verify that the delivery ref covers those tips. For uncovered history, verify an existing durable ref or create and verify an archive ref that covers it. Pass each additional full ref with `--also-durable-ref`.
- From a stable directory on the server host, use the matching released CLI to queue `t3 thread release-worktree <thread-id> --run <run-id> --worktree <registered-path> --durable-ref refs/remotes/origin/<default>` with any additional verified refs. For a custom home, pass the owning server's `--base-dir <base-dir>`. The command prints a request name, not a path: the server stores requests in its database. Before reporting the release as **queued**, confirm that `t3 thread release-queue --json` (with the same `--base-dir`) lists that `file` for the registered path. If release is unavailable or unconfirmed, retain the checkout and identify its owner and blocker. After handoff, confirm directory absence and Git deregistration from outside the owning thread.
- For another disposable checkout, establish exclusive ownership, preserve local data, and run the worktree handoff preflight. From the primary checkout, remove the verified worktree and confirm both directory absence and deregistration. Preserve any checkout with other owners, pending writes or an unresolved preflight.
- Queue the release while the checkout is still on the branch the thread registered (`t3_worktree_status`). A detached checkout fails the queue with an opaque `GitCommandError … exit 128` from `git symbolic-ref HEAD`. Retire the topic branch only after the release is confirmed.
- In a checkout you are about to release, run read-only git (`status --ignored`, `ls-files -o`) as `git --no-optional-locks`: a stopped `git status` leaves `index.lock` in the admin folder, and the preflight then holds with `worktree metadata needs its owner: index.lock`.
- After confirmed release, retire only the delivered local and remote topic refs this task owned. Preserve the default branch and the durable ref. Use a fast-forward-only update if the primary checkout is clean, on the expected branch and needs the delivered commit.

## 8. Report and settle

Report the landed SHA and title, the requested checks and their observed results, the Windows check's result, and the disposition of any checkout or topic branch. Settle this thread with `t3_thread_organize` using action `settle` and no `threadId`, if available, only when every owned disposable worktree release is confirmed (or none remained) and either the user explicitly asked to settle/close the thread or the thread was started by an agent/automation (`createdBy !== "user"`); never auto-settle a human-started (`createdBy === "user"`) thread unasked or when a worktree release failed and was retained. Honor an explicit request to close the thread.

## Stack: a Story's Tasks in one landing

Grouped work, a Story with several Tasks, lands as one linear stack from one integrator chat, never through a shared feature branch. A feature branch adds lease and hook surface, loses the release worktree's ancestry when squashed, and saves no checks. `land` pushes the whole stack in one fast-forward (`landing-turn.land.test.cjs`, "a stack of three commits").

- **One commit per Task.** Each Task's commit carries its own release note fragment and `AB#<id>` in its subject, so each Task's change and SHA stand alone.
- **Children only commit.** A delegated child commits its Task on its own branch and never lands it. The integrator cherry-picks the children's commits in Predecessor order, so each builds on the Tasks it needs.
- **Test between Tasks, check once.** After each cherry-pick, run the targeted tests for that Task (`vp test run <files>`). Run `vp run check:changed` and `land` (step 5) once, for the whole stack.
- **Drop a Task that fails twice.** When a Task's commit fails its tests or checks a second time, drop it from the stack (`git rebase --onto <commit>^ <commit>`), and drop the Tasks that name it as their Predecessor with it. Set each dropped Task back to New with the failure: `node ~/.agents/tools/long-term-fix.mjs set <id> New --comment "<failure>"`. Land the rest.
- **Close each Task with its landed SHA.** Once the stack is on main, close each landed Task with the SHA of its own commit there: `node ~/.agents/tools/long-term-fix.mjs set <id> Closed --comment "<sha on main> <checks>"`.
