// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { autoUpdater, DebUpdater } from "electron-updater";
import * as NodeFS from "node:fs";
import { afterAll, vi } from "vite-plus/test";

// electron-updater requires Electron natively and picks its autoUpdater class from
// resources/package-type the first time the singleton is read.
const electronApp = await vi.hoisted(async () => {
  const { Platform } = await import("@t3tools/shared/HostProcess");
  const isLinux = Platform.defaultValue() === "linux";
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const NodeHoistedFS = process.getBuiltinModule("node:fs");
  const NodeOs = process.getBuiltinModule("node:os");
  const NodePath = process.getBuiltinModule("node:path");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const resourcesPath = isLinux
    ? NodeHoistedFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-deb-resources-"))
    : undefined;
  if (resourcesPath) {
    NodeHoistedFS.writeFileSync(NodePath.join(resourcesPath, "package-type"), "deb");
    Object.assign(process, { resourcesPath });
  }
  const state = { isLinux, resourcesPath, relaunches: 0, onQuit: (): void => undefined };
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

import { describeUpdateErrorCause } from "../updates/DesktopUpdates.ts";
import * as ElectronUpdater from "./ElectronUpdater.ts";

afterAll(() => {
  if (electronApp.resourcesPath) {
    NodeFS.rmSync(electronApp.resourcesPath, { recursive: true, force: true });
  }
});

const inheritedPath = process.env.PATH ?? "";

describe.skipIf(!electronApp.isLinux)("ElectronUpdater .deb install", () => {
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

  const setupHeadless = Effect.fn("setupHeadless")(function* (
    sudo: (installerPath: string) => string,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-headless-" });
    const bin = path.join(dir, "bin");
    const installedPath = path.join(dir, "installed");
    const repairedPath = path.join(dir, "repaired");
    const installerPath = path.join(dir, "t3-code_1.0.1_amd64.deb");
    yield* fileSystem.makeDirectory(bin);
    const tools = {
      pkexec:
        'echo "Error executing command as another user: No authentication agent found." >&2\nexit 127',
      sudo: sudo(installerPath),
      dpkg: `echo "$@" > '${installedPath}'`,
      "apt-get": `touch '${repairedPath}'`,
    };
    for (const [name, script] of Object.entries(tools)) {
      yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
      yield* fileSystem.chmod(path.join(bin, name), 0o755);
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.stubEnv("PATH", `${bin}:${inheritedPath}`);
        vi.stubEnv("DISPLAY", undefined);
        vi.stubEnv("WAYLAND_DISPLAY", undefined);
      }),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    autoUpdater.logger = null;
    Object.assign(autoUpdater, {
      quitAndInstallCalled: false,
      downloadedUpdateHelper: {
        file: installerPath,
        downloadedFileInfo: { isAdminRightsRequired: false },
      },
    });
    return { installerPath, installedPath, repairedPath };
  });

  it.live("installs with passwordless sudo when pkexec has no authentication agent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // sudoers can allow this one command only, so any other one is refused.
      const { installerPath, installedPath } = yield* setupHeadless(
        (installer) =>
          `[ "$*" = "-n /bin/bash -c dpkg -i ${installer}" ] || { echo "sudo: a password is required" >&2; exit 1; }\nshift\nexec "$@"`,
      );
      const quit = yield* Deferred.make<void>();
      electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);

      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
      yield* Deferred.await(quit);

      assert.strictEqual(
        (yield* fileSystem.readFileString(installedPath)).trim(),
        `-i ${installerPath}`,
      );
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("says why and how to install by hand when sudo needs a password", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { installerPath, repairedPath } = yield* setupHeadless(
        () => 'echo "sudo: a password is required" >&2\nexit 1',
      );
      const relaunches = electronApp.relaunches;

      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      const error = yield* Effect.flip(
        electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
      );

      const shown = describeUpdateErrorCause(error.cause);
      assert.include(shown, `sudo dpkg -i ${installerPath}`);
      assert.include(shown, "No authentication agent found");
      assert.include(shown, "sudo: a password is required");
      assert.isFalse(yield* fileSystem.exists(repairedPath));
      assert.strictEqual(electronApp.relaunches, relaunches);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );
});
