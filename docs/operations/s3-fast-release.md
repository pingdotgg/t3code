# S3 fast release

"Release slop3 (fast)" (`.github/workflows/release-slop3-local.yml`) ships a whole S3 Code
release from one of the team's Macs instead of GitHub's runners and EAS: the darwin-arm64 and
linux-arm64 server archives, the notarized desktop app, and the iOS app to TestFlight. It runs
`scripts/release-local/release.sh`, which builds all of it in parallel and publishes to the feed in
the same order as `release-slop3.yml`. A warm release takes about 6 minutes.

## Releasing

Actions → "Release slop3 (fast)" → Run workflow, on `main`. Or
`gh workflow run release-slop3-local.yml -R colechristini/t3code` (`-f dry_run=true` builds and
signs without publishing; `-f ios=false` skips iOS). Anyone with write access can start it. It
shares a concurrency group with `release-slop3.yml`, so releases run one at a time and never take
the same `-s3.N`.

It does not build linux-x64. `latest-linux.yml` is left alone, but desktop and mobile clients
read `latest-mac.yml` and offer servers that version, so an x64 Linux server can be offered a
version with no archive. Use `release-slop3.yml` when x64 servers need the release.

## Adding a runner

Any Apple silicon Mac with Xcode 27 can run releases; GitHub sends each one to whichever runner
is free. A repo admin creates a registration token (Settings → Actions → Runners → New
self-hosted runner, the value after `--token`), and the Mac's owner runs
`scripts/release-local/setup-runner.sh <token>` from a normal terminal in a checkout of the repo.
The script checks the tools, registers the runner with the `slop3-release` label only, and
installs it as a launchd agent, so it takes jobs while that user is logged in and awake.

Runners hold no keys. The workflow writes them from the repo's Actions secrets into the job's
temp folder (the layout `release.sh` reads from `$SLOP3_RELEASE_SECRETS`) and deletes them after
the job. Rotate a key by updating its secret:

- `CSC_LINK`, `CSC_KEY_PASSWORD`, `MACOS_PROVISIONING_PROFILE`: Developer ID certificate and
  macOS profile for the desktop app.
- `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`: App Store Connect key (notarization,
  TestFlight upload, build numbers).
- `SLOP3_IOS_DIST_KEY`, `SLOP3_IOS_DIST_CERT`: the Apple Distribution certificate used only by
  this pipeline (EAS keeps its own). `SLOP3_IOS_PROFILES`: base64 tar.gz of the three App Store
  profiles (`ios-<bundle id>.mobileprovision`), which must name that certificate.
- `S3_DOWNLOADS_ACCESS_KEY_ID`, `S3_DOWNLOADS_SECRET_ACCESS_KEY`: R2 upload keys.

iOS build numbers come from App Store Connect (one more than the highest upload), so they stay
unique across runners, but EAS keeps its own counter and can collide with them.
