---
name: upstream-sync
description: Bring upstream pingdotgg/t3code changes into RuCode on purpose. Pins one upstream commit, checks the feature register covers every file RuCode changed, triages by register row with the person, merges the pinned commit on a sync branch, resolves conflicts by each row's decision, rehearses upstream's database migrations on a copy and runs the checks. Use when asked to sync with, pull from or catch up on upstream.
---

# Upstream sync

Upstream is `pingdotgg/t3code`. It squash-merges every pull request (PR) onto a linear `main`,
so one upstream commit is one PR. A sync merges one pinned upstream commit into RuCode on a
`sync/<YYYY-MM-DD>` branch. What to do with each part of RuCode that differs from upstream is
decided per row of the [feature register](../../../docs/operations/rucode-features.md), not per
PR. The ledger at `.agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md` still records every
upstream PR in the range, and a PR the person skips is reverted after the merge. The model behind
this is in [Upstream sync](../../../docs/operations/upstream-sync.md).

Run every command from the repository root. Where Node or `vp` is not on `PATH`, run it through
your version manager, for example `mise exec -- vp i`. Each command runs in a fresh shell, so
write the pinned sha into every command that needs it rather than relying on a variable.

## 1. Preflight

```sh
git status --porcelain   # must print nothing
git fetch origin
git fetch https://github.com/pingdotgg/t3code.git main:refs/remotes/upstream/main
git symbolic-ref --short refs/remotes/origin/HEAD   # the base branch, for example origin/main
```

Call that branch `<base>`. If the command prints nothing, run `git remote set-head origin --auto`
once; if it still prints nothing, ask the person which branch to base the sync on. Confirm the
base carries this skill with `git cat-file -e <base>:.agents/skills/upstream-sync/SKILL.md`. If
that fails the base predates the skill: ask the person for the branch that has it rather than
switching to a tree without these scripts. Then cut the branch:

```sh
git switch -c sync/<YYYY-MM-DD> <base>
```

Upstream is fetched by URL: read-only, and it works with or without an `upstream` remote.

Pin one upstream commit: the sha the person gave, or else the sha of `refs/remotes/upstream/main`
that the fetch just wrote (`git rev-parse refs/remotes/upstream/main`). Use that sha, never the
moving ref, in every later command, because upstream keeps moving while you work. Confirm it is on
upstream's `main`:

```sh
git merge-base --is-ancestor <pin> refs/remotes/upstream/main   # must exit 0
```

Then check that the register covers every file RuCode changed:

```sh
node .agents/skills/upstream-sync/scripts/register.ts check --upstream <pin>
```

Exit 3 lists the paths in no row and the paths whose rows disagree with none keeping ours. Add the
first to the row it belongs to, or to a new row; put the second under a `keep ours` row or make
its rows agree. Then run `check` again. Do not go on until it exits 0. Commit the register change before step 3.

Run the adoption gate against the base branch.

```sh
node .agents/skills/upstream-sync/scripts/adoptionGate.ts --upstream <pin> --base <base> --json
```

Exit 3 means at least one checklist item failed. Resolve the reported failures and rerun the gate.
Confirm the starting commit meets the [Ready to sync](../../../docs/operations/upstream-sync.md#ready-to-sync)
checks before continuing.

## 2. Draft the ledger

```sh
node .agents/skills/upstream-sync/scripts/ledger.ts draft --into HEAD --upstream <pin>
```

It prints the ledger path and its counts. If it prints `already up to date`, stop: there is
nothing to sync. Each row is one upstream PR, oldest first, with a tag (`security`, `bugfix`,
`feature` or `maintenance`), a RuCode flag (`conflict` when it touches a file the trial merge
conflicts on, `overlap` when it touches a file RuCode changed that still merges cleanly) and the
decision `take`. `--help` describes both commands.

## 3. Triage by register row

```sh
node .agents/skills/upstream-sync/scripts/register.ts triage --upstream <pin>
```

It trial-merges the pin without touching the working tree and prints, per register row, its
decision, how many fork-changed paths it covers, how many upstream commits touch them and which
of its paths conflict. Then it lists the rename-only conflicts and any conflicts in no row. A path
that several rows match is printed once, under its `keep ours` row, which wins over the adopt rows.

Walk the rows with the person. For each row, confirm its decision or change it to another of the
three the register defines, then set the row's Date to today and its Upstream commit to the pin.
Commit the register change. A conflict in no row stops the sync: add the row first, then triage
again.

After the merge, run the behavior checks for each exception in the register. Once its checks
pass, delete the exception row unless its Reason says it recurs (the `Lockfile` row stays, because
its check passes after every sync by design); for a row that stays, update only its Date to today.
For a deleted row, set the owning adoption row's Date to today and its Upstream commit to the pin.
Commit these register changes before the final checks. See the
[Adoption exceptions table](../../../docs/operations/rucode-features.md#adoption-exceptions).

The ledger is the record of what the range contained. The default for every PR is take. Skip a PR
only when it directly breaks a fork feature, and write the reason in its Reason cell; `revert`
refuses a `skip` without one. Summarise the ledger counts per tag and flag, and list every
`security` PR by number and title.

When no person is reachable, take everything, keep each row's recorded decision, and say so in the
report.

## 4. Merge

```sh
git merge --no-ff --no-commit <pin>
```

Resolve conflicts with the [conflict policy](#conflict-policy), then commit:

```sh
git commit -m "merge: upstream pingdotgg/t3code <short pin> (sync <YYYY-MM-DD>)"
```

## 5. Revert the skips

```sh
node .agents/skills/upstream-sync/scripts/ledger.ts revert --ledger .agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md
```

It reverts every `skip` row newest first, one commit each, with the reason and an
`Upstream-Sync-Skip: <sha>` trailer in the message.

- A skip that is already undone in the merge (an empty revert) gets an empty commit with the same
  trailer and the note "Already undone, nothing to revert", so it is not tried again.
- Exit 3: a revert conflicted. Resolve the files it names, `git add` them, run the
  `git commit -F` command it printed, then run `revert` again. Rows already reverted are skipped.
- Exit 2: it refused before changing anything (uncommitted changes, upstream not merged, or a
  skip without a reason). Fix what it names and run it again.

## 6. Re-apply the RuCode identity

```sh
node scripts/rucode-rebrand.ts
git commit -am "chore: re-apply RuCode identity after upstream sync"   # only when it changed files
node scripts/rucode-rebrand.ts --check                                # must exit 0
```

## 7. Checks

```sh
vp i
node .agents/skills/upstream-sync/scripts/register.ts check --upstream <pin>   # must exit 0
node .agents/skills/upstream-sync/scripts/adoptionGate.ts --upstream <pin> --base <base> --json   # must exit 0
vp run check:changed <base>
```

Commit any lockfile change `vp i` makes. Fix real failures on the sync branch in their own
commits. CI runs the full suites on the PR, so never run `vp check`, `vp run -r test` or
`vp run -r typecheck`.

## 8. Back up the live database and rehearse the migrations

Upstream's migrations are forward-only and RuCode adds none (see
[RuCode's no-migration rule](../../../docs/internals/legacy-orchestration-migration.md#rucodes-no-migration-rule)),
so a merged build upgrades a database in place and cannot take it back. Before any merged build
touches real data, quit the app and copy the live database into a directory outside the
repository and outside `~/.t3`. Plain `cp` writes nothing next to the live file, while any
`sqlite3` open of it, even `mode=ro`, creates `-shm` and `-wal` files there, and `immutable=1`
can read a half-written state:

```sh
mkdir -p <backup dir>
cp "$HOME/.t3/userdata/statev2.sqlite" "<backup dir>/statev2-<YYYY-MM-DD>.sqlite"
[ -e "$HOME/.t3/userdata/statev2.sqlite-wal" ] && cp "$HOME/.t3/userdata/statev2.sqlite-wal" "<backup dir>/statev2-<YYYY-MM-DD>.sqlite-wal"
sqlite3 "<backup dir>/statev2-<YYYY-MM-DD>.sqlite" "PRAGMA integrity_check"   # must print ok
```

Then rehearse the migrations on a copy inside the sync worktree:

1. With no dev server running, run `vp run migrate-dev-db`. It rebuilds the worktree's own
   `.t3/userdata/statev2.sqlite` from a read-only snapshot of the live one and runs the merged
   build's migrations on it. It needs a linked worktree; in the main checkout pass
   `--base-dir <dir>` for an isolated directory instead.
2. Start `vp run dev` against that worktree `.t3` (with `--home-dir <dir>` when you passed
   `--base-dir`). Confirm it starts and a migrated thread opens, using the `test-t3-app` skill.
   Stop the server by the PID you tracked.
3. Note the migration ids `migrate-dev-db` printed under `Migrations applied` and whether the
   server started and the thread opened.

Never start the merged server against `~/.t3/userdata`. If the rehearsal fails, stop and report
it; never add a fork migration to get past it.

## 9. Commit the ledger and report

```sh
git add .agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md
git commit -m "docs: upstream sync ledger <YYYY-MM-DD>"
```

Report:

- the pinned commit and the PR counts per tag and flag;
- per register row: its decision, whether it was changed, and how its conflicts were resolved,
  naming the rebuild work that each `adopt theirs, rebuild ours` row leaves behind;
- every skipped PR with its reason;
- the check results;
- the rehearsal: the backup path, the migration ids applied and whether the server started and a
  migrated thread opened.

Push `sync/<YYYY-MM-DD>` to origin and open its PR into the base branch only when the person says so.

## Conflict policy

Find the conflicted path's row in the `triage` output. A path that is in no row stops the sync
until the register has a row for it. During the merge, `git checkout --theirs -- <path>` takes
upstream's side of a file.

- `adopt theirs`: take upstream's side. `git checkout --theirs -- <path>` for each conflicted
  path of the row, and `git rm` the fork-only files the row lists, including a conflicted path
  that upstream deleted.
- `adopt theirs, rebuild ours`: do the same now. The rebuild of RuCode's feature on top of
  upstream's is follow-up work; name it in the report.
- `keep ours`: keep RuCode's behaviour together with upstream's fix. If upstream's version is
  better, take theirs and change the row's decision to match.
- A modify/delete conflict on a fork-owned doc, for example the no-migration rule doc
  `docs/internals/legacy-orchestration-migration.md` or the release doc
  `docs/operations/release.md`: keep ours and `git add` it.
- Identity rename only (RuCode's name against new upstream text): take upstream's side. Step 6
  re-applies the rename.
- `pnpm-lock.yaml`: take upstream's side. `vp i` in step 7 regenerates it.
- Locale catalogs (the Translations row): keep both sides' keys, then `vp run i18n:generate` regenerates `en.json`.
- Behaviour no row decides: stop and ask. Never drop either side silently.

## Never

- Push to, or open anything on, `pingdotgg/t3code`.
- Rebase or force-push `main`.
- Cherry-pick upstream PRs one by one.
- Merge a moving ref such as `upstream/main` instead of the pinned sha.
- Edit a ledger row's sha.
- Start the merged server against `~/.t3/userdata`.
- Add a database migration to the fork.
