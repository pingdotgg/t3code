# S3 fast release

"Release slop3 (fast)" (`.github/workflows/release-slop3-local.yml`) ships a whole S3 Code
release without GitHub's macOS runners or EAS: the darwin-arm64 and linux-arm64 server archives,
the notarized desktop app, and the iOS app to TestFlight build in parallel on one of the team's
Macs (`scripts/release-local/release.sh`), while the linux-x64 server archive builds in parallel
on GitHub's `ubuntu-24.04` runner. Once both finish, `publish` combines `SHA256SUMS` and updates
`latest-linux.yml`, `latest-linux-arm64.yml`, and `latest-mac.yml` in the same order as
`release-slop3.yml`. A warm build takes about 6 minutes, plus Apple processing for iOS releases.

## Releasing

Actions → "Release slop3 (fast)" → Run workflow, on `main`. Or
`gh workflow run release-slop3-local.yml -R colechristini/t3code` (`-f dry_run=true` builds and
signs without publishing; `-f ios=false` skips iOS). Anyone with write access can start it. It
shares a concurrency group with `release-slop3.yml`, so releases run one at a time and never take
the same `-s3.N`.

Running `scripts/release-local/release.sh` directly from a Mac (outside the workflow) skips
linux-x64 and leaves `latest-linux.yml` alone; use the workflow when x64 Linux servers or
sandboxes need the release.

## Changelogs and iOS notifications

Both S3 release workflows publish [the latest changelog](https://downloads.bpafreereceipts.com/desktop/changelog.txt)
and keep each release at `desktop/v<version>/changelog.txt`. The Mac and Linux update feeds carry
highlights. The previous feed commit anchors the diff even if tagging failed, with the nearest
`s3-v*` tag as a fallback. The fast release also has an agent turn the commits into descriptive
notes, grouped by what users will notice, above the full list in `changelog.txt`. It runs
`opencode run` (Claude Haiku 5.5 on the OpenCode Go subscription, all tools denied) with its own
config and data folders, so the runner owner's opencode setup is untouched. OpenCode Go serves
only agent clients that send session headers, so it can't be called as a plain API. Without the
key or if the run fails, the release ships the plain list and logs a warning. Preview the notes
locally with `OPENCODE_API_KEY=… node scripts/release-local/changelog.ts --release preview
--output "$(mktemp -d)" --describe`.

The fast build and Mobile slop3 iOS (including EAS submissions from Release slop3) wait for the
exact build in App Store Connect. TestFlight's **What to Test** starts with mobile changes since the
previous iOS build and links to the full comparison. Leave automatic distribution enabled. To avoid
an email going out before the notes are saved, submitted builds provide the existing encryption
answer through App Store Connect **after** reading the notes back, instead of in the app plist.

If the notes step fails, the uploaded build may show **Missing Compliance**. From the exact checkout
that built the app, with the release key configured, retry without rebuilding:

```sh
node scripts/release-local/testflight.ts --app-version <iOS-version> --build <build-number> --release <S3-version>
```

Omit `--release` for a standalone iOS build. The command refuses to edit a build that already has
an answer. Apple controls email delivery; changing notes cannot resend an earlier notification.

TestFlight only emails the internal testers in App Store Connect, not S3 Connect accounts. Pass
`-f email_users=false` to the fast workflow to skip the S3 Connect email. By default, after
publishing, both workflows email the changelog to every S3 Connect account (verified primary
addresses of the relay's Clerk users) from `releases@mail.bpafreereceipts.com` through Cloudflare
Email Sending, one message per person. Releases with no user-facing commits send no email. The account's quota is 200 messages a day. Preview the
email and recipient count with
`CLERK_SECRET_KEY=… node scripts/release-local/email.mjs <changelog.txt> --dry-run`.

## Adding a runner

Any Apple silicon Mac with Xcode 27 can run releases; GitHub sends each one to whichever runner
is free. A repo admin creates a registration token (Settings → Actions → Runners → New
self-hosted runner, the value after `--token`), and the Mac's owner runs
`scripts/release-local/setup-runner.sh <token>` from a normal terminal in a checkout of the repo.
The script checks the tools, registers the runner with the `slop3-release` label only, and
installs it as a launchd agent, so it takes jobs while that user is logged in and awake. The
Mac needs `opencode` installed (the script checks), but no OpenCode sign-in: the key comes with
the other secrets.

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
- `SLOP3_OPENCODE_API_KEY`: OpenCode Go key for the release-notes agent (`opencode-api-key`).
  Use a service account key from the workspace that holds the Go subscription; releases count
  against its usage limits.
- `SLOP3_CLERK_SECRET_KEY`: the relay's production Clerk key, to list S3 Connect accounts.
  `SLOP3_CLOUDFLARE_EMAIL_TOKEN`: Cloudflare token `slop3-release-email` (Email Sending only).
  These two are read only by the publish job, not written to runners.

iOS build numbers come from App Store Connect (one more than the highest upload), so they stay
unique across runners, but EAS keeps its own counter and can collide with them.
