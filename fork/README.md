# J4 Code releases

J4 Code is this fork's unofficial build of the T3 Code source code. Upstream's [TRADEMARK.md](../TRADEMARK.md) forbids publishing builds under the T3 Code name, marks, or icons, so releases are rebranded at build time.

These files live on the feature branch `feat/j4-releases`. Like every fork change, they reach `main` only through the weekly rebuild; never commit to `main` directly, because the rebuild resets it.

## Weekly update

[`fork-update.yml`](../.github/workflows/fork-update.yml) runs every Sunday at 19:00 UTC (or `gh workflow run fork-update.yml -R DIGIMONDO-GmbH/j4code`). It runs Claude Code on [`fork-tools:rebuild-main.md`](https://github.com/DIGIMONDO-GmbH/j4code/blob/fork-tools/rebuild-main.md), which rebases each feature branch onto upstream, checks and pushes it, then resets `main` to the top of the stack. To change or add a feature, follow [Contributing to J4 Code](../.github/CONTRIBUTING.md).

If any branch cannot be rebased or made green, the run fails, leaves `main` as it was, saves the work under `refs/wip/...` on `origin`, and sends a Pushover notification. The run's summary holds the report; the transcript is an artifact. On success it starts the release.

## Release

[`fork-release.yml`](../.github/workflows/fork-release.yml) skips the release when `main` has not changed since the last one (`-f force=true` overrides). Otherwise it:

1. Commits [`rebrand.ts source`](rebrand.ts) on top of `main` and pushes it as tag `vX.Y.Z-j4.<date>.<run>`. It also points the CLI's release lookup at this repository, so `t3 update`, `t3 service install` and remote server updates install J4 Code.
2. Builds the JS bundle and runs `rebrand.ts dist` on it.
3. Packages macOS arm64 and Linux x64/arm64 with upstream's `release-desktop.yml` on GitHub-hosted runners, plus the Linux `t3` CLI archives (and `SHA256SUMS`) that headless servers run. The org's free plan never gets a `macos-26` runner, and `macos-15` lacks the Xcode 26 the Apple Speech helper needs, so `rebrand.ts` drops that helper: J4 Code on macOS has no on-device dictation.
4. Re-signs the macOS zip with [`sign-macos.sh`](sign-macos.sh) on Linux (`rcodesign`), because GitHub often never assigns a second macOS runner. The dmg can't be re-signed there, so it is dropped and Mac users install from the zip.
5. Builds the mobile app (`APP_VARIANT=production`, rebranded too): an arm64 Android APK signed with the fork's key ([`build-android.sh`](build-android.sh)), and an unsigned iOS `.ipa` on `macos-26-intel` ([`build-ios.sh`](build-ios.sh)), the free Personal Team build without widgets, share extension or push.
6. Publishes the GitHub Release as latest, with a SideStore source ([`sidestore-source.ts`](sidestore-source.ts)). Desktop apps update from it on their own; Android updates through Obtainium (this repo's releases), iOS through SideStore (`releases/latest/download/sidestore-source.json`). A failed mobile build doesn't hold back the desktop release; the run fails and notifies.

The mobile app's in-app name is swapped by [`mobile-rebrand-babel.cjs`](mobile-rebrand-babel.cjs) after GT hashes each message, so translations keep working; the few messages GT hashes at runtime (`<T>` children, `msg("…")`) that name the product fall back to English.

GitHub often cancels the macOS job after 15 minutes without assigning a runner. [`fork-release-retry.yml`](../.github/workflows/fork-release-retry.yml) re-runs just the failed jobs when that is the only problem (up to 12 attempts, about 3 hours) and otherwise sends the Pushover notification.

## One-time setup

Repository secrets:

| Secret                                                | For                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_OAUTH_TOKEN`                             | `claude setup-token`; the weekly update runs on your Claude plan.                                                                                                                                                                                                            |
| `FORK_PUSH_TOKEN`                                     | Fine-grained PAT for this repository with Contents and Workflows read/write. Rebased branches carry upstream workflow changes, which `GITHUB_TOKEN` may not push. Its owner must be a repository admin: the "Protect main" ruleset lets only admins push the rebuilt `main`. |
| `J4_MACOS_CERT_P12`, `J4_MACOS_CERT_PASSWORD`         | `fork/create-macos-signing-cert.sh ~/secure/j4-signing` sets both.                                                                                                                                                                                                           |
| `J4_ANDROID_KEYSTORE`, `J4_ANDROID_KEYSTORE_PASSWORD` | Base64 PKCS12 keystore with key alias `j4code`, and its password (`keytool -genkeypair -storetype PKCS12 -alias j4code -keyalg RSA -keysize 4096 -validity 36500`).                                                                                                          |
| `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY`             | Optional failure notifications.                                                                                                                                                                                                                                              |

macOS and Android only install an update signed by the same certificate or key as the installed app. Back up the `.p12`, the Android keystore and their passwords. If they are lost, users must reinstall by hand once from the next release (Android: uninstall first).

The weekly rebase finds each branch's fork point in `refs/fork-base/<branch>` on `origin`.

## When upstream changes break the rebrand

`rebrand.ts` fails the release, instead of shipping T3 branding, if something it replaces disappears or moves (the T3 mark in `T3Wordmark.tsx` or the DMG backgrounds, `DESKTOP_APP_ID`, `productName`), or if a T3 mark is left in the built app. Update the matching pattern in `rebrand.ts`. To change the icons, edit the SVGs in `branding/` and run `branding/generate.sh`.
