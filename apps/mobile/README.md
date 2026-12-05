# T3 Code Mobile

> [!NOTE]
> To install the released app from the App Store or Google Play, see [Mobile app](../../docs/user/install.md#mobile-app). This guide covers building it from source.

## Quickstart

> [!NOTE]
> Uses native modules so using Expo Go is not supported. You need to use the Expo Dev Client.

This app has three variants:

- `development`: Expo dev client, installable side-by-side as `T3 Code Dev`
- `preview`: persistent internal preview build, installable side-by-side as `T3 Code Preview`
- `production`: store/release build as `T3 Code`

Run commands from `apps/mobile`.

T3 Connect is optional and disabled in a fresh clone. Public configuration belongs in the
repository-root `.env` or `.env.local`, not an `apps/mobile/.env` file. See
[`../../.env.example`](../../.env.example).

## Development

For simulator, emulator, or Android phone development, boot or connect a device, then install the
native client that matches this checkout before starting Metro:

```bash
vp run mobile:install ios [simulator-udid]
# Or: vp run mobile:install android [emulator-or-phone-serial]
vp run dev:client
```

The device argument can be omitted when exactly one device is booted or connected. The helper
compares this checkout's Expo fingerprint and the installed binary with its last install record,
and reuses a matching client. Otherwise it installs the build for that fingerprint from
`~/.cache/t3code/native-clients/artifacts`, then the shared task cache, and builds only when
neither has it. A build runs in the `Mobile Dev Client` workflow (Blacksmith runners with warm
Gradle and ccache state, and a macOS runner for iOS) when `gh` may dispatch workflows on
`pingdotgg/t3code` and HEAD is pushed; the helper waits for the client in the shared cache.
Otherwise, or when HEAD lacks your native edits or `T3_NATIVE_CLIENT_BUILD=local` is set, it builds
on this machine. Main's client is built there on every native change, so most checkouts hit. One iOS simulator build serves every iPhone and iPad simulator, and one APK per
ABI (x86_64 or arm64-v8a) serves every emulator and phone of that ABI. Build output goes to the
log file it prints (`T3_NATIVE_CLIENT_VERBOSE=1` streams it instead). Builds are shared back when
your task-cache login (`bash infra/task-cache/install.sh`) can write. `T3_NATIVE_CLIENT_CACHE=read`
skips the upload and `off` skips the shared cache. Physical iPhones still use `vp run ios:dev`.

`--session <name>` installs into an agent-device session opened elsewhere, such as a device pool
or a cloud simulator, instead of a local device: `vp run mobile:install android --session pool-1
--metro http://<this-machine>:8081`. It uses only the cached build (x86_64 by default; `--abi`
for ARM) and fails with the next step when no machine has built this fingerprint yet.

For a read-only decision, run `node ../../scripts/mobile-native-client.ts check <ios|android>
[device]`: exit 0 means compatible, 2 means an install is needed, and 1 means an operational error.
An externally installed client is unverified until the helper installs it once.

Start Metro for an already verified dev client:

```bash
vp run dev:client
```

Metro keeps its transform cache between ordinary starts. If the cache itself is causing stale or
invalid output, clear it for one development-client start:

```bash
vp run dev:client:reset
```

Run that reset once after installing or changing the Uniwind dependency patch. Cached transforms
can otherwise reference its previous pnpm package path. Ordinary Metro starts still keep the cache.

Component edits use Fast Refresh. See [mobile development lifecycle](../../docs/internals/13_mobile-development.md)
before changing runtime ownership or refresh behavior.

Build and run the local iOS dev client:

```bash
vp run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

If your Xcode account only has a Personal Team, use a bundle identifier you control and opt into the
reduced-capability local build. Personal Team builds omit the widget and share extensions, push
entitlement, and native Sign in with Apple entitlement; builds without this opt-in are unchanged.

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code.dev \
vp run ios:dev
```

The `ios`, `ios:prod`, and `ios:release` commands create a production iOS archive with Xcode and a bundled Metro build:

```bash
vp run ios:release --app-version 3.0.0 --build 42
```

For a local run from the production project, add `--check` and open the native
workspace printed by the command. In Xcode, select the Halo scheme and an iOS
simulator, then run it.

For a separate local Personal Team install, pass a unique bundle identifier:

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code \
vp run ios:release:personal
```

Build and run the local iOS preview app:

```bash
vp run ios:preview
```

Inspect the resolved Expo config for a variant:

```bash
vp run config:dev
vp run config:preview
```

Run static checks for mobile native code:

```bash
node ../../scripts/mobile-native-static-check.ts
```

The native lint task runs SwiftLint for Swift plus ktlint and detekt for Kotlin. Missing native tools are reported as warnings and skipped locally. CI installs the default toolset from `apps/mobile/Brewfile` before running the native checks.

## Halo Internal TestFlight

Production iOS builds use the checked-in project in
[`native/ios`](native/ios/Halo.xcodeproj/project.pbxproj). The CLI stages it
from the exact Git commit, installs its Pods, and runs Xcode. The stage uses
`apps/mobile/ios` so it can resolve the package dependencies and widget sources
from the mobile app. The production archive and upload use Xcode CLI and have
no Expo Prebuild or EAS step. Metro and the existing Expo runtime modules supply
the app and widget bundles.

Run the Halo release CLI from `apps/mobile` on the Mac that has the Columbus Labs
distribution certificate and the Halo app, widget, and sharing provisioning profiles.
Set `HALO_ASC_KEY_PATH`, `HALO_ASC_KEY_ID`, and `HALO_ASC_ISSUER_ID` for App Store
Connect. The CLI checks the Halo app and internal group before selecting a build number.

```bash
vp run testflight:release --app-version 3.0.0 --compare-only
```

The command records the committed source, reserved local build number, and exact
previous TestFlight build in the release directory it prints. The release CLI
generates en-US testing steps when it recognizes the changed code. When a
change needs specific steps, write them from that run’s
`previous-testflight.diff` and pass them with `--notes-file`. If the prior
source is unavailable, use testing steps from the verified candidate.

```bash
vp run testflight:release --app-version 3.0.0 --resume "$build" --upload
```

Use `--check` for native preflight without compiling, or omit `--upload` to
produce and verify the signed archive locally. A local `--build "$build"`
can be used without Apple credentials. Use `--source "$commit"` to select a
specific commit instead of HEAD. Release receipts and archives are under
`apps/mobile/build`. The native cache is in
`~/Library/Caches/com.columbuslabs.halo-testflight`. Set
`HALO_TESTFLIGHT_CACHE_DIR` to use another physical cache directory.

After an interruption, rerun with the same `--app-version`, `--resume`, and
`--upload`. The CLI reuses the signed archive and checks Apple for the existing
upload by the ID in Xcode’s delivery log before finishing the notes and
availability checks. The outcome is
recorded in `testflight-receipt.json`. If an upload remains unconfirmed, check
Apple's Build Uploads before using `--retry-upload` with the same release.
The standalone `testflight:upload` command can still verify an existing archive
with `--verify-only`.

## EAS Builds

Preview and production variants use Expo fingerprinting so OTA updates only reach binaries with matching native dependencies, config plugins, and patches. CI uses the `preview:dev` profile to reuse a compatible native build when possible.

The development variant uses `appVersion` to avoid recalculating the native fingerprint for each Metro launch manifest. `MOBILE_VERSION_POLICY` can override either default. If you distribute a custom Release build with the development identity and publish OTA updates to it, set `MOBILE_VERSION_POLICY=fingerprint` for both its build and updates. Changing the runtime policy requires a native rebuild for OTA matching; an existing dev client can still load local Metro bundles.

For preview or production EAS environments, set `T3CODE_CLERK_PUBLISHABLE_KEY`,
`T3CODE_CLERK_JWT_TEMPLATE`, and `T3CODE_RELAY_URL`
as EAS environment variables. Expo config maps the canonical values into the mobile build.

Create a PR preview dev-client build manually:

```bash
vp run eas:ios:preview:dev
```

Create a cloud dev-client build:

```bash
vp run eas:ios:dev
```

Create a persistent preview build:

```bash
vp run eas:ios:preview
```

Android equivalents:

```bash
vp run eas:android:dev
vp run eas:android:preview:dev
vp run eas:android:preview
```
