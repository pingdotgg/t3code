// oxlint-disable-next-line effecttsgo/node-builtin-import -- runs the installed launcher like a terminal would.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
    serverRoot: "/opt/T3 Code/resources/app.asar",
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
  userPathStore: DesktopCliCommand.WindowsUserPathStoreService | null = null,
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

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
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
        environmentFor(yield* Path.Path, { home, baseDir: `${home}/.t3`, platform: "win32" }),
      ).replace(/[\\/]t3\.cmd$/, "");
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: `${home}\\T3;Home`, platform: "win32" },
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

  it.effect(
    "reads and updates HKCU\\Environment\\Path natively via koffi without spawning PowerShell",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const launcherDir = DesktopCliShim.launcherPath(
          environmentFor(path, { home, baseDir: `${home}/.t3`, platform: "win32" }),
        ).replace(/[\\/]t3\.cmd$/, "");

        const state: {
          value: string | undefined;
          kind: number | undefined;
          closedHandles: Array<string>;
          broadcasts: number;
          failSet: boolean;
        } = {
          value: undefined,
          kind: undefined,
          closedHandles: [],
          broadcasts: 0,
          failSet: false,
        };
        let nextHandle = 1;
        const store = DesktopCliCommand.makeWindowsUserPathStore(
          async () =>
            ({
              out: (type: unknown) => type,
              pointer: (type: unknown) => type,
              load: (library: string | null) => {
                if (library === "advapi32.dll") {
                  return {
                    func: (_cc: string, name: string) => {
                      if (name === "RegGetValueW") {
                        return Object.assign(() => 0, {
                          async: (
                            _root: number,
                            _subKey: string,
                            _valueName: string,
                            _flags: number,
                            _typeOut: null,
                            data: Buffer,
                            bytes: Buffer,
                            callback: (error: Error | null, status: number) => void,
                          ) => {
                            if (state.value === undefined) {
                              callback(null, 2);
                              return;
                            }
                            const encoded = Buffer.from(`${state.value}\0`, "utf16le");
                            const capacity = bytes.readUInt32LE(0);
                            bytes.writeUInt32LE(encoded.length, 0);
                            if (encoded.length > capacity) {
                              callback(null, 234);
                              return;
                            }
                            encoded.copy(data);
                            callback(null, 0);
                          },
                        });
                      }
                      if (name === "RegCreateKeyExW") {
                        return Object.assign(() => 0, {
                          async: (
                            _root: number,
                            _subKey: string,
                            _reserved: number,
                            _cls: null,
                            _options: number,
                            _access: number,
                            _sec: null,
                            handleOut: [unknown],
                            _disp: null,
                            callback: (error: Error | null, status: number) => void,
                          ) => {
                            handleOut[0] = `hkey-${nextHandle++}`;
                            callback(null, 0);
                          },
                        });
                      }
                      if (name === "RegQueryValueExW") {
                        return (
                          _handle: unknown,
                          _valueName: string,
                          _reserved: null,
                          typeBuf: Buffer,
                        ) => {
                          if (state.kind === undefined) return 2;
                          typeBuf.writeUInt32LE(state.kind, 0);
                          return 0;
                        };
                      }
                      if (name === "RegSetValueExW") {
                        return Object.assign(() => 0, {
                          async: (
                            _handle: unknown,
                            _valueName: string,
                            _reserved: number,
                            type: number,
                            data: Buffer,
                            byteLength: number,
                            callback: (error: Error | null, status: number) => void,
                          ) => {
                            if (state.failSet) {
                              callback(null, 5);
                              return;
                            }
                            state.kind = type;
                            const raw = data.subarray(0, byteLength).toString("utf16le");
                            state.value = raw.endsWith("\0") ? raw.slice(0, -1) : raw;
                            callback(null, 0);
                          },
                        });
                      }
                      if (name === "RegCloseKey") {
                        return (handle: string) => {
                          state.closedHandles.push(handle);
                          return 0;
                        };
                      }
                      throw new Error(`Unexpected advapi32 call: ${name}`);
                    },
                  };
                }
                if (library === "user32.dll") {
                  return {
                    func: (_cc: string, name: string) => {
                      expect(name).toBe("SendMessageTimeoutW");
                      return Object.assign(() => 1, {
                        async: (
                          hwnd: number,
                          msg: number,
                          _wParam: number,
                          lParam: string,
                          flags: number,
                          timeout: number,
                          _resultOut: [number],
                          callback: (error: Error | null, res: number) => void,
                        ) => {
                          expect(hwnd).toBe(0xffff);
                          expect(msg).toBe(0x001a);
                          expect(lParam).toBe("Environment");
                          expect(flags).toBe(0x0002);
                          expect(timeout).toBe(5000);
                          state.broadcasts += 1;
                          callback(null, 1);
                        },
                      });
                    },
                  };
                }
                throw new Error(`Unexpected library: ${String(library)}`);
              },
            }) as unknown as typeof import("koffi"),
        );

        const noSpawn = ChildProcessSpawner.make(() =>
          Effect.die("PowerShell should not be spawned when koffi succeeds"),
        );
        const command = yield* commandIn({ home, platform: "win32" }, noSpawn, store);

        // Missing Path reads as empty, writes as REG_EXPAND_SZ (2), closes HKEY, and broadcasts.
        expect((yield* command.install).onPath).toBe(true);
        expect(state.value).toBe(launcherDir);
        expect(state.kind).toBe(2);
        expect(state.broadcasts).toBe(1);
        expect(state.closedHandles).toEqual(["hkey-1"]);

        // Existing REG_SZ (1) is preserved across uninstall.
        state.kind = 1;
        state.value = `C:\\Tools;${launcherDir}`;
        expect((yield* command.uninstall).installedPath).toBeNull();
        expect(state.value).toBe("C:\\Tools");
        expect(state.kind).toBe(1);
        expect(state.broadcasts).toBe(2);
        expect(state.closedHandles).toEqual(["hkey-1", "hkey-2"]);

        // Failed RegSetValueExW still closes HKEY and falls back to PowerShell.
        state.failSet = true;
        const fallback = fakePowerShell("C:\\Tools");
        const fallbackCmd = yield* commandIn({ home, platform: "win32" }, fallback.spawner, store);
        yield* fallbackCmd.install;
        expect(state.closedHandles).toEqual(["hkey-1", "hkey-2", "hkey-3"]);
        expect(fallback.registry.path).toBe(`C:\\Tools;${launcherDir}`);

        // Runtime koffi load failure falls back cleanly to PowerShell.
        const brokenStore = DesktopCliCommand.makeWindowsUserPathStore(() =>
          Promise.reject(new Error("koffi unavailable")),
        );
        const fallbackOnLoad = fakePowerShell("C:\\Tools");
        const fallbackLoadCmd = yield* commandIn(
          { home, platform: "win32" },
          fallbackOnLoad.spawner,
          brokenStore,
        );
        yield* fallbackLoadCmd.install;
        expect(fallbackOnLoad.registry.path).toBe(`C:\\Tools;${launcherDir}`);

        // On Windows hosts, round-trip a throwaway HKCU subkey (never HKCU\Environment).
        if ((yield* HostProcess.Platform) === "win32") {
          const tmpSubKey = `Software\\T3CodeCliPathTest_${process.pid}_${yield* Random.nextIntBetween(0, 0xffffff)}`;
          const koffi = yield* Effect.promise(() => import("koffi"));
          const advapi32 = koffi.load("advapi32.dll");
          const regDeleteKeyW = advapi32.func("__stdcall", "RegDeleteKeyW", "int32", [
            "intptr_t",
            "str16",
          ]);
          const liveStore = DesktopCliCommand.makeWindowsUserPathStore(
            () => import("koffi"),
            tmpSubKey,
          );
          yield* Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              regDeleteKeyW(-0x7fffffff, tmpSubKey);
            }),
          );
          expect(yield* Effect.promise(() => liveStore.read())).toBe("");
          yield* Effect.promise(() => liveStore.write("C:\\Alpha;%USERPROFILE%\\Beta"));
          expect(yield* Effect.promise(() => liveStore.read())).toBe(
            "C:\\Alpha;%USERPROFILE%\\Beta",
          );
        }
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
        const distroPath = `${linuxHome}/.local/bin:/usr/bin:/bin`;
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
