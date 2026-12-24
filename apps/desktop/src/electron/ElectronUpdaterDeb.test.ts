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

const PKEXEC = '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"';

// Stand-in helpers on PATH around the real DebUpdater, with a staged download.
const setUp = Effect.fn(function* (tools: (dir: string) => Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-deb-install-" });
  const bin = path.join(dir, "bin");
  yield* fileSystem.makeDirectory(bin);
  for (const [name, script] of Object.entries(tools(dir))) {
    yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
    yield* fileSystem.chmod(path.join(bin, name), 0o755);
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.stubEnv("PATH", `${bin}:${inheritedPath}`)),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

  assert.instanceOf(autoUpdater, DebUpdater);
  autoUpdater.logger = null;
  const deb = path.join(dir, "t3-code_1.0.1_amd64.deb");
  Object.assign(autoUpdater, {
    quitAndInstallCalled: false,
    downloadedUpdateHelper: { file: deb, downloadedFileInfo: { isAdminRightsRequired: false } },
  });
  const quit = yield* Deferred.make<void>();
  electronApp.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);
  const installed = fileSystem
    .readFileString(path.join(dir, "installed"))
    .pipe(Effect.map((args) => args.trim()));
  return { dir, quit, installed, installArgs: `-i ${deb}` };
});

const recordInstall = (dir: string) => `echo "$@" > '${dir}/installed'`;

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater .deb install",
  () => {
    it.live("keeps the main process responsive while dpkg installs, then quits", () =>
      Effect.gen(function* () {
        const relaunches = electronApp.relaunches;
        const { dir, quit, installed, installArgs } = yield* setUp((dir) => ({
          pkexec: PKEXEC,
          // Blocks on one read of a FIFO that only the main event loop's watcher writes to. The
          // read's bound only lets a blocked main thread (the bug) fail instead of hanging forever.
          dpkg: `mkfifo '${dir}/released'\nexec 3<>'${dir}/released'\ntouch '${dir}/started'\nread -t 10 _ <&3 || exit 1\n${recordInstall(dir)}`,
          "apt-get": "exit 1",
        }));

        // The watcher fires only if the main thread is free while dpkg runs.
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(dir, (_event, name) => {
              if (name !== "started") return;
              // Non-blocking: once dpkg has given up there is no reader, and the open fails instead
              // of wedging the main thread.
              try {
                const fifo = NodeFS.openSync(
                  `${dir}/released`,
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

        assert.strictEqual(yield* installed, installArgs);
        assert.strictEqual(electronApp.relaunches, relaunches + 1);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.live("installs nothing on approval alone, then installs without a second prompt", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { dir, quit, installed, installArgs } = yield* setUp((dir) => ({
          pkexec: `echo prompt >> '${dir}/prompts'\n${PKEXEC}`,
          // A failed dpkg sends the install to dependency repair, which must not prompt again.
          dpkg: `${recordInstall(dir)}\nexit 1`,
          "apt-get": `echo "$@" > '${dir}/repaired'`,
        }));

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.approveInstall({ remote: true });
        assert.isFalse(yield* fileSystem.exists(`${dir}/installed`));

        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(quit);
        assert.strictEqual(yield* installed, installArgs);
        assert.strictEqual(
          (yield* fileSystem.readFileString(`${dir}/repaired`)).trim(),
          "install -f -y",
        );
        assert.strictEqual(yield* fileSystem.readFileString(`${dir}/prompts`), "prompt\n");
      }).pipe(Effect.scoped, Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.effect("gives up on an unanswered remote prompt, and a late approval installs nothing", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { dir } = yield* setUp((dir) => ({
          // Like the real helper once it runs as root, this one cannot be signalled. It is
          // approved through one FIFO and reports the elevated shell's exit through another.
          pkexec: `trap '' TERM\nshift\nmkfifo '${dir}/approve' '${dir}/exited'\ntouch '${dir}/prompting'\nread -r _ < '${dir}/approve'\n"$@"\necho $? > '${dir}/exited'`,
          dpkg: recordInstall(dir),
          "apt-get": recordInstall(dir),
        }));
        const prompting = yield* Deferred.make<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(dir, (_event, name) => {
              if (name === "prompting") Deferred.doneUnsafe(prompting, Effect.void);
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        const approval = yield* electronUpdater
          .approveInstall({ remote: true })
          .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
        yield* Deferred.await(prompting);
        yield* TestClock.adjust("90 seconds");
        const error = yield* Fiber.join(approval);
        assert.strictEqual(error._tag, "ElectronUpdaterInstallNotApprovedError");
        assert.propertyVal(error, "reason", "timedOut");

        yield* fileSystem.writeFileString(`${dir}/approve`, "\n");
        assert.notStrictEqual((yield* fileSystem.readFileString(`${dir}/exited`)).trim(), "0");
        assert.isFalse(yield* fileSystem.exists(`${dir}/installed`));
      }).pipe(Effect.scoped, Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.live("keeps a helper that cannot wait for local installs and refuses remote ones", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { dir, quit, installed, installArgs } = yield* setUp((dir) => ({
          // electron-updater prefers kdesudo to pkexec, which may have no agent to answer it.
          kdesudo: `touch '${dir}/kdesudo-ran'\neval "$4"`,
          pkexec: `touch '${dir}/pkexec-ran'\n${PKEXEC}`,
          dpkg: recordInstall(dir),
          "apt-get": "exit 1",
        }));

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        const refused = yield* electronUpdater
          .approveInstall({ remote: true })
          .pipe(Effect.scoped, Effect.flip);
        assert.propertyVal(refused, "reason", "needsLocalInstall");

        yield* electronUpdater.approveInstall({ remote: false });
        assert.isFalse(yield* fileSystem.exists(`${dir}/kdesudo-ran`));

        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(quit);
        assert.strictEqual(yield* installed, installArgs);
        assert.isFalse(yield* fileSystem.exists(`${dir}/pkexec-ran`));
      }).pipe(Effect.scoped, Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);
