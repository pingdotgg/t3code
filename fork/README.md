# J4 Code releases

J4 Code is this fork's unofficial build of the T3 Code source code. Upstream's [TRADEMARK.md](../TRADEMARK.md) forbids publishing builds under the T3 Code name, marks, or icons, so releases are rebranded at build time.

## Weekly update

[`fork-update.yml`](../.github/workflows/fork-update.yml) runs every Sunday at 19:00 UTC (or `gh workflow run fork-update.yml -R DIGIMONDO-GmbH/j4code`). It runs Claude Code on [`upstream-update.md`](upstream-update.md), which merges upstream into `main`, resolves conflicts and runs the checks. If they pass, the workflow pushes `main` and starts the release.

If not, the run fails, leaves `main` as it was and sends a Pushover notification. Its summary holds the report, the transcript is an artifact, and the attempt is on the branch `upstream-update/<run id>`. Fix it there and open a pull request into `main`, or start the workflow again.

**Merge that pull request with a merge commit, never squash or rebase.** Otherwise Git doesn't know upstream was merged, and the next update brings every conflict back.

## Release

[`fork-release.yml`](../.github/workflows/fork-release.yml) skips the release when `main` has not changed since the last one (`-f force=true` overrides). Otherwise it:

1. Commits [`rebrand.ts source`](rebrand.ts) on top of `main` and pushes it as tag `vX.Y.Z-j4.<date>.<run>`. It also points the CLI's release lookup at this repository, so `t3 update`, `t3 service install` and remote server updates install J4 Code.
2. Builds the JS bundle and runs `rebrand.ts dist` on it.
3. Packages macOS arm64 and Linux x64/arm64 with upstream's `release-desktop.yml` on GitHub-hosted runners, plus the Linux `t3` CLI archives (and `SHA256SUMS`) that headless servers run. The org's free plan never gets a `macos-26` runner, and `macos-15` lacks the Xcode 26 the Apple Speech helper needs, so `rebrand.ts` drops that helper: J4 Code on macOS has no on-device dictation.
4. Re-signs the macOS zip with [`sign-macos.sh`](sign-macos.sh) on Linux (`rcodesign`), because GitHub often never assigns a second macOS runner. The dmg can't be re-signed there, so it is dropped and Mac users install from the zip.
5. Builds the mobile app (`APP_VARIANT=production`, rebranded too): an arm64 Android APK signed with the fork's key ([`build-android.sh`](build-android.sh)), and an unsigned iOS `.ipa` on `macos-26-intel` ([`build-ios.sh`](build-ios.sh)), the free Personal Team build without widgets, share extension or push.
6. Builds [J4 Code Nitro](#j4-code-nitro) the same way: an arm64 APK signed with the same key ([`build-android-nitro.sh`](build-android-nitro.sh)) and an unsigned Personal Team `.ipa` on an arm64 macOS runner ([`build-ios-nitro.sh`](build-ios-nitro.sh)), only once one is configured (see below).
7. Publishes the GitHub Release as latest, with a SideStore source listing both apps ([`sidestore-source.ts`](sidestore-source.ts)). Desktop apps update from it on their own; Android updates through Obtainium (this repo's releases), iOS through SideStore (`releases/latest/download/sidestore-source.json`). A failed mobile build doesn't hold back the desktop release; the run fails and notifies. An app whose `.ipa` failed keeps its previous SideStore entry.

The mobile app's in-app name is swapped by [`mobile-rebrand-babel.cjs`](mobile-rebrand-babel.cjs) after GT hashes each message, so translations keep working; the few messages GT hashes at runtime (`<T>` children, `msg("…")`) that name the product fall back to English.

GitHub often cancels the macOS job after 15 minutes without assigning a runner. [`fork-release-retry.yml`](../.github/workflows/fork-release-retry.yml) re-runs just the failed jobs when that happens (up to 12 attempts, about 3 hours) and otherwise sends the Pushover notification.

## J4 Code Nitro

J4 Code Nitro is upstream's Nitro UI client (`apps/mobile-nitro`), released as a second app next to J4 Code: bundle id and applicationId `de.digimondo.j4code.nitro`, links `j4nitro://`. It has **no T3 Connect**: no sign-in, no relay environments, no agent notifications. It pairs with computers by link or QR code over the local network or Tailscale.

`rebrand.ts source` does all of it, so upstream's Nitro sources stay untouched on `main`: it renames the app and swaps the marks, blanks T3 Connect's Clerk key and relay URL, stops Clerk from starting and the account sheet from opening, and hides the sign-in, account and notification entry points. It also adds [`nitro-rebrand-bundler.ts`](nitro-rebrand-bundler.ts) to the app's bundler, which renames the product in the JavaScript and fails the build if the T3 mark, the Clerk key or the relay URL would ship.

Nitro's Hermes compilers run on Apple Silicon only, so its iOS job can't use the Intel runner. It needs Xcode 26 or later and takes the newest Xcode 27 it finds (upstream builds with Xcode 27.1). The org's free plan never gets an arm64 hosted runner, so the job is skipped until the repository variable `J4_NITRO_IOS_RUNNER` names one: `macos-26` to try GitHub's. The repository is public, so don't point it at a self-hosted Mac: any pull request can run code on such a runner. Until then a release has the Nitro APK but no Nitro `.ipa`, and SideStore lists only J4 Code.

**Every fork feature that lands in `apps/mobile` must land 1:1 in `apps/mobile-nitro`, in the same pull request, and ships in releases.**

### Installing

- **Android:** install `J4-Code-Nitro-…-android-arm64.apk` from the release. In [Obtainium](https://obtainium.imranr.dev), add this repository's URL a second time and set **Filter APKs by regular expression** to `^J4-Code-Nitro-.*\.apk$`. The release has two APKs, so give the J4 Code entry the filter `^J4-Code-[0-9].*\.apk$`, or Obtainium may update it with the Nitro APK, which Android refuses as a different app.
- **iPhone / iPad:** the SideStore source that lists J4 Code (`https://github.com/DIGIMONDO-GmbH/j4code/releases/latest/download/sidestore-source.json`) lists J4 Code Nitro too. Install it from there. A free Apple ID signs at most 3 apps at a time, SideStore included.

## One-time setup

Repository secrets:

| Secret                                                | For                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_OAUTH_TOKEN`                             | `claude setup-token`; the weekly update runs on your Claude plan.                                                                                                                                                                                         |
| `FORK_PUSH_TOKEN`                                     | Fine-grained PAT for this repository with Contents and Workflows read/write. Upstream merges carry workflow changes, which `GITHUB_TOKEN` may not push. Its owner must be a repository admin: the "Protect main" ruleset lets only admins push to `main`. |
| `J4_MACOS_CERT_P12`, `J4_MACOS_CERT_PASSWORD`         | `fork/create-macos-signing-cert.sh ~/secure/j4-signing` sets both.                                                                                                                                                                                        |
| `J4_ANDROID_KEYSTORE`, `J4_ANDROID_KEYSTORE_PASSWORD` | Base64 PKCS12 keystore with key alias `j4code`, and its password (`keytool -genkeypair -storetype PKCS12 -alias j4code -keyalg RSA -keysize 4096 -validity 36500`).                                                                                       |
| `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY`             | Optional failure notifications.                                                                                                                                                                                                                           |

macOS and Android only install an update signed by the same certificate or key as the installed app. Back up the `.p12`, the Android keystore and their passwords. If they are lost, users must reinstall by hand once from the next release (Android: uninstall first).

## When upstream changes break the rebrand

`rebrand.ts` fails the release, instead of shipping T3 branding, if something it replaces disappears or moves (the T3 mark in `T3Wordmark.tsx` or the DMG backgrounds, `DESKTOP_APP_ID`, `productName`), or if a T3 mark is left in the built app. When a Nitro pattern goes missing (its bundle ids, scheme, marks or T3 Connect entry points), only the Nitro jobs fail and the release ships without J4 Code Nitro. Update the matching pattern in `rebrand.ts`. To change the icons, edit the SVGs in `branding/` and run `branding/generate.sh`.
