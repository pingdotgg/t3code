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

## Enable APK updates for a source build

Set `T3CODE_ANDROID_APK_UPDATE_URL` in the repository-root `.env` before building Android.
Use an HTTPS URL for a version manifest, such as a GitHub Release asset:

```dotenv
T3CODE_ANDROID_APK_UPDATE_URL=https://github.com/OWNER/REPO/releases/latest/download/android-update.json
```

Build a bundled release APK with the same package name and signing key for every release.
Increase `T3CODE_ANDROID_VERSION_CODE` for each release and set `T3CODE_MOBILE_VERSION` to its display version.
Publish the APK, then publish the manifest at the configured URL:

```json
{
  "packageName": "com.t3tools.t3code",
  "versionCode": 8,
  "versionName": "0.0.8",
  "url": "https://github.com/OWNER/REPO/releases/download/android-0.0.8/t3code.apk",
  "sha256": "REPLACE_WITH_THE_APK_SHA256"
}
```

Use the APK's actual package name and version code. Get its checksum with `shasum -a 256 t3code.apk`.
Keep versioned APK URLs immutable so the manifest always identifies the file it describes.

Configured Android builds download newer APKs automatically and ask Android to install them when the app is in the foreground.
On the first update, allow installation from T3 Code in Android settings and return to the app.
Android still requires installation confirmation. Use **Settings → About → App updates** to retry or disable automatic downloads.
The installer rejects APKs with another package name, a different signing certificate, a mismatched checksum, or an unexpected version code.

These builds use APK updates instead of Expo OTA updates. Store builds omit the APK installation permission unless the update URL is configured.
The feature does not change iOS updates. After adding this setting for the first time, install the newly built APK manually.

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
neither has it. For Android arm64-v8a, a build runs in the `Mobile Dev Client` workflow
(GitHub Actions runners with warm Gradle and ccache state) when `gh` may dispatch workflows on
`uiliugang/t3code` and HEAD is pushed; the helper waits for the client in the shared cache.
iOS and Android x86_64 build locally on a cache miss. Android ARM64 also builds locally when
remote dispatch is unavailable, HEAD lacks your native edits, or `T3_NATIVE_CLIENT_BUILD=local`
is set. Main's Android ARM64 client is built there on every native change. One iOS simulator
build serves every iPhone and iPad simulator, and one APK per ABI (x86_64 or arm64-v8a) serves
every emulator and phone of that ABI. Build output goes to the
log file it prints (`T3_NATIVE_CLIENT_VERBOSE=1` streams it instead). Builds are shared back when
your task-cache credentials (`~/.config/t3-task-cache/credentials.json`) can write. `T3_NATIVE_CLIENT_CACHE=read`
skips the upload and `off` skips the shared cache. Physical iPhones still use `vp run ios:dev`.

A machine that must never build native clients (one short on memory, or shared with other work)
can make this helper remote-only: create an empty `~/.config/t3-task-cache/remote-only` file, or set
`T3_NATIVE_CLIENT_BUILD=remote`. The file wins over `T3_NATIVE_CLIENT_BUILD=local`, and a file the
helper cannot check counts as present. It still uses installed clients, local and shared cache hits,
and workflow builds (which need the task-cache login and a `gh` that may dispatch the workflow).
When those miss, it fails with the next steps instead of building here or on EAS. Running
`vp run android:dev`, `expo run`, or `./gradlew` directly is not affected.

`--session <name>` installs into an agent-device session opened elsewhere, such as a device pool
or a cloud simulator, instead of a local device: `vp run mobile:install android --session pool-1
--metro http://<this-machine>:8081`. Android defaults to x86_64. Use `--abi arm64-v8a` for ARM.
With a `ci-reader` login, the session host can download the client directly from the shared cache.
If that login is missing or the download fails, the helper resolves the client as for a local
install and sends it to the device. The writer token stays on the caller's machine.
Use `--prepare` to resolve the client before starting a device lease.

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

Build and install a self-contained Release app that does not need Metro:

```bash
vp run ios:release
```

The Personal Team equivalent also needs a unique bundle identifier:

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code \
vp run ios:release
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
