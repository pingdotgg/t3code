# Release runbook

One workflow, [`release.yml`](../../.github/workflows/release.yml), builds and publishes everything to GitHub Releases. There is one channel, stable.

## Publish a version

1. Merge to `main` and wait for CI.
2. Optional: run **Release** by hand on `main`. It builds every file as a workflow artifact and publishes nothing.
3. Tag and push: `git tag v1.2.0 && git push origin v1.2.0`. The tag sets the version of every package in the build.

Linux and Windows files publish together: the release stays a draft until all of them are uploaded. Mac files join it when the Mac build finishes. Until then, Macs can't install or update to that version.

GitHub often has no free Mac runner, and the Mac job then fails after about 15 minutes. The release is still published. To add the Mac files later, choose **Re-run failed jobs** on that run.

To pull a bad release, delete it and its tag, then publish a higher version.

## What reads a release

| File                                               | Read by                                           |
| -------------------------------------------------- | ------------------------------------------------- |
| `dume-<version>-<platform>-<arch>.tar.gz` / `.zip` | `dume update`, the install scripts, and SSH setup |
| `SHA256SUMS`, `release.json`                       | The same, to verify the download                  |
| `latest*.yml`, `.dmg`, `.zip`, `.exe`, `.AppImage` | The desktop app's updater                         |

The install scripts and the model list are read from `main`, so a change to either applies as soon as it is merged.

The version must differ from any upstream Dum-E version: SSH setup reuses a `dume` already on the host when its version matches.

## Windows payload

Windows packages the bundled server in `resources/server.asar`, with native modules and large web assets in `server.asar.unpacked`, and embeds the Linux server archive as `resources/wsl-runtime.tar.gz` plus its SHA-256 (passed via `--wsl-runtime`). Avoid whole-package smart unpacking: it raises the unpacked file count and breaks differential updates.

## Signing

Builds are unsigned. macOS can't install in-app updates for an unsigned app, so update it there by downloading the new `.dmg`. To sign, give the packager `--signed` and the credentials [`build-desktop-artifact.ts`](../../scripts/build-desktop-artifact.ts) reads.
