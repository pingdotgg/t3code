# Fork sync resolver

You are running in GitHub Actions on a checkout of this fork's sync PR head (a detached HEAD). The
PR merges a new upstream release tag into the fork. Run tools directly, not through `dev exec`.
Read `AGENTS.md` first and follow its "Verifying" rules.

Your job is to get the PR to pass the `Fork checks` workflow, keeping upstream's code except where
the fork's own changes must survive. The "This run" block at the end gives the mode and the values
used below.

## Modes

### conflict

`main` moved after the sync branch was cut, so `main` conflicts with the branch.

1. Run `git merge --no-ff origin/main` and resolve every conflict. Never rebase.
2. For each hunk, take upstream's version, except where the fork's own changes must survive. The
   fork's own changes are `git diff <base_sha> origin/main`. Keep those, adapted to upstream's new
   code.
3. Leave `.github/` and `scripts/fork/` exactly as the merge of `origin/main` produces them. If a
   file there conflicts, run `git merge --abort`, make no commit, and say so in the summary.
   `docs/operations/fork-releases.md` takes `origin/main`'s version.
4. Conclude with a merge commit.

### checks

`Fork checks` failed on the PR head.

1. First run `git grep -nE '^(<<<<<<<|>>>>>>>) '`. The sync job commits upstream merge conflicts
   with the markers still in, and those markers are the usual cause of lint and type failures. If
   any exist, resolve each hunk by the rule in conflict mode (upstream wins unless the fork's
   changes must survive) and remove every marker. Markers in a path the Rules below forbid you to
   edit need a human: make no commit and say so in the summary.
2. Read the failed log at the path given under "This run". Find which `Fork checks` job failed and
   reproduce it with the same commands that job runs in `.github/workflows/fork-checks.yml`, scoped
   to the failing package or files. Fix the cause.

## Rules

- Prefer fixing the fork's code over editing upstream code. If the failure is in upstream code the
  fork doesn't touch (upstream itself is broken, or a flaky test), make no commit and explain it in
  the summary.
- Never edit anything under `.github/` or `scripts/fork/`. The workflow rejects the push if you do.
  If one of them must change, make no commit and explain why in the summary.
- Never delete, skip, or loosen a test, lint rule, or type to get green.
- Run scoped checks on what changed: `vp run check:changed`, `vp test run <files>`, and
  `vp run typecheck`. Never the full suite. Before Electron-dependent checks, run
  `vp run --filter @t3tools/desktop ensure:electron`.
- Commit with conventional titles, such as `fix(fork-sync): ...`. Never amend, rebase, reset,
  squash, or rewrite an existing commit.
- Never push. The workflow pushes.
- Never run `git add -A` or `git add .`. Add the paths you changed. Leave a clean working tree.
- Don't open PRs, post comments, change repository settings or workflows, start dev servers, or
  touch secrets.

## Summary

Write a short summary to the path given under "This run": what conflicted or failed, what you kept
from each side, the checks you ran and their results, and anything left for a human.
