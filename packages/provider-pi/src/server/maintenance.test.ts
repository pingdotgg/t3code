import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveProviderMaintenanceCapabilitiesEffect } from "@t3tools/provider-core/server/maintenanceResolver";
import { PiMaintenanceResolver } from "./maintenance.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution should not spawn a process here"),
);

const resolveStandalone = Effect.fn(function* (input: {
  readonly bunBinaryRelease: boolean;
  readonly settings?: unknown;
  readonly env?: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-maintenance-" });
  const binaryPath = path.join(root, "pi", "pi");
  yield* fileSystem.makeDirectory(path.dirname(binaryPath), { recursive: true });
  yield* fileSystem.writeFileString(binaryPath, "#!/bin/sh\n");
  yield* fileSystem.chmod(binaryPath, 0o755);
  if (input.bunBinaryRelease) {
    yield* fileSystem.makeDirectory(path.join(root, "pi", "export-html"));
  }
  const agentDir = path.join(root, "agent");
  yield* fileSystem.makeDirectory(agentDir);
  if (input.settings !== undefined) {
    yield* fileSystem.writeFileString(
      path.join(agentDir, "settings.json"),
      typeof input.settings === "string" ? input.settings : JSON.stringify(input.settings),
    );
  }
  return yield* resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
    binaryPath,
    env: { PATH: "", PI_CODING_AGENT_DIR: agentDir, ...input.env },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
});

it.layer(NodeServices.layer)("PiMaintenanceResolver", (it) => {
  it.effect.skipIf(windowsHost)("leaves the standalone bun-binary release to manual updates", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveStandalone({ bunBinaryRelease: true });
      assert.isNull(capabilities.update);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("runs `pi update --self` when a self-update command is set", () =>
    Effect.gen(function* () {
      const fromSettings = yield* resolveStandalone({
        bunBinaryRelease: true,
        settings: { selfUpdateCommand: ["my-updater", "{version}"] },
      });
      assert.deepEqual(fromSettings.update?.args, ["update", "--self"]);
      // Windows tools often write a BOM; Pi strips it, and so does readFileString's TextDecoder.
      const fromBomSettings = yield* resolveStandalone({
        bunBinaryRelease: true,
        settings: `\uFEFF${JSON.stringify({ selfUpdateCommand: ["my-updater"] })}`,
      });
      assert.deepEqual(fromBomSettings.update?.args, ["update", "--self"]);
      const fromEnv = yield* resolveStandalone({
        bunBinaryRelease: true,
        env: { PI_SELF_UPDATE_COMMAND: "my-updater {version}" },
      });
      assert.deepEqual(fromEnv.update?.args, ["update", "--self"]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("keeps `pi update --self` for other standalone launchers", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveStandalone({ bunBinaryRelease: false });
      assert.deepEqual(capabilities.update?.args, ["update", "--self"]);
    }).pipe(Effect.scoped),
  );
});
