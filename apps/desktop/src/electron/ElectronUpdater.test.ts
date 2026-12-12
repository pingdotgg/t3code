// @effect-diagnostics nodeBuiltinImport:off -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "T3 Code",
      isPackaged: true,
      quit: () => undefined,
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
});

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage without the updating process's descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "T3-Code-1.0.1.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");
        yield* fileSystem.writeFileString(
          stagedPath,
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\n`,
        );
        yield* fileSystem.chmod(stagedPath, 0o755);

        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("APPIMAGE", appImagePath)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Node cannot hold such a descriptor, so the
        // relaunch runs with fd 7 opened that way to stand in for them.
        const relaunched = yield* Deferred.make<void>();
        const realSpawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command, args, options) => {
              const child = realSpawn(
                "bash",
                ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                options,
              );
              child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
              return child;
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);

describe("ElectronUpdater unsigned macOS helpers", () => {
  it("resolves the enclosing .app bundle path from the Electron executable path", () => {
    assert.equal(
      ElectronUpdater.findMacAppBundlePath("/Applications/T4 (Beta).app/Contents/MacOS/T4 (Beta)"),
      "/Applications/T4 (Beta).app",
    );
    assert.isNull(ElectronUpdater.findMacAppBundlePath("/usr/local/bin/electron"));
  });

  it("distinguishes ad-hoc signatures from Developer ID signatures", () => {
    assert.isTrue(
      ElectronUpdater.isAdHocMacCodesignOutput(
        "Executable=/Applications/T4 (Beta).app/Contents/MacOS/T4 (Beta)\nIdentifier=com.t3everything.desktop\nSignature=adhoc\n",
      ),
    );
    assert.isFalse(
      ElectronUpdater.isAdHocMacCodesignOutput(
        "Executable=/Applications/T4 (Beta).app/Contents/MacOS/T4 (Beta)\nAuthority=Developer ID Application: Example Corp (ABCDE12345)\n",
      ),
    );
  });

  it.live("atomically swaps the target .app bundle and removes staging files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t4-mac-swap-" });
      const targetApp = path.join(dir, "T4 (Beta).app");
      const stageDir = path.join(dir, ".t4-update-stage");
      const newApp = path.join(stageDir, "T4 (Beta).app");

      yield* fileSystem.makeDirectory(targetApp, { recursive: true });
      yield* fileSystem.writeFileString(path.join(targetApp, "version.txt"), "0.1.13");
      yield* fileSystem.makeDirectory(newApp, { recursive: true });
      yield* fileSystem.writeFileString(path.join(newApp, "version.txt"), "0.1.14");

      const exitCode = yield* Effect.callback<number | null>((resume) => {
        const child = childProcess.spawn(
          "/bin/sh",
          [
            "-c",
            ElectronUpdater.MAC_APP_REPLACE_SCRIPT,
            "t4-mac-update",
            "99999999",
            targetApp,
            newApp,
            stageDir,
            "0",
          ],
          { stdio: "ignore" },
        );
        child.once("close", (code) => resume(Effect.succeed(code)));
      });

      assert.equal(exitCode, 0);
      assert.equal(yield* fileSystem.readFileString(path.join(targetApp, "version.txt")), "0.1.14");
      assert.isFalse(yield* fileSystem.exists(stageDir));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
