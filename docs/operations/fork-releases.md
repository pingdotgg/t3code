# Fork release runbook

This fork follows upstream nightlies on its own, and ships self-signed macOS arm64 builds plus linux-arm64 CLI archives from its own releases. The work is done by [fork-checks.yml](../../.github/workflows/fork-checks.yml), [fork-release.yml](../../.github/workflows/fork-release.yml), [fork-sync.yml](../../.github/workflows/fork-sync.yml), and [fork-sync-resolve.yml](../../.github/workflows/fork-sync-resolve.yml).

## One-time setup

1. **Enable Actions on the fork.** Open `https://github.com/MichaelCWarren/t3code/actions` and click "I understand my workflows, go ahead and enable them". Until you do, GitHub lists no workflows, and the `gh workflow` commands below find nothing.

2. **Create the signing certificate.** Run this once from a macOS checkout of this repo. Use an output directory outside any git repo:

   ```sh
   scripts/fork/create-signing-cert.sh ~/t3code-fork-signing
   ```

   The script writes `t3code-fork-signing.p12`, `csc_link.base64`, and, unless `CSC_KEY_PASSWORD` was exported, `csc_key_password.txt`. It refuses to overwrite files, so a second run can't replace the certificate. Keep the `.p12` and its password somewhere durable, such as a password manager.

   Losing or replacing the certificate breaks in-app updates for every installed fork build. Each one then needs a manual DMG reinstall, plus a fresh round of Keychain and privacy prompts. Use only this script. The release workflow expects the common name it sets, and a certificate with another name fails the macOS build.

3. **Add the secrets.** The signing secrets and `FORK_SYNC_TOKEN` go in the `fork-release` environment, which only `main` can deploy to, so a workflow on any other branch can't read them. Run these from the same directory. Each `gh secret set` reads its value from the file the script wrote:

   ```sh
   gh secret set CSC_LINK -R MichaelCWarren/t3code --env fork-release < ~/t3code-fork-signing/csc_link.base64
   gh secret set CSC_KEY_PASSWORD -R MichaelCWarren/t3code --env fork-release < ~/t3code-fork-signing/csc_key_password.txt
   gh secret set FORK_SYNC_TOKEN -R MichaelCWarren/t3code --env fork-release
   gh secret set CLAUDE_CODE_OAUTH_TOKEN -R MichaelCWarren/t3code
   ```

   Before adding them, check that the environment only lets `main` deploy. GitHub creates a missing environment with no rules the first time a job names it, and secrets there would then reach any branch:

   ```sh
   gh api repos/MichaelCWarren/t3code/environments/fork-release --jq .deployment_branch_policy
   gh api repos/MichaelCWarren/t3code/environments/fork-release/deployment-branch-policies --jq '.branch_policies[].name'
   ```

   Expect `"custom_branch_policies": true` and the single name `main`. If either is wrong, set it:

   ```sh
   gh api -X PUT repos/MichaelCWarren/t3code/environments/fork-release --input - <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
   gh api -X POST repos/MichaelCWarren/t3code/environments/fork-release/deployment-branch-policies -f name=main -f type=branch
   ```

   If you set any of these secrets on the repository before, delete those copies, because jobs fall back to them: `gh secret delete CSC_LINK -R MichaelCWarren/t3code`, and the same for `CSC_KEY_PASSWORD` and `FORK_SYNC_TOKEN`.

   Until `FORK_SYNC_TOKEN` is set, the sync cron ends green with a notice and does nothing.

   - `CSC_KEY_PASSWORD`: if you exported the password instead, set the secret from that value. No password file is written in that case.
   - `FORK_SYNC_TOKEN`: create a fine-grained personal access token. Limit its repository access to the fork only, and set Contents, Pull requests, Workflows, and Actions to read and write. The token expires. Renew it and reset the secret before it does. An expired token shows up as sync and merge jobs failing on push or API calls.
   - `CLAUDE_CODE_OAUTH_TOKEN`: run `claude setup-token` and paste the result.

4. **Set the self-signed variable.** Run `gh variable set FORK_MAC_SELF_SIGNED -b true -R MichaelCWarren/t3code`. This turns on the self-signed mode in [release-desktop.yml](../../.github/workflows/release-desktop.yml). `fork-release` does nothing until it is set, so a push to `main` before setup never ships an unsigned build. To hold automatic publishing later, see [Pause](#pause).

5. **Check that only `fork-*` workflows are active.** Dispatch the sync once with `gh workflow run fork-sync.yml -R MichaelCWarren/t3code`, and wait for it to finish. Each sync run disables the workflows inherited from upstream. A clean sync can also merge a new upstream tag into `main`, which starts a fork release. Then run `gh workflow list --all -R MichaelCWarren/t3code`. If an inherited workflow is still active, disable it with `gh workflow disable <name-or-id> -R MichaelCWarren/t3code`.

6. **Dispatch the first release.** Run `gh workflow run fork-release.yml -R MichaelCWarren/t3code`. Expect a prerelease, not marked latest, with these assets: the `.dmg` and `.zip`, `nightly-mac.yml`, `t3-<version>-linux-arm64.tar.gz`, and `SHA256SUMS`, which covers the CLI archive. The `update-feed` release also gets an updated `nightly.json`. See [the update feed](./03_release.md#update-feed).

## First install

1. Quit the official app fully.
2. **Back up the container databases.** Do this right after quitting, while no container thread is running. The first SSH connect from the fork build runs the fork's `t3` server inside each dev container, against that container's database. The `dev-t3-*` volume holds that database. Run this command:

   ```sh
   out=~/t3-volume-backups/$(date +%Y%m%d); mkdir -p "$out"
   for v in $(docker volume ls -q --filter name=dev-t3-); do
     docker run --rm -v "$v":/v:ro -v "$out":/out alpine tar -C /v -czf "/out/$v.tgz" . &&
     tar -tzf "$out/$v.tgz" >/dev/null && echo "ok $v"
   done
   ```

   Every volume must print `ok` before you go on to the DMG install. The volumes are mounted read-only, so the backup can't change them.

3. Download the DMG from the fork's newest release. Drag the app over `/Applications/T3 Code (Nightly).app` and replace it.
4. **Clear quarantine (the quarantine step).** Run this before the first launch:

   ```sh
   xattr -dr com.apple.quarantine "/Applications/T3 Code (Nightly).app"
   ```

   If you can't run that, use one of these routes instead. On macOS 15 and later, open System Settings → Privacy & Security and click "Open Anyway". Right-click → Open no longer bypasses Gatekeeper there. Use Finder right-click → Open only on older macOS.

What to expect:

- Keychain asks once for each item the official app stored. Choose "Always Allow".
- Grant camera, microphone, screen recording, and automation again in System Settings → Privacy & Security. If a toggle shows on but the feature still fails, remove the app's entry and add it back, or run `tccutil reset <service> com.t3tools.t3code`.
- `~/.t3`, projects, threads, and settings carry over.
- Passkeys are off in fork builds.

## Prove updates

1. Wait for the next fork release, or dispatch one with `gh workflow run fork-release.yml -R MichaelCWarren/t3code`.
2. Confirm the app shows "Update available" for it. Install it from the app and let it restart.
3. Open Settings → About and confirm the version changed to the new release's version. If it did, in-app updates work, and this check never needs repeating unless the certificate changes. If no offer appears, or the install fails or doesn't change the version, follow [If in-app updates fail](#if-in-app-updates-fail).
4. Sign in to T3 Connect once on the fork build and note whether it works. Clerk sign-in from a self-signed build is unverified. If it fails, the fix is not known yet. The rest of the app works without Connect.

## If in-app updates fail

Turn the updater off with the switches T3 already has, then install each fork release by hand.

### Managed policy file (main route)

Write `/Library/Application Support/T3Code/policy.json` with `sudo`. It holds only these keys:

```json
{
  "schemaVersion": 1,
  "organization": "Personal fork",
  "limits": {
    "updates": {
      "mode": "off"
    }
  }
}
```

Before you reopen the app, check that the file parses with `python3 -m json.tool < "/Library/Application Support/T3Code/policy.json"`. Any typo or extra key stops T3 Code from starting, until you fix or remove the file.

Quit and reopen the app. Its update controls then read "Personal fork manages T3 Code updates."

The file applies to the whole Mac, including the official app if you go back to it. The local `t3` server also refuses `t3 update` and self-updates. Remote SSH containers are unaffected.

### Short-term alternative: environment variable

Run `launchctl setenv T3CODE_DISABLE_AUTO_UPDATE true`, then quit and reopen the app. The setting is lost at logout or reboot. Exporting it in a shell profile does nothing for an app opened from Finder or the Dock.

### Installing by hand

For each new fork release, follow First install steps 1, 3, and 4: quit, replace the app from the DMG, then the quarantine step. There are no Keychain or privacy prompts this time, because the certificate is the same. See new releases with `gh release list -R MichaelCWarren/t3code`, or on the releases page.

### Turning updates back on

Remove the policy file with `sudo rm "/Library/Application Support/T3Code/policy.json"`, or run `launchctl unsetenv T3CODE_DISABLE_AUTO_UPDATE`. Then quit and reopen the app. Both the app and the local server read the policy only at launch.

## Day to day

- **Clean path.** The sync workflow merges the newest upstream nightly tag into a `fork-sync/<tag>` branch with a merge commit. If fork checks pass, it fast-forwards `main` and deletes the branch. That push starts `fork-release`, and the app then shows "Update available". No PR opens for a clean sync.
- **Conflict or red checks.** If the merge conflicts, or checks fail, the branch stays and a PR labelled `fork-sync` opens. Conflict markers are committed on that branch. The `resolve` job in the "Fork sync resolve" workflow tries to fix the PR. Fork sync starts it each time it opens or updates the PR, and each finished Fork checks run on the PR starts it again. Fork checks don't run while the PR conflicts with `main`, so after a push of your own that leaves it conflicting, start the resolver yourself with the `gh workflow run` command below. When checks go green, the PR merges itself and ships. A PR that stays red waits for you, and nothing ships. The resolver makes two attempts per upstream tag. After that the PR gets a comment that says it is capped. Newer upstream tags merge onto the same open PR. Look at the PR, its checks, and the `resolve` job's log. You can push a fix to the branch, or run `gh workflow run fork-sync-resolve.yml -R MichaelCWarren/t3code -f pr=<number>` for one more agent attempt. You can also remove the `fork-sync` label to take over by hand. The resolver and auto-merge then leave the PR alone, and syncs wait until you merge it. To drop it instead, close it and delete its branch; a closed PR whose branch remains is reopened on the next run while its tag is still the newest. The resolver never edits `.github/` or `scripts/fork/`, because the fork's secrets reach whatever runs there. So conflicts there (most often `release-desktop.yml`, where the fork adds its self-signed branch and the `environment:` line on the build job), and conflicts git can't mark, such as a binary file or a file one side deleted, open the PR without the label. A sync that breaks those paths without conflicting stays red until you fix it.
- **Flaky tests.** Fork checks retry a failing test once. A test that fails twice still fails the check. A test that passed only on the retry still shows in the job log, marked `(retry x1)`, so search the log for `retry x1` to find flakes.
- **Your own pushes.** A push of your own to `main` also triggers `fork-release`. It ships on the same upstream base, with the last identifier one higher.
- **How to tell what shipped.** Run `gh release list -R MichaelCWarren/t3code`. Each release body names the commit it was built from and the upstream tag it contains. The "Contains upstream" line in the body is the answer. The version gives a hint only for the first build after a sync: divide the last identifier by 100 and round down, so `0.0.30-nightly.20261201.700` comes from upstream `v0.0.30-nightly.20261201.7`. Rebuilds and rollbacks bump the newest fork version instead, so their numbers don't map back.

## Pause

Pause or resume automatic publishing: `gh variable set FORK_PAUSE -b true -R MichaelCWarren/t3code` / `gh variable delete FORK_PAUSE -R MichaelCWarren/t3code`.

Pausing stops the scheduled sync, automatic releases on push to `main`, and automatic merging of sync PRs. Manual dispatch of `fork-release`, `fork-sync`, and `fork-sync-resolve` still works.

When you resume, the next scheduled sync takes the newest upstream nightly tag, not the oldest one that landed while paused. The skipped tags are merged in too, because the newest tag's history includes them.

## Back out a bad build

Pause first, see [Pause](#pause). Then take one of these two options.

- **Ship an older commit as a newer version (preferred).** Dispatch `fork-release` with `ref` set to the last good commit: `gh workflow run fork-release.yml -R MichaelCWarren/t3code -f ref=<sha>`. The commit must already be in `main`, or the run fails. The release gets a version above the bad one, so the app offers it as a normal in-app update. Find the last good commit in the body of an earlier release, which names its commit, or use that release's target commit. Releases run one at a time, so a rollback run waits behind any build in progress.
- **Reinstall a previous release's DMG by hand.** Fork releases are never deleted. Follow First install steps 1, 3, and 4. The certificate is the same, so there are no one-time prompts. The app keeps offering the bad build as "Update available", because it is still the newest release. The updater never offers an older build, and pausing does not clear that offer. Nothing installs unless you click it, so leave the offer alone until a newer good build ships. If the bad build ran new database migrations, the older build may not work against that database. That is why the first option is preferred.

Either way, `main` still contains the bad change, so stay paused until `main` is fixed. Don't run `git revert` on a sync merge commit on `main`. A reverted merge makes later upstream merges skip those upstream commits. Fix forward instead, or wait for the next upstream nightly.

Avoid deleting the bad release. If you must, see the "To pull a bad nightly" bullet in the [update feed](./03_release.md#update-feed) section.

## Going back to the official app

- Install upstream's DMG by hand, from its releases page or t3.codes. Squirrel pins the app's signing identity, so an in-app update can't cross from the self-signed build to upstream's Developer ID.
- Expect the Keychain and privacy prompts once more.
- Remove the managed policy file if you created one, or the official app won't update either.
- Set `FORK_PAUSE` if you stop using the fork. See [Pause](#pause).

## SSH environments

- Each connection needs the `t3` CLI at exactly the app's version on the remote.
- The fork app downloads `t3-<version>-linux-arm64.tar.gz` and `SHA256SUMS` from the fork's `v<version>` release. It uses a copy already cached in `~/.t3/runtime/versions/<version>/` when there is one.
- Only linux-arm64 remotes are covered. A linux-x64 remote fails to bootstrap.
- A release that is missing its archive, for example after a failed CLI job, breaks SSH for that version.
