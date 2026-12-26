// oxlint-disable effecttsgo/node-builtin-import -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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
          kdesudo: "exit 1",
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
        yield* electronUpdater.authorizeInstall({ timeout: undefined });
        assert.isFalse(yield* fileSystem.exists(startedPath));
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(quit);

        assert.strictEqual(
          (yield* fileSystem.readFileString(installedPath)).trim(),
          `-i ${path.join(dir, "t3-code_1.0.1_amd64.deb")}`,
        );
        assert.strictEqual(electronApp.relaunches, 1);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.live("installs without a separate approval through a helper that keeps stdin", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-kdesudo-" });
        const calls = path.join(dir, "calls");
        const tools = {
          // Called as: kdesudo --comment <text> -c <command>
          kdesudo: `echo kdesudo >> '${calls}'\nexec /bin/sh -c "$4" </dev/null`,
          dpkg: `echo dpkg >> '${calls}'\nexit 1`,
          "apt-get": `echo apt-get >> '${calls}'`,
        };
        for (const [name, script] of Object.entries(tools)) {
          yield* fileSystem.writeFileString(path.join(dir, name), `#!/bin/bash\n${script}\n`);
          yield* fileSystem.chmod(path.join(dir, name), 0o755);
        }
        // Only these tools, so the host's own pkexec is not found.
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("PATH", dir)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );
        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          // The updater is a singleton, and an earlier install leaves this set.
          quitAndInstallCalled: false,
          downloadedUpdateHelper: {
            file: path.join(dir, "t3-code_1.0.1_amd64.deb"),
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });
        const quit = yield* Deferred.make<void>();
        electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.authorizeInstall({ timeout: undefined });
        assert.isFalse(yield* fileSystem.exists(calls));
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(quit);
        assert.strictEqual(yield* fileSystem.readFileString(calls), "kdesudo\ndpkg\napt-get\n");
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.effect.each(["dismissed", "unanswered", "approved late but abandoned"] as const)(
      "installs nothing when the password prompt is %s",
      (outcome) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-refused-" });
          const bin = path.join(dir, "bin");
          const file = (name: string) => path.join(dir, name);
          yield* fileSystem.makeDirectory(bin);
          const answer = {
            dismissed: `touch '${file("prompted")}'\nexit 126`,
            // Survives the signal, as a prompt approved at the last moment would.
            unanswered: `trap "touch '${file("signalled")}'" TERM\nexec 3<>'${file("approve")}'\ntouch '${file("prompted")}'\nuntil read -r _ <&3; do :; done`,
            "approved late but abandoned": `exec 3<>'${file("approve")}'\ntouch '${file("prompted")}'\nread -r _ <&3`,
          }[outcome];
          const tools = {
            pkexec: `shift\nmkfifo '${file("approve")}'\n${answer}\n"$@"\ntouch '${file("exited")}'`,
            dpkg: `touch '${file("installed")}'`,
            "apt-get": `touch '${file("installed")}'`,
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
              file: file("t3-code_1.0.1_amd64.deb"),
              downloadedFileInfo: { isAdminRightsRequired: false },
            },
          });
          const waitForFile = (name: string) =>
            Effect.callback<void>((resume) => {
              const check = () => {
                if (NodeFS.existsSync(file(name))) resume(Effect.void);
              };
              const watcher = NodeFS.watch(dir, check);
              check();
              return Effect.sync(() => watcher.close());
            });

          const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
          const authorize = Effect.scoped(
            electronUpdater.authorizeInstall({
              timeout: outcome === "unanswered" ? "90 seconds" : undefined,
            }),
          );
          if (outcome === "approved late but abandoned") {
            const approved = yield* authorize.pipe(Effect.forkChild);
            yield* waitForFile("prompted");
            yield* TestClock.adjust("1 hour");
            yield* fileSystem.writeFileString(file("approve"), "\n");
            yield* Fiber.join(approved);
          } else {
            const refused = yield* authorize.pipe(Effect.flip, Effect.forkChild);
            yield* waitForFile("prompted");
            if (outcome === "unanswered") yield* TestClock.adjust("90 seconds");
            const error = yield* Fiber.join(refused);
            assert.instanceOf(error, ElectronUpdater.ElectronUpdaterInstallAuthorizationError);
          }
          if (outcome === "unanswered") {
            yield* waitForFile("signalled");
            yield* fileSystem.writeFileString(file("approve"), "\n");
          }
          if (outcome !== "dismissed") yield* waitForFile("exited");
          assert.isFalse(yield* fileSystem.exists(file("installed")));
        }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);
