import { msg } from "gt-i18n";

const packages = msg("Missing packages will download again on the next install.");
const support = msg("Xcode restores debugging symbols when you reconnect a matching device.");
export const dockerContextChanged = msg(
  "Docker context changed since scan; rescan before cleaning.",
);
export const cacheDirectoryChanged = msg("Directory changed since scan; rescan before cleaning.");
export const devCacheMessages = {
  "codex-tmp": [msg("Codex temporary files"), msg("Close Codex before removing temporary files.")],
  "codex-log": [msg("Codex logs"), msg("Removes local diagnostics.")],
  "codex-archives": [
    msg("Codex session archives"),
    msg("Deletes conversations more than 30 days old. Native resume will no longer work."),
  ],
  "claude-debug": [msg("Claude Code debug logs"), msg("Removes local diagnostics.")],
  "claude-snapshots": [msg("Claude shell snapshots"), msg("Claude regenerates shell snapshots.")],
  "claude-history": [
    msg("Claude file history"),
    msg("Removes previous file versions and undo history."),
  ],
  "claude-worktrees": [
    msg("Claude orphaned worktrees"),
    msg("Only empty, unregistered worktree folders are eligible."),
  ],
  "antigravity-logs": [msg("Antigravity logs"), msg("Removes inactive logs older than 30 days.")],
  "antigravity-scratch": [
    msg("Antigravity scratch"),
    msg("Review inactive scratch folders for unsaved work."),
  ],
  "opencode-cache": [msg("OpenCode cache"), packages],
  "opencode-log": [msg("OpenCode logs"), msg("Removes local diagnostics.")],

  "xcode-derived-data": [
    msg("Xcode DerivedData"),
    msg("Close Xcode first. It rebuilds project indexes and build products on demand."),
  ],
  "xcode-caches": [msg("Xcode caches"), msg("Xcode recreates temporary files when you reopen it.")],
  "xcode-previews": [
    msg("Xcode previews"),
    msg("SwiftUI regenerates previews the next time you open the canvas."),
  ],
  "xcode-docs-cache": [
    msg("Xcode documentation"),
    msg("Offline documentation may need to download again."),
  ],
  "xcode-xctest-devices": [
    msg("XCTest devices"),
    msg("Quit test runs first. XCTest recreates its temporary devices."),
  ],
  "core-simulator-caches": [
    msg("CoreSimulator caches"),
    msg("The next simulator launch may take longer."),
  ],
  "cocoapods-cache": [msg("CocoaPods cache"), packages],
  "swiftpm-cache": [msg("Swift Package Manager cache"), packages],
  "ios-device-support": [msg("iOS device support"), support],
  "watchos-device-support": [msg("watchOS device support"), support],
  "tvos-device-support": [msg("tvOS device support"), support],
  "visionos-device-support": [msg("visionOS device support"), support],
  "ios-device-logs": [
    msg("iOS device logs"),
    msg("Keep crash reports you still need for debugging."),
  ],
  "xcode-archives": [
    msg("Xcode archives"),
    msg("Keep archives and dSYMs for active production releases to read crash reports."),
  ],
  "mobile-backups": [
    msg("iPhone or iPad backup"),
    msg("Removing this backup may erase your only copy of device data."),
  ],
  "gradle-caches": [
    msg("Gradle caches"),
    msg("Gradle downloads dependencies and rebuilds local caches on the next build."),
  ],
  "android-build-cache": [
    msg("Android build cache"),
    msg("The next Android build regenerates these files."),
  ],
  "android-system-images": [
    msg("Android system image"),
    msg("Emulators using this image cannot start until you reinstall it."),
  ],
  "pub-cache": [
    msg("Flutter and Dart pub cache"),
    msg("Packages and globally activated tools may need to be installed again."),
  ],
  "npm-cache": [msg("npm cache"), packages],
  "yarn-cache": [msg("Yarn cache"), packages],
  "bun-cache": [msg("Bun install cache"), packages],
  "pnpm-store": [
    msg("pnpm store"),
    msg(
      "Projects share this store. Offline installs may fail and linked files may still occupy space.",
    ),
  ],
  ccache: [
    msg("ccache"),
    msg(
      "C and C++ compiler cache for projects including Android ROMs and kernels. The next build may take longer.",
    ),
  ],
  "cargo-cache": [msg("Cargo registry cache"), packages],
  "go-build": [msg("Go build cache"), msg("Go recompiles cached packages on the next build.")],
  "pip-cache": [msg("pip cache"), packages],
  "uv-cache": [msg("uv cache"), packages],
  "claude-old-versions": [
    msg("Old Claude CLI version"),
    msg("Removes an unused binary. Settings and conversations stay intact."),
  ],
  runtime: [
    msg("Simulator runtime"),
    msg("Devices using this runtime will be unavailable until you download it again."),
  ],
  device: [
    msg("Simulator device"),
    msg("Deletes the simulator and all of its apps and data permanently."),
  ],
  unavailable: [
    msg("Prune unavailable simulators"),
    msg("Permanently deletes every unavailable device, including its apps and data."),
  ],
  builder: [
    msg("Docker build cache"),
    msg("Rebuilds may take longer. Docker permanently prunes unused build cache."),
  ],
  system: [
    msg("Unused images and stopped containers"),
    msg(
      "Permanently deletes stopped containers and their data, unused images, networks and build cache.",
    ),
  ],
  volume: [
    msg("Unused Docker volumes"),
    msg(
      "Pruning unused anonymous volumes can permanently destroy databases and other data. Docker’s estimate can include named volumes.",
    ),
  ],
} as const;
