# 0063: The desktop app updates itself from the fork's attested release DMGs

- PR: [#290](https://github.com/TrogonStack/t3code/pull/290)
- Status: active

## What you can do now

- Update TrogonAi Code Desktop from the app, with the same update pill, toast and menu item as
  upstream builds. It finds the newest `trogonai-code-desktop@v*` release on GitHub, downloads
  the DMG, and replaces the app on restart.

## Why

Upstream updates through electron-updater. On macOS that installs through Squirrel.Mac, which
requires a code-signed app and an `app-update.yml` feed. The fork build is unsigned and ships
no feed, so the app had no in-app path at all and a menu item that opened the DMG in the
browser for a manual drag-install.

`ReleaseUpdater` is an alternative `ElectronUpdater` service, chosen only for a packaged fork
build on Apple Silicon without `app-update.yml`. It emits the same events, so the update state
machine and every client surface work unchanged. Other builds keep electron-updater untouched.

- The check lists GitHub releases and offers the newest stable one that has the DMG uploaded
  and a `sha256` digest. Releases missing either are skipped, never an error. The DMG URL is
  built from the repository and tag, not taken from the API response.
- The download is verified against the asset's `digest` field before it is mounted. A release
  without a digest is not offered: GitHub computes digests for every upload, so skipping costs
  nothing today and a digest-less asset would otherwise be installed unverified. The digest is
  the integrity check; the CI attestation is for people who want to verify provenance by hand.
- The bundle is copied out of the mounted image into a hidden folder next to the installed app,
  so the final swap is a same-volume rename. Its `CFBundleIdentifier` must match the running
  app. The image is always detached.
- Install quits the app and a detached shell script swaps the bundles after the process exits.
  It keeps the old bundle as a backup and restores it if the swap fails. An app in a folder the
  user cannot write to fails with an explanatory error before anything is downloaded or moved.
- The fork ships stable releases only, so the nightly channel is blocked with an explanation.

## Upstream considerations

Upstream builds are unaffected, so this stays a fork-only addition. The hooks in upstream files
are small: the layer in `main.ts`, the feed check in `DesktopUpdates`, and the fork release link
in the web update logic.
