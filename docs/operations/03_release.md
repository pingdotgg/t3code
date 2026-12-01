# Release Runbook

Unified release workflow: `.github/workflows/cove-release.yml`. Beta is a product label, not a release channel—channels remain `stable` and `nightly`. The inherited upstream `release.yml` only runs on `pingdotgg/t3code`; do not wire Cove releases back into it.

## Channels and triggers

- **Stable (`vX.Y.Z` tag):** Builds that exact commit, signs and launch-checks every desktop target, publishes the `latest` updater manifests, and publishes the `control-panel` and `web` container images for that version.
- **Nightly (`vX.Y.Z-nightly.YYYYMMDD.N` tag):** The same jobs on the `nightly` updater channel, published as a GitHub prerelease that is never marked latest.
- The workflow rejects any other tag, and any commit that is not an ancestor of `covecode`. There is no dispatch input and no preview channel: validate a branch with normal CI, and release only by tagging. Do not push a tag to test the workflow.
- **PR macOS previews:** Applying the `preview:mac` label builds the PR's JS bundle with no secrets, then packages and signs it from `main` and publishes to the rolling `desktop-preview` prerelease. One-shot per commit; the label is removed automatically.

## Critical release invariants

- **Self-update ordering:** Connected servers and the desktop updater download the GitHub Release CLI archive (`cove-<version>-<platform>-<arch>.tar.gz`, `.zip` on Windows) for the exact client version. The publish job uploads every asset to a draft and flips it public only after `SHA256SUMS`, the installers, and the merged update manifests are attached; never publish the draft by hand in between.
- **Standalone CLI archives and Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive: SEA is unsupported there, and the x64 desktop app is Electron.
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **macOS signing is optional.** With the Developer ID secrets present the packager signs and notarizes; with none configured it writes an ad hoc signature instead. Every native macOS target installs the packaged app against the seeded database and opens a thread before the release publishes.
- **Images ship with the version.** The workflow builds `ghcr.io/reonokiy/cove-cp` and `ghcr.io/reonokiy/cove-web` from the tagged commit before the GitHub Release, so a version's images exist when the release appears.
- **Hosted web and marketing:** Vercel Git auto-deployments stay disabled (`apps/{web,marketing}/vercel.ts`). When the hosted channels are deployed for a release, alias `app.t3.codes`/`latest.app.t3.codes` (stable) or `nightly.app.t3.codes` plus marketing (nightly) only after the GitHub Release publishes.

## Update feed

Desktop installs read `releases.atom` from `reonokiy/covecode` (the 10 newest tags), then `releases/download/update-feed/nightly.json` when one exists, then the GitHub API. The Cove workflow does not write that pointer release, so nightly discovery depends on the atom feed: keep unrelated tags out of the repository, because ten newer tags hide every nightly from installs that read only the feed.

To pull a bad nightly, delete its release and tag; installs fall back to the atom feed. If an `update-feed` pointer names the pulled build, also run `gh release delete-asset update-feed nightly.json`.

## cove-cp deployment

The release workflow publishes the control-plane image; it does not deploy it. Follow the [control-plane deployment guide](../../infra/cp/README.md#docker-compose-deployment) and deploy that version with your own database, OIDC provider, and persistent libp2p peer keys.

Set `T3CODE_RELAY_URL` to the same public control-plane origin across client release channels. Clients can also select a self-hosted control plane at runtime. Clerk variables remain optional for separate account integrations and are not required by the control plane.

Relay-client tracing is optional. Set `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL` and `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET` as variables, and `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN` as a secret. Builds no longer read Cloudflare or Alchemy state; the old tunnel preview deployment and cleanup workflows are gone.

## Mobile releases

- **iOS TestFlight / App Store:** Merges to `main` publish compatible OTAs and build TestFlight prereleases (`testflight` profile at `3.0.0`). To cut an App Store build, dispatch **Mobile EAS Production** (`mode=build`, `profile=production`, `platform=ios`, explicit version). Before shipping `3.0.0` to the App Store, advance `build.testflight.env.T3CODE_MOBILE_VERSION` in `apps/mobile/eas.json` to the next unreleased major.
- **Android APK mirror:** `.github/workflows/mobile-android-apk.yml` polls Google Play Alpha hourly and mirrors new Play-signed universal APKs to `android-beta-<build-number>` prereleases (`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`). Nightlies attach the latest internal-testing APK when available.

## Windows payload topology and update validation

Windows packages the bundled server and its unpacked native modules in `resources/server.asar` (+ `server.asar.unpacked`) and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

## One-time credentials setup

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `net.nokiy.cove` with Associated Domains).
- **Variables:** `APPLE_TEAM_ID`, plus the passkey RP-domain list the workflow passes to the packager as `T3CODE_PASSKEY_RP_DOMAINS`. Upstream derives that list from Clerk; Cove has no Clerk, so a signed build must set it.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities. RP domains belong to the OIDC provider; see [Connect setup](./02_connect-setup.md#desktop-passkeys).

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

## Ongoing stable release checklist

1. Verify the latest nightly: install it, launch every desktop target, and check the nightly updater channel for regressions.
2. Push the `vX.Y.Z` tag for the commit you verified.
3. Confirm the run reports `stable` and that `bundle` → `desktop` → `control_panel`/`web` → `publish` all succeed.
4. Smoke-test the published artifacts, including a server update from the previous version that applies migrations and reconnects.
