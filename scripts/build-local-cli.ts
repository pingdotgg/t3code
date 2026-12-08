#!/usr/bin/env node
/**
 * Builds this checkout into the CLI archive that `t3 fork` installs: the steps a release runs,
 * for this machine only. The installed t3 runs it from the commit it fetched, so the build
 * recipe travels with the source. Run `vp install` first.
 */
// @effect-diagnostics nodeBuiltinImport:off - parseEnv reads the checkout's public build values.
import * as NodeUtil from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import rootPackageJson from "../package.json" with { type: "json" };

export class LocalCliBuildError extends Schema.TaggedError<LocalCliBuildError>()(
  "LocalCliBuildError",
  { step: Schema.String, exitCode: Schema.optional(Schema.Int) },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `Could not build t3: ${this.step}.`
      : `Could not build t3: ${this.step} exited with code ${this.exitCode}.`;
  }
}

const buildLocalCli = Effect.fn("buildLocalCli")(function* (input: {
  readonly version: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const platform =
    hostPlatform === "darwin" ? "mac" : hostPlatform === "win32" ? "win" : hostPlatform;
  if ((platform !== "mac" && platform !== "win" && platform !== "linux") || arch === "ia32") {
    return yield* new LocalCliBuildError({ step: `${hostPlatform}-${arch} has no t3 build` });
  }

  // Release builds bake in the public T3 Connect values. A checkout with no .env or .env.local of
  // its own takes them from .env.example, so the build can still link to T3 Connect.
  const configured =
    (yield* fs.exists(path.join(repoRoot, ".env"))) ||
    (yield* fs.exists(path.join(repoRoot, ".env.local")));
  const publicEnv = configured
    ? {}
    : NodeUtil.parseEnv(
        yield* fs
          .readFileString(path.join(repoRoot, ".env.example"))
          .pipe(Effect.orElseSucceed(() => "")),
      );
  // The executable embeds the Node that builds it, and only the pinned one is accepted.
  const pinnedNode = ["env", "exec", "--node", rootPackageJson.engines.node];
  const run = Effect.fn("buildLocalCli.run")(function* (
    step: string,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    yield* Effect.log(`[local-cli] ${step}...`);
    const resolved = yield* resolveSpawnCommand("vp", [...pinnedNode, command, ...args]);
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: repoRoot,
        shell: resolved.shell,
        // Server and web read their version here, so both report the same build.
        env: { ...publicEnv, ...process.env, APP_VERSION: input.version },
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    const exitCode = Number(yield* child.exitCode);
    if (exitCode !== 0) return yield* new LocalCliBuildError({ step, exitCode });
  }, Effect.scoped);

  yield* run("Building the server and web app", "vp", ["run", "--filter", "t3", "build"]);
  yield* run("Building the executable", "node", ["apps/server/scripts/cli.ts", "build-exe"]);
  yield* run("Building the resource monitor", "cargo", [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    "native/resource-monitor/Cargo.toml",
    // The copy below reads this folder, whatever CARGO_TARGET_DIR says.
    "--target-dir",
    path.join(repoRoot, "native/resource-monitor/target"),
  ]);
  const monitorName = platform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
  const monitorDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resource-monitor-" });
  yield* fs.copyFile(
    path.join(repoRoot, "native/resource-monitor/target/release", monitorName),
    path.join(monitorDir, monitorName),
  );
  yield* run("Packing the runtime", "node", [
    "scripts/build-cli-archive.ts",
    "--platform",
    platform,
    "--arch",
    arch,
    "--version",
    input.version,
    "--resource-monitor-dir",
    monitorDir,
    "--output-dir",
    path.resolve(input.outputDir),
    "--host-libraries",
  ]);
});

const command = Command.make(
  "build-local-cli",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription("Version the build reports, such as 1.2.3-fork.1700000000+<commit>."),
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Directory that receives the archive."),
    ),
  },
  (input) => buildLocalCli(input).pipe(Effect.scoped),
).pipe(Command.withDescription("Build this checkout into a t3 CLI archive for this machine."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
