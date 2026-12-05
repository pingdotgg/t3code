# Release Checklist

> For maintainers. Using T3 Code? See [docs/user](../user/).

## T3CodeJP fork releases

T3CodeJP is an unofficial fork. Its release repository is
[`YmSaki/t3codeJP`](https://github.com/YmSaki/t3codeJP/releases); upstream releases are not
fallbacks for a missing fork version. The upstream workflow below remains guarded to
`pingdotgg/t3code`. Fork releases use `.github/workflows/fork-release.yml` and do not
publish the upstream npm package, AUR packages, marketing site, or Discord announcements.

Publication is disabled unless the repository variable `T3CODEJP_RELEASE_PUBLISH` is
`true`. With it unset, scheduled runs skip and manual runs retain validated Actions
artifacts without creating a GitHub Release. By default, Stable and Nightly desktop releases
require macOS Developer ID signing and notarization and Windows Azure Trusted Signing (see
[Unsigned desktop releases](#unsigned-desktop-releases) for the explicit exception). Set the
Apple and Azure Actions secrets in the signing sections below, using fork-owned
credentials. Set the Actions variable `APPLE_TEAM_ID` to the fork's Apple team ID.
A signed build that uses Clerk or in-app browser passkeys needs a macOS provisioning
profile for `io.github.ymsaki.t3codejp`. The packager derives the Clerk passkey
domain from the fork's publishable key. To override it, set `CLERK_PASSKEY_RP_DOMAINS`
to a comma-separated list of fork-owned domains.
Preflight reports missing configuration by name and stops before any build starts.
Each macOS installer must contain a valid Developer ID signature for that team and a
stapled notarization ticket. The Windows verification runner checks the embedded
Authenticode signature of the installer that will be published.

To verify signing before enabling publication, dispatch `nightly` from `main` with
`validate_signing` enabled. This run performs signing and retains the results as Actions
artifacts without creating a release or updating the Nightly pointer. With publication
disabled and `validate_signing` off, manual runs build unsigned artifacts. Enable
publication after checking the fork's branding, installation and update paths, and
signatures. Release assets are written using the workflow token. Disabling publication
again stops subsequent publication and scheduled builds.

### Unsigned desktop releases

To publish Stable and Nightly desktop releases without signing credentials, set the
repository variable `T3CODEJP_RELEASE_SIGNING_MODE` to `unsigned`. Unset, empty, or
`required` keeps the signing requirement; any other value fails preflight. The run still
publishes the release, its updater manifests, and the Nightly pointer, but skips the
signing configuration gate and the signature checks. `validate_signing` is rejected while
the variable is `unsigned`.

- Windows: installs show a SmartScreen warning. Auto-update works and is checked against
  the SHA-512 in the updater manifest. An installation from a signed release only accepts
  updates signed by the same publisher, so do not switch a signed fork back to unsigned.
- Linux: AppImage auto-update works and is checked against the SHA-512 in the manifest.
- macOS: Gatekeeper blocks the first launch until the user allows it in System Settings.
  Auto-update does not work, because Squirrel.Mac requires a Developer ID signature; users
  must download new versions by hand. In-app passkeys are unavailable, because their
  entitlements are applied only when signing.

### Windows-only desktop releases

To release only the Windows desktop app, dispatch `fork-release.yml` with
`distribution=windows`, or set the repository variable `T3CODEJP_RELEASE_DISTRIBUTION`
to `windows` so tag pushes, scheduled Nightlies, and dispatches with an empty
`distribution` use it. The input wins over the variable; with both empty the run builds
`all`. Any other value fails preflight, so `T3CODEJP_RELEASE_DISTRIBUTION=cli` makes
tag pushes and scheduled runs fail.

A Windows-only run is a desktop release with the same channels, publication switch
(`T3CODEJP_RELEASE_PUBLISH`), Stable promotion, and signing mode as `all`. Because it
signs no macOS app, signing mode `required` checks only the Azure Trusted Signing
secrets, so a fork without Apple credentials can still publish it signed. It builds Windows
x64/ARM64 and the Linux x64/ARM64 CLI archives that Windows embeds as its WSL runtime.
The release contains the two installers, their blockmaps and merged `latest.yml` or
`nightly.yml` (Stable and Nightly only), the Windows and Linux CLI archives, installer
scripts, `t3code-release.json`, and `SHA256SUMS`.

Windows clients update from it as usual. A Windows-only Stable becomes GitHub's Latest
release and a Windows-only Nightly moves the Nightly pointer, but neither carries macOS
or Linux update metadata, so those clients find no update until the next `all` release.
The CLI installers and `t3 update` pick the newest release that has an archive for the
host, so macOS CLI installs skip it and keep the previous `all` release. It also lacks the macOS CLI archive that hosted Web deployment checks for, so preflight
rejects a published Windows-only release while `T3CODEJP_WEB_PUBLISH=true`; keep it off
while publishing Windows-only releases.

### Versions and channels

The fork has its own version sequence, starting at `1.0.0`, independent of upstream's
package versions. Stable tags are `vX.Y.Z`. Nightly and preview versions use
`X.Y.Z-nightly.YYYYMMDD.RUN` and `X.Y.Z-preview.YYYYMMDD.RUN`; their core previews the
next fork stable version. Do not add a fork suffix or build metadata to distinguish
installations: the repository and application identity provide that separation, while
the existing updater understands the stable/nightly version formats.

Manual stable promotion uses a published fork nightly on `main`, rather than whichever
commit happens to be newest when stable ships. An explicit stable tag identifies the
commit to build. Preview is the default manual channel. Its unsigned builds stay in a
draft with no update feed or updater manifests when publication is enabled. Otherwise
its files remain Actions artifacts. Never publish a preview draft by hand. Scheduled nightlies
keep the upstream new-commit and six-hour publication-gap checks.

### Standalone CLI releases

To release the server and its bundled Web client independently, manually run
`fork-release.yml` with `distribution=cli` (see
[Windows-only desktop releases](#windows-only-desktop-releases) for the repository default). It builds and smoke-tests macOS ARM64,
Linux x64/ARM64, and Windows x64/ARM64 archives without packaging desktop apps.
These CLI archives are unsigned (macOS uses an ad hoc signature); this operation
does not perform Developer ID signing, notarization, or Windows Trusted Signing.

CLI publication is separately disabled unless `T3CODEJP_CLI_RELEASE_PUBLISH=true`.
Keep it unset for artifact-only runs. Run `distribution=cli, channel=stable`
from reviewed `main`; this builds that exact commit, starting at 1.0.0 or the
next patch after the latest published Stable. The existing `version` input can
choose a newer Stable core. Preview builds may run on a branch and remain draft
or artifact-only. CLI-only Nightly is refused because its tags would also be
offered to desktop Nightly clients that require desktop update manifests.
All distributions share the `vX.Y.Z` version line, so a
CLI-only Stable consumes that version and later releases must advance it.

The CLI release includes all five archives, source-matched `install.sh` and
`install.ps1`, `t3code-release.json`, and `SHA256SUMS`. A partial matrix cannot be
published. CLI-only releases never replace GitHub's desktop Latest selection or
the desktop Nightly pointer and contain no desktop update manifests. Download
installers from the exact version's assets, rather than `releases/latest/download`.
CLI installers and `t3 update` discover versions through the paginated release
list. Desktop publication keeps its own signing requirements.

`fork-cli-validation.yml` builds test-only 1.0.0/1.0.1 archives on each target and
verifies fresh installation, unqualified updates, and retained synthetic data.
Linux also cold-installs through a real localhost SSH connection. Its release
index and archive mirror are loopback fixtures; passing it does not publish a
GitHub Release. The production publish switch and a public download remain the
maintainer's final release operation after review.

### Distribution boundaries

See [Install T3CodeJP](../user/install.md) for the user-facing downloads and
supported platforms. Release builds use these distribution paths:

| Surface            | Targets                                             | Distribution boundary                                                                      |
| ------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Desktop            | macOS arm64/x64, Linux arm64/x64, Windows arm64/x64 | Fork GitHub Release, with platform update metadata for Stable and Nightly                  |
| Standalone server  | macOS arm64, Linux arm64/x64, Windows arm64/x64     | CLI archives and `SHA256SUMS` in the same fork release; no npm publication                 |
| Bundled web client | Every server archive and desktop build              | Ships with that server's version                                                           |
| Hosted web client  | Stable and Nightly                                  | Requires fork-owned domains and authentication configuration before deployment             |
| Mobile             | iOS and Android                                     | Requires separate fork app identifiers, signing, store/EAS projects, and OTA configuration |

There is no macOS x64 CLI archive; this matches upstream's Node single-executable
restriction. A Windows build must embed the Linux CLI archive of the same version and
architecture for WSL. Publish neither desktop update metadata nor a hosted client
until every corresponding server archive, checksum, and platform smoke check is ready.
Installer scripts are release assets from that same source revision. Setup commands
use the client's exact version instead of a mutable script on `main`.

Hosted web, mobile distribution, and fork-owned Connect infrastructure are separate
configuration prerequisites, not services inherited from the official app. Do not use
`.env.example` as production credentials. An unconfigured fork build must leave Connect
disabled; enabling it requires an explicit fork Clerk and relay configuration. Client
tracing is optional and must not require Axiom credentials while disabled.

Set these three GitHub Actions repository variables for the fork's hosted Web, Desktop, and CLI builds:

- `T3CODE_WEB_ROUTER_URL` is the HTTPS origin users visit, such as `https://app.example.com`.
- `T3CODE_WEB_LATEST_DOMAIN` is the Stable deployment's hostname.
- `T3CODE_WEB_NIGHTLY_DOMAIN` is the Nightly deployment's hostname.

Leave `T3CODE_DISTRIBUTION` unset or set it to `fork`. Use distinct fork-owned domains
and set all three together. With all three unset, direct pairing and the server-bundled Web
client work, and new hosted links are unavailable. A release that publishes hosted Web
requires all three domains. Rebuild Desktop and CLI when the origins change.
The router is also the origin used for copied thread and prompt links. Rebuild
mobile when the router's hostname changes. Its iOS and Android link associations
are part of the native build and need matching files on the fork's hosted domain.
See [Hosted Web and server runtime overrides](./connect-setup.md#hosted-web-and-server-runtime-overrides)
for the CLI sign-in paths and the local-development override.

Create a fork-owned Vercel project with root directory `apps/web` and Node.js
24.x. Set the project's Install Command override to the `installCommand` in
[`apps/web/vercel.ts`](../../apps/web/vercel.ts) so Vercel can install with Vite+
before compiling the TypeScript configuration. Add the three domains to the
project and configure their DNS. Set the GitHub Actions
secrets `T3CODEJP_WEB_VERCEL_TOKEN`, `T3CODEJP_WEB_VERCEL_ORG_ID`, and
`T3CODEJP_WEB_VERCEL_PROJECT_ID`. To enable Connect, set the
[fork's Clerk and relay repository variables](./connect-setup.md#t3codejp-production).

Set the repository variable `T3CODEJP_WEB_PUBLISH=true` to deploy automatically
after a fork Stable or Nightly GitHub Release succeeds. For initial deployment,
a retry, or a rollback, run **Deploy fork hosted Web** from `main` with the
published release tag. The workflow checks for all CLI archives, installer
scripts, release metadata, and checksums, then builds the Web client from the
release commit. After the Vercel build succeeds, Stable updates the Stable
domain and router. Nightly updates its own domain.

### Fork mobile builds and updates

Use the `fork-android` EAS profile for a signed APK and the `fork-ios` profile
for TestFlight. These builds use `io.github.ymsaki.t3codejp` and the
`t3codejp` URL scheme. The upstream app can stay installed alongside the fork.
Keep the fork's Android signing key for later APK updates.

Create a fork-owned EAS project with slug `t3codejp`. Set
`T3CODE_MOBILE_EAS_OWNER` and `T3CODE_MOBILE_EAS_PROJECT_ID` in the
build environment and in the fork EAS project's production environment. For iOS,
set `T3CODE_MOBILE_APPLE_TEAM_ID` to the signing team's ID and select the fork's
App Store Connect record when submitting. If Connect is configured, set
`T3CODE_MOBILE_CLERK_DOMAIN` to the fork's Clerk hostname for iOS associations.

From `apps/mobile`, build Android with `eas build --platform android --profile fork-android`
and distribute the resulting APK. Build iOS with `eas build --platform ios --profile fork-ios`,
then submit the resulting build with `eas submit --platform ios --profile fork-ios --id <build-id>`.
Set `T3CODE_MOBILE_VERSION` for the intended public version. Use the fork App Store Connect
record and add the build to its TestFlight group.

For the fork Web deployment, set `T3CODE_MOBILE_APPLE_TEAM_ID` and
`T3CODE_MOBILE_ANDROID_CERT_SHA256` in the Vercel build environment. The Android
value is the colon-delimited SHA-256 fingerprint of the key that signs the APK
users receive. The Web build publishes link associations for the fork's production
app; a platform without signing settings keeps its links in the browser.

For JavaScript-only changes, use `eas update --environment production --channel production`
against the fork project with the same build settings.
The fingerprint policy delivers updates to matching native builds. Build and distribute a
new APK or TestFlight build when native configuration changes. Local fork builds without
an EAS project have OTA disabled.

### Installation identity and existing data

The fork's application ID is `io.github.ymsaki.t3codejp`, its URL scheme is
`t3codejp`, and its default production home is `~/.t3codejp`. `T3CODE_HOME` and
`--home-dir` remain explicit overrides. Development worktrees keep their isolated
`.t3` directory. Avoid setting a shared home when running official and fork builds
side by side.

The fork does not automatically import the official app's Electron profile or
`~/.t3/userdata`. Keep the official installation and a stopped, complete backup before
trying an explicit migration. Do not point a fork at the only copy of official data.
Copying a database alone omits settings, secrets, attachments, and other stored files;
an active SQLite database may also have uncheckpointed WAL contents. Migration must
use a consistent snapshot or a copy taken after the owning applications and services
have stopped. Verify threads, settings, provider credentials, and reconnection using
the copy before relying on it. Signing into a fork Connect account does not migrate an
official Connect account or its linked environments.

### Compatibility and recovery

Check both upgrade orders when shipping a client and server separately. Record
the two build versions, connection mode, and protocol in the release evidence.
For a matching protocol, pair and read a saved thread over each connection mode
the release supports. A matching protocol allows a connection but leaves
individual features and update routes to be tested.

| Combination                                                                            | Release check                                                                                                                     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Desktop with its bundled server                                                        | Start the packaged app and open a saved thread.                                                                                   |
| Bundled web with its matching server                                                   | Pair in a fresh browser session and open a saved thread.                                                                          |
| Fork desktop, web, or mobile with a different fork server version on the same protocol | Check older client with newer server and newer client with older server. Repeat for Stable and Nightly when both are available.   |
| Client and server on different protocols                                               | Verify the client points to the side that needs updating. A protocol-2 server returns HTTP 426 to a protocol-1 WebSocket request. |
| Upstream and fork on the same protocol                                                 | Record any direct connection results as interoperability checks. Each product has its own release and Connect configuration.      |

For a desktop or standalone server release, test the
[restore steps](../user/updating.md#restore-a-previous-version-and-its-data)
with a stopped home that contains threads, settings, and attachments. Keep the
previous installer or archive and verify the restored version reads the same
data before reconnecting clients. Keep the updated home separately and check
that it still contains work done since the backup. When a release adds a database migration,
check that the older runtime's service preflight refuses the upgraded database
and accepts the restored backup. Check a failed download separately, while the
previous service is still running.

Hosted web recovery should redeploy the last build that passed the server
compatibility checks. Try a fresh tab against the restored deployment. For
mobile, verify that the bundled web client remains usable while a compatible
native build is prepared. Track production recovery for these paths with the
[hosted web deployment](https://github.com/YmSaki/t3codeJP/issues/49) and
[mobile distribution](https://github.com/YmSaki/t3codeJP/issues/50).

## Upstream release workflow reference

The remaining sections describe upstream's unified stable and nightly release workflow.
Their upstream domains, credentials, npm publication, and deployment instructions do
not configure a T3CodeJP release.

Beta is the product label, not a release channel or version suffix. Release channels
remain stable and nightly. To ship 0.1.0 Beta, use `channel=stable` and
`version=0.1.0`. Removing the Beta label later is a branding change independent of
the version.

## What the workflow does

- Workflow: `.github/workflows/release.yml`
- Triggers:
  - manual `workflow_dispatch` with `channel=stable`, the normal way to ship stable. Stable
    and nightly dispatches must select `main`; preview may select any branch. The channel defaults
    to preview so an omitted selection cannot publish a stable release.
  - push tag matching `v*.*.*` for a stable release of an explicit commit
  - scheduled nightly check every 30 minutes
  - manual `workflow_dispatch` with `channel=nightly`
  - manual `workflow_dispatch` with `channel=preview`, the maintainers' test train. It exercises the release flow up to a draft release (build, sign, notarize, smoke) for a commit that end users must never receive, which is how an unmerged branch or a risky change gets a real release run before it lands. It builds the triggering commit with nightly's versioning under the `preview` prerelease identifier (`0.0.41-preview.<date>.<run>`) and leaves its GitHub prerelease as a draft. It publishes nothing to npm. It stays a draft because a draft has no git tag, and published preview tags hide nightlies from the updater (see [Update feed](#update-feed)). Do not publish a preview draft by hand. Preview is not on the schedule, its desktop builds carry no update feed, and no updater manifest (`latest*.yml`, `nightly*.yml`, blockmaps) is attached, so a stable or nightly install cannot be offered one. The only ways onto a new preview are by hand: the draft release, which maintainers can open, and the run's Actions artifacts. A draft's files are not public, so `T3CODE_CHANNEL=preview` and `t3 update --channel preview` see only previews published before this rule, and a fresh `npx t3@preview` fails while npm's `preview` dist-tag names a draft. Rebase a branch onto `main` before dispatching a preview from it. The run uses the branch's own `release.yml`, and an older copy publishes the preview with a tag. The release itself is named as a maintainer test build and its body is a warning rather than generated notes: a changelog of unmerged branch history is not a changelog, and nightly and stable notes are unaffected because each series resolves its previous tag within its own channel. The hosted web app, AUR, and Discord announcements are skipped. Keep it; it costs nothing when idle.
- A manual stable release builds the commit of the latest published nightly, not `main` HEAD.
  Nightly is the release candidate: verify the nightly, then promote it. Merges to `main` keep
  landing while you verify and never leak into the stable build.
  - The version defaults to the one the nightly previewed (`0.0.39-nightly.*` ships as `0.0.39`).
    Pass the `version` input to override it, for example for a minor bump.
  - The stable tag is created on the nightly's commit when the GitHub Release is published.
  - Pushing a `vX.Y.Z` tag by hand still works and builds exactly the tagged commit. Use it when
    the commit to ship is not the latest nightly, such as a cherry-picked fix on a release branch.
- Runs lint, typecheck, and tests alongside artifact builds. Publishing waits for every check.
- Reads the shared production T3 Connect relay URL and Clerk client configuration before packaging clients.
- Builds the platform-independent JS (server bundle, web client, Electron main) once in the `build_bundle` job and hands it to every platform job as the `js-bundle` artifact; the platform jobs only package it, so no runner rebuilds it.
- Builds six desktop artifacts in parallel for both channels, each as its own job (`desktop_<platform>_<arch>`, one call of `release-desktop.yml`), gated only on the bundle. macOS and Linux targets build on hardware of their own architecture. Both Windows targets build and sign (with jsign) on a Linux runner, which packages faster than Windows runners, and a Windows job of the target's architecture (`windows-2025` or `windows-11-arm`, the `verify_runner`) runs the packaged natives and the CLI archive. The Windows jobs embed the same-arch Linux CLI archive as the WSL runtime and wait for that artifact partway through, not for the whole Linux job:
  - macOS `arm64` DMG
  - macOS `x64` DMG
  - Linux `x64` and `arm64` AppImage and `.deb`, from one electron-builder run. The `.deb` updates in the app through electron-updater, which installs it with `dpkg`.
  - Windows `x64` and `arm64` NSIS installer
- Opens the packaged Linux x64 AppImage (under Xvfb) and macOS arm64 DMG against a seeded database and opens a thread (`scripts/smoke-desktop-app.ts`). A build whose backend or bundle cannot start fails here, so nothing is published. The database in `scripts/fixtures/desktop-launch` is an old snapshot on purpose: the packaged server must migrate it forward, as it does for upgrading users. Do not regenerate it on schema changes.
- Publishes one GitHub Release with all produced files.
  - Stable tags with a suffix after `X.Y.Z` (for example `1.2.3-alpha.1`) are published as GitHub prereleases.
  - Only plain stable `X.Y.Z` releases are marked as the repository's latest release.
  - Nightly runs are always GitHub prereleases and never marked latest.
  - Automatically generated release notes are pinned to the previous tag in the same channel, so stable compares to the previous stable tag and nightly compares to the previous nightly tag.
  - The release job's **Write release notes** step (`scripts/generate-release-notes.ts`) builds the body: a computed header line, a short summary from `gpt-6.1-terra`, and GitHub's generated list folded under `<details>`. It needs the `OPENAI_API_KEY` secret. The desktop update popover shows up to seven highlights and the number of other fixes and performance improvements. Mobile-only commits count toward release totals but cannot be highlights. The offered release's age comes from the update feed's `releaseDate`. The nightly Discord post shows the part above `<details>`. If summary generation fails, the release uses GitHub's generated notes.
- Includes Electron auto-update metadata (for example `latest*.yml`, `nightly*.yml`, and `*.blockmap`) in release assets.
- Builds a self-contained CLI archive per platform (`t3-<version>-<platform>-<arch>.tar.gz`, `.zip` on Windows) in the same job as that target's desktop artifact and attaches them to the GitHub Release with a `SHA256SUMS` file, on every channel, for five targets: macOS arm64, Linux x64 and arm64, Windows x64 and arm64. Every archive is smoke-tested on hardware of its own architecture, and every one but the Windows archives is also built and signed there. There is no macOS x64 archive: Node single-executables are unsupported on x64 macOS (the SEA docs list macOS as arm64 only) and the binary segfaults on start; the x64 desktop app is Electron and unaffected.
  - The archive holds the server as a Node single-executable (`scripts/build-cli-archive.ts`), so unpacking it needs neither Node, npm, nor a compiler. It is the only form in which T3 Code manages a runtime: the desktop's SSH environments, the boot service, `t3 update`, and the install scripts all download and verify this archive against `SHA256SUMS`. The `t3` npm package exists for people who run `npx t3` or `npm install -g t3` themselves, and it downloads this same archive too; nothing in the product installs from npm. The `curl | sh` installers are `scripts/install.sh` and `scripts/install.ps1`; the marketing site copies them into its `public/` at build time (`apps/marketing/scripts/stage-install-scripts.mjs`) and serves them at `t3.codes/install.sh` and `/install.ps1`.
  - The root `package.json` pins `engines.node` to the exact Node version used by development, CI and standalone executables. Keep it exact: cross-target builds download that version, and native executable builds reject a different host Node version. TEMPORARY: Linux arm64 executables build only on a Linux arm64 host and are injected with postject, because Node's `--build-sea` output cannot load on 16 or 64 KiB page kernels. Revert when [nodejs/node#67048](https://github.com/nodejs/node/issues/67048) is fixed. Runtime changes need a new T3 release version because installed runtimes are cached by that version.
  - macOS archives are signed with the Developer ID certificate and notarized when the Apple secrets are present (ad hoc otherwise, which still runs from `curl`/`tar` installs). Windows executables use the same Azure Trusted Signing setup as the installer. Every native addon in the macOS archive is signed too, since the hardened runtime refuses unsigned libraries.
  - Each archive is extracted and executed (`scripts/smoke-cli-archive.ts`) on its build runner, or on the `verify_runner` for Windows.
- After the GitHub Release is published, publishes the `t3` npm package with OIDC trusted publishing from the same workflow file. It is only a launcher (`scripts/npm-launcher/t3.mjs`): on first run it downloads its exact version's CLI archive from the GitHub Release, verifies it against `SHA256SUMS`, and unpacks it into `<T3 home>/runtime/versions/<version>`, the layout the install scripts and `t3 update` share. The executables are not on npm. They used to be, as `@t3code/t3-<platform>-<arch>` optional dependencies, but npm's publish-time scanning held those 80-250 MB packages back for up to an hour after the launcher was live, and every install in that window got a launcher with no executable. Those packages stay on npm at their old versions and get no new ones. Because the launcher reads from the release, `publish_cli` runs after `release`, never before.
  - stable releases publish npm dist-tag `latest`
  - nightly releases publish npm dist-tag `nightly`
  - preview releases publish nothing to npm
  - one-time setup: package `t3` needs a trusted publisher registered for this workflow file (see below).
- Builds the hosted web app on Vercel while the desktop jobs run, and makes it live only after a release is published:
  - stable releases are aliased to the `latest` hosted app channel
  - nightly releases are aliased to the `nightly` hosted app channel
- Signing is optional and auto-detected per platform from secrets.

## Pull request macOS previews

The `preview:mac` workflow is designed to publish a signed, notarized Apple Silicon DMG with T3 Connect enabled
to the rolling `desktop-preview` prerelease, and works for fork PRs. The label is a one-shot request
for the commit it is applied to: the trusted workflow removes it once the build is in hand, and later
pushes do not build until a maintainer applies it again. Every signed preview is therefore a
per-commit maintainer decision, which matters because the result carries the Developer ID signature.
Vouching a contributor lets their labeled commits be signed; it is not a standing grant. The build is
split so the Developer ID certificate never shares a job with PR code:

- `.github/workflows/desktop-macos-preview.yml` runs on `pull_request` with no secrets and builds
  only the JS bundle from the PR (the same `js-bundle` artifact `release.yml` produces).
- `.github/workflows/desktop-macos-preview-publish.yml` runs on `workflow_run` from `main`. It
  refuses unless the PR is open, still labeled, its head is the built commit, and the author is a
  bot, a collaborator, or listed in `.github/VOUCHED.td` (read from the default branch, so a PR cannot vouch
  for itself). It then packages and signs the bundle through `release-desktop.yml` checked out at
  `main`, so packaging, native helpers, and the Electron/desktop dependencies come from `main`, not
  the PR. The signer reads the version and requires all four public T3 Connect identifiers as
  active assignments in the PR's `.env.example`, so the passkey entitlement matches the bundle.
  With the T3CodeJP template copied verbatim, the bundle has Connect disabled and the signing
  job fails at **Resolve preview version and public configuration**. A PR that changes
  packaging must use the `channel=preview` release train above instead.

Before handing the bundle to the signing runner, the trusted workflow validates its ZIP entries
and accepts only regular files under `server/dist` and `desktop/dist-electron`, plus the directory
entries that lead to those roots. The artifact cannot
overwrite packaging code or installed dependencies. The bundle is copied into the app, never executed,
on the signing runner. The
`pull_request_target` cleanup job in the publish workflow removes the download when the PR closes, or
when the label is removed by hand before a build consumed it, and never checks out PR code.

## Required release credentials

Stable releases require these GitHub Actions secrets in addition to the platform and deployment
credentials documented below:

- `RELEASE_APP_ID`
- `RELEASE_APP_PRIVATE_KEY`

The finalize job uses them to commit and push aligned package versions to `main` as the Release App.
GitHub Release publication uses the repository-scoped workflow token so it has a rate-limit quota
independent from the shared Release App installation.

## T3 Connect relay deployment

The relay is a shared control plane versioned separately from client releases. Stable and nightly
client builds must point at the same relay so users see the same linked environments when switching
release channels.

For T3CodeJP, follow the [fork Connect setup](./connect-setup.md#t3codejp-production) for relay
deployment and build inputs. The upstream release flow below uses a different configuration
source.

Upstream's `.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` on every push to `main`. Stable
and nightly releases read the relay URL and Clerk client configuration from the existing
`production` GitHub Actions environment before building desktop, CLI, or hosted web artifacts. That
environment admits only `main` and `v*` tags, so preview releases, which may run from any branch,
take the same public identifiers from `.env.example`; keep it in step with the `production` values.
Every channel reads the relay client tracing config from Alchemy state with the repository-level
`CLOUDFLARE_API_TOKEN`, so moving that token into `production` would break preview releases.

Required repository variables shared by relay deployments:

- `CLOUDFLARE_ACCOUNT_ID`
- `PLANETSCALE_ORGANIZATION`
- `AXIOM_ORG_ID`

Required repository secrets shared by relay deployments:

- `CLOUDFLARE_API_TOKEN`
- `PLANETSCALE_API_TOKEN_ID`
- `PLANETSCALE_API_TOKEN`
- `AXIOM_TOKEN`

Required `production` environment variables:

- `RELAY_API_ZONE_NAME`
- `RELAY_TUNNEL_ZONE_NAME`
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_AUDIENCE`
- `CLERK_JWT_TEMPLATE`
- `CLERK_CLI_OAUTH_CLIENT_ID`
- `APNS_ENVIRONMENT`
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_BUNDLE_ID`

Optional `production` environment variables:

- `RELAY_DOMAIN` when overriding the derived `relay.<RELAY_API_ZONE_NAME>` domain
- `RELAY_TUNNEL_CLEANUP_MODE` with `off`, `dry-run`, or `enabled`. Missing and blank values use
  `off`.
- `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` with the same values, for tunnels whose host never registered
  recovery. Missing and blank values use `off`.

Required `production` environment secrets:

- `CLERK_SECRET_KEY`
- `APNS_PRIVATE_KEY`

Optional `production` environment secrets:

- `T3CHAT_LINK_SECRET` for the T3 Chat account link. It must match
  `T3CODE_LINK_SECRET` on T3 Chat.

After changing a variable or secret, run the **Deploy T3 Connect relay** workflow manually from
`main` with **force** unchecked. Alchemy compares the values the Worker reads and redeploys it when
one changed. Check **force** only to redeploy resources with no detected change.

The account-scoped repository credentials are consumed by Alchemy while provisioning relay stages; they
are not bound into the relay Worker. The production deployment uses an Axiom personal access token,
so `AXIOM_ORG_ID` must accompany `AXIOM_TOKEN`. The `prod` stage owns the retained PlanetScale
database. Local personal stages provision isolated branches from it and are never deployed by CI.
Production adopts the configured relay API and tunnel DNS zones as retained Cloudflare resources.
Personal stages reference the production-owned zones.

Developers deploy personal stages locally:

```sh
vp run --filter t3code-relay deploy -- --stage "$USER" --env-file .env.local
```

A same-repository PR labeled `relay:preview` deploys stage `pr-<number>` through
`.github/workflows/relay-preview.yml`, after approval in the `relay-preview` environment. Removing the
label or closing the PR runs `.github/workflows/relay-preview-cleanup.yml`, which destroys the stage
and sweeps its managed tunnels and DNS records. A nightly run destroys stages of closed labeled PRs
whose teardown failed. Fork PRs get no preview.

### Managed tunnel cleanup rollout

Keep `RELAY_TUNNEL_CLEANUP_MODE=off` for the first production deploy. That deploy applies the
nullable allocation migration and adds the recovery endpoints. Web and mobile clients need no
coordinated release. CLI and desktop server builds must reach users before cleanup is enabled,
because those builds register recovery and replace a deleted tunnel after wake.

1. Deploy the relay and migration with cleanup `off`.
2. Release the server build and confirm current hosts register recovery. Older hosts stay marked
   legacy and are only candidates under the legacy switch below.
3. Set `dry-run`, run a relay deploy, and read the sweep counters (`scanned`, `wouldDelete`,
   `skippedLegacy`, `skippedOrphan`, `failed`, `truncated`) across several sweeps. Each sweep records
   them, and the active `mode`, as `relay.managed_endpoint_reaper.*` attributes on its
   `relay.managed_endpoint_reaper.sweep` span in Axiom.
4. Run the disposable-host canary below.
5. Set `enabled` only after the canary recovers without a server restart.

The job runs every five minutes with a five-minute grace period for tunnels that lost their
connector, so a candidate is usually removed five to ten minutes after it goes down. Tunnels that
never connected wait an hour. One sweep attempts at most 100 deletions, so a backlog takes longer.
Changing `RELAY_TUNNEL_CLEANUP_MODE`, including turning cleanup off during an incident, needs a relay
deploy without force. Confirm the new `mode` on the next sweep span.

To roll back, set cleanup to `off` and run a relay deploy before downgrading any host. Keep the
recovery endpoints deployed while current server builds are in use. The nullable columns can stay.

### Legacy tunnel cleanup

A legacy tunnel belongs to a host that never registered recovery, usually one that went offline
before the recovery build shipped. `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` deletes these once Cloudflare
reports them down, or never connected, for more than 7 days. It is independent of
`RELAY_TUNNEL_CLEANUP_MODE`, and every other check still applies.

A deleted legacy tunnel keeps its allocation, so its hostname is kept. When the host comes back:

- On a build with recovery, the connector is rejected and the host requests a replacement tunnel at
  the same hostname.
- On an older build with a CLI link, startup provisions a new tunnel.
- On an older build linked from web or mobile, the host stays offline until T3 Code on that computer
  is updated.

Ship the web and mobile builds that show the offline reason before enabling legacy cleanup, so a
user whose host is affected sees what to do. The relay adds the `tunnel_released_at` allocation
column in its first deploy with this change; the legacy switch stays `off` until you set it.

1. Run `vp run --filter t3code-relay tunnels:census` with a read-only Cloudflare token. It counts
   tunnels in every relay stage. The reaper only sees its own stage's tunnels, so clean up the rest
   by hand.
2. Set the legacy mode to `dry-run`, deploy, and read `wouldDeleteLegacy`, `legacyOver30Days`,
   `totalDown`, and `totalInactive` on the sweep spans for a day. `wouldDeleteLegacy` counts only the
   tunnels a sweep inspected, at most 500 per status. `totalDown` and `totalInactive` are Cloudflare's
   counts of this stage's tunnels down for over five minutes and never connected for over an hour.
   They include ones the reaper skips, so they are an upper bound on the backlog. The share of `wouldDeleteLegacy` in each sweep's `scanned` estimates how
   much of that total is eligible.
3. Run the legacy steps of the disposable-host canary below.
4. Before enabling, confirm the web and mobile builds that show the "update T3 Code on that computer"
   message are live. Without them, a user whose older host lost its tunnel only sees it as offline.
5. Set the legacy mode to `enabled`. One sweep deletes at most 100 tunnels, four at a time, and
   stops starting new deletions after 90 seconds. A backlog of 20,000 takes about 17 hours if each
   sweep finishes its 100. Watch `deletedLegacy`, `attempted`, `failed`, and `truncated`. An
   `attempted` well under 100 with `truncated` set means the sweep stopped early: either the time
   budget ran out or Cloudflare rate-limited a deletion. The counters don't say which; the relay
   logs a warning with the Cloudflare error for each failed deletion.

In Axiom, filter the relay traces dataset on `name == "relay.managed_endpoint_reaper.sweep"` and
chart the `attributes.custom.relay.managed_endpoint_reaper.*` fields over time.

Set the legacy mode back to `off` and deploy if any of these happen:

- `failed` stays above a few per sweep. Read the warning log for the Cloudflare error.
- Users report an environment that is offline with the update message after they have updated T3
  Code on that computer and restarted it.
- Relay request errors rise while sweeps run. Deletions share the Postgres connection pool with
  request handlers.

Turning the legacy mode off stops new legacy deletions; `RELAY_TUNNEL_CLEANUP_MODE` keeps deleting
tunnels of hosts with recovery while it is `enabled`. Deleted tunnels stay deleted; their hosts
recover as described above.

### Disposable-host canary

This test has not been run against a real Cloudflare account. Run it against a disposable relay
stage, test Cloudflare account, disposable host, and disposable T3 home. Keep production cleanup at
`off` or `dry-run` until it passes. Do not stop a daily-use T3 server.

1. Deploy the disposable stage with cleanup `dry-run`. Link a first disposable environment through
   web or mobile settings and confirm its tunnel is healthy and recovery is registered.
2. Stop that host and restart the same T3 home on a different local port. Confirm the public
   hostname reaches the new port and sends nothing to the old one.
3. Link a second disposable environment with a server build that predates recovery registration.
   Capture its managed `cloudflared` child PID, confirm it belongs to that host, and pause only that
   child with `kill -STOP <legacy-pid>`. Wait until Cloudflare reports it down for over five minutes.
4. Capture the first environment's `cloudflared` child PID from its server logs, confirm ownership,
   and pause it with `kill -STOP <first-pid>`. Wait until Cloudflare reports it down for over five
   minutes.
5. Confirm dry-run counts the first tunnel in `wouldDelete` and the second in `skippedLegacy`.
6. Set cleanup `enabled` on the disposable stage and deploy. Confirm in the test Cloudflare account
   that the first tunnel is deleted and the legacy tunnel still exists.
7. Resume the first child with `kill -CONT <first-pid>`. Confirm the running server detects the
   repeated rejection, requests recovery, and becomes reachable at the same hostname without a
   restart.
8. Resume the legacy child with `kill -CONT <legacy-pid>` and confirm its tunnel reconnects.
9. Repeat with a physical sleep and wake cycle on a disposable laptop before broad rollout.

Legacy cleanup, on the same disposable stage:

10. Set `RELAY_LEGACY_TUNNEL_GRACE_MINUTES=10` and the legacy mode to `dry-run`, then deploy. The
    override shortens the 7-day grace period and is ignored on `prod`. Pause the legacy child again
    and wait until Cloudflare reports it down for over ten minutes.
11. Confirm the sweep counts it in `wouldDeleteLegacy`, then set the legacy mode to `enabled` and
    deploy. Confirm the legacy tunnel is deleted and its allocation row remains.
12. With the legacy host still on its old build, resume the child. A CLI-linked host provisions a
    new tunnel on its next restart; a web- or mobile-linked host stays offline.
13. Update that host to the current build and start it. Confirm it requests recovery and is
    reachable at the same hostname.
14. Remove `RELAY_LEGACY_TUNNEL_GRACE_MINUTES` from the disposable stage.

## Marketing site deployment

On nightly releases, the release workflow builds the same commit as a staged
production deployment of the marketing site's Vercel project while the desktop
jobs run, and promotes it with `vercel promote` after the release is published.
Stable releases do not deploy the marketing site because they can promote an
older nightly commit.

The job looks up the `t3code-marketing` project using the existing `VERCEL_TOKEN`
and `VERCEL_ORG_ID` secrets. It also respects the optional `VERCEL_TEAM_SLUG`
variable. The Vercel project's root directory must be `apps/marketing`.
Git deployments remain disabled in `apps/marketing/vercel.ts`.

## Mobile TestFlight and store releases

Merges to main publish compatible OTAs and build iOS prereleases with the `testflight`
profile at version `3.0.0`. Build numbers increment automatically. The committed app
version remains the App Store release version; Android keeps using that version.

To release iOS, dispatch **Mobile EAS Production** with `mode=build`,
`profile=production`, `platform=ios`, and the intended version, such as `2.0.1`.
The workflow commits and pushes the version before building and uploading it.
Select that build in App Store Connect for App Store review.

To force a TestFlight rebuild, select `profile=testflight`, `platform=ios`, and
leave the version blank. Submit the first `3.0.0` build for external beta review
in App Store Connect. Later builds may still require review; uploads alone do
not guarantee external approval. TestFlight builds expire after 90 days.

Both release and TestFlight binaries receive compatible production-channel OTAs,
separated by their major-version fingerprints. Manual `mode=update` uses the
selected profile's version. Before releasing `3.0.0` to the App Store, advance
`build.testflight.env.T3CODE_MOBILE_VERSION` in `apps/mobile/eas.json` to the next
unreleased major and get its first beta build approved.

## Android APK mirror

`.github/workflows/mobile-android-apk.yml` checks the Google Play Alpha closed-testing
track hourly. Each new beta gets one `android-beta-<build-number>` prerelease
containing its APK. Unchanged checks publish nothing, and interrupted draft
uploads resume on the next check.

Normal Nightly releases include the newest processed internal-testing APK available
when the release publishes. Internal builds do not create separate Android releases.
If Play credentials or a processed APK are unavailable, or the download takes more
than five minutes, the Nightly can still publish without an APK. Android submissions
continue to go to internal testing; promote a build to Alpha to publish it as a beta.

The APK is the universal APK Play generates and signs from the
uploaded bundle, so no signing key lives in GitHub. The job skips itself until
`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` holds a Play service account key with the "Release to
production, exclude devices, and use Play App Signing" permission, which downloading generated
APKs requires. The job reads tracks without opening a Play edit, so it can share the service
account EAS Submit uses.

## Hosted web app release deployment

The hosted app is intentionally not deployed by Vercel's Git integration. The
web project disables automatic Git deployments in `apps/web/vercel.ts` via
`git.deploymentEnabled: false`. `.github/workflows/release.yml` builds the web
app with Vercel CLI as a staged production deployment (`--skip-domain`) while
the desktop jobs run, and aliases the channel domains to it after the GitHub
Release succeeds.

Required GitHub Actions secrets:

- `VERCEL_TOKEN`
- `VERCEL_ORG_ID`
- `VERCEL_PROJECT_ID`

Optional GitHub Actions variables:

- `VERCEL_TEAM_SLUG`: overrides the Vercel CLI scope when the team slug is preferred over the `VERCEL_ORG_ID` secret.
- `T3CODE_WEB_ROUTER_URL`, `T3CODE_WEB_LATEST_DOMAIN`, `T3CODE_WEB_NIGHTLY_DOMAIN`: all three together, fork-owned. Without them the build has no hosted Web; it never falls back to the official domains.

Required Vercel domains:

- `app.t3.codes`: the router domain users open, updated by stable releases.
- `latest.app.t3.codes`: channel alias updated by stable releases.
- `nightly.app.t3.codes`: channel alias updated by nightly releases.

The router domain uses `apps/web/vercel.ts` routes. Users opt into a channel by
visiting `/__t3code/channel?channel=latest` or
`/__t3code/channel?channel=nightly`; the router stores the
`t3code_web_channel` cookie and rewrites future requests on `app.t3.codes` to
the matching channel alias.

The release deploy job rewrites release package versions before upload so the
hosted app's About panel renders the release version. Stable deploys alias the
same deployment to both the `latest` channel and the router domain so the router
rules stay current. Nightly deploys only alias the `nightly` channel. The job
also passes `VITE_HOSTED_APP_CHANNEL=latest|nightly`, which renders the hosted
update track selector in the About panel. Changing the selector navigates
through `/__t3code/channel` on the router domain so the user's channel cookie is
updated before redirecting to the hosted app root.

One-time Vercel dashboard setup:

1. Confirm the web project root directory remains `apps/web`.
2. Add the three domains above to the web project.
3. Disable automatic Git deployments in the dashboard if desired; the committed
   `vercel.ts` setting is the source-of-truth, but disconnecting Git in the
   dashboard is also safe.
4. Run one stable release deployment, or manually alias the current stable
   deployment, so `app.t3.codes` points at a deployment containing the router
   rules in `apps/web/vercel.ts`. Future stable releases keep this alias current.

## Nightly builds

- Workflow: `.github/workflows/release.yml`
- Triggers:
  - scheduled check every 30 minutes
  - manual `workflow_dispatch` with `channel=nightly`
- Automatic nightlies require new commits and at least six hours since the last nightly was published, including manual nightlies.
- To pause automatic nightlies, run `gh variable set PAUSE_NIGHTLY -b true -R pingdotgg/t3code`. Scheduled runs then skip. Stable, preview, and manual nightly runs are unaffected. Resume with `gh variable delete PAUSE_NIGHTLY -R pingdotgg/t3code`.
- Manual nightlies bypass the time and change checks. Nightly runs remain serialized. Scheduled runs wait for an active nightly to finish, then check the publication gap before building.
- Runs the same desktop quality gates and artifact matrix as the tagged release flow.
- Publishes a GitHub prerelease only:
  - current tag format: `vX.Y.Z-nightly.YYYYMMDD.<run_number>`
  - `nightly-v...` is accepted only as a legacy previous-nightly tag
  - release name includes the short commit SHA
  - `make_latest` is always `false`
- Uses the next stable patch version as the nightly base. For example, `0.0.17` produces nightlies on `0.0.18-nightly.*`.
- Publishes Electron auto-update metadata to the dedicated `nightly` updater channel, so desktop users can opt into that track independently from stable.
- Publishes the `t3` npm launcher to the `nightly` npm dist-tag using the same nightly version.
- Does not commit version bumps back to `main`.

## Server self-update release invariant

Connected servers update to the client's exact version, not to an npm dist-tag. Servers that update
themselves download that version's CLI archive from the GitHub Release; servers run through npm are
handed a `t3@<version>` command to run. Every released client version must therefore have its
release archives, and then its npm launcher, available before users can receive that client.

The workflow enforces this ordering:

1. `release` publishes the GitHub Release with the CLI archives and `SHA256SUMS`. Stable and
   nightly upload to a draft and publish only after all assets are attached, so a new version in the
   desktop update feed already has its archives. **Update everything** relies on this to update
   background-service hosts before npm has the version. Rerunning `release` after publication
   replaces assets in a public release, so service updates can fail until the upload finishes.
2. `publish_cli` publishes the `t3@<version>` launcher, which downloads from that release, on
   stable and nightly. A preview stays a draft and publishes no launcher.
3. `deploy_web` depends on both before moving the hosted channel to the new client.
   `build_web` builds that client earlier with `vercel deploy --prod --skip-domain`, which
   leaves the custom domains alone but moves the project's own `*.vercel.app` production
   hostname. That hostname is behind Vercel SSO, so users only get the client through the
   custom domains.

Desktop auto-update reads the GitHub Release directly, so a desktop client can see the new version
a few minutes before `t3@<version>` is on npm. Only the copied manual command for npm-run servers
depends on npm, and it works once `publish_cli` finishes.

Preserve these dependencies when changing the release graph. Publishing a client first would leave
the **Update server** action targeting a package version that does not exist yet.

For a release smoke test, confirm `npm view t3@<version> version` returns the expected version, then
connect the new client to a server on the previous version and verify that the update action
reconnects to the matching server. When the release adds database migrations, verify that the
remote update applies them and reconnects. A failed trial must restore the database snapshot and
restart the previous server. If the installed launcher does not support the target protocol,
verify that the update stops before restart and run `npx t3@<version> service update` once on the
server machine. Also test the manual or desktop-managed guidance when those environments are
available.

## Update feed

A nightly install finds the newest nightly in up to three places.

- `releases.atom` lists the 10 newest git tags in the repository, of any kind, and a day's
  `preview` tags can sort above its `nightly` ones. Every install reads it first and takes its first
  nightly entry. Nightlies before `0.1.10-nightly.20261112.4603`, and stable `0.1.9` and older
  switched to the nightly channel, read nothing else. Ten other tags in a row hide every nightly
  from them.
- `releases/download/update-feed/nightly.json` names the newest nightly. Installs that know the
  pointer read it after the feed and take the newer of the two, so their updates do not depend on
  tag order. The `update-feed` release holds that file. Never delete it.
- The GitHub REST API, without auth, at 60 requests per hour per IP. Installs from `4603` on scan
  it when the feed has no nightly. Installs that know the pointer do so only when the pointer also
  offers nothing new.

The release workflow's `Check the update feed` job runs on every scheduled tick, unless
`PAUSE_NIGHTLY` is set, and after every nightly. It waits in the same queue as nightlies and
previews. It rewrites a missing or outdated pointer. Its last step fails when the first nightly
in the feed is not the newest one. The feed can lag a release published seconds earlier, so the
job first reads it up to three more times, 30 seconds apart. A feed it could not read is only a
warning: that says nothing about the tags, and the next tick reads it again.

When that step fails, installs that read only the feed cannot reach the newest nightly. If the
feed still names an older nightly first, installs from `4603` up to the first build with the
pointer miss it too, because their API scan runs only when the feed has no nightly at all. The job
log lists the tags in the feed. The usual cause is a preview dispatched from a branch that was not
rebased onto `main`. Delete the tags nothing needs with `git push origin :refs/tags/<tag>`.
Converting a release to a draft keeps its tag, so it does not help. To keep this from happening,
anything users should not be offered stays a draft or uses one rolling tag, like `desktop-preview`.

To pull a bad nightly, delete its release and tag, then run
`gh release delete-asset update-feed nightly.json`. Installs fall back to the feed until the next
unpaused tick or manual nightly rewrites the pointer. Without that command, installs that know the
pointer report an update error until then. If npm's `nightly` dist-tag still names the pulled
build, also move it to the last good one with `npm dist-tag add t3@<version> nightly`. The channel
switch in Settings reads that tag and refuses an older desktop build.

## Desktop auto-update notes

- Updater runtime: `apps/desktop/src/updates/DesktopUpdates.ts`.
- `electron-updater` adapter: `apps/desktop/src/electron/ElectronUpdater.ts`.
- `apps/desktop/src/main.ts` only wires the updater layers into the desktop runtime.
- Update UX:
  - Background checks run on startup delay + interval.
  - No automatic download or install.
  - The desktop UI shows a rocket update button when an update is available; click once to download, click again after download to restart/install.
- GitHub Releases uses the repository resolved when building the Web bundle:
  - `T3CODE_DESKTOP_UPDATE_REPOSITORY` (format `owner/repo`), if set.
  - otherwise `GITHUB_REPOSITORY` from GitHub Actions.
- Electron packaging (including `--skip-build`) reads that value from the bundled client.
  An unset repository disables the release links and the GitHub update feed. Preview packages
  always omit the feed.
- Required release assets for updater:
  - platform installers (`.exe`, `.dmg`, `.AppImage`, `.deb`, plus macOS `.zip` for Squirrel.Mac update payloads)
  - channel metadata: `latest*.yml` for stable releases, `nightly*.yml` for nightly releases
  - `*.blockmap` files (used for differential downloads)
- macOS metadata note:
  - `electron-updater` reads `latest-mac.yml` on stable and `nightly-mac.yml` on nightly, for both Intel and Apple Silicon.
  - The workflow merges the per-arch mac manifests into one channel-specific mac manifest before publishing the GitHub Release.

### Windows payload topology and update validation

Windows packages the bundled server and only its runtime-external/native
dependency closure in `resources/server.asar`. Native modules and helper
executables declared as unpacked by that archive must be present at the matching
paths below `resources/server.asar.unpacked`. The Windows-native backend reads
the archive in place through Electron. Packaged Windows builds also ship
`resources/wsl-runtime.tar.gz` plus its SHA-256 sidecar: the Linux CLI archive
(`t3-<version>-linux-<arch>.tar.gz`, the same arch as the Windows host) built
by the Linux desktop job and handed to the Windows desktop build as
`--wsl-runtime`, copied in verbatim so WSL runs the exact bytes a Linux user
downloads. WSL verifies and extracts that archive
into `~/.t3/wsl-runtime/sha256-<archive-digest>` inside the selected distro,
then reuses it for later launches of the same update.

Windows keeps JavaScript and package metadata inside `app.asar` and unpacks only
native libraries and helper executables. Avoid enabling whole-package smart
unpacking: each loose file adds work to NSIS installation and counts against
the payload limit.

The artifact builder rejects a Windows package when any of these invariants
break:

- `resources/server.asar` is absent or does not contain the server entry.
- Any file marked unpacked in the ASAR header is absent from
  `resources/server.asar.unpacked`.
- On same-architecture Windows builds, the packaged primary cannot load the fff
  native library from inside `server.asar` through its `.unpacked` sibling.
- The isolated, extracted sidecar cannot load the server entry with plain Node.
- A Windows build given `--wsl-runtime` omits the WSL archive or SHA-256
  sidecar, or the sidecar digest does not match the emitted archive.
- The emitted WSL archive is not a Linux CLI release archive: it must unpack to
  a single `t3-<version>-linux-<arch>` directory holding `t3`, `client/`, and
  `node_modules/` with the Linux node-pty binary, and must not carry a loose
  server bundle (`bin.mjs`).
- The external Windows resource monitor is absent.
- The unpacked Windows application contains more than 80 files.

Cross-architecture Windows builds retain every structural and extracted-sidecar
check, but skip executing the target Electron binary. A same-architecture build
for each release target must exercise the primary native-load probe.

NSIS differential packaging remains enabled. A sidecar layout transition can
produce a larger one-time download; subsequent small releases retain their
blockmaps, with a 60 MB maximum for a representative sidecar-to-sidecar update.

## 0) npm OIDC trusted publishing setup (CLI)

`build_bundle` builds the version-matched `t3.tgz` with `node scripts/build-npm-launcher.ts` and
uploads it as the `npm-launcher` artifact. After the GitHub Release is published, `publish_cli`
checks out only what it needs to set up the project's Node.js, downloads that exact upload by the
artifact ID `build_bundle` outputs (never by name), checks the tarball version, and runs
`npm publish --provenance` on it. That is the only package published per release.

Checklist:

1. Confirm the npm org owns package `t3`.
2. For `t3`, configure a Trusted Publisher in the npm package settings:
   - Provider: GitHub Actions
   - Repository: this repo
   - Workflow file: `.github/workflows/release.yml`
   - Environment (if used): match your npm trusted publishing config
3. Ensure npm account and org policies allow trusted publishing for the package.
4. Create release tag `vX.Y.Z` and push; the workflow publishes the GitHub Release and then the
   launcher with npm dist-tag `latest`.
5. Nightly runs publish with npm dist-tag `nightly`; preview runs do not publish.

## 1) Release validation and unsigned builds

There is no dry-run tag path. Pushing any accepted non-nightly tag, including
`v0.0.0-test.1`, classifies the run as the stable channel. It publishes `t3` with npm dist-tag
`latest`, creates a real GitHub Release, aliases the hosted app to `latest.app.t3.codes` and
`app.t3.codes`, and can commit a version bump to `main` in the finalize job. Do not push a test tag
to validate the workflow.

The workflow has no non-publishing `workflow_dispatch` mode. Use normal CI or local quality gates to
validate checks and builds without shipping. To exercise the complete release graph at lower stable
risk, manually dispatch `channel=nightly`; this still publishes a real nightly npm package, GitHub
prerelease, desktop updater release, hosted nightly alias, and marketing site, but it does not update stable app aliases or
commit a version bump to `main`. Only run it when a real nightly release is acceptable.

Manual `channel=stable` is also a real stable-channel release. Omitting signing secrets only makes
platform artifacts unsigned; it does not prevent publication.

## 2) Apple signing + notarization setup (macOS)

Required secrets used by the workflow:

- `CSC_LINK`
- `CSC_KEY_PASSWORD`
- `APPLE_API_KEY`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER`

Set `MACOS_PROVISIONING_PROFILE` to the base64-encoded Developer ID provisioning profile
when shipping Clerk passkeys or enabling in-app browser passkey entitlements.

Required repository variables:

- `APPLE_TEAM_ID`

Optional repository variables:

- `CLERK_PASSKEY_RP_DOMAINS`: comma-separated RP-domain override. By default, the build derives the
  domain from the production Clerk publishable key.

Checklist:

1. Apple Developer account access:
   - Team has rights to create Developer ID certificates.
2. Create a `Developer ID Application` certificate and export it with its private key as a
   `.p12` from Keychain.
3. Base64-encode the `.p12` and store as `CSC_LINK`.
4. Store the `.p12` export password as `CSC_KEY_PASSWORD`, and set `APPLE_TEAM_ID` to the
   10-character Apple Developer Team ID.
5. In App Store Connect, create an API key (Team key) and add its values:
   - `APPLE_API_KEY`: contents of the downloaded `.p8`
   - `APPLE_API_KEY_ID`: Key ID
   - `APPLE_API_ISSUER`: Issuer ID
6. If shipping passkeys, create a Developer ID provisioning profile for the app ID with the
   required capabilities, then base64-encode and store it as `MACOS_PROVISIONING_PROFILE`.
   For Clerk, enable Associated Domains and complete the Native API and AASA setup in
   [T3 Connect setup](./connect-setup.md#desktop-passkeys).
7. Run the release validation and confirm that the macOS artifacts are signed and notarized.
   If shipping Clerk passkeys, also check the `com.apple.developer.associated-domains` entitlement.

Notes:

- `APPLE_API_KEY` is stored as raw key text in secrets.
- The workflow writes it to a temporary `AuthKey_<id>.p8` file at runtime.
- The workflow decodes `MACOS_PROVISIONING_PROFILE`, validates it with `security cms`, and passes it
  to the desktop packager.
- In-app browser passkeys depend on the same profile. The packager adds each entitlement only when
  the profile grants it, because macOS will not launch an app that claims more than its profile
  allows. The build log reports which ones it enabled.
  - `keychain-access-groups` (`<TEAM_ID>.io.github.ymsaki.t3codejp.webauthn`) enables Touch ID passkeys.
    Profiles that grant the team's keychain groups (`<TEAM_ID>.*`) cover it.
  - `com.apple.developer.web-browser.public-key-credential` lets the system passkey sheet (iCloud
    Keychain, password managers, phones, security keys) serve any site. Apple grants it as a
    managed capability: the Account Holder requests it through the
    [macOS Browsers Passkeys form](https://developer.apple.com/contact/request/macos-browsers-passkeys/).
    After approval, regenerate the profile and update `MACOS_PROVISIONING_PROFILE`.

## 3) Azure Trusted Signing setup (Windows)

Required secrets used by the workflow:

- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TRUSTED_SIGNING_ENDPOINT`
- `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`
- `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`
- `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`

Checklist:

1. Create Azure Trusted Signing account and certificate profile.
2. Record ATS values:
   - Endpoint
   - Account name
   - Certificate profile name
   - Publisher name
3. Create/choose an Entra app registration (service principal).
4. Grant service principal permissions required by Trusted Signing.
5. Create a client secret for the service principal.
6. Add Azure secrets listed above in GitHub Actions secrets.
7. Re-run a tag release and confirm Windows installer is signed.

## 4) Ongoing release checklist

1. Pick the latest nightly and verify it: run the smoke test above against its artifacts and
   check the nightly channel for regressions.
2. Dispatch the Release workflow with `channel=stable`. Leave `version` empty unless the version
   should differ from the one the nightly previewed.
3. Confirm the `Resolve release commit` notice names the nightly tag and commit you verified. If a
   newer nightly published in between, the run builds that one instead.
4. Verify workflow steps:
   - preflight passes
   - release quality checks pass
   - `build_bundle` and all platform builds pass
   - `publish_cli` publishes the exact release version after the release job
   - release job uploads expected files
5. Smoke test downloaded artifacts.

## 5) Troubleshooting

- macOS build unsigned when expected signed:
  - Check all Apple secrets plus `APPLE_TEAM_ID` are populated and non-empty.
  - Confirm the provisioning profile belongs to `<TEAM_ID>.io.github.ymsaki.t3codejp` and includes
    Associated Domains.
- Windows build unsigned when expected signed:
  - Check all Azure ATS and auth secrets are populated and non-empty.
- Build fails with signing error:
  - Retry with secrets removed to confirm unsigned path still works.
  - Re-check certificate/profile names and tenant/client credentials.
