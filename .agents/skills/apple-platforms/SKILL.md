---
name: apple-platforms
description: Build, test and ship iOS, iPadOS, macOS, watchOS and visionOS apps with Swift, SwiftUI and Xcode. Use when creating or changing an Apple-platform app, package or extension; when tests must run on a simulator or the Mac; when adapting a layout for iPad or Mac; or when preparing signing, privacy manifests, TestFlight or notarization.
paths:
  [
    "*.swift",
    "Package.swift",
    "*.xcodeproj/*",
    "*.xcworkspace/*",
    "project.yml",
    "*.xcprivacy",
    "*.entitlements",
    "*.xcstrings",
  ]
---

# Apple platforms

Apple apps fail in ways a passing `swift build` never shows: the wrong simulator runtime, an iPad
layout nobody opened, a missing privacy manifest, a Mac build that was never launched. Verify on each
platform the app claims to support, on the toolchain the repository pins.

## Activate when

- Creating an app, Swift package, widget, extension or App Clip for any Apple platform.
- Changing SwiftUI/UIKit/AppKit views, navigation, data flow, concurrency or persistence.
- Tests must run on an iOS/iPadOS/watchOS/visionOS simulator or on the Mac.
- Preparing a release: signing, entitlements, privacy manifest, TestFlight, App Store or notarization.

## Inputs and assumptions

- Supported platforms and minimum versions from `AGENTS.md` and the project's deployment targets.
  `eng apple test --platform <p>` reads both; never hardcode a simulator name or runtime.
- The project generator, if any (XcodeGen `project.yml`, Tuist, or SwiftPM `Package.swift`): edit the
  source spec and regenerate; never hand-edit a generated `.xcodeproj`.
- Signing identities, team IDs and App Store Connect keys are credentials: use what the environment
  provides, never commit them, never create or revoke certificates without approval.

## Outputs

- Code that compiles without new warnings under the project's Swift language mode (Swift 6 strict
  concurrency where enabled): `Sendable` correctness, UI work on `@MainActor`, no data races.
- Tests (Swift Testing or XCTest) for logic, run per platform with `eng apple test`, plus UI tests for
  the critical workflow where the project has them.
- Screenshots of changed UI on iPhone, iPad (regular width, and split view if supported) and Mac, in
  light and dark appearance, at a large Dynamic Type size.
- Updated `PrivacyInfo.xcprivacy`, entitlements and Info.plist usage strings when capabilities or
  required-reason APIs change.

## Permissions and restrictions

Do not change bundle identifiers, team IDs, provisioning, entitlements or App Store metadata without
approval: they are contracts with Apple and with users' installed apps. Do not upload builds, submit
for review, or notarize and publish without explicit authorization. Do not raise a deployment
target to make a build pass; that drops users and is the owner's decision. Do not delete or rename
simulators you did not create.

## Workflow

1. Map the project: `eng detect`, the generator spec, schemes (`xcodebuild -list`), targets, platforms
   (`eng init` writes one `eng apple test --platform` command per platform it finds).
2. Prefer a SwiftPM package for logic shared across platforms; keep platform UI thin. Use
   `#if os(...)` or `canImport` sparingly and test each branch on its platform.
3. Design for every size class: compact and regular width, iPad multitasking and Stage Manager
   resizing, Mac window resizing, menu commands and keyboard shortcuts, pointer hover and focus.
   Use the system design language. On OS 26 and later, use standard bars, toolbars and controls, which
   take Liquid Glass automatically. Apply `glassEffect` (grouped in a `GlassEffectContainer`) only to
   custom floating controls, never to content. Don't hand-roll blur materials. Check the result with
   Reduce Transparency and Increase Contrast turned on. Earlier deployment targets keep the older
   materials behind `#available`.
4. Accessibility from the start: labels and traits on custom controls, Dynamic Type without
   truncation of essential text, VoiceOver order, Reduce Motion, sufficient contrast in both modes.
5. Concurrency: isolate UI state to `@MainActor`; move I/O and heavy work off the main actor; cancel
   tasks when views disappear; no `DispatchQueue.main.sync` or detached tasks without a reason.
6. Run `./.agents/bin/eng apple test --platform <p>` for each supported platform. It picks a
   simulator whose runtime satisfies the deployment target, skips simulators that will not boot, and
   shuts down any it booted. `--create` makes a dedicated `eng ...` simulator when none fits.
7. Launch the app on each platform and walk the changed workflow; capture screenshots
   (`xcrun simctl io <udid> screenshot <file>` on simulators).
8. For releases, follow `release-verifier`: archive, validate, and record artifact digests. macOS
   apps distributed outside the App Store must be notarized and stapled.

## Verification

- `eng apple test` passed for every platform the project supports, with the destination it used
  recorded in the verify log; a platform that could not run is reported as unverified, not skipped.
- No new compiler warnings; strict-concurrency diagnostics addressed, not suppressed.
- Screenshots exist for each changed screen on each supported device class and appearance.
- Privacy manifest and usage strings match the APIs and capabilities actually used.

## Failure and escalation

- No simulator satisfies the deployment target: report the target and the newest installed runtime
  (`eng apple` prints both); installing a runtime or changing the target is the owner's call.
- Signing or provisioning errors: do not "fix" them by changing team or bundle settings; report the
  exact error and what credential or profile is missing.
- A test passes on one platform and fails on another: treat it as a real bug in the platform branch,
  not flakiness, until a repeated run shows otherwise.

## Done when

Every supported platform built and passed its tests through `eng apple test`, changed UI has
screenshots per device class and appearance, accessibility and privacy declarations are current, and
nothing about signing or identifiers changed without approval.
