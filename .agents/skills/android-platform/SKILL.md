---
name: android-platform
description: Build, test and ship Android apps with Kotlin, Jetpack Compose and Gradle. Use when creating or changing an Android or Kotlin Multiplatform app or library; when tests must run on the JVM or an emulator; when adapting layouts for tablets and foldables; or when preparing permissions, R8, signing or a Play release.
paths:
  [
    "*.kt",
    "*.kts",
    "*AndroidManifest.xml",
    "*/res/*",
    "gradle.properties",
    "*gradle/libs.versions.toml",
  ]
---

# Android platform

Android apps break in states a happy-path run never visits: rotation, process death, a denied
permission, a 600dp-wide window, a release build after R8 shrinking. Verify those states, with the
toolchain and SDK levels the repository pins.

## Activate when

- Creating or changing an Android app, library, Compose UI, service, worker or Kotlin Multiplatform
  shared code.
- Tests must run as JVM unit tests or as instrumented tests on an emulator or device.
- Changing permissions, `minSdk`/`targetSdk`, build types, R8 rules, signing or Play metadata.

## Inputs and assumptions

- The Gradle wrapper (`./gradlew`) and version catalog (`gradle/libs.versions.toml`) are the source
  of truth for versions; never upgrade AGP, Kotlin or the Compose BOM as a side effect.
- `minSdk`, `targetSdk`, supported form factors and locales from `AGENTS.md` and the build files.
- Signing keys and Play credentials are secrets: use what CI provides; never commit a keystore or
  `key.properties`.

## Outputs

- Unit tests (`./gradlew test`) for logic and ViewModels; instrumented or Compose UI tests
  (`./gradlew connectedAndroidTest`) for the critical workflow where the project has them.
- Lint clean for new code (`./gradlew lint`), with no new baseline entries added to hide warnings.
- Screenshots of changed UI on a phone and a tablet or foldable width, light and dark, at a large font
  scale.
- Updated manifest permissions, runtime permission flows, and R8 keep rules when reflection or
  serialization needs them.

## Permissions and restrictions

Do not change the application ID, signing config, `targetSdk` or Play listing without approval.
Do not upload to Play or promote a track without authorization. Do not add a permission the feature
does not strictly need, and never request it at launch without context. Do not suppress lint or
add `@SuppressLint` to make a check pass without a reason in the code.

## Workflow

1. Map the modules (`settings.gradle(.kts)`), build variants, `minSdk`/`targetSdk`, and test source
   sets. `eng init` writes `./gradlew check` when a wrapper exists.
2. Keep state that must survive in a `ViewModel` plus `SavedStateHandle`; assume the process can be
   killed in the background. Collect flows lifecycle-aware (`collectAsStateWithLifecycle`).
3. Lay out for window size classes (compact, medium, expanded), not device names; test rotation and
   multi-window resizing. Handle edge-to-edge insets.
4. Accessibility: `contentDescription` or semantics on custom controls, 48dp touch targets, TalkBack
   order, font scale without clipping essential text, sufficient contrast in both themes.
5. Work off the main thread: coroutines on the right dispatcher, cancellation tied to lifecycle;
   background work through WorkManager with constraints.
6. Run `./gradlew test lint` and, when an emulator is available, `./gradlew connectedAndroidTest`.
   An instrumented suite that could not run is reported as unverified.
7. Build the release variant (`./gradlew assembleRelease` or `bundleRelease`) and launch it: R8 and
   resource shrinking failures only show there.

## Verification

- `./gradlew check` (or the repository's configured gate) passes; instrumented tests ran or are
  listed as unverified with the reason.
- The release variant builds and launches; the changed workflow survives rotation and process death
  (`adb shell am kill <package>` while backgrounded, then return).
- Screenshots exist for phone and large-screen widths, both themes, large font scale.

## Failure and escalation

- No emulator or device available: run JVM tests and lint, build the release variant, and report the
  instrumented suite as unverified.
- Gradle or AGP version conflicts: report them; upgrading the toolchain is a separate, reviewed change.
- A crash only in the release build: suspect R8; add the narrowest keep rule and a test that exercises
  the reflective path.

## Done when

The gate passes, the release variant builds and launches, the changed workflow survives rotation,
process death and large screens with screenshots, and no identifiers, permissions or signing changed
without approval.
