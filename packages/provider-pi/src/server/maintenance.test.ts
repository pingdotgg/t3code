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
    "keeps a wrapper's self-update unless it only launches a project's Pi",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-maintenance-" });
        const binaryPath = path.join(root, "pi-wrapper");
        const resolve = Effect.fn(function* (script: string, env?: NodeJS.ProcessEnv) {
          yield* fileSystem.writeFileString(binaryPath, `${script} "$@"\n`);
          yield* fileSystem.chmod(binaryPath, 0o755);
          return yield* resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
            binaryPath,
            env: { PATH: "", PI_CODING_AGENT_DIR: path.join(root, "agent"), ...env },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        });
        const cli = "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
        const projectWrapper = `#!/bin/sh\nexec node "/work/my app/${cli}"`;

        const project = yield* resolve(projectWrapper);
        assert.isNull(project.update);
        assert.equal(project.packageName, "@earendil-works/pi-coding-agent");
        assert.equal(project.installPath, yield* fileSystem.realPath(binaryPath));
        assert.isNull(
          (yield* resolve("#!/usr/bin/env bash\n# pinned\nexec $HOME/app/node_modules/.bin/pi"))
            .update,
        );

        const selfUpdate = ["update", "--self"];
        const fromEnv = yield* resolve(projectWrapper, { PI_SELF_UPDATE_COMMAND: "my-updater" });
        assert.deepEqual(fromEnv.update?.args, selfUpdate);
        for (const script of [
          `#!/usr/bin/env -S PI_SELF_UPDATE_COMMAND=my-updater sh\nexec node /work/app/${cli}`,
          `#!/bin/sh\nexport PI_SELF_UPDATE_COMMAND=my-updater\nexec node "/work/my app/${cli}"`,
          `#!/bin/zsh\nexec node /work/app/${cli}`,
          `#!/bin/sh\nexec node /opt/node/lib/${cli}`,
          `#!/bin/sh\nexec bun "$HOME/.bun/install/global/${cli}"`,
          `#!/bin/sh\nexec node "$PI_ROOT/${cli}"`,
        ]) {
          assert.deepEqual((yield* resolve(script)).update?.args, selfUpdate, script);
        }

        yield* fileSystem.makeDirectory(path.join(root, "agent"));
        yield* fileSystem.writeFileString(
          path.join(root, "agent", "settings.json"),
          JSON.stringify({ selfUpdateCommand: ["my-updater"] }),
        );
        assert.deepEqual((yield* resolve(projectWrapper)).update?.args, selfUpdate);
      }).pipe(Effect.scoped),
  );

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
});
