# Release Runbook

Unified release workflow: `.github/workflows/release.yml`. Beta is a product label, not a release channel—channels remain `stable` and `nightly` (plus `preview` for maintainer test builds). Changing the label strands macOS installs older than `keepMacAppName` in `DesktopUpdates.ts`: they are renamed and do not relaunch, so wait until few remain.

## Channels and triggers

- **Stable (`channel=stable` on `main`, or pushing a `vX.Y.Z` tag):** Manual dispatch promotes the commit from the **highest published nightly version** using its base version unless overridden. Pushing a `vX.Y.Z` tag ships that exact commit. Finalization commits version bumps to `main` using `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY`.
- **Nightly (scheduled every 30 min when new commits exist and >=6 h elapsed, or manual `channel=nightly` on `main`):** Publishes a GitHub prerelease, `nightly` desktop updater channel, `nightly` npm dist-tag, hosted `nightly` web alias, and marketing site. Does not bump versions on `main`.
  - Pause/resume automatic nightlies: `gh variable set PAUSE_NIGHTLY -b true -R pingdotgg/t3code` / `gh variable delete PAUSE_NIGHTLY -R pingdotgg/t3code`.
- **Preview (`channel=preview`, any branch—default dispatch channel):** Exercises build, signing, notarization, and smoke tests into a **draft** GitHub release and skips npm, web, AUR, and announcements. **Never publish a preview draft or push a test tag**—there is no dry-run tag path (any non-nightly `v*` tag publishes stable), and published preview tags hide nightlies from the update feed. Rebase onto `main` before dispatching `preview`.
- **PR macOS previews:** Applying the `preview:mac` label triggers a two-workflow split (`desktop-macos-preview.yml` builds the untrusted JS bundle; `desktop-macos-preview-publish.yml` checks author trust against `main`'s `.github/VOUCHED.td`, packages/signs using `main`, and publishes to rolling `desktop-preview`). One-shot per commit; label is removed automatically.

## Critical release invariants

- **Server self-update ordering:** Connected servers update to the exact client version by downloading the GitHub Release CLI archive (or `npx t3@<version>`). Keep the release graph order strictly: `release` (CLI archives + `SHA256SUMS` + desktop installers) → `publish_cli` (`t3` npm launcher) → `deploy_web` (hosted channel alias). Never publish clients before the archives and npm launcher exist.
- **Publishing is all or nothing:** `.github/scripts/publish-release.cjs` uploads every file to a draft, then makes it public. A re-run reuses the draft a failed attempt left. A release that is already public is never changed; to replace its files, delete the release first.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there; x64 desktop uses Electron).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Managed policy fixtures:** `apps/server/src/policy/fixtures/v*.json` are frozen policy snapshots from shipped releases—never edit or delete their keys on schema changes. On each stable release, copy `apps/server/src/policy/fixtures/current.json` to `vX.Y.Z.json` and freeze any new Windows Group Policy names in `apps/server/src/policy/policyTemplates.test.ts`.
- **Hosted web & marketing:** Vercel Git auto-deployments stay disabled (`apps/{web,marketing}/vercel.ts`). Releases build with `--skip-domain` and alias `app.t3.codes` / `latest.app.t3.codes` (stable) or `nightly.app.t3.codes` + marketing (nightly) only after publication.

## Update feed

The desktop updater takes the higher version from GitHub's `releases.atom` and the `update-feed` release's `nightly.json`. It can also scan the GitHub API if Atom has no nightly. **Never delete the `update-feed` release.**

- **Retrying a release.** Once a higher nightly ships, start a fresh run on `main`. Retrying an older run can use an old workflow that predates the rollback check.
- **Pointer failure.** Each nightly and unpaused scheduled run checks `nightly.json` against the highest published nightly version and verifies repairs at the public download URL. Check the download and the GitHub release assets if verification fails. The next scheduled run retries the repair.
- **Atom warning.** Older installs rely on the first nightly among GitHub's ten most recent tags. GitHub can lag just after publication. If the warning persists, inspect the tags in the job log. Only remove confirmed stray tags. Converting a release to a draft leaves its tag in place.
- **To pull a bad nightly:** delete its release and tag, run `gh release delete-asset update-feed nightly.json` (so installs fall back until the next tick rewrites it), and move npm's `nightly` dist-tag back with `npm dist-tag add t3@<last-good> nightly`.

## T3 Connect relay deployment

`.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` on every push to `main`. See [infra/relay/README.md](../../infra/relay/README.md#deployment-ci) for required variables/secrets. Keep `.env.example` in sync with `production` public identifiers so preview builds work off non-`main` branches. After editing a secret/variable, manually run **Deploy T3 Connect relay** (with `force` unchecked).

Labeling a same-repo PR `relay:preview` deploys stage `pr-<number>` (cleaned up on unlabel/close).

### Managed tunnel cleanup rollout

`RELAY_TUNNEL_CLEANUP_MODE` and `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` accept `off` (default), `dry-run`, or `enabled` and take effect on the next relay deploy (without `force`). Monitor `relay.managed_endpoint_reaper.sweep` spans in Axiom. To stop cleanup during an incident, set the mode to `off` and redeploy the relay.

## Mobile releases

- **Prereleases from `main`:** `main` always takes native changes. Merges to `main` publish OTAs and builds to TestFlight (`3.0.0`) and Google Play internal testing only. Before shipping `3.0.0` to the App Store, advance `build.testflight.env.T3CODE_MOBILE_VERSION` in `apps/mobile/eas.json` to the next unreleased major.
- **Ship a store release:** Dispatch **Mobile EAS Production** from `main` with `mode=build`, `profile=production`, `platform=all`, and a new version. It submits both builds and cuts `release/mobile-X.Y.Z` with a tag per platform naming the build's fingerprint. Running with `platform=ios` alone leaves Android without a release tag, so its users get no OTAs (the run warns about it). On Google Play, promote the build that run made: later internal builds use the same version but have other fingerprints, and no release branch updates them. If one platform fails, rerun the failed jobs or dispatch from the release branch. A release branch builds only its own version, and a version with a branch can only be built from that branch. Manual production builds queue so a second build waits for the first to cut its release branch, then fails before building if that version already has a branch. Rerunning an old failed run fails the same way if another commit has since cut that version's branch.
- **Submit to the stores:** After trying the builds from TestFlight and Google Play internal testing, dispatch **Mobile Store Submit** with the version and the What's New text (`gh workflow run mobile-store-submit.yml -f version=X.Y.Z -f notes="..."`). It submits exactly the builds the release run recorded (`mobile-<platform>-store-build/X.Y.Z/<number>` tags), and both stores release to everyone once review passes. Android also goes to closed testing, which feeds the APK mirror. Rerun it if it fails. Answer an App Review rejection in App Store Connect. `APPLE_API_KEY` needs the App Manager role, and the `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` account needs permission to release to production and testing tracks.
- **Release OTAs and hotfixes:** **Mobile Release OTA** runs hourly to merge `main` into each release branch, leave out commits that change the native fingerprint or app version, run format, lint, type checks, and mobile tests, and publish. Dispatch it by hand to publish now; if a publish fails, the next hourly run retries it. Versions with no native change between them share a fingerprint; only the newest one's branch sends updates, to users of both, so send hotfixes there. For a JS-only hotfix to the live app, open a PR against that release branch; it ships with the next run. For a native hotfix, branch from the release branch, put the fix there, and dispatch **Mobile EAS Production** from that branch with a new version to cut its release branch. Do not force-push or rebase a release branch: its merges record which `main` commits it has handled.
- **Fix a failed OTA run:** The bot settles conflicts in other apps under `apps/` (except `package.json`) and Nitro-patch `pnpm-lock.yaml` conflicts by taking `main`'s version. Any other conflict (in `apps/mobile/`, shared packages, `package.json`, non-Nitro lockfile entries, or other repo files) or a check failure because merged code relies on a left-out commit stops the branch until fixed. From a clean checkout:

  ```sh
  git fetch origin
  git switch --detach origin/main
  APP_VARIANT=production node .github/scripts/mobile-release-sync.cjs plan origin/release/mobile-X.Y.Z origin/main /tmp/plan.json
  vp i
  # The merged result is now checked out. If /tmp/plan.json has "stopped", also run: git merge <stopped.sha>
  # Fix it without adding native changes, run checks, commit, then:
  git push origin HEAD:release/mobile-X.Y.Z
  ```

  To leave a commit out instead of fixing it, run `git merge -s ours <stopped.sha>` right after `plan` (it also leaves out any earlier unmerged commit).

- **Retire a release branch:** Delete the branch about a week after the next version is live on both stores; its users then stop getting OTAs. Keep the tags.
- **Android APK mirror:** `.github/workflows/mobile-android-apk.yml` polls Google Play Alpha hourly and mirrors new Play-signed universal APKs to `android-beta-<build-number>` prereleases (`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`). Nightlies attach the latest internal-testing APK when available.

## Windows payload topology and update validation

Windows packages the bundled server in `resources/server.asar`, with native modules and large web assets in `server.asar.unpacked` (updates reuse the assets when they did not change), and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

## One-time credentials setup

### npm OIDC trusted publishing

Configure `t3` on npm with GitHub Actions Trusted Publishing for `.github/workflows/release.yml` (the workflow publishes only the `t3` launcher tarball via `npm publish --provenance`). Set the publisher's environment to `production`, which `publish_cli` declares.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `com.t3tools.t3code` with Associated Domains).
- **Variables:** `APPLE_TEAM_ID`, optional `CLERK_PASSKEY_RP_DOMAINS`.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities. Complete Clerk AASA setup per [Connect setup](./02_connect-setup.md#desktop-passkeys).

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

## Ongoing stable release checklist

1. Verify the latest nightly (desktop launch, `npm view t3@<version> version`, remote server update + DB migration smoke test).
2. Dispatch **Release** on `main` with `channel=stable` (leave `version` blank unless overriding the nightly's base version).
3. Confirm the commit `Preflight` reports matches the verified nightly, then verify `release` → `publish_cli` → `deploy_web` all succeed.
4. Smoke-test the published artifacts.
