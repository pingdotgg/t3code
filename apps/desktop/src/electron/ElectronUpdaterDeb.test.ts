// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import { LinuxRelaunch, type LinuxRelaunchOptions } from "./linuxRelaunch.ts";

afterAll(() => {
  if (electronApp.resourcesPath) {
    NodeFS.rmSync(electronApp.resourcesPath, { recursive: true, force: true });
  }
});

const inheritedPath = process.env.PATH ?? "";

describe.skipIf(!electronApp.isLinux)("ElectronUpdater .deb install", () => {
  beforeEach(() => {
    electronApp.relaunches = 0;
    electronApp.onQuit = () => undefined;
    Object.assign(autoUpdater, { quitAndInstallCalled: false });
  });

  it.live(
    "keeps the main process responsive while dpkg installs, then relaunches via Linux helper",
    () =>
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

        const linuxRelaunches: Array<LinuxRelaunchOptions> = [];
        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }).pipe(
          Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code (Beta)/t3code"),
          Effect.provideService(HostProcess.Arguments, [
            "/opt/T3 Code (Beta)/t3code",
            "--no-sandbox",
          ]),
          Effect.provideService(HostProcess.WorkingDirectory, dir),
          Effect.provideService(HostProcess.Environment, { PATH: `${bin}:${inheritedPath}` }),
          Effect.provideService(LinuxRelaunch, (options) => {
            linuxRelaunches.push(options);
          }),
        );
        yield* Deferred.await(quit);

        assert.strictEqual(
          (yield* fileSystem.readFileString(installedPath)).trim(),
          `-i ${path.join(dir, "t3-code_1.0.1_amd64.deb")}`,
        );
        assert.strictEqual(electronApp.relaunches, 0);
        assert.deepStrictEqual(linuxRelaunches, [
          {
            execPath: "/opt/T3 Code (Beta)/t3code",
            args: ["--no-sandbox"],
            cwd: dir,
            env: { PATH: `${bin}:${inheritedPath}` },
          },
        ]);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live.each([
    { code: 126, stderr: "Error executing command as another user: Request dismissed\n" },
    { code: 127, stderr: "pkexec must be setuid root\n" },
  ])(
    "surfaces stderr and skips apt-get fallback when pkexec exits with code $code",
    ({ code, stderr }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-pkexec-err-" });
        const bin = path.join(dir, "bin");
        const callsPath = path.join(dir, "calls.log");
        yield* fileSystem.makeDirectory(bin);
        const tools = {
          pkexec: `echo "pkexec $*" >> '${callsPath}'\nprintf '%s\\n' '${stderr.trim()}' >&2\nexit ${code}`,
          dpkg: `echo "dpkg $*" >> '${callsPath}'`,
          "apt-get": `echo "apt-get $*" >> '${callsPath}'`,
        };
        for (const [name, script] of Object.entries(tools)) {
          yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
          yield* fileSystem.chmod(path.join(bin, name), 0o755);
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("PATH", `${bin}:${inheritedPath}`)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: path.join(dir, "t3-code_1.0.1_amd64.deb"),
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        const linuxRelaunches: Array<LinuxRelaunchOptions> = [];
        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        const error = yield* Effect.flip(
          electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }).pipe(
            Effect.provideService(LinuxRelaunch, (options) => {
              linuxRelaunches.push(options);
            }),
          ),
        );

        assert.strictEqual(error._tag, "ElectronUpdaterQuitAndInstallError");
        assert.instanceOf(error.cause, Error);
        assert.strictEqual(
          error.cause.message,
          `Command pkexec exited with code ${code}: ${stderr.trim()}`,
        );
        const calls = (yield* fileSystem.readFileString(callsPath)).trim().split("\n");
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(electronApp.relaunches, 0);
        assert.deepStrictEqual(linuxRelaunches, []);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live(
    "still falls back to apt-get install -f -y when dpkg fails with a non-elevation error",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-apt-fallback-" });
        const bin = path.join(dir, "bin");
        const aptArgsPath = path.join(dir, "apt-args.txt");
        yield* fileSystem.makeDirectory(bin);
        const tools = {
          pkexec: '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"',
          dpkg: 'echo "dependency problems prevent configuration" >&2\nexit 1',
          "apt-get": `echo "$@" > '${aptArgsPath}'`,
        };
        for (const [name, script] of Object.entries(tools)) {
          yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
          yield* fileSystem.chmod(path.join(bin, name), 0o755);
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("PATH", `${bin}:${inheritedPath}`)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: path.join(dir, "t3-code_1.0.1_amd64.deb"),
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });
        const quit = yield* Deferred.make<void>();
        electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);

        const linuxRelaunches: Array<LinuxRelaunchOptions> = [];
        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }).pipe(
          Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code (Beta)/t3code"),
          Effect.provideService(HostProcess.Arguments, ["/opt/T3 Code (Beta)/t3code"]),
          Effect.provideService(LinuxRelaunch, (options) => {
            linuxRelaunches.push(options);
          }),
        );
        yield* Deferred.await(quit);

        assert.strictEqual((yield* fileSystem.readFileString(aptArgsPath)).trim(), "install -f -y");
        assert.strictEqual(electronApp.relaunches, 0);
        assert.strictEqual(linuxRelaunches.length, 1);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );
});
