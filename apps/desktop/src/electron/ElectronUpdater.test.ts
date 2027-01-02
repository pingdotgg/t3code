// oxlint-disable effecttsgo/node-builtin-import -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

const openPath = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>());

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
const nativeUpdater = vi.hoisted(() => {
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
    shell: { openPath },
  };
  require.cache[electronPath] = electronModule;
  return electronModule.exports.autoUpdater as InstanceType<typeof NodeEvents.EventEmitter>;
});

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "ElectronUpdater macOS install",
  () => {
    it.effect(
      "retries a failed macOS install without fetching the staged archive again and stages a replacement",
      () =>
        Effect.gen(function* () {
          const updater = yield* ElectronUpdater.ElectronUpdater;
          autoUpdater.logger = null;
          yield* updater.setAutoInstallOnAppQuit(false);
          const checkForUpdates = vi
            .fn(() => nativeUpdater.emit("update-downloaded"))
            .mockImplementationOnce(() =>
              nativeUpdater.emit("error", new Error("Local feed unavailable")),
            );
          const quitAndInstall = vi.fn().mockImplementationOnce(() => {
            nativeUpdater.emit("error", new Error("Installer refused to relaunch"));
          });
          Object.assign(nativeUpdater, { checkForUpdates, quitAndInstall });
          const before = nativeUpdater.listenerCount("update-downloaded");
          const failure = yield* Effect.flip(updater.prepareInstall);
          assert.equal(failure._tag, "ElectronUpdaterQuitAndInstallError");
          assert.equal(nativeUpdater.listenerCount("update-downloaded"), before);
          assert.equal(quitAndInstall.mock.calls.length, 0);
          checkForUpdates.mockClear();
          checkForUpdates.mockImplementationOnce(() => true);
          const slow = yield* updater.prepareInstall.pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("45 seconds");
          assert.equal((yield* Fiber.join(slow))._tag, "ElectronUpdaterQuitAndInstallError");
          const retry = yield* updater.prepareInstall.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          assert.equal(checkForUpdates.mock.calls.length, 1);
          nativeUpdater.emit("update-downloaded");
          yield* Fiber.join(retry);
          assert.equal(nativeUpdater.listenerCount("update-downloaded"), before);
          assert.equal(quitAndInstall.mock.calls.length, 0);
          const onError = vi.fn();
          yield* updater.on("error", onError);
          const install = updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
          yield* install;
          assert.equal(onError.mock.calls.length, 1);

          yield* updater.prepareInstall;
          yield* install;
          assert.equal(checkForUpdates.mock.calls.length, 1);
          assert.equal(quitAndInstall.mock.calls.length, 2);

          autoUpdater.emit("update-downloaded", {
            version: "1.0.2",
            downloadedFile: "/cache/update.zip",
            files: [],
            path: "update.zip",
            sha512: "test",
            releaseDate: "2026-12-14T00:00:00Z",
          });
          yield* updater.prepareInstall;
          assert.equal(checkForUpdates.mock.calls.length, 2);
        }).pipe(Effect.provide(ElectronUpdater.layer)),
    );
  },
);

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

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "ElectronUpdater Windows install",
  () => {
    // Antivirus can hold a fresh installer; spawning it then throws EBUSY.
    const installWith = (
      attempts: ReadonlyArray<"locked" | "missing" | "starts">,
      options: { readonly openPathProblem?: string; readonly downloaded?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const quit = vi.fn();
        const spawned: Array<string> = [];
        const realSpawn = childProcess.spawn;
        const onError = vi.fn();
        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          app: { quit },
          quitAndInstallCalled: false,
          downloadedUpdateHelper:
            options.downloaded === false
              ? null
              : {
                  file: "C:/updates/T3-Code-1.0.1.exe",
                  downloadedFileInfo: { isAdminRightsRequired: false },
                },
        });
        openPath.mockResolvedValue(options.openPathProblem ?? "");
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command) => {
              const outcome = attempts[Math.min(spawned.length, attempts.length - 1)];
              spawned.push(command);
              if (outcome !== "starts") {
                const code = outcome === "locked" ? "EBUSY" : "ENOENT";
                throw Object.assign(new Error(`spawn ${code}`), { code });
              }
              return Object.assign(new NodeEvents.EventEmitter(), {
                pid: 42,
                unref: () => undefined,
              }) as unknown as NodeChildProcess.ChildProcess;
            };
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
            }),
        );
        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.on("error", onError);
        const exit = yield* Effect.exit(
          electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
        );
        return { exit: exit._tag, quits: quit.mock.calls.length, spawns: spawned.length, onError };
      }).pipe(Effect.scoped, Effect.provide(ElectronUpdater.layer));

    it.live("stays open when the installer cannot start", () =>
      Effect.gen(function* () {
        const result = yield* installWith(["locked"]);
        assert.equal(result.quits, 0);
        assert.equal(result.exit, "Failure");
        // Reported once, as the failure, so the caller answers after recovery has finished.
        assert.equal(result.onError.mock.calls.length, 0);
      }),
    );

    it.live("fails when there is no downloaded installer to start", () =>
      Effect.gen(function* () {
        const result = yield* installWith(["starts"], { downloaded: false });
        assert.equal(result.exit, "Failure");
        assert.equal(result.quits, 0);
      }),
    );

    it.live("quits only if the shell opens an installer that could not be spawned", () =>
      Effect.gen(function* () {
        const opened = yield* installWith(["missing"]);
        assert.equal(opened.exit, "Success");
        assert.equal(opened.quits, 1);
        const refused = yield* installWith(["missing"], { openPathProblem: "File not found" });
        assert.equal(refused.exit, "Failure");
        assert.equal(refused.quits, 0);
      }),
    );

    it.live("quits once the installer starts after a short lock", () =>
      Effect.gen(function* () {
        const result = yield* installWith(["locked", "locked", "starts"]);
        assert.equal(result.spawns, 3);
        assert.equal(result.quits, 1);
        assert.equal(result.exit, "Success");
        assert.equal(result.onError.mock.calls.length, 0);
      }),
    );
  },
);
