#!/usr/bin/env node
/** Rewrites versions and release outputs in place, so run it in a disposable tag checkout. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { cliArchiveFileName } from "./build-cli-archive.ts";

const RUST_TARGET = "aarch64-apple-darwin";
const MONITOR_NAME = "t3-resource-monitor";
const COMMAND_TIMEOUT = "30 minutes";
const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/));

class MacReleaseCommandError extends Schema.TaggedError<MacReleaseCommandError>()(
  "MacReleaseCommandError",
  { command: Schema.String, exitCode: Schema.Number },
) {}

class MacReleaseAppMissingError extends Schema.TaggedError<MacReleaseAppMissingError>()(
  "MacReleaseAppMissingError",
  { mount: Schema.String },
) {}

interface Release {
  readonly root: string;
  readonly version: string;
  readonly scratch: string;
}

const run = Effect.fn("macRelease.run")(function* (
  root: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner
    .spawn(
      ChildProcess.make(command, args, {
        cwd: root,
        env,
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
        forceKillAfter: "5 seconds",
      }),
    )
    .pipe(
      Effect.flatMap((child) => child.exitCode),
      Effect.timeout(COMMAND_TIMEOUT),
      Effect.scoped,
    );
  if (Number(exitCode) !== 0) {
    return yield* new MacReleaseCommandError({
      command: [command, ...args].join(" "),
      exitCode: Number(exitCode),
    });
  }
});

const prepareBundle = Effect.fn("macRelease.prepareBundle")(function* (
  release: Release,
  jsBundle: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { root, version } = release;
  yield* run(root, "node", ["scripts/update-release-package-versions.ts", version]);
  yield* fs.copy(jsBundle, path.join(root, "apps"), { overwrite: true });
  const client = path.join(root, "apps/server/dist/client");
  const stagedManifest = path.join(client, "vite-manifest.release.json");
  if (yield* fs.exists(stagedManifest)) {
    yield* fs.makeDirectory(path.join(client, ".vite"), { recursive: true });
    yield* fs.rename(stagedManifest, path.join(client, ".vite/manifest.json"));
  }
  yield* run(root, "cargo", [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    "native/resource-monitor/Cargo.toml",
    "--target",
    RUST_TARGET,
  ]);
  yield* run(root, "node", ["scripts/apply-web-brand-assets.ts", "production", client]);
});

const buildCliArchive = Effect.fn("macRelease.buildCliArchive")(function* (release: Release) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { root, version, scratch } = release;
  yield* run(root, "node", ["apps/server/scripts/cli.ts", "build-exe", "--verbose"], {
    T3CODE_TELEMETRY_CHANNEL: "stable",
  });
  const monitorRoot = path.join(scratch, "resource-monitor");
  const monitorDir = path.join(monitorRoot, "darwin-arm64");
  yield* fs.makeDirectory(monitorDir, { recursive: true });
  yield* fs.copyFile(
    path.join(root, "native/resource-monitor/target", RUST_TARGET, "release", MONITOR_NAME),
    path.join(monitorDir, MONITOR_NAME),
  );
  yield* run(root, "node", [
    "scripts/build-cli-archive.ts",
    "--platform",
    "mac",
    "--arch",
    "arm64",
    "--version",
    version,
    "--resource-monitor-dir",
    monitorRoot,
    "--output-dir",
    "release-cli",
  ]);
  yield* run(root, "node", [
    "scripts/smoke-cli-archive.ts",
    "--archive",
    path.join("release-cli", cliArchiveFileName(version, "mac", "arm64")),
    "--expect-version",
    version,
  ]);
});

const buildDmg = Effect.fn("macRelease.buildDmg")(function* (release: Release) {
  yield* run(
    release.root,
    "node",
    [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--target",
      "dmg",
      "--arch",
      "arm64",
      "--build-version",
      release.version,
      "--skip-build",
      "--verbose",
    ],
    { T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "true" },
  );
});

const checkDmgLaunch = Effect.fn("macRelease.checkDmgLaunch")(function* (release: Release) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { root, version, scratch } = release;
  const mount = path.join(scratch, "dmg");
  const dmg = path.join(root, "release", `AgentVela-${version}-arm64.dmg`);
  yield* Effect.acquireRelease(
    run(root, "hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg]),
    () =>
      run(root, "hdiutil", ["detach", mount, "-force"]).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`[mac-release] could not detach ${mount}: ${error.message}`),
        ),
      ),
  );
  const app = (yield* fs.readDirectory(mount)).find((entry) => entry.endsWith(".app"));
  if (app === undefined) return yield* new MacReleaseAppMissingError({ mount });
  const contents = path.join(mount, app, "Contents");
  const executable = yield* spawner.string(
    ChildProcess.make("/usr/libexec/PlistBuddy", [
      "-c",
      "Print :CFBundleExecutable",
      path.join(contents, "Info.plist"),
    ]),
  );
  yield* run(root, "node", [
    "scripts/smoke-desktop-app.ts",
    "--artifacts-dir",
    path.join(root, "release", "launch-check"),
    "--executable",
    path.join(contents, "MacOS", executable.trim()),
  ]);
});

export const buildMacRelease = Effect.fn("macRelease.build")(function* (input: {
  readonly version: string;
  readonly jsBundle: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  for (const output of ["release", "release-cli"]) {
    yield* fs.remove(path.join(root, output), { recursive: true, force: true });
  }
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "agentvela-mac-release-" });
  const release = { root, version: input.version, scratch };
  yield* prepareBundle(release, path.resolve(input.jsBundle));
  yield* buildCliArchive(release);
  yield* buildDmg(release);
  yield* checkDmgLaunch(release);
});

if (import.meta.main) {
  Command.make(
    "build-mac-release",
    {
      version: Flag.String("version").pipe(
        Flag.withSchema(Version),
        Flag.withDescription("Release version (X.Y.Z) matching the checked-out tag."),
      ),
      jsBundle: Flag.String("js-bundle").pipe(
        Flag.withDescription("Directory holding the release run's js-bundle artifact."),
      ),
    },
    (input) => buildMacRelease(input).pipe(Effect.scoped),
  ).pipe(
    Command.withDescription("Build the unsigned macOS arm64 release assets on a Mac."),
    Command.run({ version: "0.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
