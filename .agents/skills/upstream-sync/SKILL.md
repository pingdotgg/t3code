---
name: upstream-sync
description: Bring upstream pingdotgg/t3code changes into RuCode on purpose. Drafts a ledger of every upstream pull request since the last sync, triages take or skip with the person, merges on a sync branch, reverts the skips, re-applies the RuCode identity and runs the checks. Use when asked to sync with, pull from or catch up on upstream.
---

# Upstream sync

Upstream is `pingdotgg/t3code`. It squash-merges every pull request (PR) onto a linear `main`,
so one upstream commit is one PR. A sync merges upstream's `main` into RuCode on a
`sync/<YYYY-MM-DD>` branch and then reverts the PRs the person chose to skip. The ledger at
`.agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md` records every decision. The model behind
this is in [Upstream sync](../../../docs/operations/upstream-sync.md).

Run every command from the repository root. Where Node or `vp` is not on `PATH`, run it through
your version manager, for example `mise exec -- vp i`.

## 1. Preflight

```sh
git status --porcelain   # must print nothing
git fetch origin
git fetch https://github.com/pingdotgg/t3code.git main:refs/remotes/upstream/main
git switch -c sync/<YYYY-MM-DD> origin/main
```

Upstream is fetched by URL: read-only, and it works with or without an `upstream` remote.

## 2. Draft the ledger

```sh
node .agents/skills/upstream-sync/scripts/ledger.ts draft --into HEAD --upstream refs/remotes/upstream/main
```

It prints the ledger path and its counts. If it prints `already up to date`, stop: there is
nothing to sync. Each row is one upstream PR, oldest first, with a tag (`security`, `bugfix`,
`feature` or `maintenance`), a RuCode flag (`conflict` when it touches a file the trial merge
conflicts on, `overlap` when it touches a file RuCode changed that still merges cleanly) and the
decision `take`. `--help` describes both commands.

## 3. Triage with the person

Summarise the counts per tag and per RuCode flag. Then list every `security`, `feature` and
`conflict` row by PR number and title. The default is take. For each PR the person skips, set the
row's Decision to `skip` and write their reason in its Reason cell. `revert` refuses a `skip`
without a reason.

When no person is reachable, take everything and say so in the report.

## 4. Merge

```sh
git merge --no-ff --no-commit refs/remotes/upstream/main
```

Resolve conflicts with the [conflict policy](#conflict-policy), then commit:

```sh
git commit -m "merge: upstream pingdotgg/t3code <short sha> (sync <YYYY-MM-DD>)"
```

## 5. Revert the skips

```sh
node .agents/skills/upstream-sync/scripts/ledger.ts revert --ledger .agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md
```

It reverts every `skip` row newest first, one commit each, with the reason and an
`Upstream-Sync-Skip: <sha>` trailer in the message.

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
vp run check:changed origin/main
```

Commit any lockfile change `vp i` makes. Fix real failures on the sync branch in their own
commits. CI runs the full suites on the PR, so never run `vp check`, `vp run -r test` or
`vp run -r typecheck`.

## 8. Commit the ledger and report

```sh
git add .agents/skills/upstream-sync/ledger/<YYYY-MM-DD>.md
git commit -m "docs: upstream sync ledger <YYYY-MM-DD>"
```

Report the PR counts per tag and flag, every skip with its reason, each conflict you resolved
and how, and the check results. Push `sync/<YYYY-MM-DD>` to origin and open its PR into `main`
only when the person says so.

## Conflict policy

During the merge, `git checkout --theirs -- <path>` takes upstream's side of a file.

- Identity rename only (RuCode's name against new upstream text): take upstream's side. Step 6
  re-applies the rename.
- `pnpm-lock.yaml`: take upstream's side. `vp i` in step 7 regenerates it.
- Locale catalogs: keep both sides, then `vp run i18n:generate` regenerates `en.json`.
- Behaviour: keep RuCode's behaviour and upstream's fix together. If that is not possible, stop
  and ask. Never drop either side silently.

## Never

- Push to, or open anything on, `pingdotgg/t3code`.
- Rebase or force-push `main`.
- Cherry-pick upstream PRs one by one.
- Edit a ledger row's sha.
