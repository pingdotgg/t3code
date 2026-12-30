// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { autoUpdater, DebUpdater } from "electron-updater";
import * as NodeFS from "node:fs";
import { afterAll, beforeEach, vi } from "vite-plus/test";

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

const setupDebTools = (tools: Record<string, string>, includeInheritedPath = false) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-install-" });
    const bin = path.join(dir, "bin");
    yield* fileSystem.makeDirectory(bin);
    for (const [name, script] of Object.entries(tools)) {
      yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
      yield* fileSystem.chmod(path.join(bin, name), 0o755);
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("PATH", includeInheritedPath ? `${bin}:${inheritedPath}` : bin)),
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
    return { dir, fileSystem, path };
  });

describe.skipIf(!electronApp.isLinux)("ElectronUpdater .deb install", () => {
  beforeEach(() => {
    electronApp.relaunches = 0;
    electronApp.onQuit = () => undefined;
    Object.assign(autoUpdater, { quitAndInstallCalled: false });
  });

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

  it.live(
    "does not run apt-get or relaunch when pkexec authentication is cancelled or denied",
    () =>
      Effect.gen(function* () {
        for (const exitCode of [126, 127]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              electronApp.relaunches = 0;
              let quits = 0;
              electronApp.onQuit = () => {
                quits += 1;
              };
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const markerDir = yield* fileSystem.makeTempDirectoryScoped({
                prefix: "t3-deb-cancel-",
              });
              const promptsPath = path.join(markerDir, "prompts");
              const aptCalledPath = path.join(markerDir, "apt-called");
              yield* setupDebTools({
                // First prompt is cancelled/denied; a second prompt simulates the user approving it.
                pkexec: `if [ ! -e '${promptsPath}' ]; then echo first > '${promptsPath}'; exit ${exitCode}; fi
echo second >> '${promptsPath}'
[ "$1" = --disable-internal-agent ] && shift
exec "$@"`,
                dpkg: "exit 0",
                "apt-get": `echo "$@" > '${aptCalledPath}'`,
              });

              const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
              const error = yield* Effect.flip(
                electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
              );
              assert.strictEqual(error._tag, "ElectronUpdaterQuitAndInstallError");
              assert.strictEqual((yield* fileSystem.readFileString(promptsPath)).trim(), "first");
              assert.isFalse(yield* fileSystem.exists(aptCalledPath));
              assert.strictEqual(electronApp.relaunches, 0);
              assert.strictEqual(quits, 0);
            }),
          );
        }
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live(
    "does not run apt-get or relaunch when kdesudo or sudo authentication fails with exit code 1",
    () =>
      Effect.gen(function* () {
        const cases = [
          {
            sudo: "kdesudo",
            authFailureStderr: "",
            execSecond:
              'while [ "$1" != "-c" ] && [ "$#" -gt 0 ]; do shift; done; shift; exec /bin/sh -c "$1"',
          },
          {
            sudo: "sudo",
            authFailureStderr: "sudo: a password is required",
            execSecond: 'exec "$@"',
          },
        ] as const;

        for (const testCase of cases) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              electronApp.relaunches = 0;
              let quits = 0;
              electronApp.onQuit = () => {
                quits += 1;
              };
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const markerDir = yield* fileSystem.makeTempDirectoryScoped({
                prefix: "t3-deb-sudo-cancel-",
              });
              const promptsPath = path.join(markerDir, "prompts");
              const aptCalledPath = path.join(markerDir, "apt-called");
              yield* setupDebTools({
                [testCase.sudo]: `if [ ! -e '${promptsPath}' ]; then echo first > '${promptsPath}'; ${testCase.authFailureStderr ? `echo '${testCase.authFailureStderr}' >&2; ` : ""}exit 1; fi
echo second >> '${promptsPath}'
${testCase.execSecond}`,
                dpkg: "exit 0",
                "apt-get": `echo "$@" > '${aptCalledPath}'`,
              });

              const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
              const error = yield* Effect.flip(
                electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
              );
              assert.strictEqual(error._tag, "ElectronUpdaterQuitAndInstallError");
              assert.strictEqual((yield* fileSystem.readFileString(promptsPath)).trim(), "first");
              assert.isFalse(yield* fileSystem.exists(aptCalledPath));
              assert.strictEqual(electronApp.relaunches, 0);
              assert.strictEqual(quits, 0);
            }),
          );
        }
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live(
    "runs apt-get install -f -y when dpkg fails with exit code 1 for missing dependencies",
    () =>
      Effect.gen(function* () {
        const cases = [
          {
            sudo: "pkexec",
            script: '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"',
          },
          {
            sudo: "kdesudo",
            script:
              'while [ "$1" != "-c" ] && [ "$#" -gt 0 ]; do shift; done; shift; exec /bin/sh -c "$1"',
          },
          {
            sudo: "sudo",
            script: 'exec "$@"',
          },
        ] as const;

        for (const testCase of cases) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              electronApp.relaunches = 0;
              const quit = yield* Deferred.make<void>();
              electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const markerDir = yield* fileSystem.makeTempDirectoryScoped({
                prefix: "t3-deb-deps-",
              });
              const aptArgsPath = path.join(markerDir, "apt-args");
              yield* setupDebTools({
                [testCase.sudo]: testCase.script,
                dpkg: "echo 'dpkg: dependency problems prevent configuration of t3-code:' >&2\nexit 1",
                "apt-get": `echo "$@" > '${aptArgsPath}'`,
              });

              const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
              yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
              yield* Deferred.await(quit);

              assert.strictEqual(
                (yield* fileSystem.readFileString(aptArgsPath)).trim(),
                "install -f -y",
              );
              assert.strictEqual(electronApp.relaunches, 1);
            }),
          );
        }
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("does not run apt-get or relaunch when dpkg exits with a fatal error code", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const markerDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-fatal-" });
      const aptCalledPath = path.join(markerDir, "apt-called");
      let quits = 0;
      electronApp.onQuit = () => {
        quits += 1;
      };
      yield* setupDebTools({
        pkexec: '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"',
        dpkg: "echo 'dpkg: error: cannot access archive' >&2\nexit 2",
        "apt-get": `echo "$@" > '${aptCalledPath}'`,
      });

      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      const error = yield* Effect.flip(
        electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
      );
      assert.strictEqual(error._tag, "ElectronUpdaterQuitAndInstallError");
      assert.isFalse(yield* fileSystem.exists(aptCalledPath));
      assert.strictEqual(electronApp.relaunches, 0);
      assert.strictEqual(quits, 0);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );
});
