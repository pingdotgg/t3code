# Fork releases

## Cutting a release

Every push to `main` publishes the next patch release. [`rucode-release.yml`](../../.github/workflows/rucode-release.yml) takes the newest `vX.Y.Z` tag, adds one to the patch, builds that commit, and publishes the release with the macOS arm64 zip, its `latest-mac.yml` update manifest, the Linux x64 server archive, and `SHA256SUMS`. To release without a new commit, run the workflow by hand from the Actions tab. For a minor or major bump, push the new `vX.Y.0` tag yourself first; the next run counts on from it.

## Signing

Release builds are signed with a self-signed certificate rather than an Apple Developer ID. macOS installs an update only when the new build is signed by the same certificate as the running one, so every release must use it. The workflow pins the certificate's SHA-1 in `MACOS_SIGNING_IDENTITY` and reads the certificate from the `MACOS_SIGNING_P12_BASE64` and `MACOS_SIGNING_P12_PASSWORD` repository secrets. It fails rather than publish a build signed any other way.

Replacing the certificate strands every installed app on its current version: install the first release signed with the new one by hand. Keep a copy of the `.p12` file and its password outside GitHub, which cannot show a secret again.

## Installing and updating the app

The app checks the fork's releases at startup and every few hours, downloads a newer release in the background, and offers to restart into it from the sidebar.

Install by hand once, and again after a certificate change:

1. Download the macOS arm64 zip and `SHA256SUMS` from the same release on the fork's Releases page.
2. Run `shasum -a 256` on the zip and continue only if the hash matches its entry in `SHA256SUMS`.
3. Quit the app if it's running, unzip, and move the app into Applications, replacing any existing copy.
4. macOS quarantines downloaded apps it can't verify. Run `xattr -dr com.apple.quarantine` on the installed app bundle, or try to open it and approve it with **Open Anyway** in **System Settings** → **Privacy & Security**.

## Building the Dev app

On an Apple Silicon Mac, check out a commit that has already been pushed to the fork. Replace `<base>` with a version such as `1.2.3` and use the full commit SHA in the Dev version.

```sh
vp run dist:desktop:artifact --platform mac --target zip --arch arm64 --build-version "<base>-dev.$(git rev-parse HEAD)"
```

The Dev app installs alongside the release app and uses `~/.t3-dev` for its data by default.

## SSH remotes

For a published version, the SSH remote downloads the matching server archive from the fork's GitHub releases and checks it against `SHA256SUMS`. The fork ships a Linux x64 server archive. To use a mirror, set `T3CODE_RELEASE_BASE_URL` in the desktop app's environment. The mirror must serve the archive and checksum file under `v<version>/` relative to that base URL.

For a Dev version, the SSH remote fetches and builds the exact commit in the app version. The commit must be pushed to the fork. The remote needs Git, Node matching the checkout's `engines.node` in `package.json` (the runner can find Node through nvm or mise; with mise, a matching Node must already be installed, because the runner picks an installed version and never downloads one), and network access to the fork and the package registry. The runner installs dependencies, caches the build under `~/.t3/runtime/source/<commit>`, and runs the server from that checkout.

## Upstream steps the fork skips

The fork skips Developer ID signing and notarization so it can ship the Apple Silicon zip without Apple credentials; see [Signing](#signing). It also skips npm publishing because SSH installs use the server archive attached to the GitHub release.
