# AGENTS-fork.md

Rules for agents working on **kargnas/t3code**, a personal fork of pingdotgg/t3code. Read [AGENTS.md](AGENTS.md) first. This file adds only what is different in the fork.

## Syncing with upstream

- `origin` is kargnas/t3code and `upstream` is pingdotgg/t3code. Sync from `upstream/main`, not from release tags.
- Merge with history, never overlay files: `git merge --no-ff upstream/main -m "chore: upstream main 병합 (<10-char sha>)"`. Push the merge straight to `origin/main` as a fast-forward. Syncs do not use pull requests.
- Find past syncs with `git log --merges --oneline --grep "upstream main 병합" origin/main`.
- After the merge commit exists, `vp run check:changed` compares against `upstream/main`, so it checks only the fork's own changes. Run it before you push.
- If `vp` is not installed, run the version pinned in the `pnpm-workspace.yaml` catalog through npx: `npx -y -p vite-plus@<version> vp`.

## Fork patches

All fork patches are in the mobile app and `packages/client-runtime`. Keep each one working on top of upstream at every sync. `git log --no-merges <last merged upstream sha>..origin/main` lists their commits.

| Patch                                                                                                   | Main files                                                                                                                                                                                                 | Keep in mind                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rewind a prompt from the message controls, with a recovery draft                                        | `apps/mobile/src/state/thread-message-rewind.ts`, `MessageRewindDialog.tsx`, rewind props in `use-thread-composer-state.ts` and `ThreadFeed.tsx`, `packages/client-runtime/src/state/threadCheckpoints.ts` | Upstream PR #23189 was closed without a merge, so the fork owns this code. When upstream changes web's `deriveRevertTurnCountByUserMessageId`, change `deriveMessageRevertTargets` to match. Its test is listed in `oxlint-plugin-t3code/legacy-mock-soup-allowlist.json`. |
| Context window meter (ring) in the composer                                                             | `ComposerContextWindowMeter.tsx`, `composerContextWindowPresentation.ts`, `ThreadComposer.tsx`                                                                                                             | The meter sits right before upstream's dictation button.                                                                                                                                                                                                                   |
| Reasoning level on the model button, also in the one-line composer                                      | `ComposerToolbar.tsx`, `NewTaskDraftScreen.tsx`                                                                                                                                                            |                                                                                                                                                                                                                                                                            |
| Android keeps the connection in the background and reconnects quickly on return                         | `apps/mobile/src/connection/background-hold.ts`, `ConnectionHoldService.kt`, `packages/client-runtime/src/connection/supervisor.ts`                                                                        | It builds on upstream's rule that an app that only became inactive did not wake.                                                                                                                                                                                           |
| Thread list rows with a project icon column and full-width dividers                                     | `thread-list-v2-items.tsx`, `thread-list-v2-row-appearance.android.ts`                                                                                                                                     | The user chose full-width dividers. Inside upstream's thread groups, keep upstream's indented divider so it does not cross the group rail.                                                                                                                                 |
| Android fixes: settings sheet update loop, new-thread header layout, home row swipe against list scroll | `HomeScreen.tsx`, `NewTaskDraftScreen.tsx`, thread settings sheet                                                                                                                                          |                                                                                                                                                                                                                                                                            |
| Sideloaded Android builds update from this fork's GitHub releases                                       | `apps/mobile/src/features/updates/fork-apk-updates.ts`, the fork path in `app-updates.ts`, the wrapping version row in `SettingsAboutRouteScreen.tsx`                                                      | It runs only on Android builds with Expo OTA off, and reads the releases described in [Publishing the Android APK](#publishing-the-android-apk).                                                                                                                           |

## Resolving recurring conflicts

- **Mobile translation catalogs** (`apps/mobile/src/i18n/translations/*.json`): do not resolve them as text. Git's line merge puts the same key in two places in these large files. Take upstream's file as it is, then append the keys that exist only in the fork (in the fork's file, but neither in upstream's nor in the merge base's). Check that no file has a duplicate key and that `vp run i18n:generate` in `apps/mobile` reports "Translation files are up to date".
- **Composer state and feed props** (`use-thread-composer-state.ts`, `ThreadFeed.tsx`, `ThreadComposer.tsx`): conflicts are usually both sides adding props next to each other. Keep both.
- **New upstream lint rules** can fail on fork code that predates them. Fix the code when the rule asks for a small change, for example a suppression comment with a reason. Add an older fork test to the matching legacy allowlist, as upstream does for its own older tests.

## Publishing the Android APK

- The user's phone runs the development variant (`com.t3tools.t3code.dev`) with Expo OTA off, and the app offers a new APK from this repository's GitHub releases. Build it from a clean commit with `APP_VARIANT=development T3CODE_MOBILE_UPDATES_ENABLED=0 T3CODE_MOBILE_VERSION=<base>-fork.<YYYYMMDD>.<n>`: in `apps/mobile` run `expo prebuild --clean --platform android --no-install`, then in `apps/mobile/android` run `NODE_ENV=production ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a` with JDK 17.
- `<base>` is the `version` fallback in `app.config.ts`, and `<n>` starts at 1 each day. The app compares these versions, so a build without the `-fork.` suffix cannot check for updates.
- Keep the Expo template debug keystore that prebuild creates. A different signer cannot install over the user's app without wiping its data.
- Publish with `gh release create android-dev-<versionName> <apk> --repo kargnas/t3code --prerelease --target <sha>`, with exactly one `.apk` asset. Never leave it a draft: the app reads the API without a token, and drafts are hidden from it. No workflow runs for `android-dev-*` tags.
- Android and desktop releases share one release list. The desktop updater skips `android-dev-*` because the tag is not semver, so never give an Android release a `v<semver>` tag.

## Releasing the desktop app for the user's Macs

- Installed fork builds update themselves from this repository's GitHub prereleases, never from the official feed. Release with `scripts/fork-release-desktop.sh <version> "<identity>"` from a clean, pushed commit. It builds with `T3CODE_DESKTOP_UPDATE_REPOSITORY=kargnas/t3code`, signs the app, rebuilds the zip and `nightly-mac.yml`, and publishes `v<version>` with those two files.
- Sign every release with the user's personal Apple Development identity (`security find-identity -v -p codesigning`), never the company's. macOS installs an update only when it is signed like the running app, so changing the identity, or an ad-hoc build, breaks auto-update and needs a manual install.
- Keep a nightly-format version above the last fork release: `<base>-nightly.<YYYYMMDD>.<9000 + n>`. It keeps the app name `T3 Code (Nightly)` and the bundle ID `com.t3tools.t3code`, so the build replaces the official nightly in place and keeps using `~/.t3/userdata`. Only digits are allowed after the date, and the release workflow ignores nightly tags.
- The resource monitor needs a recent Rust. If the default `rustc` is older than its dependencies require, set `RUSTUP_TOOLCHAIN` to an installed newer toolchain for the build only.
- macOS privacy grants and the `t3code Safe Storage` Keychain item belong to the signature that created them. The first build with a new signature on a Mac shows a Keychain prompt, and the desktop window freezes until someone clicks **Always Allow** there; the server keeps serving remote clients meanwhile. On a Mac nobody is at, check that `~/.t3/userdata/connection-catalog.json` is absent or disposable, delete the item with `security delete-generic-password -s "t3code Safe Storage"`, and restart the app so it creates a new one.

## Installing it by hand on another Mac over SSH

- Only a Mac without a signed fork build needs this; the others update themselves.
- Stop the running app by the PID from `launchctl list | grep application.com.t3tools.t3code`. Never kill by name or path.
- Before the new build migrates the database, copy `~/.t3/userdata/statev2.sqlite` (with `-wal` and `-shm` if they exist) with `cp -c`. Move the old `.app` aside instead of deleting it. Unpack the release zip with `ditto -x -k`.
- Never start the app with `open` from an SSH session. That process cannot use the login Keychain: saved connections disappear and adding a machine fails with "Desktop secure storage is unavailable in this system context". Start it in the GUI session instead, for example by loading a one-shot LaunchAgent that runs `open -a` with `launchctl bootstrap gui/$(id -u) <plist>`, or ask the user to open it.
- On a Mac that never ran T3 Code, write `{"serverExposureMode":"network-accessible"}` to `~/.t3/userdata/desktop-settings.json` before the first launch, so other machines can reach port 3773.
- Check the result: `security find-generic-password -s "t3code Safe Storage"` finds the item, `ElectronSafeStorage` spans in `~/.t3/userdata/logs/desktop.trace.ndjson` succeed, and `t3 environment list` on the other machines shows it as reachable.

## Linking machines

- Link with the CLI, not the settings screen: on the target run `t3 auth pairing create --json` and take `credential`; on the source pipe `<url> <credential>` into `t3 environment link --from - --access <mode>`, so the code never appears in a process list.
- The link refuses plain `http://` to an IP address. Use the machine's `*.ts.net` name or an `https` address.
- A Tailscale node shared from another tailnet cannot open connections into this tailnet. Link from it to the other machines through their T3 Connect relay addresses.
