// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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

const quotedPath = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const stubEnvironment = (env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    }),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

interface DebTools {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly dir: string;
  readonly bin: string;
  readonly installerPath: string;
  readonly ranPath: string;
  readonly env: Record<string, string>;
}

const makeDebTools = (env: { readonly display: string; readonly waylandDisplay: string }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-install-" });
    const bin = path.join(dir, "bin");
    yield* fileSystem.makeDirectory(bin);
    return {
      fileSystem,
      path,
      dir,
      bin,
      installerPath: path.join(dir, "t3-code_1.0.1_amd64.deb"),
      ranPath: path.join(dir, "ran"),
      env: {
        PATH: `${bin}:${inheritedPath}`,
        DISPLAY: env.display,
        WAYLAND_DISPLAY: env.waylandDisplay,
      },
    } satisfies DebTools;
  });

const writeDebTools = (deb: DebTools, tools: Record<string, string>) =>
  Effect.forEach(
    Object.entries(tools),
    ([name, script]) =>
      Effect.gen(function* () {
        const file = deb.path.join(deb.bin, name);
        yield* deb.fileSystem.writeFileString(file, `#!/bin/bash\n${script}\n`);
        yield* deb.fileSystem.chmod(file, 0o755);
      }),
    { discard: true },
  );

const startDebInstall = (deb: DebTools) =>
  Effect.gen(function* () {
    autoUpdater.logger = null;
    // An earlier install in this process can leave quitAndInstallCalled set.
    Object.assign(autoUpdater, {
      quitAndInstallCalled: false,
      downloadedUpdateHelper: {
        file: deb.installerPath,
        downloadedFileInfo: { isAdminRightsRequired: false },
      },
    });
    const relaunchesBefore = electronApp.relaunches;
    const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
    const exit = yield* Effect.exit(
      electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
    );
    const ran = (yield* deb.fileSystem
      .readFileString(deb.ranPath)
      .pipe(Effect.orElseSucceed(() => "")))
      .trim()
      .split("\n")
      .filter(Boolean);
    return { exit, ran, relaunches: electronApp.relaunches - relaunchesBefore };
  });

// Succeeds only when called as `sudo -n ...`: drops -n and runs the rest.
const SUDO_NON_INTERACTIVE =
  '[ "$1" = -n ] || { echo "sudo was not called with -n" >&2; exit 2; }\nshift\nexec "$@"';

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
      // A graphical session keeps electron-updater's own pkexec choice under test.
      yield* stubEnvironment({
        PATH: `${bin}:${inheritedPath}`,
        DISPLAY: ":0",
        WAYLAND_DISPLAY: "",
      });

      assert.instanceOf(autoUpdater, DebUpdater);
      autoUpdater.logger = null;
      Object.assign(autoUpdater, {
        quitAndInstallCalled: false,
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

  it.live("uses sudo -n instead of pkexec when the session has no display", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: "", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\nexit 1`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\n${SUDO_NON_INTERACTIVE}`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepStrictEqual(ran, [
        `sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`,
        `dpkg -i ${deb.installerPath}`,
      ]);
      assert.strictEqual(relaunches, 1);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("falls back to sudo -n when pkexec has no authentication agent", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: ":0", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\necho "No authentication agent found." >&2\nexit 127`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\n${SUDO_NON_INTERACTIVE}`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepStrictEqual(ran, [
        `pkexec --disable-internal-agent /bin/bash -c dpkg -i ${deb.installerPath}`,
        `sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`,
        `dpkg -i ${deb.installerPath}`,
      ]);
      assert.strictEqual(relaunches, 1);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("reports why non-interactive sudo failed and skips the apt-get fallback", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: "", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\nexit 1`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\necho "sudo: a password is required" >&2\nexit 1`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isFailure(exit));
      const rendered = String(Exit.isFailure(exit) && exit.cause);
      assert.include(rendered, `Command sudo exited with code 1: sudo: a password is required`);
      assert.include(
        rendered,
        `Install the update manually: sudo dpkg -i ${quotedPath(deb.installerPath)}`,
      );
      // Only the refused dpkg attempt ran: no pkexec, no apt-get retry, no relaunch.
      assert.deepStrictEqual(ran, [`sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`]);
      assert.strictEqual(relaunches, 0);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("finds a sudo refusal after an earlier stderr warning and skips apt-get", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: "", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\nexit 1`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\necho "sudo: unable to resolve host t3" >&2\necho "sudo: a password is required" >&2\nexit 1`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isFailure(exit));
      const rendered = String(Exit.isFailure(exit) && exit.cause);
      assert.include(rendered, `Command sudo exited with code 1: sudo: unable to resolve host t3`);
      assert.include(
        rendered,
        `Install the update manually: sudo dpkg -i ${quotedPath(deb.installerPath)}`,
      );
      assert.deepStrictEqual(ran, [`sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`]);
      assert.strictEqual(relaunches, 0);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("treats sudo-rs interactive authentication refusals like password refusals", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: "", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\nexit 1`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\necho "sudo: interactive authentication is required" >&2\nexit 1`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isFailure(exit));
      const rendered = String(Exit.isFailure(exit) && exit.cause);
      assert.include(
        rendered,
        `Command sudo exited with code 1: sudo: interactive authentication is required`,
      );
      assert.include(
        rendered,
        `Install the update manually: sudo dpkg -i ${quotedPath(deb.installerPath)}`,
      );
      assert.deepStrictEqual(ran, [`sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`]);
      assert.strictEqual(relaunches, 0);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("keeps the helper error and skips apt-get when sudo refuses after pkexec 127", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: ":0", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\necho "No authentication agent found." >&2\nexit 127`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\necho "sudo: a password is required" >&2\nexit 1`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isFailure(exit));
      const rendered = String(Exit.isFailure(exit) && exit.cause);
      assert.include(
        rendered,
        `Command pkexec exited with code 127: No authentication agent found.`,
      );
      assert.include(
        rendered,
        `Install the update manually: sudo dpkg -i ${quotedPath(deb.installerPath)}`,
      );
      assert.deepStrictEqual(ran, [
        `pkexec --disable-internal-agent /bin/bash -c dpkg -i ${deb.installerPath}`,
        `sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`,
      ]);
      assert.strictEqual(relaunches, 0);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("quotes the manual install path when sudo is missing", () =>
    Effect.gen(function* () {
      const base = yield* makeDebTools({ display: "", waylandDisplay: "" });
      const awkwardDir = base.path.join(base.dir, "updates with 'quote' $HOME");
      yield* base.fileSystem.makeDirectory(awkwardDir);
      const deb = {
        ...base,
        installerPath: base.path.join(awkwardDir, "t3 code_1.0.1_amd64.deb"),
      };
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\nexit 1`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'\nexit 1`,
      });
      // No system directories: sudo is absent while dpkg and the shell builtins remain.
      yield* stubEnvironment({ ...deb.env, PATH: deb.bin });

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isFailure(exit));
      const rendered = String(Exit.isFailure(exit) && exit.cause);
      assert.include(rendered, "sudo is not installed");
      assert.include(
        rendered,
        `Install the downloaded .deb manually as root: dpkg -i ${quotedPath(deb.installerPath)}`,
      );
      assert.deepStrictEqual(ran, []);
      assert.strictEqual(relaunches, 0);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );

  it.live("still retries with apt-get when dpkg itself fails under sudo -n", () =>
    Effect.gen(function* () {
      const deb = yield* makeDebTools({ display: "", waylandDisplay: "" });
      yield* writeDebTools(deb, {
        pkexec: `echo "pkexec $*" >> '${deb.ranPath}'\nexit 1`,
        sudo: `echo "sudo $*" >> '${deb.ranPath}'\n${SUDO_NON_INTERACTIVE}`,
        dpkg: `echo "dpkg $*" >> '${deb.ranPath}'\necho "dpkg: dependency problems prevent configuration" >&2\nexit 1`,
        "apt-get": `echo "apt-get $*" >> '${deb.ranPath}'`,
      });
      yield* stubEnvironment(deb.env);

      const { exit, ran, relaunches } = yield* startDebInstall(deb);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepStrictEqual(ran, [
        `sudo -n /bin/bash -c dpkg -i ${deb.installerPath}`,
        `dpkg -i ${deb.installerPath}`,
        `sudo -n /bin/bash -c apt-get install -f -y`,
        `apt-get install -f -y`,
      ]);
      assert.strictEqual(relaunches, 1);
    }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );
});
