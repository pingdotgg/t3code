// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater, DebUpdater } from "electron-updater";
import * as NodeFS from "node:fs";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively and picks its autoUpdater class from
// resources/package-type the first time the singleton is read.
const electronApp = vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const NodeHoistedFS = process.getBuiltinModule("node:fs");
  const NodeOs = process.getBuiltinModule("node:os");
  const NodePath = process.getBuiltinModule("node:path");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const resourcesPath = NodeHoistedFS.mkdtempSync(
    NodePath.join(NodeOs.tmpdir(), "t3-deb-resources-"),
  );
  NodeHoistedFS.writeFileSync(NodePath.join(resourcesPath, "package-type"), "deb");
  Object.assign(process, { resourcesPath });
  const state = { relaunches: 0, onQuit: (): void => undefined };
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "T3 Code",
      isPackaged: true,
      relaunch: () => {
        state.relaunches += 1;
      },
      quit: () => state.onQuit(),
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
  return state;
});

import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { makeHarness } from "../updates/updatesTestHarness.ts";
import * as ElectronUpdater from "./ElectronUpdater.ts";

const inheritedPath = process.env.PATH ?? "";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater .deb install",
  () => {
    it.live("keeps the main process responsive while dpkg installs, then quits", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-install-" });
        const bin = path.join(dir, "bin");
        const startedPath = path.join(dir, "started");
        const releasedPath = path.join(dir, "released");
        const installedPath = path.join(dir, "installed");
        yield* fileSystem.makeDirectory(bin);
        const tools = {
          pkexec: '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"',
          // Blocks on one read of a FIFO that only the main event loop's watcher writes to. The
          // read's bound only lets a blocked main thread (the bug) fail instead of hanging forever.
          dpkg: `mkfifo '${releasedPath}'\nexec 3<>'${releasedPath}'\ntouch '${startedPath}'\nread -t 10 _ <&3 || exit 1\necho "$@" > '${installedPath}'`,
          "apt-get": "exit 1",
        };
        for (const [name, script] of Object.entries(tools)) {
          yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
          yield* fileSystem.chmod(path.join(bin, name), 0o755);
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("PATH", `${bin}:${inheritedPath}`)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        assert.instanceOf(autoUpdater, DebUpdater);
        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: path.join(dir, "t3-code_1.0.1_amd64.deb"),
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });
        const quit = yield* Deferred.make<void>();
        electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);

        // The watcher fires only if the main thread is free while dpkg runs.
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(dir, (_event, name) => {
              if (name !== "started") return;
              // Non-blocking: once dpkg has given up there is no reader, and the open fails instead
              // of wedging the main thread.
              try {
                const fifo = NodeFS.openSync(
                  releasedPath,
                  NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK,
                );
                NodeFS.writeSync(fifo, "\n");
                NodeFS.closeSync(fifo);
              } catch {}
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(quit);

        assert.strictEqual(
          (yield* fileSystem.readFileString(installedPath)).trim(),
          `-i ${path.join(dir, "t3-code_1.0.1_amd64.deb")}`,
        );
        assert.strictEqual(electronApp.relaunches, 1);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.effect("keeps the backend running when the password prompt is dismissed", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-dismissed-" });
        const promptedPath = path.join(dir, "prompted");
        const tools = {
          pkexec: `touch '${promptedPath}'\nexit 126`,
          dpkg: "exit 1",
          "apt-get": "exit 1",
        };
        for (const [name, script] of Object.entries(tools)) {
          yield* fileSystem.writeFileString(path.join(dir, name), `#!/bin/bash\n${script}\n`);
          yield* fileSystem.chmod(path.join(dir, name), 0o755);
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("PATH", `${dir}:${inheritedPath}`)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );
        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          quitAndInstallCalled: false,
          downloadedUpdateHelper: {
            file: path.join(dir, "t3-code_1.2.4_amd64.deb"),
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        let backendStops = 0;
        const harness = makeHarness({
          platform: "linux",
          packageType: "deb",
          electronUpdater: ElectronUpdater.make,
          stopBackend: Effect.sync(() => {
            backendStops += 1;
          }),
        });
        const result = yield* Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          const { changes } = yield* updates.subscribe;
          autoUpdater.emit("update-downloaded", {
            version: "1.2.4",
            files: [],
            path: "",
            sha512: "",
            releaseDate: "",
            downloadedFile: "",
          });
          yield* Stream.runHead(changes);
          return yield* updates.install;
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));

        assert.isTrue(yield* fileSystem.exists(promptedPath));
        assert.strictEqual(result.state.errorContext, "install");
        assert.strictEqual(backendStops, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  },
);
