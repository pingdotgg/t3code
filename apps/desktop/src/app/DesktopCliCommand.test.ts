// oxlint-disable-next-line effecttsgo/node-builtin-import -- runs the installed launcher like a terminal would.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsPathRegistry, type WindowsPathReader } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const environmentFor = (
  path: Path.Path,
  input: { home: string; baseDir: string; platform?: NodeJS.Platform; isPackaged?: boolean },
) =>
  DesktopEnvironment.DesktopEnvironment.of({
    path,
    platform: input.platform ?? "linux",
    isPackaged: input.isPackaged ?? true,
    homeDirectory: input.home,
    baseDir: input.baseDir,
    stateDir: path.join(input.baseDir, "userdata"),
    desktopSettingsPath: path.join(input.baseDir, "userdata", "desktop-settings.json"),
    serverRoot: path.join(input.home, "T3 Code"),
    appImagePath: Option.none(),
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const commandIn = (
  input: {
    home: string;
    baseDir?: string;
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
    /** Turns WSL-only mode on for this distro. */
    wslOnly?: string;
    localEnvironmentEnabled?: boolean;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
  userPathStore?: DesktopCliCommand.WindowsUserPathStoreService,
  windowsPathReader?: WindowsPathReader,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = input.baseDir ?? path.join(input.home, ".t3");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const make = DesktopCliCommand.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environmentFor(path, { ...input, baseDir }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? { PATH: "", SHELL: "/bin/zsh" }),
      Effect.provideService(DesktopCliCommand.WindowsUserPathStore, userPathStore),
      Effect.provideService(WindowsPathRegistry, windowsPathReader),
      Effect.provide(
        Layer.mergeAll(
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            ...(input.wslOnly === undefined
              ? {}
              : { wslOnly: true, wslBackendEnabled: true, wslDistro: input.wslOnly }),
            localEnvironmentEnabled: input.localEnvironmentEnabled ?? true,
          }),
          DesktopWslEnvironment.layerTest({ isAvailable: true }),
        ),
      ),
    );
    return yield* spawner
      ? make.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      : make;
  });

/** `inherited` stands in for the app's own environment, which `extendEnv` passes on. */
const fakePowerShell = (initial: string, inherited: Record<string, string> = {}) => {
  const registry = {
    path: initial,
    failReads: false,
    failAfterWrite: false,
    failWrites: false,
    writes: 0,
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { options } = command as unknown as {
        readonly options: { readonly env?: Record<string, string>; readonly extendEnv?: boolean };
      };
      const env = { ...(options.extendEnv ? inherited : {}), ...options.env };
      let exitCode = 0;
      let stdout = "";
      if (env.T3_SET === "1" && registry.failWrites) {
        exitCode = 1;
        registry.failReads = true;
      } else if (env.T3_SET === "1") {
        registry.path = env.T3_PATH ?? "";
        registry.writes += 1;
        if (registry.failAfterWrite) exitCode = 1;
      } else if (registry.failReads) {
        exitCode = 1;
      } else {
        stdout = Buffer.from(registry.path, "utf8").toString("base64");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { registry, spawner };
};

const hasPosixShell = NodeChildProcess.spawnSync("sh", ["-c", "true"]).status === 0;

it.layer(NodeServices.layer)("DesktopCliCommand", (it) => {
  it.effect("links the launcher onto PATH and removes only that link", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const link = path.join(home, ".local", "bin", "t3");

      expect(yield* command.state).toEqual({
        supported: true,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      });
      yield* command.installOnFirstLaunch;
      expect((yield* command.state).installedPath).toBe(link);
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(link);
      expect(installed.launcherPath).toBe(path.join(home, ".t3", "bin", "t3"));
      expect(installed.pathSetup).toEqual({ file: "~/.zshrc", added: false });
      expect(yield* fs.readLink(link)).toBe(path.join(home, ".t3", "bin", "t3"));
      expect((yield* command.install).installedPath).toBe(link);

      // Add to PATH appends one line, once, and keeps a final line with no newline intact.
      const zshrc = path.join(home, ".zshrc");
      yield* fs.writeFileString(zshrc, "# mine");
      // A folder already on PATH needs nothing.
      env.PATH = path.join(home, ".local", "bin");
      yield* command.addToPath;
      expect(yield* fs.readFileString(zshrc)).toBe("# mine");
      env.PATH = "";
      yield* Effect.all([command.addToPath, command.addToPath], { concurrency: "unbounded" });
      expect((yield* command.addToPath).pathSetup).toEqual({ file: "~/.zshrc", added: true });
      expect(yield* fs.readFileString(zshrc)).toBe(
        '# mine\n# Added by T3 Code\nexport PATH="$PATH:$HOME/.local/bin"\n',
      );

      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.exists(path.join(home, ".t3", "bin", "t3"))).toBe(true);
      // Removed stays removed: first launch never installs again.
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(link)).toBe(false);

      // Also when first launch was put off (no shell PATH yet) and the user removed it meanwhile.
      const laterHome = yield* fs.makeTempDirectoryScoped();
      const later = yield* commandIn({ home: laterHome, env });
      yield* later.install;
      yield* later.uninstall;
      yield* later.installOnFirstLaunch;
      expect(yield* fs.exists(path.join(laterHome, ".local", "bin", "t3"))).toBe(false);

      // An app that ran before left its settings or launcher. Its user may have removed t3 or
      // chosen another, so first launch leaves it to Settings, where Install still works.
      for (const left of ["userdata/desktop-settings.json", "bin/t3"]) {
        const upgradedHome = yield* fs.makeTempDirectoryScoped();
        const leftFile = path.join(upgradedHome, ".t3", left);
        yield* fs.makeDirectory(path.dirname(leftFile), { recursive: true });
        yield* fs.writeFileString(leftFile, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`);
        const upgraded = yield* commandIn({ home: upgradedHome, env });
        yield* upgraded.installOnFirstLaunch;
        const upgradedLink = path.join(upgradedHome, ".local", "bin", "t3");
        expect(yield* fs.exists(upgradedLink)).toBe(false);
        expect((yield* upgraded.install).installedPath).toBe(upgradedLink);
      }
    }),
  );

  it.effect("finds and removes only the current T3 home's links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const localBin = path.join(home, ".local", "bin");
      const bin = path.join(home, "bin");
      const env = { PATH: `${bin}:${localBin}` };
      const firstHome = path.join(home, "first");
      const first = yield* commandIn({ home, baseDir: firstHome, env });
      const second = yield* commandIn({ home, env });

      yield* first.install;
      // While the first home is offline its dangling link still occupies ~/.local/bin/t3.
      yield* fs.rename(firstHome, `${firstHome}.offline`);
      const installed = yield* second.install;
      yield* fs.rename(`${firstHome}.offline`, firstHome);

      const link = path.join(bin, "t3");
      expect(yield* second.state).toMatchObject({ installedPath: link, onPath: true });
      env.PATH = `${localBin}:${bin}`;
      expect(yield* second.state).toMatchObject({
        installedPath: link,
        shadowedBy: path.join(localBin, "t3"),
      });
      yield* first.uninstall;
      expect(yield* fs.exists(path.join(localBin, "t3"))).toBe(false);
      expect(yield* fs.readLink(link)).toBe(installed.launcherPath);
      expect(yield* second.state).toMatchObject({ installedPath: link, onPath: true });

      // Explicit Install can still take over the remaining link in place.
      expect((yield* first.install).installedPath).toBe(link);
      expect(yield* fs.readLink(link)).toBe(path.join(firstHome, "bin", "t3"));
    }),
  );

  it.effect("resolves a relative link from its directory and a relative T3 home from cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(home, "bin");
      const link = path.join(bin, "t3");
      const root = yield* fs.makeTempDirectoryScoped({ directory: path.resolve(".") });
      const baseDir = path.basename(root);
      const target = path.join(baseDir, "bin", "t3");
      const owner = yield* commandIn({ home, baseDir: path.join(bin, baseDir) });
      yield* fs.makeDirectory(path.join(bin, baseDir, "bin"));
      yield* fs.writeFileString(path.join(bin, target), DesktopCliShim.MARKER);
      yield* fs.symlink(target, link);

      const other = yield* commandIn({ home, baseDir });
      expect((yield* other.state).installedPath).toBeNull();
      yield* other.uninstall;
      expect((yield* owner.state).installedPath).toBe(link);
      expect((yield* other.install).installedPath).toBe(link);
      expect(yield* fs.realPath(link)).toBe(yield* fs.realPath(path.join(root, "bin", "t3")));

      // A terminal in another directory must still use the desktop's profile.
      const entry = path.join(home, "T3 Code", "apps/server/dist/bin.mjs");
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      yield* fs.writeFileString(
        entry,
        "console.log(process.env.T3CODE_HOME, process.env.T3CODE_CLI_PATH)",
      );
      const output = NodeChildProcess.execFileSync(link, { cwd: home, env: {}, encoding: "utf8" });
      expect(output.trim()).toBe(`${root} ${path.join(root, "bin", "t3")}`);
    }),
  );

  it.effect("leaves a command installed by another home during first launch in place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const env = { PATH: path.join(home, ".local", "bin") };
      const second = yield* commandIn({ home, env, baseDir: path.join(home, "second") });
      const launcher = path.join(home, ".t3", "bin", "t3");
      const first = yield* commandIn({ home, env }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          // Finish the other install after the initial checks, while writing our launcher.
          rename: (from, to) =>
            fs
              .rename(from, to)
              .pipe(Effect.tap(() => (to === launcher ? second.install : Effect.void))),
        }),
      );
      yield* first.installOnFirstLaunch;
      expect((yield* second.state).onPath).toBe(true);
      expect((yield* first.state).installedPath).toBeNull();
      expect((yield* first.install).onPath).toBe(true);
    }),
  );

  it.effect("leaves a dangling launcher alone when both bin directories are aliases", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home });
      const bin = path.join(home, ".local", "bin");
      const launcher = path.join(home, ".t3", "bin", "t3");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.symlink(bin, path.join(home, "bin"));
      yield* fs.symlink(launcher, path.join(bin, "t3"));
      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.readLink(path.join(bin, "t3"))).toBe(launcher);
    }),
  );

  it.effect("cannot lose a successful install to another home's pending removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const link = path.join(home, ".local", "bin", "t3");
      const second = yield* commandIn({ home, baseDir: path.join(home, "second") });
      const overlapping = {
        home: path.join(home, "alternate"),
        baseDir: path.join(home, ".local"),
      };
      const refresh = DesktopCliShim.install.pipe(
        Effect.provideService(
          DesktopEnvironment.DesktopEnvironment,
          environmentFor(path, overlapping),
        ),
      );
      const alias = path.join(home, "alias");
      yield* fs.makeDirectory(overlapping.baseDir);
      yield* fs.symlink(overlapping.baseDir, alias);
      const viaAlias = yield* commandIn({ home, baseDir: alias });
      let installed: boolean | undefined;
      const first = yield* commandIn({ home }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (file, options) =>
            Effect.gen(function* () {
              // Force the takeover after the last ownership check, just before unlink.
              if (file === link) {
                installed = yield* Effect.isSuccess(second.install);
                // A launcher can replace this link even when HOME points elsewhere.
                expect(yield* refresh).toEqual(Option.none());
                expect(yield* Effect.isSuccess(viaAlias.install)).toBe(false);
                expect(yield* fs.readLink(link)).toBe(path.join(home, ".t3", "bin", "t3"));
              }
              yield* fs.remove(file, options);
            }),
        }),
      );
      yield* first.install;
      yield* first.uninstall;
      expect(installed).toBe(false);
      yield* second.install;
      expect((yield* second.state).installedPath).toBe(link);
      yield* second.uninstall;
      expect(yield* refresh).toEqual(Option.some(link));
      yield* first.uninstall;
      expect(yield* fs.readFileString(link)).toContain(DesktopCliShim.MARKER);
    }),
  );

  it.effect("never replaces or removes a t3 it did not create", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const theirs = path.join(home, ".local", "bin", "t3");
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.writeFileString(theirs, "npm's t3\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "t3"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("Another t3 command is already in");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("npm's t3\n");
      expect(yield* fs.readLink(path.join(home, "bin", "t3"))).toBe(path.join(home, "gone"));

      // A fresh install beside someone else's t3 (even off PATH or a dangling link) adds no second
      // t3 in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "t3");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "npm's t3\n");
        yield* (yield* commandIn({ home: besideHome })).installOnFirstLaunch;
        expect(yield* fs.exists(path.join(besideHome, "bin", "t3"))).toBe(false);
      }

      const launcher = path.join(home, ".t3", "bin", "t3");
      yield* fs.writeFileString(launcher, "npm's t3\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("Could not set up");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("npm's t3\n");
    }),
  );

  it.effect("warns about another t3 first on Windows PATH without installing behind it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const other = path.join(home, "other-cli");
      const foreign = path.join(other, "t3.cmd");
      yield* fs.makeDirectory(other);
      yield* fs.writeFileString(foreign, "@echo off\r\necho other t3\r\n");
      const env = { PATH: other, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      const { registry, spawner } = fakePowerShell(other);
      const command = yield* commandIn(
        { home, platform: "win32", env },
        spawner,
        undefined,
        async () => [{ value: registry.path, expand: false }],
      );

      expect(yield* command.state).toMatchObject({
        installedPath: null,
        onPath: false,
        shadowedBy: foreign,
      });
      expect((yield* Effect.flip(command.install)).message).toContain(foreign);
      expect(registry).toMatchObject({ path: other, writes: 0 });
      expect(yield* fs.readFileString(foreign)).toContain("other t3");

      // Shell discovery can put a folder on the desktop's PATH that no new terminal has, so when the
      // native read fails that PATH blocks nothing.
      const offPath = fakePowerShell("");
      const unread = yield* commandIn(
        { home, platform: "win32", env },
        offPath.spawner,
        undefined,
        () => Promise.reject(new Error("Access denied")),
      );
      expect((yield* unread.state).shadowedBy).toBeUndefined();
      expect(yield* unread.install).toMatchObject({ onPath: true });
      expect(offPath.registry.path).toBe(path.join(home, ".t3", "bin"));
      const installed = yield* unread.state;
      expect(installed).toMatchObject({ onPath: true });
      expect(installed.shadowedBy).toBeUndefined();
    }),
  );

  it.effect("reports a shadowed Windows launcher but removes only its own PATH entry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const other = path.join(home, "other-cli");
      const foreign = path.join(other, "t3.cmd");
      const env = { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      const { registry, spawner } = fakePowerShell("");
      let machinePath = "";
      const readWindowsPath: WindowsPathReader = async () => [
        { value: machinePath, expand: false },
        { value: registry.path, expand: false },
      ];
      const command = yield* commandIn(
        { home, platform: "win32", env },
        spawner,
        undefined,
        readWindowsPath,
      );
      const installed = yield* command.install;
      const launcher = installed.installedPath!;
      expect(installed.onPath).toBe(true);
      expect(launcher).toBe(path.join(home, ".t3", "bin", "t3.cmd"));
      const launcherDir = path.dirname(launcher);
      yield* fs.makeDirectory(other);
      yield* fs.writeFileString(foreign, "@echo off\r\necho other t3\r\n");
      // The desktop still holds its old PATH, but new terminals see the other CLI on machine PATH.
      env.PATH = launcherDir;
      machinePath = other;
      expect(yield* command.state).toMatchObject({
        installedPath: launcher,
        onPath: false,
        shadowedBy: foreign,
      });
      machinePath = "";
      registry.path = `${launcherDir};${other}`;
      expect(yield* command.state).toMatchObject({ installedPath: launcher, onPath: true });
      expect((yield* command.state).shadowedBy).toBeUndefined();
      machinePath = other;
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: foreign });
      yield* command.uninstall;
      expect(registry.path).toBe(other);
      expect(yield* fs.readFileString(foreign)).toContain("other t3");
    }),
  );

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const userPath = "C:\\Users\\Me\\npm;%USERPROFILE%\\tools";
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      registry.failReads = true;
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("left unchanged");
      expect(registry).toMatchObject({ path: userPath, writes: 0 });

      registry.failReads = false;
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(path, { home, baseDir: `${home}/.t3`, platform: "win32" }),
      ).replace(/[\\/]t3\.cmd$/, "");
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: path.join(home, "T3;Home"), platform: "win32" },
        split.spawner,
      );
      expect((yield* Effect.flip(semicolon.install)).message).toContain('has a ";"');
      expect(split.registry).toMatchObject({ path: userPath, writes: 0 });

      // An inherited T3_SET=1 never turns a read into a write of the whole PATH.
      const inherited = fakePowerShell(userPath, { T3_SET: "1", T3_PATH: "C:\\other" });
      const reader = yield* commandIn({ home, platform: "win32" }, inherited.spawner);
      yield* reader.install;
      expect(inherited.registry).toMatchObject({ path: `${userPath};${launcherDir}`, writes: 1 });
    }),
  );

  it.effect("uses the native user PATH store and falls back to PowerShell when it fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(path, { home, baseDir: `${home}/.t3`, platform: "win32" }),
      ).replace(/[\\/]t3\.cmd$/, "");
      const native = { path: "C:\\Tools", fail: false };
      const store: DesktopCliCommand.WindowsUserPathStoreService = {
        read: async () => {
          if (native.fail) throw new Error("native read failed");
          return native.path;
        },
        write: async (value) => {
          if (native.fail) throw new Error("native write failed");
          native.path = value;
        },
      };
      const noSpawn = ChildProcessSpawner.make(() =>
        Effect.die("PowerShell should not be spawned when the native store works"),
      );
      const command = yield* commandIn({ home, platform: "win32" }, noSpawn, store);
      yield* command.install;
      expect(native.path).toBe(`C:\\Tools;${launcherDir}`);
      yield* command.uninstall;
      expect(native.path).toBe("C:\\Tools");

      native.fail = true;
      const { registry, spawner } = fakePowerShell("C:\\Tools");
      yield* (yield* commandIn({ home, platform: "win32" }, spawner, store)).install;
      expect(registry).toMatchObject({ path: `C:\\Tools;${launcherDir}`, writes: 1 });
    }),
  );

  it.effect("round-trips an unexpanded user PATH through the Win32 registry", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      // A throwaway HKCU subkey, never the real HKCU\Environment.
      const subKey = `Software\\T3CodeCliPathTest_${yield* Random.nextIntBetween(0, 0xffffff)}`;
      const koffi = yield* Effect.promise(() => import("koffi"));
      const deleteKey = koffi
        .load("advapi32.dll")
        .func("__stdcall", "RegDeleteKeyW", "int32", ["intptr_t", "str16"]);
      yield* Effect.addFinalizer(() => Effect.sync(() => deleteKey(-0x7fffffff, subKey)));
      const store = DesktopCliCommand.makeWindowsUserPathStore(() => import("koffi"), subKey);
      expect(yield* Effect.promise(() => store.read())).toBe("");
      yield* Effect.promise(() => store.write("C:\\Alpha;%USERPROFILE%\\Beta"));
      expect(yield* Effect.promise(() => store.read())).toBe("C:\\Alpha;%USERPROFILE%\\Beta");
    }),
  );
  it.effect.skipIf(!hasPosixShell)(
    "in WSL-only mode installs t3 in the distro, where it follows the backend's runtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const linuxHome = yield* fs.makeTempDirectoryScoped();
        const aliasDir = `${linuxHome}/alias`;
        const distroPath = `${aliasDir}:${linuxHome}/.local/bin:/usr/bin:/bin`;
        const distroEnv = { HOME: linuxHome, PATH: distroPath, WSL_DISTRO_NAME: "Ubuntu" };
        for (const profile of [".profile", ".zprofile"]) {
          yield* fs.writeFileString(path.join(linuxHome, profile), "echo 'Welcome to Ubuntu'\n");
        }
        // Stands in for wsl.exe: the script runs in a real shell, and nothing else may be spawned.
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const wslArgs: Array<ReadonlyArray<unknown>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const { command: file, args, options } = command as ChildProcess.StandardCommand;
          if (file !== "wsl.exe") return Effect.die(`spawned ${file}`);
          wslArgs.push(args);
          return real.spawn(
            ChildProcess.make("sh", ["-s"], { ...options, env: distroEnv, extendEnv: false }),
          );
        });
        const command = yield* commandIn({ home, platform: "win32", wslOnly: "Ubuntu" }, spawner);
        const installed = `${linuxHome}/.local/bin/t3`;
        const runT3 = () =>
          NodeChildProcess.spawnSync(installed, ["--version"], {
            env: distroEnv,
            encoding: "utf8",
          });

        expect(yield* command.state).toEqual({
          supported: true,
          installedPath: null,
          onPath: false,
          launcherPath: null,
          wslDistro: "Ubuntu",
        });
        expect(yield* command.install).toMatchObject({ installedPath: installed, onPath: true });
        expect(wslArgs[0]).toEqual(["-d", "Ubuntu", "--exec", "sh", "-s"]);
        expect(runT3()).toMatchObject({ status: 127 });

        // A link to the launcher earlier on PATH is the launcher, not another t3.
        yield* fs.makeDirectory(aliasDir);
        yield* fs.symlink(installed, `${aliasDir}/t3`);
        expect(yield* command.state).toMatchObject({ installedPath: installed, onPath: true });
        expect(yield* command.install).toMatchObject({ installedPath: installed, onPath: true });
        yield* fs.remove(aliasDir, { recursive: true });

        // Each app version stages a new runtime and prunes old ones; the backend moves `current`.
        const runtimes = path.join(linuxHome, ".t3", "wsl-runtime");
        for (const id of ["sha256-old", "sha256-new"]) {
          yield* fs.makeDirectory(path.join(runtimes, id), { recursive: true });
          yield* fs.writeFileString(
            path.join(runtimes, id, "t3"),
            `#!/bin/sh\necho "$0 $* via $T3CODE_CLI_PATH"\n`,
            { mode: 0o755 },
          );
          yield* fs.remove(path.join(runtimes, "current")).pipe(Effect.ignore);
          yield* fs.symlink(id, path.join(runtimes, "current"));
        }
        yield* fs.remove(path.join(runtimes, "sha256-old"), { recursive: true });
        // Pruning spares a runtime only while a process names its real folder.
        expect(runT3().stdout).toBe(
          `${path.join(yield* fs.realPath(runtimes), "sha256-new", "t3")} --version via ${installed}\n`,
        );

        const theirs = path.join(linuxHome, "bin", "t3");
        yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
        yield* fs.writeFileString(theirs, "npm's t3\n");
        expect(yield* command.uninstall).toMatchObject({ installedPath: null, onPath: false });
        expect(yield* fs.exists(installed)).toBe(false);
        expect(yield* fs.readFileString(theirs)).toBe("npm's t3\n");
        // The launcher the Windows command uses is never written in WSL-only mode.
        expect(yield* fs.exists(path.join(home, ".t3", "bin", "t3.cmd"))).toBe(false);
      }),
  );
  it.effect.skipIf(!hasPosixShell)(
    "in WSL-only mode keeps the Windows launcher when WSL is off or does not answer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const launcher = path.join(home, ".t3", "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.writeFileString(launcher, "");
        // A distro that fails to start prints nothing.
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawned: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          spawned.push((command as ChildProcess.StandardCommand).command);
          return real.spawn(ChildProcess.make("sh", ["-c", "exit 1"]));
        });

        const failing = yield* commandIn({ home, platform: "win32", wslOnly: "Ubuntu" }, spawner);
        expect(yield* failing.state).toEqual({
          supported: false,
          installedPath: null,
          onPath: false,
          launcherPath: launcher,
        });
        expect(spawned).toEqual(["wsl.exe"]);

        // With the local environment off the app runs remote-only and manages the Windows command.
        const remoteOnly = yield* commandIn(
          { home, platform: "win32", wslOnly: "Ubuntu", localEnvironmentEnabled: false },
          spawner,
        );
        expect(yield* remoteOnly.state).toMatchObject({ supported: true, launcherPath: launcher });
        expect(spawned).toEqual(["wsl.exe"]);
      }),
  );
});
