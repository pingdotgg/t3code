# Release Runbook

SimplyCode's public preview release workflow is `.github/workflows/release.yml`.
It is intentionally smaller than upstream's release train.

## What the workflow builds and publishes

- Unsigned Windows x64 installer, blockmap, and `latest.yml` updater feed
- Ad-hoc-signed macOS DMGs, without notarization or an updater feed. The workflow
  targets Apple Silicon and Intel by default; an Intel-only run can explicitly
  omit Apple Silicon.
- Self-contained CLI archives for Windows x64 and Linux x64, plus `SHA256SUMS`,
  which covers the installer, published DMGs, and both archives. The release
  notes embed its content under "Verify downloads", and a job updates the README "Verify your
  download" section (between the `release-checksums` markers) with the new
  release's checksums via `scripts/update-readme-checksums.ts`.
- An npm launcher build and a separate npm publish job

Check the assets on the release page before announcing platform availability.
[v0.1.12](https://github.com/kodji7202-code/simplycode/releases/tag/v0.1.12)
has an Apple Silicon DMG only; the Intel build is coming later.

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
   The npm publish job runs after GitHub release publication; verify npm
   separately rather than assuming that a GitHub release is available there.
5. Confirm:
   - `gh release view vX.Y.Z -R kodji7202-code/simplycode`
   - `npm view simplycode@X.Y.Z version`
   - the release contains `latest.yml`, `SHA256SUMS`, the Windows installer,
     the selected macOS DMGs, and both CLI archives.

## Publishing only to npm

If the GitHub release already has its Windows and Linux CLI archives and
`SHA256SUMS` but the npm launcher is missing, dispatch **Release** from `main`
with `npm_only` enabled:

```sh
gh workflow run release.yml -R kodji7202-code/simplycode --ref main -f version=0.1.12 -F npm_only=true
npm view simplycode@0.1.12 version
```

The workflow builds the launcher from the existing version tag and skips all
platform builds, GitHub Release updates, and README checksum updates. Set
`dry_run=true` to build the launcher without publishing it.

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

Windows builds are unsigned in the preview and may trigger SmartScreen. The
preview workflow passes no Apple signing or notarization credentials to the
macOS build, so it signs the app ad hoc rather than with a Developer ID. macOS
may require **System Settings → Privacy & Security → Open Anyway** on first
launch. This workflow does not publish a macOS updater feed.
