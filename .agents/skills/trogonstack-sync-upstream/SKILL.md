---
name: trogonstack-sync-upstream
description: Merge the latest pingdotgg/t3code upstream main into this TrogonStack fork while preserving the fork's tracked divergences and merge-based sync history. Use when asked to sync, upgrade, update, or catch up the fork with upstream, or to pull in the latest upstream changes.
---

# Sync with upstream

This fork tracks [pingdotgg/t3code](https://github.com/pingdotgg/t3code) as the `upstream` remote and carries a small set of intentional divergences. Syncing is always a **merge**, never a rebase: rebasing would rewrite fork history and break published PR references.

**The goal is to stay in sync with upstream.** Every fork-only behavior is a standing cost: it conflicts on every sync and drifts further over time. A ledger entry in `docs/fork/` is the strong reason to keep a divergence. Fork-only code without one is not automatically wrong, so never roll it back wholesale or by reflex. Compare it against upstream's version, then decide and say why: take upstream's, keep the fork's, or merge the two. Default to upstream when the behavior is equivalent or the fork's gain is marginal. Keep the fork's when it is clearly better, and then add a ledger entry for it or propose the change upstream. List each such comparison in the PR body.

## 1. Prepare

Every sync runs in its own linked worktree, never in the main checkout. The main checkout is often serving the developer's live T3 Code session and carries their uncommitted work; a sync installs dependencies, rewrites the lockfile, and runs the full suite, none of which should touch that.

1. Fetch both remotes: `git fetch origin && git fetch upstream`. Do not switch branches, stash, or clean anything in the main checkout.
2. If `git log --oneline origin/main..upstream/main` is empty, the fork is already current; stop and report that.
3. Load the divergence context before touching any conflict:
   - Read `docs/fork/README.md` and every active ledger entry in `docs/fork/`. These are the features the merge must not regress.
   - List fork-only commits: `git log --oneline upstream/main..origin/main`.

## 2. Create the sync branch

Create the branch in a sibling worktree based on `origin/main`, install dependencies there, then merge:

```
git worktree add -b yordis/chore-sync-upstream-{YYYYMMDD}-{NUM} ../t3code-wt-sync-upstream-{YYYYMMDD}-{NUM} origin/main
cd ../t3code-wt-sync-upstream-{YYYYMMDD}-{NUM}
T3CODE_PROJECT_ROOT="$(git worktree list --porcelain | head -1 | cut -d' ' -f2)" node scripts/setup-worktree.ts
git merge upstream/main
```

Use today's date for `{YYYYMMDD}` and a sequence number for `{NUM}`, starting at `1` and incrementing for each additional sync the same day (e.g. `yordis/chore-sync-upstream-20260729-1`). Check `git branch --list --all 'yordis/chore-sync-upstream-*'` and `git worktree list` to pick the next free number.

Run every later command, including verification, from inside this worktree. Setup installs from the pre-merge lockfile; after resolving `pnpm-lock.yaml`, run `vp i` in the worktree again.

## 3. Resolve conflicts

Default to upstream's shape and re-apply the fork's intent on top of it. Concretely:

- If the conflicting area belongs to a ledger divergence, keep the fork behavior and adapt it to upstream's new structure. Do not silently drop a divergence.
- If the fork's version of something is a superset of what upstream added, keep the fork's version and skip the redundant upstream piece (this happened in PR #9 with bootstrap-dispatch logic already covered by the fork's `ThreadBootstrapService`).
- If upstream merged an equivalent of a fork divergence, take upstream's version and delete the corresponding ledger entry outright (numbers are never reused; git history is the record).
- Everything else: take upstream. Fork-only code with no ledger entry gets a short comparison first (what each side does and what the fork gains, if anything). If upstream does the same job, or the fork's gain is marginal, converge on upstream. If the fork's version is clearly better, keep it and either add a ledger entry or propose it upstream. Do not revert it without that comparison, and surface the call in the PR body.
- For conflicts under `.repos/` (vendored subtrees), do not hand-merge; take either side to complete the merge, then regenerate with `vpr sync:repos` (or `vpr sync:repos --repo <id>`) so `.repos/` matches the installed dependency versions.

Record every nontrivial resolution decision as you go; each one becomes a PR body bullet.

### Keep the ledger honest

The ledger drifts when divergences ship without an entry and when upstream catches up without anyone deleting one. Every sync reconciles it, in the same PR, so the decision is written down while the context is fresh:

- Fork-only behavior you keep that has no entry: add one (product focused, per `docs/fork/README.md`), including why the fork's version is worth the sync cost.
- An entry whose divergence upstream now covers, or that the sync reverted: delete it.
- An entry whose reason no longer holds, or that no longer matches the code: rewrite or delete it.
- Fork-only code you reverted to upstream's version: nothing to add to the ledger, but the PR body states what the fork did, what upstream does, and why converging was right.

If you cannot tell why a divergence exists, say so in the PR body and ask rather than guessing in either direction.

### Generated files

- `apps/web/src/routeTree.gen.ts` is written by the TanStack router plugin whenever Vite runs, including the test suite in step 4. Accept git's merge result for it, and if the verification run rewrites it, commit the rewritten file. Never resolve it by hand and never restore the fork's copy to quiet a diff: the merge base then carries the stale content and every later sync keeps it, which is how the generator header went missing for a week.

### Migration rules (apps/server/src/persistence)

- Upstream migrations sync as-is, keeping their own ids. `Migrations.ts` and every file under `apps/server/src/persistence/Migrations/` must stay byte-identical to upstream. If either conflicts during a sync, take upstream's side wholesale rather than hand-merging.
- Fork-only schema lives in `ForkMigrations.ts` on its own `fork_sql_migrations` ledger table, never in `Migrations.ts`, so fork and upstream migration ids can never collide. When upstream changes the migrator API, adapt `ForkMigrations.ts` to it rather than touching upstream's files.

## 4. Verify

Run only the static pass locally:

```
vp run check
```

`vp run check` covers format, lint, type errors, and Effect diagnostics. Per-package `typecheck` tasks no longer exist; if a fork-only package still declares one after a sync, drop it.

Do not run tests locally (`vp run -r test`, per-package `vp run test`, or single files). The full suite exhausts this machine's process limit and fails on host-specific environment issues that hide real fallout. CI owns the tests: push the branch, open the PR, and treat CI failures as the source of truth. Fix them on the sync branch in separate conventional commits.

If upstream bumped a dependency that has a vendored subtree, confirm `.repos/` was synced in the same change.

### Pin GitHub Actions

The TrogonStack org requires every action to be pinned to a full commit SHA. Upstream does not, so any tag ref it adds (`actions/cache@v6`) makes the whole workflow fail at startup with zero jobs, and CI silently never runs. After the merge, list offenders:

```
git grep -nE "uses: [^.][^@ ]*@" -- .github | grep -vE "@[0-9a-f]{40}"
```

Pin each one to the SHA its tag points at, keeping the tag as a trailing comment (`uses: actions/cache@<sha> # v6.1.0`). Reuse a SHA already pinned elsewhere in the repo for the same action and major version. Resolve new ones with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` and dereference annotated tags through `git/tags/<sha>`. Commit the pins separately as `ci: pin GitHub Actions to commit SHAs`. Third-party actions must also match the org allowlist (`gh api repos/TrogonStack/t3code/actions/permissions/selected-actions`).

## 5. Open and merge the PR

1. Commit with DCO sign-off (`git commit -s`). Conflict resolutions belong in the merge commit; follow-up fixes go in separate conventional commits on the branch.
2. Push the branch and open a PR against `main`:
   - Title: `chore: sync with upstream pingdotgg/t3code main`
   - Body: bullets only, each explaining the why of a nontrivial resolution decision (what was kept, dropped, or renumbered, and why). No file lists, no test plan section.
3. Wait for CI on the PR and merge only when it is green. CI is the test run for a sync; when a test job fails, read its log, fix the cause on the branch, push, and wait again. A CI run that ends in `startup_failure` with no jobs is a workflow file problem (usually an unpinned action), not a pass. DCO fails on every sync because upstream commits carry no sign-off; that check alone does not block.
4. Merge the PR with a **merge commit**, never squash. Squashing would drop the `upstream/main` merge parent, so the next sync would re-conflict on everything already resolved.
5. Share the PR link, then remove the worktree from the main checkout (`git worktree remove ../t3code-wt-sync-upstream-{YYYYMMDD}-{NUM}`) and delete the sync branch.
