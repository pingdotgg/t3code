// @effect-diagnostics nodeBuiltinImport:off - The test observes a real cleanup-shell spawn failure.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as HostProcess from "@l3tools/shared/HostProcess";
import * as NetService from "@l3tools/shared/Net";
import { afterEach, expect, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import {
  findOwnedLauncher,
  findRecordedLaunchers,
  spawnWindowsRemoval,
  uninstallCommand,
} from "./uninstall.ts";

vi.mock("node:child_process", { spy: true });

afterEach(() => vi.restoreAllMocks());

it.live(
  "runs the Windows cleanup from System32 and reports failure when its shell cannot start",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-uninstall-shell-" });
      const runtimeDir = path.join(baseDir, "runtime");
      yield* fs.makeDirectory(runtimeDir);
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed({
              supported: false,
              installed: false,
              current: false,
              unitPath: "",
              logPath: "",
            }),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.die("unexpected uninstall"),
          }),
        ),
      );
      const actual = yield* Effect.promise(() =>
        vi.importActual<typeof import("node:child_process")>("node:child_process"),
      );
      const spawn = actual.spawn;
      const spawned: Array<Parameters<typeof spawn>> = [];
      const failedSpawn = new Promise<Error>((resolve) => {
        vi.spyOn(NodeChildProcess, "spawn").mockImplementation((...args) => {
          spawned.push(args);
          const child = spawn(...args);
          // Observe the real spawn error without letting it terminate the test runner.
          child.once("error", resolve);
          return child;
        });
      });
      const result = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.result,
        Effect.provideService(HostProcess.Environment, {
          ComSpec: path.join(baseDir, "missing-cmd.exe"),
          SystemRoot: String.raw`C:\Windows`,
        }),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      yield* Effect.promise(() => failedSpawn);
      expect(result._tag, "an unavailable cleanup shell must fail uninstall").toBe("Failure");
      const [, args, options] = spawned[0]!;
      expect(args.at(-1)).toBe(
        '"start "" /wait "%L3_UNINSTALL_CONHOST%" --headless "%L3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%L3_UNINSTALL_RUNTIME%""',
      );
      expect(options).toMatchObject({
        cwd: String.raw`C:\Windows\System32`,
        env: {
          L3_UNINSTALL_CONHOST: String.raw`C:\Windows\System32\conhost.exe`,
          L3_UNINSTALL_PING: String.raw`C:\Windows\System32\ping.exe`,
          L3_UNINSTALL_RUNTIME: runtimeDir,
        },
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer))),
);

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("l3 uninstall command", (it) => {
  it.effect.each([
    {
      label: "names another home's service it leaves installed",
      installedBaseDir: "/home/me/.l3",
      otherFromRead: 1,
      removed: [],
      output: "--base-dir '/home/me/.l3'",
    },
    {
      label: "leaves a service that serves another home by the time it is removed",
      installedBaseDir: "/home/me/.l3",
      otherFromRead: 2,
      removed: [],
      output: "Left the background service: it now serves another L3 home.",
    },
    {
      // A unit that names no home L3 Code can read, such as a quoted Environment= line.
      label: "names a service whose home it cannot read instead of saying nothing is installed",
      installedBaseDir: undefined,
      otherFromRead: Infinity,
      removed: [],
      output:
        "A L3 Code service definition was found, but its L3 home could not be determined, so it was not removed. Check /home/me/.config/systemd/user/l3code.service.",
    },
  ])("$label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-uninstall-cli-test-" });
      const uninstalls: Array<true> = [];
      let reads = 0;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.sync(() => ({
              supported: true,
              installed: true,
              current: true,
              ...(input.installedBaseDir === undefined
                ? {}
                : { installedBaseDir: input.installedBaseDir }),
              ...(++reads >= input.otherFromRead ? { otherBaseDir: "/home/me/.l3" } : {}),
              unitPath: "/home/me/.config/systemd/user/l3code.service",
              logPath: "/home/me/.l3/userdata/logs/boot-service.log",
            })),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.sync(() => {
              uninstalls.push(true);
              return true;
            }),
          }),
        ),
      );

      const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.deepStrictEqual(uninstalls, input.removed);
      assert.include(output, input.output);
    }),
  );
});

it.layer(NodeServices.layer)("l3 uninstall launcher", (it) => {
  it.effect("claims only a launcher that points into this home's runtime tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS spells the temp folder /var but resolves it to /private/var.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "l3-uninstall-" })
        .pipe(Effect.flatMap(fs.realPath));
      const versionsDir = path.join(root, "runtime/versions");
      const exe = path.join(versionsDir, "1.0.0/l3");
      const otherExe = path.join(root, "other/runtime/versions/1.0.0/l3");
      const copy = path.join(root, "copy/l3");
      for (const file of [exe, otherExe, copy]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const ours = path.join(root, "bin/l3");
      const theirs = path.join(root, "other/bin/l3");
      yield* fs.makeDirectory(path.dirname(ours), { recursive: true });
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.symlink(exe, ours);
      yield* fs.symlink(otherExe, theirs);

      assert.equal(yield* findOwnedLauncher({ launchedAs: ours, versionsDir }), ours);
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: theirs, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: copy, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: undefined, versionsDir }));
      // A script launcher execs by absolute path, so argv0 names the executable.
      const scriptDir = path.join(root, "script-bin");
      const script = path.join(scriptDir, "l3");
      yield* fs.makeDirectory(scriptDir);
      yield* fs.writeFileString(script, posixLauncherScript(exe), { mode: 0o755 });
      assert.equal(
        yield* findOwnedLauncher({ launchedAs: exe, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: scriptDir }),
        ),
        script,
      );
      const editedScript = path.join(scriptDir, "l3-edited");
      yield* fs.writeFileString(editedScript, `${posixLauncherScript(exe)}# mine\n`);

      // On Windows, only the shim exactly as written is ours; a user's wrapper stays.
      const shimDir = path.join(root, "win-bin");
      const shim = path.join(shimDir, "l3.cmd");
      yield* fs.makeDirectory(shimDir);
      const windowsOwner = (contents: string) =>
        fs
          .writeFileString(shim, contents)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: exe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          );
      assert.equal(yield* windowsOwner(`@echo off\r\n"${exe}" %*`), shim);
      assert.isUndefined(yield* windowsOwner(`@echo off\r\nset FOO=1\r\n"${exe}" %*`));

      // npx can run another version than the installed one, so uninstall also reads the
      // recorded launchers: through a symlinked home, and dangling after a prune.
      const throughAlias = path.join(root, "bin/l3-alias");
      const pruned = path.join(root, "bin/l3-pruned");
      const scriptThroughAlias = path.join(scriptDir, "l3-alias");
      const prunedScript = path.join(scriptDir, "l3-pruned");
      yield* fs.symlink(root, path.join(root, "alias"));
      yield* fs.symlink(path.join(root, "alias/runtime/versions/1.0.0/l3"), throughAlias);
      yield* fs.symlink(path.join(versionsDir, "0.9.0/l3"), pruned);
      yield* fs.writeFileString(
        scriptThroughAlias,
        posixLauncherScript(path.join(root, "alias/runtime/versions/1.0.0/l3")),
        { mode: 0o755 },
      );
      yield* fs.writeFileString(
        prunedScript,
        posixLauncherScript(path.join(versionsDir, "0.9.0/l3")),
        { mode: 0o755 },
      );
      // Another program inside a version is not a launcher.
      const sibling = path.join(root, "bin/l3-sibling");
      yield* fs.symlink(path.join(versionsDir, "1.0.0/node"), sibling);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        [
          ours,
          theirs,
          copy,
          throughAlias,
          pruned,
          sibling,
          script,
          scriptThroughAlias,
          prunedScript,
          editedScript,
          path.join(root, "missing"),
        ].join("\n") + "\n",
      );
      for (const dir of [versionsDir, path.join(root, "alias/runtime/versions")]) {
        assert.deepStrictEqual(yield* findRecordedLaunchers(dir), [
          ours,
          throughAlias,
          pruned,
          script,
          scriptThroughAlias,
          prunedScript,
        ]);
      }

      // On Windows only an unedited l3.cmd is ours; a hand-edited wrapper belongs to the user.
      const cmd = path.join(root, "bin/l3.cmd");
      const edited = path.join(root, "bin/edited.cmd");
      yield* fs.writeFileString(cmd, `@echo off\r\n"${exe}" %*`);
      yield* fs.writeFileString(edited, `@echo off\r\nset "L3CODE_HOME=D:\\other"\r\n"${exe}" %*`);
      yield* fs.writeFileString(path.join(root, "runtime/launchers"), `${cmd}\r\n${edited}\r\n`);
      assert.deepStrictEqual(
        yield* findRecordedLaunchers(versionsDir).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
        [cmd],
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "l3 uninstall has cmd.exe remove the runtime directory with System32 tools, preserving spaces and literal environment-variable syntax",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "l3-uninstall-" });
      const runtimeDir = path.join(root, "l3 home %COMSPEC% !COMSPEC! & data", "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "l3.exe"), "");

      // The directory `l3 uninstall` is run from holds its own `ping`, which must stay unused.
      const marker = path.join(root, "ping-ran.txt");
      yield* fs.writeFileString(path.join(root, "ping.cmd"), '@echo ran>"%~dp0ping-ran.txt"\r\n');
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.cwd();
          process.chdir(root);
          return previous;
        }),
        (previous) => Effect.sync(() => process.chdir(previous)),
      );

      const child = spawnWindowsRemoval(yield* HostProcess.Environment, runtimeDir);
      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.die(`cmd.exe exited with ${code}`)),
        );
      });

      assert.isFalse(yield* fs.exists(runtimeDir));
      assert.isFalse(yield* fs.exists(marker));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
