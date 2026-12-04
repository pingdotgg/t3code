---
name: sync-upstream
description: Catch mTalk up to upstream T3 Code (pingdotgg/t3code). Use when the user says "sync upstream", "catch up to upstream", "merge upstream", or asks how far behind upstream the fork is. Always starts with a dry run and a plan the user approves before anything is merged.
---

# Sync mTalk with upstream

mTalk is a fork. A sync has two halves, and the first never changes the repo:

1. **Plan** (always): dry run, then tell the user what will happen. Stop for a yes.
2. **Merge** (only after the yes): merge on a branch, resolve, verify, review, hand back.

Read `mtalk/FORK-CHANGELOG.md` first. It lists every fork feature, the upstream files it touches,
the rule to follow on conflict, and the check that proves it survived. It is the source for
everything the plan says about what is preserved.

## 1. Plan

Run all of this without modifying the working tree.

```sh
git fetch upstream main
git status --short                                    # note uncommitted work
git rev-list --left-right --count main...upstream/main
node scripts/mtalk/sync-upstream.ts --dry-run --no-fetch
git merge-tree --write-tree --name-only main upstream/main   # real conflicts, in memory
```

Then check the changelog against reality:

- For each entry, intersect its "Upstream files touched" with the files upstream changed
  (`git diff --name-only $(git merge-base main upstream/main) upstream/main`).
- Diff the fork against the merge base and look for edited upstream files that no entry covers.
  Those are undocumented fork changes: read them, and add an entry before merging (or tell the
  user the edit looks accidental).
- For upstream commits that add a feature (`feat` titles), check whether one overlaps a fork
  feature or depends on something the fork strips.

Report the plan to the user in this shape, in plain language, leading with the counts:

- **Incoming:** how many commits, and the handful of upstream features and fixes worth knowing
  about. Do not list all of them.
- **Preserved:** each fork feature from the changelog and its status: _untouched_ (upstream did not
  change its files), _auto-merges_ (same file, no conflict), or _conflicts_.
- **Conflicts:** each conflicting file, which fork feature it belongs to, what upstream changed
  there, and how you will resolve it under the changelog's rule.
- **Overwritten or dropped:** any fork behaviour that will not survive, or that you recommend
  dropping because upstream now does it. Say "none" when there is none.
- **Not adopted:** upstream changes the fork will reject (relay, Clerk, telemetry, updater), and
  anything in `mtalk/upstream-skips.txt`.
- **Needs your call:** genuine product choices only, each with a recommendation.

Ask for approval with the question tool and stop. Do not merge on an earlier or general go-ahead.

## 2. Merge

Requires a clean tree on `main`. If the user has uncommitted work, ask whether to commit or stash
it; never discard it.

1. `vp run sync:upstream` (creates `sync/upstream-<date>`; never use `--in-place`). It resolves the
   stripped paths and writes `mtalk/SYNC-REPORT.md`. Exit code 2 means content conflicts remain.
2. Resolve what remains by the changelog's rule for the owning feature. Defaults:
   - `pnpm-lock.yaml`: take upstream's, then `vp i`.
   - Translation catalogs: take upstream's, then re-apply the rename (`T3 Code` → `mTalk`).
   - Identity surfaces (`app.config.ts`, `package.json`, `pnpm-workspace.yaml`, server config):
     upstream's logic and dependencies, mTalk's names, IDs, port, paths, and stripped packages.
   - Anything else: start from upstream's version and re-apply the fork edit.
   - Upstream deleted a file the fork edited: find where the code moved and re-apply there.
     If the fork edit no longer maps onto upstream's code, stop and ask rather than guess.
3. Revert each commit listed in `mtalk/upstream-skips.txt` (the script only reminds you).
4. Commit the merge as `chore(sync): merge upstream/main (<short sha>)`.

## 3. Verify

- `vp run check:mtalk` must pass.
- `vp run check:changed`. Compare failures with `main` before the merge; report only new ones.
- Run every test file next to a conflicted file, and each changelog entry's "Still works when"
  check that can run from the command line.
- Checks that need the app (sidebar order, fleet Connect, multi-window) are listed for the user as
  not yet verified unless you ran them with `test-t3-app` or `test-t3-mobile`.

## 4. Review

Give a fresh, read-only reviewer the merge diff limited to conflicted files and files the fork has
edited, together with `mtalk/FORK-CHANGELOG.md`. Ask it one question per changelog entry: is this
feature still intact, and did a fork invariant regress. Upstream-only code was reviewed upstream;
do not re-review it. Fix real findings, then re-run the checks.

## 5. Hand back

- Update `mtalk/FORK-CHANGELOG.md`: the "Last synced" line, any entry whose files moved, and remove
  entries upstream made obsolete.
- Move resolved items in `mtalk/HUMAN-DECISIONS.md`; leave open ones for the user.
- Report: what came in, how each conflict was resolved, what the reviewer found, what is unverified.
- Leave the work on the sync branch. Merging to `main`, pushing, and publishing builds
  (`vp run release:mac`, `vp run update:ios`) each need the user's say-so.

## Rules

- Never weaken an invariant to make a merge pass.
- Never write to `~/.t3`, and never kill processes by pattern; this session may be running inside
  the app being merged.
- Updating this Mac's app restarts the session's host. Do it last and only when asked.
