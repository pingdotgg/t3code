# Upstream sync

## Model

`upstream/main` stays pristine. The branch `l3/stack` holds an upstream commit (the stack base), then one codemod commit (`chore(sync): apply the L3 rebrand codemod ...`), then the hand-written L3 patch stack. A sync takes a newer upstream commit, runs the codemod from `scripts/rebrand/`, cherry-picks the stack onto it, regenerates derived files, runs the gates and opens a PR into `main`. The PR's last commit has `main` as its first parent, so it merges without conflicts and records upstream ancestry.

## Run it

```sh
scripts/sync/sync-upstream.sh gate              # does l3/stack still reproduce main?
scripts/sync/sync-upstream.sh fold              # commit main's missing changes onto the stack
scripts/sync/sync-upstream.sh sync --skip-checks # full sync, without typecheck/tests/build
```

All three need a clean working tree and never touch it: assembly runs in temporary worktrees beside the checkout. `sync` leaves the branch `sync/upstream-<YYYYMMDD>` and a report (default `.git/sync-report.md`). See `--help` for refs and options. The codemod takes about 40 s per run; `sync` runs it twice. Heavy steps take the lock `/tmp/l3-heavy.lock` (`SYNC_HEAVY_LOCK`).

CI runs `sync` every three days and on demand (`.github/workflows/sync-upstream.yml`). A failed gate, conflict or domain hit fails the job and opens no PR. Set the `SYNC_TOKEN` secret to a `luinbytes` token so the PR's pushes trigger CI; the default token does not.

## Gates

- **Tree match.** Codemod plus `l3/stack` on the stack base must equal `main`, except derived files and `scripts/sync/gate-exclude.txt`. A failure lists each differing path: `A` only on main, `D` only in the stack, `M` different. It means a change on main is not in the stack, or codemod rules changed without rebuilding the codemod commit.
- **Stack applies.** Only one conflict is auto-resolved: a stack commit deletes a file upstream modified. It stays deleted and the report lists it. Any other conflict stops the sync with exit 2; rebase the stack commit by hand.
- **Domain check.** After the stack, no T3 domain may remain outside `scripts/rebrand/allowlist.txt`.
- **Typecheck, tests, desktop build.** Reported in the PR; a failure does not block it.

## Contribution rule

Every hand-written L3 change that the codemod does not produce must reach `l3/stack`: cherry-pick it there after its PR merges, or run `fold` before the next sync. Otherwise the tree-match gate fails.

Rename changes go in `scripts/rebrand/rules.json` and `allowlist.txt`, never as hand edits of renamed output. After changing the rules, rebuild the codemod commit: `fold` does it when the fresh codemod output differs from the committed one, and prints a `--force-with-lease` push.

To drop a path on purpose, mark it in AUDIT.md and add its pathspec to `scripts/sync/gate-exclude.txt`.

## After a sync PR merges

Move `l3/stack` to the stack tip named in the PR body:

```sh
git push origin <stack tip sha>:refs/heads/l3/stack --force-with-lease=l3/stack:<old tip>
```

## Derived files

Never in the stack and never tree-gated:

- `pnpm-lock.yaml`: `pnpm install --no-frozen-lockfile` (`SYNC_PNPM` overrides the command).
- `apps/{web,mobile,desktop}/src/i18n/translations/*.json`: `scripts/sync/i18n-derive.ts` runs `gt generate` in each app, carries each translation from the codemod commit's T3-English hash to the new L3-English hash, then fills keys still holding the English seed from `main`, which keeps L3-only translations.
