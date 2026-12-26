import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveProviderMaintenanceCapabilitiesEffect } from "@t3tools/provider-core/server/maintenanceResolver";
import { PiMaintenanceResolver } from "./maintenance.ts";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution should not spawn a process here"),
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

        const resolve = (env?: NodeJS.ProcessEnv) =>
          resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
            binaryPath,
            env: { PATH: "", PI_CODING_AGENT_DIR: path.join(root, "agent"), ...env },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        assert.isNull((yield* resolve()).update);
        const configured = yield* resolve({ PI_SELF_UPDATE_COMMAND: "my-updater" });
        assert.deepEqual(configured.update?.args, ["update", "--self"]);

        yield* fileSystem.writeFileString(
          binaryPath,
          `#!/bin/sh\nexport PI_SELF_UPDATE_COMMAND="my-updater"\nexec node ${cli} "$@"\n`,
        );
        assert.deepEqual((yield* resolve()).update?.args, ["update", "--self"]);

        // Pi can update npm's global root, and asks Yarn where its global folder is.
        let installDir = root;
        for (const globalDir of [path.join(root, "lib"), path.join(root, "yarn", "tools")]) {
          yield* fileSystem.makeDirectory(globalDir, { recursive: true });
          yield* fileSystem.rename(
            path.join(installDir, "node_modules"),
            path.join(globalDir, "node_modules"),
          );
          installDir = globalDir;
          const globalCli = cli.replace(root, globalDir);
          yield* fileSystem.writeFileString(binaryPath, `#!/bin/sh\nexec node ${globalCli} "$@"\n`);
          assert.deepEqual((yield* resolve()).update?.args, ["update", "--self"]);
        }
      }).pipe(Effect.scoped),
  );
});
