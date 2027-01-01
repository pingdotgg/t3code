# Switch between a personal desktop build and T3 Code

## Use the current profile in place

Keep both applications in separate folders and use one at a time. Quit T3 Code fully, including its tray or menu bar process. Open the personal AppImage, macOS app bundle or unpacked Windows executable directly. Keep the original installation, desktop shortcuts and service intact. Running an installer over the original can replace it.

New packaged builds with a version ending in `-fork.N` (for example `--build-version 0.1.18-fork.1`) automatically use the same T3 Code identity and current profile. No import, state copying, symlinks or separate server setup is needed.

| Platform | Default T3 storage           | Electron profile                                      |
| -------- | ---------------------------- | ----------------------------------------------------- |
| macOS    | `~/.t3/userdata`             | `~/Library/Application Support/t3code-v2`             |
| Linux    | `~/.t3/userdata`             | `$XDG_CONFIG_HOME/t3code-v2` or `~/.config/t3code-v2` |
| Windows  | `%USERPROFILE%\.t3\userdata` | `%APPDATA%\t3code-v2`                                 |

Use the same OS account. The T3 storage directory holds `desktop-settings.json`, `client-settings.json`, `settings.json`, saved environments and `statev2.sqlite`. If the original installation uses `T3CODE_HOME`, pass its absolute path **above** `userdata` when starting either build. A graphical launch may miss a variable set only in the shell. Keep any custom Linux XDG paths as well.

### Recover from a migration mismatch

If Nightly reports that it supports migration 161 and found `195_LaunchNotices`, quit both apps and stop any server using the same home. Back up the entire T3 home, including SQLite sidecar files. Keep using the AK build that wrote the database until you have an AK build with the migration compatibility fix.

Start the fixed AK build once on the same home. It separates the five AK extensions from the shared history and preserves the original migration records. Quit it fully before opening an upstream build that supports the resulting history (at least `190_LaunchNotices` for this database). Nightly 161 still cannot open it. Older AK builds using 195 cannot reopen the converted database either. Never delete migration records or change their numbers by hand. To run an older build, use a separate home or a complete backup from that build.

### Launch explicitly, including earlier builds

From this checkout on macOS or Linux, choose the command for your build. Replace the example path. The [launcher](../../scripts/fork/t3-fork) checks that the selected home already has a `userdata` directory. For a custom home, prefix the command with `T3CODE_HOME="/path/to/existing/home"`.

```sh
# macOS
scripts/fork/t3-fork desktop --in-place "$HOME/Builds/T3 Code (Beta).app"

# Linux
scripts/fork/t3-fork desktop --in-place "$HOME/Builds/Fork.AppImage"
```

On Windows, use a fresh Command Prompt window and close it afterward. Set `T3CODE_HOME` in that window first if needed.

```bat
set "T3CODE_DESKTOP_IN_PLACE=true"
set "T3CODE_DISABLE_AUTO_UPDATE=true"
"C:\Builds\win-unpacked\T3 Code (Beta).exe"
```

Explicit in-place mode disables desktop auto-updates. Personal builds with the AK Code feed check for updates by default. Both modes keep the fork's bundled CLI under `bin/fork` in the T3 home and skip first-launch PATH setup, Linux desktop entry replacement and legacy profile imports. **Older binaries** can open the same profile but ignore the new in-place flag. They may still replace the CLI launcher or save **Local environment** as off. Rebuild first if you need those safeguards.

### Running services and rollback

- With **Local environment** enabled and no other owner, the app starts its bundled server. An existing managed service for this home stays in charge. A compatible saved connection can reconnect. Automatic first pairing additionally requires the same server and desktop version.
- If prompted, **Turn off and open** skips the local backend for this launch on a new in-place build. Pair in **Settings → Environments** using the running service's matching CLI, for example `t3 pair --base-dir "$HOME/.t3"` for a default POSIX home. Check the selected host and a familiar thread before sending work. The running service still determines which server features are available.
- If the original window comes forward, quit that app fully before retrying. A busy home owned by another server, including an SSH session, can block local startup. Let the owner finish and stop it normally before switching. Leave ownership locks and SQLite sidecars alone.
- **To switch back**, quit the personal app and open the original with the same home. Both see changes saved to the shared profile. Opening a newer server may migrate the database, and switching applications cannot undo a migration. Use compatible versions. For an incompatible schema, keep the compatible server or use the isolated setup below before trying a different version.

## Optional isolated Linux installation

Keep the official installation in place. The fork gets its own T3 home, launcher, systemd user unit and Android app. Try the new clients with your existing server first if you want your current threads. Switching servers creates a separate environment with its own history, sessions, settings and scheduled tasks. Nothing syncs the two databases.

| Choose    | Fork                                        | Official Nightly                                        |
| --------- | ------------------------------------------- | ------------------------------------------------------- |
| Linux CLI | `~/.t3-fork/t3-fork`                        | Your existing `t3`                                      |
| Server    | `t3code-fork.service` on loopback port 4773 | Existing `t3code.service` or the desktop's local server |
| Desktop   | `~/.t3-fork/t3-fork desktop`                | Open the installed Nightly app normally                 |
| Android   | **T3 Code Preview**                         | Open the original Play or Play-signed beta app          |

**To switch back**, finish active work, quit the fork from its tray menu, run `systemctl --user stop t3code-fork.service` if you started it, and open the original apps. If you enabled the fork at login, use `systemctl --user disable --now t3code-fork.service` instead. If you deliberately stopped the official unit, restart it with `systemctl --user start t3code.service`. Both installations retain their data. To return to the fork, start its unit again and launch the fork clients.

## Before building

Use a terminal outside either T3 server, as your regular user. Check `type -a t3`, `t3 --version`, `systemctl --user is-active t3code.service` and `systemctl --user is-enabled t3code.service`. A desktop-only installation may have no unit. Record the original launcher, version, service state and T3 home (default `~/.t3`). Check the unit's `T3CODE_HOME` with `systemctl --user cat t3code.service` if customized. Leave its `service.env`, runtime, credentials and `userdata/statev2.sqlite` in place. Never symlink or copy live state into the fork.

Start in a trusted checkout of [akshaynexus/akcode](https://github.com/akshaynexus/akcode). Run commands from its root in Bash. Follow [first checkout](./00_development.md#first-checkout) for Vite+ and the pinned Node version, then run `vp i`. For optional T3 Connect, use the public values from [the example](../../.env.example) in the repo-root `.env` or `.env.local` **before building**. On a fresh clone with neither file, `cp -n .env.example .env` works. Keep existing files and secrets private. Local pairing works without Connect.

Only on a fresh machine without a T3 home or launcher, use `T3CODE_CHANNEL=nightly sh scripts/install.sh` to install the [official CLI](../user/install.md#command-line) into `~/.local/bin` with runtimes under `~/.t3/runtime/versions`. Unset inherited `T3CODE_VERSION`, `T3CODE_HOME`, `T3CODE_INSTALL_BIN_DIR` and `T3CODE_RELEASE_BASE_URL` first. Keep the [official Nightly AppImage](https://github.com/pingdotgg/t3code/releases?q=nightly) in a separate directory. For an official install on another track, follow [switching tracks](../user/updating.md#switch-between-stable-and-nightly).

## Build a personal release on Linux x86-64

Use a clean checkout with the dependencies installed. Pick a new `-fork.N` version for each release. From the repository root, run

```sh
scripts/fork/release --build-version 0.1.18-fork.2
```

For a release that needs to run as a systemd user service, start it from the AK Code thread that should receive progress. A plain `systemd-run --user` starts without the thread's reporting context.

```sh
scripts/fork/progress-service akcode-release scripts/fork/release --build-version 0.1.18-fork.2 --jobs 2
```

The launcher hands the reporting context to this unit through a private systemd credential. It does not copy your shell environment. Configure any signing inputs in your existing build wrapper and pass its path as the command. Keep secrets out of command arguments. Use `journalctl --user -fu akcode-release` for the service log.

The command runs up to four jobs at once by default (`--jobs`). Nitro Android uses 16 C++ compiler jobs by default. Set `T3_FORK_NITRO_JOBS` to a value from 1 to 32 to tune its CPU and memory use independently of `--jobs`. Desktop and CLI builds share one versioned web and server build and one set of native helpers per architecture. Android builds use a snapshot of the same commit. The command never installs the apps, restarts a service or publishes a GitHub release.

Use `--dry-run` to see the plan. Repeat `--target` to build a subset. For example, on a busy machine you can limit the release to two parallel jobs.

```sh
scripts/fork/release --build-version 0.1.18-fork.3 --jobs 2 --target mac-arm64 --target linux-x64 --target android
```

| Target                                                         | Artifact                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `mac-arm64`, `mac-x64`                                         | Mac disk image, standalone app and update ZIP for Apple silicon or Intel     |
| `linux-x64`                                                    | AppImage                                                                     |
| `win-x64`                                                      | Windows NSIS installer and portable unsigned ZIP                             |
| `cli-mac-arm64`, `cli-mac-x64`, `cli-linux-x64`, `cli-win-x64` | Standalone CLI with its web client, native dependencies and resource monitor |
| `android`                                                      | Signed T3 Code Preview APK for ARM phones                                    |
| `nitro-android`                                                | Separate Nitro trial APK for ARM64 and x86-64 Android                        |
| `web`                                                          | Web client tarball                                                           |

The output appears under `release/personal-<version>/` after every selected job succeeds. It includes the commit and target list in `BUILD.json`, this guide and `SHA256SUMS`. Run `sha256sum --check SHA256SUMS` in that directory to verify a copy. On failure, the command prints the staging directory with any completed files and the path to private build logs. A later build leaves previous releases intact.

Publish the desktop installers, macOS update ZIPs, `latest*.yml`, CLI archives and `SHA256SUMS` together on the `personal-<version>` release. Mark it as the latest regular GitHub release. Keep the rolling `pacman-repo` release off Latest.

For a public macOS release, set these paths in the release shell. Keep all three files outside the checkout and readable only by the release user.

- `T3_FORK_MACOS_P12` points to the Developer ID Application certificate and private key in PKCS#12 format. Use the same identity for subsequent updates.
- `T3_FORK_MACOS_P12_PASSWORD_FILE` points to the file containing its password.
- `T3_FORK_MACOS_NOTARY_KEY_FILE` points to the private JSON file prepared with `rcodesign encode-app-store-connect-api-key --output-path` from an App Store Connect team API key.

The Linux builder signs the app with hardened runtime and submits it to Apple. After stapling the ticket, it packages the app, then signs, submits and staples the DMG before generating checksums. Without the notary key the artifacts are for local testing only. Omitting all three settings produces an ad hoc signed app. Keep both kinds of test build out of the public update feed.

### Build tools and signing

Use the pinned Node and pnpm versions in the root package manifest. The launcher looks for user-local tools under `${XDG_CACHE_HOME:-$HOME/.cache}/t3code/release/tools/bin` and on your PATH. Use an SSD for that cache if possible. Keep signing keys outside the checkout.

- **Desktop and CLI** need Rust with Cargo, a C compiler, make, pkg-config, Git, tar, gzip, zip, unzip and GNU coreutils. Linux also needs libsecret development headers, libatomic and patchelf. On Windows targets install LLVM-MinGW and run `rustup target add x86_64-pc-windows-gnullvm`. The launcher also looks under `tools/llvm-mingw/bin` in the release cache.
- **Mac** needs [rcodesign](https://github.com/indygreg/apple-platform-rs/tree/main/apple-codesign), the HFS+ formatter and checker from `hfsprogs`, GNU diffutils and [Mozilla’s dmg and hfsplus tools](https://github.com/mozilla/libdmg-hfsplus/tree/fa1f1561cad074f5bd75811d3914a4d6191679e1) on PATH. The Python packages below write the Finder layout. Apple signing credentials are unnecessary for local packaging.
- **Android Preview** uses JDK 21, Android SDK 37, Build Tools 37.0.0, NDK 27.1.12297006 and CMake 3.22.1. Use the existing private `~/.t3-fork-signing/preview.p12` and `preview.pass` files. The signer must match the first personal Preview release so an update preserves app data. To override the time-based version code, set `T3_FORK_ANDROID_VERSION_CODE` to a larger value than the installed APK.
- **Nitro Android** also needs Bun, JDK 17, Android platform 36 and NDK 29.0.14206865. Set `T3_FORK_NITRO_JAVA_HOME` and `T3_FORK_NITRO_ANDROID_SDK` for separate installations. Nitro uses the personal signing key and the existing `com.t3tools.nitrotrial` app ID. A Nitro install signed by another publisher cannot take this APK as an update. Keep the existing install if you need its local data.

### Mac disk images and standalone apps

Set up the Finder layout libraries once on the Linux build host.

```sh
tools="${XDG_CACHE_HOME:-$HOME/.cache}/t3code/release/tools"
python3 -m venv "$tools/dmg-venv"
"$tools/dmg-venv/bin/pip" install ds_store==1.3.2 mac_alias==2.2.2
```

For macOS 27 on Apple silicon choose `mac-arm64`. Transfer the `.dmg` to the Mac and open it. It includes the signed app, installation artwork, volume icon and a shortcut to Applications. Keep the original T3 Code installation when copying the app. The separate `.app` directory contains the same app. Copy it only with a tool that preserves executable permissions and symbolic links. For distribution, use the Developer ID signing and notarization settings above.

### Apple native helpers

For a source build install Swift, Clang, LLD, the Rust targets and a macOS 26 or newer SDK. To import a local Xcode archive once, use [xtool](https://github.com/xtool-org/xtool) through the same command.

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
scripts/fork/release --build-version 0.1.18-fork.4 --xtool-sdk /path/to/Xcode.xip --target mac-arm64 --target mac-x64
```

The script discovers xtool’s Darwin Swift SDK on subsequent builds. Set `T3_FORK_MACOS_SDK` to select a specific macOS SDK directory, such as `MacOSX27.sdk` from [Xcode 27](https://developer.apple.com/documentation/xcode-release-notes/xcode-27-release-notes). The SDK is used for Apple Speech, the resource monitor, the notch island and the SnapShot modifier helper. Electron supplies the app runtime. The iOS client still requires Xcode on macOS.

On a host without a complete SDK, keep the two original DMGs from [the first personal release](https://github.com/akshaynexus/akcode/releases/tag/personal-0.1.18-fork.1) in `release/personal-0.1.18-fork.1/` and install 7-Zip with DMG and HFS support. The fallback verifies each image checksum and compares the native sources with the original commit before extracting only the two helpers. If either source tree has changed, rebuild the helpers. To supply your own trusted binaries, point `T3_FORK_MACOS_HELPERS_ARM64` or `T3_FORK_MACOS_HELPERS_X64` at a directory containing `t3-apple-speech` and `t3-resource-monitor` for that architecture. Include `ak-notch-island` to enable the notch on macOS 13 or later. Include `t3-mac-modifier-pair` for SnapShot modifier shortcuts. The original DMGs predate both helpers.

## Set up Linux once

Choose **one** of the builds below. The [fork installer](../../scripts/fork/install.sh) creates a private `~/.t3-fork` and refuses to replace an existing directory or link. It starts the desktop with **Local environment** off and prevents first-launch installation of a global `t3`. Keep this directory off PATH. For a shorter command, define `t3fork() { "$HOME/.t3-fork/t3-fork" "$@"; }` in Bash.

The examples include `--with-service`, which writes the [fork unit](../../scripts/fork/t3code-fork.service) without starting or enabling it. Omit the flag for a client-only install or a foreground server. Before using it, check `systemctl --user cat t3code-fork.service`. If a unit or override already exists, inspect it and stop if it belongs to another setup.

### Desktop and bundled CLI

Install the [Linux build prerequisites](./00_development.md#linux-appimage-prerequisites). Build into a fresh folder so a stale AppImage cannot be selected. For ARM64, replace the build line with `vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64 --output-dir "$out"`.

```bash
(
  set -eu
  mkdir -p release
  out=$(mktemp -d "$PWD/release/fork.XXXXXXXX")
  vp run dist:desktop:linux --output-dir "$out"
  scripts/fork/install.sh --with-service "$out"/*.AppImage
  ~/.t3-fork/t3-fork desktop
)
```

Always launch through [the wrapper](../../scripts/fork/t3-fork). It sets `T3CODE_HOME`, gives Electron private XDG config, data and cache directories, and disables automatic desktop updates. The packaged app writes its own `~/.t3-fork/bin/t3` on launch, even with **Local environment** off. Wait for the window to open and use another terminal to run `~/.t3-fork/t3-fork --version`. Keep `~/.t3-fork/Fork.AppImage` in place. Skip the generated `.deb`, **Install t3** and **Add to PATH**. Opening the raw AppImage can use the official home.

For client-only changes, pair with the running Nightly host using its matching CLI, e.g. `t3 pair --base-dir "$HOME/.t3"` for the default home. Paste the **Pairing URL** in the fork's **Settings → Environments**. Skip starting a fork server. This gives the new UI access to the original projects and history. Commands you send there still affect that host. Keep the versions protocol-compatible and avoid the combined **Update** action. To move an individual idle thread between two running environments, review the [handoff behavior](../user/remote-access.md#continue-a-thread-on-another-machine) first.

### Headless CLI without Electron

Use a dedicated checkout that stays in place. The bundle needs its web assets, native packages and pinned Node runtime. Check that `node --version` matches `engines.node` in the root manifest.

```bash
(
  set -eu
  vp run --filter t3 build
  scripts/fork/install.sh --with-service --headless
  ~/.t3-fork/t3-fork --version
)
```

The installer links `~/.t3-fork/node` to the current Node executable and `~/.t3-fork/server` to `apps/server/dist`. Stop the fork before changing this checkout, reinstalling dependencies or rebuilding. Refresh the Node link when the pin changes.

## Start the fork server

Check `ss -ltn 'sport = :4773'` for a free port. For a foreground trial, run `~/.t3-fork/t3-fork serve` and stop it with Ctrl-C before starting the unit. Keep pairing output private. Use `T3_FORK_PORT=4774 ~/.t3-fork/t3-fork serve` for another free port.

After installing with `--with-service`, reload the user units. Verify that the printed unit runs `%h/.t3-fork/t3-fork serve` and has no unexpected overrides.

```bash
systemctl --user daemon-reload
systemctl --user cat t3code-fork.service
```

```bash
systemctl --user start t3code-fork.service
systemctl --user status t3code-fork.service
```

- For a desktop build, start the service, then open `~/.t3-fork/t3-fork desktop`. On a setup without saved environments it checks the active server in the fork home and pairs automatically if the version and environment match. To connect manually or pair a local browser, run `~/.t3-fork/t3-fork pair`.
- Wait for startup before pairing. Use one fresh link per client and a separate browser profile because cookies can cross ports. Name the fork with `~/.t3-fork/t3-fork environment name "Fork"`. Verify the selected environment before running an agent. The two hosts can still edit the same files and use the same provider accounts.
- To start at login, run `systemctl --user enable t3code-fork.service`. See [lingering](../user/background-service.md#troubleshooting) for unattended operation. Use `systemctl --user edit t3code-fork.service` to add `Environment=T3_FORK_PORT=4774` under `[Service]`, then restart the fork unit. Check `journalctl --user -u t3code-fork.service -n 30` for errors. The unit discards stdout because foreground `serve` prints a credential.
- Manage this unit with `systemctl --user`. The official `t3 service install` uses a single unit per user and can fetch an official runtime by version. The fork runs `serve` directly, bypassing the managed updater and `service.env`. The wrapper rejects `up`, bare `connect`, `service`, `install`, `uninstall`, `update` and home overrides. Never point Nightly at fork data or vice versa, even if version strings match.
- Keep **Local environment** off when using the fork service. If a desktop reports the home is in use, stop only that home's server, open the fork and turn off **Settings → Environments → Local environment**, then start the unit and pair. Quit the other desktop completely if links or global shortcuts open the wrong app.

### Reach the server from Android

A loopback pairing URL works only on the host. With Connect configured at build time, run `~/.t3-fork/t3-fork connect link`, complete sign-in and run `systemctl --user restart t3code-fork.service`. Check `~/.t3-fork/t3-fork connect status` and sign in on the phone. Use `~/.t3-fork/t3-fork connect unlink` to disconnect just this host.

To pair your own Tailscale devices without a QR code, use `~/.t3-fork/t3-fork pair --tailscale --tailscale-serve-port 8443 --auto-pair 3 --discover` on a trusted network. Choose a free port and the number of devices you want to admit. [Confirm each device](../user/remote-access.md#pair-your-own-devices-without-a-qr-code) before the window closes. The fork unit runs a foreground server, so use the wrapper’s `pair` command for this step.

Alternatively, follow [Tailscale HTTPS setup](../user/remote-access.md#tailscale-https), check `tailscale serve status` and choose an unused HTTPS port. With both devices on your tailnet, run `~/.t3-fork/t3-fork pair --tailscale --tailscale-serve-port 8443`. Scan the QR **inside the intended app**. The route persists. Remove only this mapping with `tailscale serve --https=8443 --set-path=/ off` before reusing the port. Leave Nightly's existing mapping alone.

## Install the Android fork beside the original

Use the [Expo app](../../apps/mobile/README.md) and its [preview variant](../../apps/mobile/app.config.ts), `com.t3tools.t3code.preview`. The Play app and the Play-signed APK attached to some nightlies use `com.t3tools.t3code`. Keep that app installed. A local production build has a conflicting ID and different signing key.

For a self-contained APK, use JDK 17, Android SDK and platform/build tools on PATH, with `ANDROID_HOME` set. Build in a disposable checkout after `vp i` and optional public Connect setup. Expo generates the native project and can edit manifests. Start without an existing `apps/mobile/android` directory. Keep both variables set through Gradle so the APK uses your bundled JS and skips upstream OTA updates.

```bash
(
  set -eu
  cd apps/mobile
  test ! -e android && test ! -L android || exit 1
  export APP_VARIANT=preview T3CODE_MOBILE_UPDATES_ENABLED=0
  vp exec expo prebuild --platform android --no-install
  cd android
  ./gradlew :app:assembleRelease
)
```

Use your own key from the first install. Generate it **once** outside Git and back it up privately. Let the tools prompt for the password. Keep the same key on rebuilds so Android can preserve your data.

```bash
(
  set -eu
  umask 077
  mkdir "$HOME/.t3-fork-signing"
  keytool -genkeypair -keystore "$HOME/.t3-fork-signing/preview.jks" \
    -alias preview -keyalg RSA -keysize 3072 -validity 10000
)
```

Select the intended device from `adb devices` and replace `SERIAL`. This signs a separate copy with your key, checks the package, and stops if Preview is already installed. Put the SDK's command-line tools (`apkanalyzer`) and build tools (`apksigner`) on PATH.

```bash
(
  set -euo pipefail
  serial=SERIAL
  dir=apps/mobile/android/app/build/outputs/apk/release
  apk="$dir/fork.apk"
  id=com.t3tools.t3code.preview
  apksigner sign --ks "$HOME/.t3-fork-signing/preview.jks" --out "$apk" "$dir/app-release.apk"
  test "$(apkanalyzer manifest application-id "$apk")" = "$id"
  apksigner verify --print-certs "$apk"
  packages=$(adb -s "$serial" shell pm list packages -u | tr -d '\r')
  grep -Fxq 'package:android' <<< "$packages"
  if grep -Fxq "package:$id" <<< "$packages"; then echo "Preview already installed"; exit 1; fi
  adb -s "$serial" install "$apk"
)
```

For later Preview builds, repeat the signing and verification steps, check the certificate fingerprint against your first install and use `adb -s SERIAL install -r apps/mobile/android/app/build/outputs/apk/release/fork.apk` with an equal or higher version code. If the signer differs, stop. Never uninstall the original or clear app storage to work around a signature or downgrade error. Pair Preview separately. Sign-in methods and push notifications can require package-specific OAuth or Firebase configuration. Direct pairing works independently. To return, open the original app and select the original host.

- For Expo development with Metro, use `vp run mobile:install android SERIAL` then `(cd apps/mobile && vp run dev:client)` for the separate `.dev` app. Check for an existing dev install first.
- [Nitro Android](../../apps/mobile-nitro/android/app/build.gradle.kts) uses `com.t3tools.nitrotrial` for both debug and release. A locally signed Nitro app conflicts with the official Nitro nightly. Use a separate emulator or device for it. The [Android build action](../../.github/actions/build-nitro-android/action.yml) runs `vp run --filter @t3tools/mobile-nitro prepare:native`, then `(cd apps/mobile-nitro/android && ./gradlew :app:assembleRelease)`. Its APK is under `apps/mobile-nitro/android/app/build/outputs/apk/release/`.

## Merge upstream and refresh the fork

Keep `origin` on `akshaynexus/akcode`. Verify with `git remote -v` and check `git status --short` is empty. Add upstream **once**, only if missing, with `git remote add upstream https://github.com/pingdotgg/t3code.git`. Verify both URLs before proceeding. Use an integration branch so a bad merge leaves fork `main` intact.

```bash
git switch main &&
git pull --ff-only origin main &&
git fetch --no-tags upstream main &&
git log --oneline --left-right HEAD...upstream/main &&
git switch -c "sync/upstream-$(date +%Y%m%d-%H%M%S)" &&
git merge --no-ff upstream/main
```

Stop on errors. Resolve conflicts file by file, keeping fork behavior while picking up upstream migrations, contracts and native changes. Review the lockfile and workflows. Use `git add <resolved-files>` and `git merge --continue` or cancel an unfinished merge with `git merge --abort`. Do not force-push or publish release tags.

Run `vp i`, `vp run check:changed` and focused tests. Build and smoke-test the clients and server from the same revision. Check the environment name, open a thread, exercise an approval, reconnect Android, then verify Nightly still opens its original environment. When ready, fast-forward fork main and push only to your fork.

```bash
sync_branch=$(git branch --show-current) &&
[[ "$sync_branch" == sync/upstream-* ]] &&
git switch main &&
git merge --ff-only "$sync_branch" &&
git push origin main
```

## Upgrade and recover the isolated Linux installation

1. Finish active work, quit the fork, stop its unit and disconnect automatic SSH relaunchers. For headless builds, do this **before** changing the serving checkout. Record its commit with `git rev-parse HEAD`.
2. Back up the **stopped** fork privately, including credentials, attachments, SQLite sidecars and the prior AppImage. Run `(umask 077 && backup=$(mktemp -d "$HOME/fork-backup.XXXXXXXX") && cp -a "$HOME/.t3-fork" "$backup/" && echo "$backup")`. Check the copy before proceeding. A backup of a headless installation contains links to the checkout, so keep the matching source revision too.
3. Refresh the wrapper with `install -m 700 scripts/fork/t3-fork "$HOME/.t3-fork/t3-fork"`. For desktop, repeat the build block, replacing the `scripts/fork/install.sh` line with `install -m 700 "$out"/*.AppImage "$HOME/.t3-fork/Fork.AppImage"`. For headless, run `vp run --filter t3 build` in the dedicated checkout. Verify `~/.t3-fork/t3-fork --version` and start the fork unit.
4. If a migration causes trouble, switch to untouched Nightly. To restore the fork, stop it fully, move the failed home aside and restore the complete backup with its matching build. Changes since the snapshot remain in the set-aside home. Never merge SQLite files or force a downgrade.

These instructions cover private builds. Review [TRADEMARK.md](../../TRADEMARK.md) and [the release runbook](./03_release.md) before distributing anything.
