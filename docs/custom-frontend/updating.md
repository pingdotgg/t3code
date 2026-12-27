# Resolving an update that conflicts

For the agent that `scripts/custom-frontend/update.sh` starts when a T3 Code release does not merge
cleanly. The aim is a build that has everything new in T3 Code and everything this fork adds, and
that looks like one app.

Two kinds of chat start by themselves on the Mac that `install.sh` set up, both in T3 Code:

- **Better T3 update …**: a new Nightly conflicts with the public release. Follow
  [Fix the public release](#fix-the-public-release).
- **Review T3 frontend conflicts …**: only the personal version still conflicts. Follow steps 1 to 5.

## Fix the public release

People run the newest Nightly, so this comes first and doesn't wait for the app on this Mac. The
personal version merges the result by itself afterwards.

1. Fetch `release` from the remote your prompt names. Work in a new detached worktree of it next to
   the repo, such as `../t3code-update-<version>`. Leave the main checkout alone.
2. Merge the tags your prompt names, each as a merge commit of its own with the tag as second parent:
   the updater finds the fix by that parent. Check for a Nightly newer than those and merge it too.
   Apply steps 1 to 3 below. Those about the saved `recovery/` branch don't apply.
3. Never merge or cherry-pick the personal branch: it can hold unreleased features. Reading it is fine.
   Add no line to [changes.md](./changes.md), which lists features only.
4. Run what the workflow runs: `vp i --frozen-lockfile`, the web typecheck,
   `node --test apps/web/scripts/custom-frontend/frontendDownload.test.ts` and `vp build` in `apps/web`.
   Leave the worktree clean.
5. Fetch `release` again. If it moved, merge it and repeat the checks. Then push `HEAD` to `release`,
   without force. No pull request, and nothing to `upstream`.
6. Wait for `better-t3.yml` to publish: the updater starts it within 10 minutes. If it fails, read the run, fix the cause and push again.
7. Remove the worktree and write the report from step 5, with the published version. Say whether the
   personal version has picked it up (`~/Library/Logs/t3code-custom-frontend.log`).

## 1. Merge

1. Read [AGENTS.md](../../AGENTS.md) and [design.md](./design.md). Check `git status` and recent
   commits. If the checkout holds someone else's unfinished work, leave it alone and say so.
2. Commit nothing before the merge: the updater starts another chat for every new commit that still
   conflicts. It already saved a `recovery/` branch.
3. Merge the release tag into the fork's branch as a normal merge commit. Never rebase it.
4. Adopt upstream's new structure and move this fork's changes into it. Don't keep a parallel copy of
   code upstream moved or replaced. Never let a customization disappear silently: if upstream now does
   the same thing, use theirs and say so.

## 2. Make what is new fit

Look at every web surface the release added or changed, not only the files that conflicted, and bring
what differs in line with [design.md](./design.md). Keep these changes small and in commits of their
own after the merge. Leave behavior as upstream made it, and don't add features.

## 3. Check

- `vp run check` on the files you touched, the web typecheck, and focused tests for every file you
  ported. Compare a failure with the commit before the merge, and say which ones were there already.
- Render what conflicted and what you restyled, in light and dark, hover and motion included. Look at
  the pictures frame by frame. In a browser test, apply the theme the way the app does: the `.dark`
  class alone changes nothing. Something that looks off is not done, even when the tests pass.

## 4. Install, then push

1. Commit, leaving the checkout clean: conventional messages, no AI attribution.
2. Run `update.sh --force` from `~/Library/Application Support/T3 Code Custom Frontend`. It returns
   at once if another update holds the lock, so confirm in `~/Library/Logs/t3code-custom-frontend.log`
   that your commit was built. The app window reloads; the app and its agents keep running.
3. Push the fork's branch, only to the remote your prompt names and only once the build is installed.
   No force push, no pull request, and nothing to `upstream`.

Stop and ask only when keeping a customization and taking the new feature truly exclude each other, or
when something would be lost. Otherwise decide, and explain it in the report.

Personal builds and `--force` never supply a public build. Promote features explicitly on `release`.

## 5. Report

Short and plain: what is new in T3 Code, what was kept, what was restyled, how it was checked, the
commit that was pushed, and anything you could not verify.

## Publishing builds

`.github/workflows/better-t3.yml` publishes from GitHub, which merges a new Nightly into
`release`, checks, signs and publishes. The updater on a Mac with `T3CODE_CONFLICT_PUSH=fork` starts it
within 10 minutes of a Nightly. Its own schedule is only a backup for when that Mac is off: GitHub runs
it hours late, or not at all.

- The repository variable `BETTER_T3_CI=enabled` turns it on. A run started by hand is a
  rehearsal unless `publish` is ticked: it builds, signs and tests the push, and publishes nothing.
- The workflow runs from `my-frontend`, the default branch, but builds only `release`. The build job
  sees no secrets. The publish job runs code from `release` only, and recomputes the merge itself.
- The `better-t3-production` environment holds the signing key and a deploy key. The deploy key is
  there because GitHub's own token can't push upstream commits that change workflow files.
- It runs on Linux: GitHub is often short of free Mac runners, and jobs then expire in the queue.
- After three failures it leaves that Nightly alone until `release` moves or a newer one is out.
- It can't resolve conflicts, and most Nightlies have some. With `T3CODE_CONFLICT_PUSH=fork`, a Mac
  notices within 10 minutes and starts a chat that [fixes `release`](#fix-the-public-release). While that
  Mac is off, people keep the build they have.

A Mac can publish instead: `T3CODE_PUBLISH=fork scripts/custom-frontend/install.sh` turns that on and
`T3CODE_PUBLISH= scripts/custom-frontend/install.sh` off. Never run both, or they race for `release`.

- Each T3 Code version has one GitHub release, `better-t3-<version>`. Its `latest.json` names the
  current build. To withdraw a build, publish a newer one: installed copies never go back.
- A release also holds a complete build of about 65 MB. The release marked **Latest** on GitHub gives
  it to new installs whose T3 Code is newer than any build. Don't mark another one by hand.
- The update popup in the sidebar lists the lines of [changes.md](./changes.md) that a person doesn't
  have yet. Without a new line it only says that an update is ready.
- Builds are signed with `~/Library/Application Support/Better T3 Publisher/signing-key.pem`. **Back it
  up and never commit it.** Installed copies trust only `release-key.pub`, so with the key lost,
  everyone has to install again, and with it stolen, someone else can publish to them.

## Try it yourself

```bash
node apps/web/scripts/custom-frontend/frontendSandbox.ts
```

This opens a second T3 Code with its own data and helper, installs Better T3 into it with `get.sh`, and
then takes one letter at a time to bring out a new Better T3, a new T3 Code, or both. Your own T3 Code
keeps running. `q` deletes everything again.

- `--build <folder>` uses a finished build instead of making one.
- `--next <app>` updates to a real newer T3 Code, such as one unpacked from its release. Without it, the
  update is the same app with a higher version number.
