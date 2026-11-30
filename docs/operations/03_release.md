# Release Runbook

SimplyCode's public preview release workflow is `.github/workflows/release.yml`.
It is intentionally smaller than upstream's release train.

## What a release publishes

- Windows x64 desktop installer, blockmap, and `latest.yml` updater feed
- macOS Intel and Apple Silicon DMGs, unless Apple Silicon is explicitly omitted
- Self-contained CLI archives for Windows x64 and Linux x64, plus `SHA256SUMS`,
  which covers the installer, published DMGs, and both archives. The release
  notes embed its content under "Verify downloads", and a job updates the README "Verify your
  download" section (between the `release-checksums` markers) with the new
  release's checksums via `scripts/update-readme-checksums.ts`.
- The `simplycode` npm launcher

The workflow's manual `dry_run` input builds and verifies everything but skips
publishing the GitHub release, the README checksum commit, and npm — use it to
exercise the pipeline without releasing.

Linux desktop, Windows ARM64, mobile apps, nightly automation, production signing,
hosted web deployment, and package-manager publishing are not part of the preview
release pipeline yet.

## Cutting a release

1. Make sure CI is green on `main`.
2. Choose a plain semver version. The first public preview is `0.1.0`.
3. Run the **Release** workflow manually with that version, or push a matching
   `vX.Y.Z` tag. If the Apple Silicon runner is unavailable and an Intel-only
   macOS release is approved, dispatch manually with `skip_mac_arm64` enabled.
4. The workflow builds the JavaScript bundle once, builds and smoke-tests the
   Linux x64 CLI archive, builds the Windows x64 CLI archive, installer, and
   selected macOS DMGs, then verifies the Windows payload on a Windows runner.
   It publishes the GitHub release before publishing the npm launcher.
5. Confirm:
   - `gh release view vX.Y.Z -R kodji7202-code/simplycode`
   - `npm view simplycode@X.Y.Z version`
   - the release contains `latest.yml`, `SHA256SUMS`, the Windows installer,
     the selected macOS DMGs, and both CLI archives.

## npm credentials

npm publishing uses Trusted Publishing (OIDC): the `publish_npm` job of
`.github/workflows/release.yml` in `kodji7202-code/simplycode` holds
`id-token: write` and runs `npm publish --provenance` without any long-lived
token, so no `NPM_TOKEN` repository secret is required (or read). This requires
`npm publish` to be enabled in the `simplycode` package's Trusted Publisher
configuration on npmjs.com, naming the `kodji7202-code/simplycode` repository
and the `.github/workflows/release.yml` workflow file.

## Cloud configuration

SimplyCode does not operate a hosted relay. Release builds do not bake in
upstream T3 Connect identifiers. `.env.example` contains placeholders for a
self-hosted compatible relay only.

## Signing

Windows builds are unsigned in the preview and may trigger SmartScreen. Azure
Trusted Signing and Apple signing/notarization remain future work; do not publish
signed macOS or Windows builds from this workflow without restoring those jobs
and their validation.
