# Release Checklist

> For maintainers. Using T3 Code? See [docs/user](../user/).

## T3CodeJP fork releases

T3CodeJP is an unofficial fork. Its release repository is
[`YmSaki/t3codeJP`](https://github.com/YmSaki/t3codeJP/releases); upstream releases are not
fallbacks for a missing fork version. Releases use `.github/workflows/fork-release.yml` and do
not publish an npm package, AUR packages, a marketing site, or Discord announcements.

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

`distribution=windows-mac-arm64` is the same release plus the macOS ARM64 DMG/ZIP, its
`nightly-mac.yml` or `latest-mac.yml`, and the macOS ARM64 CLI archive. It ships every CLI
archive, so hosted Web can deploy from it. Intel Mac and Linux desktop clients find no
update in it.

Unsigned macOS builds are signed ad hoc, which Squirrel.Mac refuses to install over. The
desktop updater detects that at install time and swaps the bundle itself after the app quits
([macBundleUpdate.ts](../../apps/desktop/src/electron/macBundleUpdate.ts)). Since that skips
Squirrel.Mac's code-signature check, the release job signs each macOS update ZIP with the
Ed25519 key in the `T3CODEJP_MAC_UPDATE_SIGNING_KEY` secret, over the app ID, version, CPU,
and the ZIP's SHA-512 ([macUpdateSignature.ts](../../packages/shared/src/macUpdateSignature.ts)).
The app verifies that signature with its embedded public key, then checks the extracted
bundle's identifier, version, and architecture before quitting; any mismatch fails the
install and keeps the running app. The updater restores the previous bundle if the move fails
or LaunchServices rejects the new bundle. A release with macOS update manifests fails if the
secret is missing or does not match the public key. Rotating the key ships a new public key,
so installs older than the rotation must update once by DMG.

User data lives outside the bundle and carries over, but macOS asks once per update for
Keychain access to the app's Safe Storage item; users should choose Always Allow.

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

## T3 Connect relay deployment

The relay is a shared control plane versioned separately from client releases. Stable and nightly
client builds must point at the same relay so users see the same linked environments when switching
release channels. Deploy it with `.github/workflows/deploy-relay.yml` as described in the
[fork Connect setup](./connect-setup.md#t3codejp-production). The repository variables and secrets
it reads are listed in the [relay README](../../infra/relay/README.md).

Two optional variables control tunnel cleanup, each with `off`, `dry-run`, or `enabled`; missing
and blank values use `off`:

- `RELAY_TUNNEL_CLEANUP_MODE` for tunnels whose host registered recovery.
- `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` for tunnels whose host never registered recovery.

After changing a variable or secret, run the **Deploy T3 Connect relay** workflow manually from
`main` with **force** unchecked. Alchemy compares the values the Worker reads and redeploys it when
one changed. Check **force** only to redeploy resources with no detected change.

Developers deploy personal stages locally:

```sh
vp run --filter t3code-relay deploy -- --stage "$USER" --env-file .env.local
```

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

## Server self-update release invariant

Connected servers update to the client's exact version. Servers that update themselves download
that version's CLI archive from the GitHub Release, so every released client version must have its
release archives available before users can receive that client.

`fork-release.yml` enforces this ordering:

1. `publish` uploads every asset, including the CLI archives and `SHA256SUMS`, to a draft release
   and publishes it only after all assets are attached, so a new version in the desktop update feed
   already has its archives.
2. `deploy_web` runs only after `publish` succeeds, and for Nightly after the update pointer is
   written, before moving the hosted channel to the new client.

Preserve these dependencies when changing the release graph. Publishing a client first would leave
the **Update server** action targeting a version whose archives do not exist yet.

For a release smoke test, connect the new client to a server on the previous version and verify
that the update action reconnects to the matching server. When the release adds database
migrations, verify that the remote update applies them and reconnects. A failed trial must restore
the database snapshot and restart the previous server.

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

`fork-release.yml` rewrites the pointer after every published Nightly.

When the first nightly in the feed is not the newest one, installs that read only the feed cannot reach the newest nightly. If the
feed still names an older nightly first, installs from `4603` up to the first build with the
pointer miss it too, because their API scan runs only when the feed has no nightly at all. The
usual cause is a preview dispatched from a branch that was not
rebased onto `main`. Delete the tags nothing needs with `git push origin :refs/tags/<tag>`.
Converting a release to a draft keeps its tag, so it does not help. To keep this from happening,
anything users should not be offered stays a draft or uses one rolling tag.

To pull a bad nightly, delete its release and tag, then run
`gh release delete-asset update-feed nightly.json`. Installs fall back to the feed until the next
unpaused tick or manual nightly rewrites the pointer. Without that command, installs that know the
pointer report an update error until then.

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

## Apple signing + notarization setup (macOS)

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
7. Run the signing validation above and confirm that the macOS artifacts are signed and notarized.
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

## Azure Trusted Signing setup (Windows)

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
7. Run the signing validation above and confirm the Windows installer is signed.

## Troubleshooting

- macOS build unsigned when expected signed:
  - Check all Apple secrets plus `APPLE_TEAM_ID` are populated and non-empty.
  - Confirm the provisioning profile belongs to `<TEAM_ID>.io.github.ymsaki.t3codejp` and includes
    Associated Domains.
- Windows build unsigned when expected signed:
  - Check all Azure ATS and auth secrets are populated and non-empty.
- Build fails with signing error:
  - Retry with secrets removed to confirm unsigned path still works.
  - Re-check certificate/profile names and tenant/client credentials.
