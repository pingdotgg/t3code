// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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

import * as ElectronUpdater from "./ElectronUpdater.ts";

const inheritedPath = process.env.PATH ?? "";

const failedDebInstall = (tools: Record<string, string>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-install-" });
    const bin = path.join(dir, "bin");
    const ranPath = path.join(dir, "ran");
    yield* fileSystem.makeDirectory(bin);
    for (const [name, script] of Object.entries(tools)) {
      yield* fileSystem.writeFileString(
        path.join(bin, name),
        `#!/bin/bash\necho ${name} >> '${ranPath}'\n${script}\n`,
      );
      yield* fileSystem.chmod(path.join(bin, name), 0o755);
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("PATH", `${bin}:${inheritedPath}`)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    autoUpdater.logger = null;
    // A previous install in this process leaves quitAndInstallCalled set.
    Object.assign(autoUpdater, {
      quitAndInstallCalled: false,
      downloadedUpdateHelper: {
        file: path.join(dir, "t3-code_1.0.1_amd64.deb"),
        downloadedFileInfo: { isAdminRightsRequired: false },
      },
    });
    const relaunchesBefore = electronApp.relaunches;
    const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
    const exit = yield* Effect.exit(
      electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
    );
    const ran = (yield* fileSystem.readFileString(ranPath)).trim().split("\n");
    return { exit, ran, relaunched: electronApp.relaunches - relaunchesBefore };
  });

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

    it.live("does not run apt-get when the password prompt is dismissed", () =>
      Effect.gen(function* () {
        const { ran, relaunched } = yield* failedDebInstall({
          // pkexec exits 126 when the user dismisses the polkit prompt; nothing ran as root.
          pkexec: `case "$*" in *dpkg*) echo "Request dismissed" >&2; exit 126 ;; esac\n[ "$1" = --disable-internal-agent ] && shift\nexec "$@"`,
          dpkg: "exit 0",
          "apt-get": "exit 0",
        });
        assert.deepStrictEqual(ran, ["pkexec"]);
        assert.strictEqual(relaunched, 0);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.live("reports why pkexec failed", () =>
      Effect.gen(function* () {
        const { exit } = yield* failedDebInstall({
          pkexec: 'echo "pkexec must be setuid root" >&2\nexit 127',
          dpkg: "exit 0",
          "apt-get": "exit 0",
        });
        assert.include(String(Exit.isFailure(exit) && exit.cause), "pkexec must be setuid root");
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);
