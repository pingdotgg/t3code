# Upstream sync

## Model

`upstream/main` stays pristine. The branch `l3/stack` holds an upstream commit (the stack base), then one codemod commit (`chore(sync): apply the L3 rebrand codemod ...`), then the hand-written L3 patch stack. A sync takes a newer upstream commit, runs the codemod from `scripts/rebrand/`, cherry-picks the stack onto it, regenerates derived files, runs the gates and opens a PR into `main`. The PR's last commit has `main` as its first parent, so it merges without conflicts and records upstream ancestry.

## Run it

```sh
scripts/sync/sync-upstream.sh gate              # does l3/stack still reproduce main?
scripts/sync/sync-upstream.sh fold              # commit main's missing changes onto the stack
scripts/sync/sync-upstream.sh sync --skip-checks # full sync, without typecheck/tests/build
```

All three need a clean working tree and never touch it: assembly runs in temporary detached worktrees beside the checkout. `sync` writes a report (default `.git/sync-report.md`), then creates the branch `sync/upstream-<YYYYMMDD>` at the adopt commit as its last step. It fails if the branch already exists and never deletes a branch. See `--help` for refs and options. The codemod takes about 40 s per run; `sync` runs it twice. The codemod runs, install, i18n derivation and checks take the lock `/tmp/l3-heavy.lock` (`SYNC_HEAVY_LOCK`) with `flock` or macOS `lockf`. Without either tool the script fails unless `SYNC_HEAVY_LOCK=none` is set.

CI runs `sync` every three days and on demand (`.github/workflows/sync-upstream.yml`) in two jobs:

- `assemble` runs the script, which installs and runs the assembled upstream code, so it gets a read-only token and no secrets. On success it uploads a git bundle of the sync branch and the report. A failed gate, conflict or domain hit fails it, and nothing is published.
- `publish` runs no code from the assembled tree. It checks the branch name (`^sync/upstream-[0-9]{8}$`), that the bundle holds only that branch, and that the branch tip is an adopt commit: two parents, the first being the main SHA `assemble` recorded before running anything, and a subject starting `chore(sync): adopt upstream`. It does not verify the tree; the PR goes to human review. Then it pushes with `--force-with-lease=refs/heads/<branch>:`, which fails if the branch appeared meanwhile, and opens the PR. It uses the `SYNC_TOKEN` secret (a `luinbytes` token) so the PR's pushes trigger CI; without it, it falls back to the default token and logs a warning that CI will not run on the PR.

Sync branches are never force-pushed, since a branch may hold reviewed or amended commits. If `sync/upstream-<date>` already exists on origin, both jobs fail with a message saying so; merge or close its PR and delete the branch before rerunning that day. One exception: when the push succeeded but opening the PR failed, rerun the failed `publish` job. If the branch is on origin at exactly the bundle's commit and has no open PR, it opens the PR.

## Gates

- **Tree match.** Codemod plus `l3/stack` on the stack base must equal `main`, except derived files and `scripts/sync/gate-exclude.txt`. A failure lists each differing path: `A` only on main, `D` only in the stack, `M` different. It means a change on main is not in the stack, or codemod rules changed without rebuilding the codemod commit.
- **Stack applies.** Only one conflict is auto-resolved: a stack commit deletes a file upstream modified (status `UD`), and `git diff-tree --no-renames --diff-filter=D` on that stack commit lists that exact path. It stays deleted and the report lists it. Any other conflict, including `UD` on an upstream rename target, stops the sync with exit 2; rebase the stack commit by hand.
- **Domain check.** After the stack, and again after the lockfile and i18n commit, no T3 domain may remain outside `scripts/rebrand/allowlist.txt`. It scans the committed tree (`git grep <sha>`), and the adopt commit is built on exactly that scanned commit. A grep error fails the sync.
- **Typecheck, tests, desktop build.** Reported in the PR; a failure does not block it.

## Contribution rule

Every hand-written L3 change that the codemod does not produce must reach `l3/stack`: cherry-pick it there after its PR merges, or run `fold` before the next sync. Otherwise the tree-match gate fails.

Rename changes go in `scripts/rebrand/rules.json` and `allowlist.txt`, never as hand edits of renamed output. After changing the rules, rebuild the codemod commit: when main's `scripts/rebrand` differs from the stack's, `fold` assembles with main's codemod, replays the stack, adds the fold commit, and re-runs the gate on the result with its own committed rules. Whenever the regenerated codemod commit's tree differs from the stack's, the fold sits on the rebuilt stack. Only when that passes does it print the push, with `--force-with-lease` when history was rewritten.

To drop a path on purpose, mark it in AUDIT.md and add its pathspec to `scripts/sync/gate-exclude.txt`.

## After a sync PR merges

Move `l3/stack` to the stack tip named in the PR body:

```sh
git push origin <stack tip sha>:refs/heads/l3/stack --force-with-lease=l3/stack:<old tip>
```

## Derived files

Never in the stack and never tree-gated (`:(top,exclude)pnpm-lock.yaml` and `:(top,exclude,glob)apps/<app>/src/i18n/translations/*.json` for exactly `web`, `mobile` and `desktop`):

- `pnpm-lock.yaml`: `pnpm install --no-frozen-lockfile` (`SYNC_PNPM` overrides the command).
- `apps/{web,mobile,desktop}/src/i18n/translations/*.json`: `scripts/sync/i18n-derive.ts` runs `gt generate` in each app, carries each translation from the codemod commit's T3-English hash to the new L3-English hash, then merges each key three ways: upstream, `main` and the stack's previous codemod commit as the base, each rekeyed from its own `en.json`, so a `main` correction follows its key when the English hash moves. The side that changed from the base wins, even when it changed back to the English seed, so fork-only corrections survive. Without a deciding base, a side holding the seed or lacking the key yields. When both changed and differ, `main` wins and the report lists the key as an i18n conflict.
