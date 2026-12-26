import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveProviderMaintenanceCapabilitiesEffect } from "@t3tools/provider-core/server/maintenanceResolver";
import { PiMaintenanceResolver } from "./maintenance.ts";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution should not spawn a process here"),
);

const npmRootSpawner = (root: string) =>
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(`${root}\n`)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

const resolveStandalone = Effect.fn(function* (
  env: NodeJS.ProcessEnv,
  options?: { readonly quotedWrapper?: boolean; readonly brandName?: string },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-maintenance-" });
  const releaseBinary = path.join(root, "pi release", "pi");
  yield* fileSystem.makeDirectory(path.join(root, "pi release", "export-html"), {
    recursive: true,
  });
  yield* fileSystem.writeFileString(
    path.join(root, "pi release", "package.json"),
    JSON.stringify({ piConfig: { name: options?.brandName, configDir: ".pi" } }),
  );
  yield* fileSystem.writeFileString(releaseBinary, "#!/bin/sh\n");
  yield* fileSystem.chmod(releaseBinary, 0o755);
  const binaryPath = options?.quotedWrapper ? path.join(root, "bin", "pi") : releaseBinary;
  if (options?.quotedWrapper) {
    yield* fileSystem.makeDirectory(path.dirname(binaryPath));
    yield* fileSystem.writeFileString(binaryPath, `#!/bin/sh\nexec "${releaseBinary}" "$@"\n`);
    yield* fileSystem.chmod(binaryPath, 0o755);
  }
  return yield* resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
    binaryPath,
    env: { PATH: "", PI_CODING_AGENT_DIR: path.join(root, "agent"), ...env },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
});

it.layer(NodeServices.layer)("PiMaintenanceResolver", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps the standalone release manual-only unless Pi has a self-update command",
    () =>
      Effect.gen(function* () {
        assert.isNull((yield* resolveStandalone({})).update);
        assert.isNull((yield* resolveStandalone({}, { quotedWrapper: true })).update);
        const configured = yield* resolveStandalone({ PI_SELF_UPDATE_COMMAND: "my-updater" });
        assert.deepEqual(configured.update?.args, ["update", "--self"]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not check a rebranded release against Pi's npm package",
    () =>
      Effect.gen(function* () {
        for (const quotedWrapper of [false, true]) {
          const pi = yield* resolveStandalone({}, { quotedWrapper });
          assert.equal(pi.packageName, "@earendil-works/pi-coding-agent");
          const fork = yield* resolveStandalone({}, { quotedWrapper, brandName: "fork" });
          assert.isNull(fork.packageName);
          assert.isNull(fork.update);
        }
        const configured = yield* resolveStandalone(
          { PI_SELF_UPDATE_COMMAND: "my-updater" },
          { brandName: "fork" },
        );
        assert.isNull(configured.packageName);
        assert.deepEqual(configured.update?.args, ["update", "--self"]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not offer a self-update for a project-local npm install behind a shell script",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-maintenance-" });
        const packageDir = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
        const cli = path.join(packageDir, "dist", "bundle", "cli.js");
        yield* fileSystem.makeDirectory(path.dirname(cli), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(packageDir, "package.json"),
          JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.10.0" }),
        );
        yield* fileSystem.writeFileString(cli, "#!/usr/bin/env node\n");
        const binaryPath = path.join(root, "bin", "pi");
        yield* fileSystem.makeDirectory(path.dirname(binaryPath));
        yield* fileSystem.writeFileString(binaryPath, `#!/bin/sh\nexec node ${cli} "$@"\n`);
        yield* fileSystem.chmod(binaryPath, 0o755);

        const pi = yield* resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
          binaryPath,
          env: { PATH: "", PI_CODING_AGENT_DIR: path.join(root, "agent") },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        assert.isNull(pi.update);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps Pi's updater for a script around an install below npm's global folder",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-maintenance-" });
        const bin = path.join(root, "bin");
        yield* fileSystem.makeDirectory(bin);
        yield* fileSystem.writeFileString(path.join(bin, "npm"), "#!/bin/sh\n");
        yield* fileSystem.chmod(path.join(bin, "npm"), 0o755);
        // npm's global folder is <prefix>/lib/node_modules, here a link to a folder without `lib`.
        yield* fileSystem.makeDirectory(path.join(root, "prefix"));
        yield* fileSystem.symlink(path.join(root, "tools"), path.join(root, "prefix", "lib"));
        const resolveLauncher = Effect.fn(function* (
          installDir: string,
          env: NodeJS.ProcessEnv = {},
          preamble = "",
        ) {
          const cli = path.join(
            root,
            installDir,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "cli.js",
          );
          yield* fileSystem.makeDirectory(path.dirname(cli), { recursive: true });
          yield* fileSystem.writeFileString(cli, "#!/usr/bin/env node\n");
          const binaryPath = path.join(bin, `pi-${installDir}`);
          yield* fileSystem.writeFileString(
            binaryPath,
            `#!/bin/sh\n${preamble}exec node "${cli}" "$@"\n`,
          );
          yield* fileSystem.chmod(binaryPath, 0o755);
          return yield* resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
            binaryPath,
            env: { PATH: bin, PI_CODING_AGENT_DIR: path.join(root, "agent"), ...env },
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              npmRootSpawner(path.join(root, "prefix", "lib", "node_modules")),
            ),
          );
        });

        assert.equal((yield* resolveLauncher("tools")).update?.lockKey, "pi-native");
        assert.isNull((yield* resolveLauncher("project")).update);
        const configured = yield* resolveLauncher("project", {
          PI_SELF_UPDATE_COMMAND: "my-updater",
        });
        assert.equal(configured.update?.lockKey, "pi-native");
        const managed = yield* resolveLauncher("project", {
          PI_MANAGED_INSTALL_ROOT: path.join(root, "project"),
        });
        assert.equal(managed.update?.lockKey, "pi-native");
        // A launcher that does more than start Pi can set Pi's updater or run the update itself.
        for (const preamble of [
          'export PI_SELF_UPDATE_COMMAND="my-updater {installSpec}"\n',
          `export PI_MANAGED_INSTALL_ROOT=${path.join(root, "project")}\n`,
          `. ${path.join(root, "pi-env")}\n`,
          'if [ "$1" = update ]; then exec npm install --prefix /opt/my-pi pi@latest; fi\n',
        ]) {
          const launcher = yield* resolveLauncher("project", {}, preamble);
          assert.equal(launcher.update?.lockKey, "pi-native");
        }
      }).pipe(Effect.scoped),
  );
});
