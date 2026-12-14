# Daily fork sync

A T3 scheduled task follows these steps once a day. Its prompt names the sync
worktree: a detached worktree of the fork, with an `upstream` remote for
`pingdotgg/t3code`, used only for this sync. Work only there, and never touch
other checkouts or worktrees.

Hard rules:

- Never push to `upstream`, and never open or comment on anything in
  `pingdotgg/t3code`. PRs go to the fork: `gh pr create --repo tebiggs/t3code --base main`.
- Never force-push, and never push to `main` except through `sync.sh`.
- Merge a PR only as "Merging this task's PRs" allows.
- Follow the host's own instructions for installs, typechecks and tests, and
  run only the targeted ones you need. CI on the PR runs the rest.
- After opening a PR, register it with `link_pull_request`.

## Merging this task's PRs

Merge `sync-conflict/*` and `fix/fork-*` PRs without waiting for review, once
nothing blocks them. These block a merge:

- a failed check
- a review requesting changes
- a merge conflict with `main`
- a conflict resolution that changes how a `FORK.md` feature behaves

Merge with a merge commit, pinned to the commit the checks passed on:

```sh
gh pr merge <number> --repo tebiggs/t3code --merge --match-head-commit <sha>
```

Before waiting on checks, make sure GitHub runs Actions on the fork. This starts
nothing:

```sh
gh workflow run fork-release.yml --repo tebiggs/t3code --ref no-such-ref
```

`No ref found` means Actions runs. `Actions has been disabled for this
repository` means GitHub has paused Actions on the fork, and only a maintainer
can lift that, from the banner on https://github.com/tebiggs/t3code/actions.
Report it, leave the PR open and carry on.

Wait for this sync's checks before starting the release. At 11:30 UTC the
workflow starts a fallback build of main if no full run started today and
that commit has no full run. Do not start another release if it did.

While checks are still running, call `watch_pull_request` and end the turn. When
it wakes you, merge, call `unwatch_pull_request`, and carry on from the step you
were in. If something blocks the PR, leave it open, report what, and carry on.

`dedup/*` PRs always wait for review, because they remove a fork feature.

## 1. Merge upstream

From the sync worktree:

```sh
git fetch --quiet origin main && git checkout --quiet --detach origin/main
.github/fork/sync.sh
```

Note the `previous=` and `latest=` lines it prints.

- **Exit 0:** main is current. Go to step 2.
- **Exit 4:** a sync-conflict PR is still open. If it can merge under "Merging this
  task's PRs", merge it and run `sync.sh` again from a fresh `origin/main`. Otherwise
  report what blocks it and go to step 2.
- **Exit 3:** the merge conflicts. Resolve it:
  - The script stages independent translation changes and the known agent
    budget adjustment. Review its resolved files, regenerate affected catalogs
    with `vp run i18n:generate` in each app, then format and stage the affected
    catalogs. The sync PR checks the catalogs and the measured agent budget.
    Even with no unresolved paths, open the sync PR for checks.
  - Take upstream's side unless the conflict touches a feature listed in
    `FORK.md`. Then keep the fork behavior working on top of upstream's new code.
  - Don't make unrelated changes.
  - Commit as `chore(fork): merge upstream <latest>` with the
    `Co-Authored-By: Claude <noreply@anthropic.com>` trailer.
  - Push the commit to `sync-conflict/<latest>` and open a PR with the same title.
  - Start the body with "Merge this with **Create a merge commit**, not squash, so
    upstream history stays intact." Then list each conflicted file and how you
    resolved it.
  - Merge it under "Merging this task's PRs".
- **Any other exit:** report the output. Then run `git merge --abort` if a merge
  is in progress, and `git checkout --quiet --detach origin/main`.

## 2. Check the last release build

```sh
gh run list --repo tebiggs/t3code --workflow fork-release.yml --branch main \
  --event workflow_dispatch --status completed --limit 30 \
  --json databaseId,attempt,conclusion,headSha,url,displayTitle \
  --jq '[.[] | select(.displayTitle != "Fork APK only")][0]'
```

If that run failed, read `gh run view <id> --repo tebiggs/t3code --log-failed`.
Include the failed step and its link in the report.

- Retry transient infrastructure failures only on attempt 1, while the run
  still matches `origin/main`. When only Android failed, check
  `gh api repos/tebiggs/t3code/actions/runs/<id>/artifacts` for unexpired
  desktop-win-x64, cli-linux-x64, cli-linux-arm64 and cli-win-x64. If all four
  remain, use `gh run rerun <id> --failed --repo tebiggs/t3code` to retry Android
  and publishing. Otherwise rerun the whole run without `--failed`. If permission
  is missing, report the failure. A newer build replaces an older one.
- If the code broke, fix it on a `fix/fork-<topic>` branch from `origin/main`
  and open a PR. Skip this if an open PR already fixes it.

## 3. Look for upstream features that replace fork features

Skip this step when `previous` equals `latest`. Otherwise list what upstream
merged in that range:

```sh
git log --first-parent --format='%s' <previous>..<latest>
```

Compare those titles with the features in `FORK.md`. Read an upstream PR's diff
when its title alone doesn't tell you. A title ending in `(#N)` links to
`https://github.com/pingdotgg/t3code/pull/N`.

When upstream now covers what a fork feature does for the user, even if it
works differently, open a PR on `dedup/<feature-slug>`. The PR should:

- remove the fork version
- keep anything upstream doesn't cover
- update `FORK.md`
- link the upstream PRs

Skip the PR if one is already open for that feature. If the overlap is only
partial, don't open a PR; mention it in the report instead.

## 4. Start the release build

After the sync PR merges or is blocked, check for a full dispatch on this
commit or today (UTC). APK-only runs never publish and do not count.

```sh
git fetch --quiet origin main
gh run list --repo tebiggs/t3code --workflow fork-release.yml --branch main \
  --event workflow_dispatch --limit 100 --json headSha,createdAt,displayTitle \
  --jq "[.[] | select(.displayTitle != \"Fork APK only\" and (.headSha == \"$(git rev-parse origin/main)\" or (.createdAt | startswith(\"$(date -u +%F)T\"))))]"
```

If that prints `[]`, start one:

```sh
gh workflow run fork-release.yml --repo tebiggs/t3code --ref main -f apk_only=false
```

If it fails with `Actions has been disabled for this repository`, report it as
"Merging this task's PRs" says.

## 5. Report

Write a few sentences:

- what merged, or that main was already current
- every PR you opened, with its link
- any failed build and what you did about it
- the last published version and its upstream nightly, plus any build you started
  (a dispatch alone does not mean publication succeeded)
- any partial overlaps

Leave out steps that found nothing.
