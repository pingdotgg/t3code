// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

import * as ElectronUpdater from "./ElectronUpdater.ts";

afterAll(() => {
  if (electronApp.resourcesPath) {
    NodeFS.rmSync(electronApp.resourcesPath, { recursive: true, force: true });
  }
});

const inheritedPath = process.env.PATH ?? "";

const installTools = Effect.fn(function* (dir: string, tools: Readonly<Record<string, string>>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = path.join(dir, "bin");
  yield* fileSystem.makeDirectory(bin);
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
    quitAndInstallCalled: false,
    downloadedUpdateHelper: {
      file: path.join(dir, "t3-code_1.0.1_amd64.deb"),
      downloadedFileInfo: { isAdminRightsRequired: false },
    },
  });
});

describe.skipIf(!electronApp.isLinux)("ElectronUpdater .deb install", () => {
  it.live("keeps the main process responsive while dpkg installs, then quits", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-install-" });
      const startedPath = path.join(dir, "started");
      const releasedPath = path.join(dir, "released");
      const installedPath = path.join(dir, "installed");
      yield* installTools(dir, {
        pkexec: '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"',
        // Blocks on one read of a FIFO that only the main event loop's watcher writes to. The
        // read's bound only lets a blocked main thread (the bug) fail instead of hanging forever.
        dpkg: `mkfifo '${releasedPath}'\nexec 3<>'${releasedPath}'\ntouch '${startedPath}'\nread -t 10 _ <&3 || exit 1\necho "$@" > '${installedPath}'`,
        "apt-get": "exit 1",
      });
      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      const quit = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);

      // The watcher fires only if the main thread is free while dpkg runs.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.watch(dir, (_event, name) => {
            if (name !== "started") return;
            Deferred.doneUnsafe(started, Effect.void);
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      );

      const install = yield* electronUpdater
        .quitAndInstall({ isSilent: true, isForceRunAfter: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      assert.isFalse(yield* electronUpdater.cancelInstall);
      yield* Effect.sync(() => {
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
      });
      yield* Fiber.join(install);
      yield* Deferred.await(quit);

      assert.strictEqual(
        (yield* fileSystem.readFileString(installedPath)).trim(),
        `-i ${path.join(dir, "t3-code_1.0.1_amd64.deb")}`,
      );
      assert.strictEqual(electronApp.relaunches, 1);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live.each([
    { helper: "pkexec", onCancel: "exit 1" },
    // Stays open after the cancel, and the password is entered afterwards.
    { helper: "kdesudo", onCancel: 'bash -c "${@: -1}"; exit' },
  ])("cancels an unanswered $helper prompt for good", ({ helper, onCancel }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-cancel-" });
      const promptsPath = path.join(dir, "prompts");
      const closedPath = path.join(dir, "closed");
      const installedPath = path.join(dir, "installed");
      const neverPath = path.join(dir, "never");
      yield* installTools(dir, {
        // The read's bound only lets a prompt that is never cancelled (the bug) end.
        [helper]: `trap 'touch "${closedPath}"' EXIT\ntrap '${onCancel}' TERM\nmkfifo '${neverPath}'\nexec 3<>'${neverPath}'\necho prompt >> '${promptsPath}'\nread -t 10 _ <&3\nexit 1`,
        dpkg: `touch '${installedPath}'`,
        "apt-get": `touch '${installedPath}'`,
      });
      const prompted = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.watch(dir, (_event, name) => {
            if (name === "prompts") Deferred.doneUnsafe(prompted, Effect.void);
            if (name === "closed") Deferred.doneUnsafe(closed, Effect.void);
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      );

      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      const install = yield* electronUpdater
        .quitAndInstall({ isSilent: true, isForceRunAfter: true })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(prompted);

      assert.isTrue(yield* electronUpdater.cancelInstall);
      const error = yield* Fiber.join(install);
      assert.include(String(error.cause), "The update install was cancelled");
      yield* Deferred.await(closed);
      assert.strictEqual(yield* fileSystem.readFileString(promptsPath), "prompt\n");
      assert.isFalse(yield* fileSystem.exists(installedPath));
      assert.isFalse(yield* electronUpdater.cancelInstall);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );
});
