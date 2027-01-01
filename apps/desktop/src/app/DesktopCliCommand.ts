// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.access has no execute check.
import * as NodeFSP from "node:fs/promises";

import type { DesktopCliCommandState } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  pathSetup,
  readUserLoginShell,
  readWindowsRegistryPath,
  resolveCommandPaths,
  WindowsPathRegistry,
} from "@t3tools/shared/shell";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import {
  buildWslCliCommandScript,
  parseWslCliCommandReport,
  type WslCliCommandAction,
} from "../wsl/wslCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-cli-command");

export class DesktopCliCommandError extends Schema.TaggedError<DesktopCliCommandError>()(
  "DesktopCliCommandError",
  { message: Schema.String },
) {}

const userCandidates = (home: string) => [`${home}/.local/bin`, `${home}/bin`];

// Older builds also linked into these macOS folders. Such a link is found, updated in place, and
// removed, but no new link goes there.
const knownLocations = (home: string, platform: NodeJS.Platform) =>
  platform === "darwin"
    ? [...userCandidates(home), "/opt/homebrew/bin", "/usr/local/bin"]
    : userCandidates(home);

const pathEntries = (value: string | undefined, separator: string) =>
  (value ?? "").split(separator).filter((entry) => entry.length > 0);

const sameWindowsPath = (left: string, right: string) =>
  left.replace(/[\\/]+$/, "").toLowerCase() === right.replace(/[\\/]+$/, "").toLowerCase();

const HKEY_CURRENT_USER = -0x7fffffff;
const REG_SZ = 1;
const REG_EXPAND_SZ = 2;
const ERROR_FILE_NOT_FOUND = 2;
const RRF_NOEXPAND = 0x10000000;
const RRF_RT_PATH_STRING = 0x6; // REG_SZ | REG_EXPAND_SZ
const KEY_QUERY_VALUE = 0x0001;
const KEY_SET_VALUE = 0x0002;

export interface WindowsUserPathStoreService {
  readonly read: () => Promise<string>;
  readonly write: (value: string) => Promise<void>;
}

const callAsync = (fn: { async: (...args: Array<unknown>) => void }, ...args: Array<unknown>) =>
  new Promise<number>((resolve, reject) => {
    fn.async(...args, (error: Error | null, status: number) =>
      error ? reject(error) : resolve(status),
    );
  });

// Same contract as WINDOWS_USER_PATH_SCRIPT: keep REG_SZ/REG_EXPAND_SZ, never expand %VAR%,
// and notify Explorer. Any unexpected status throws so the caller falls back to PowerShell.
export function makeWindowsUserPathStore(
  loadKoffi: () => Promise<typeof import("koffi")>,
  subKey = "Environment",
): WindowsUserPathStoreService {
  const bind = async () => {
    const koffi = await loadKoffi();
    const advapi32 = koffi.load("advapi32.dll");
    const user32 = koffi.load("user32.dll");
    return {
      getValue: advapi32.func("__stdcall", "RegGetValueW", "int32", [
        "intptr_t",
        "str16",
        "str16",
        "uint32",
        "void *",
        "void *",
        "void *",
      ]),
      createKey: advapi32.func("__stdcall", "RegCreateKeyExW", "int32", [
        "intptr_t",
        "str16",
        "uint32",
        "str16",
        "uint32",
        "uint32",
        "void *",
        koffi.out(koffi.pointer("void *")),
        "void *",
      ]),
      queryValue: advapi32.func("__stdcall", "RegQueryValueExW", "int32", [
        "void *",
        "str16",
        "void *",
        "void *",
        "void *",
        "void *",
      ]),
      setValue: advapi32.func("__stdcall", "RegSetValueExW", "int32", [
        "void *",
        "str16",
        "uint32",
        "uint32",
        "void *",
        "uint32",
      ]),
      closeKey: advapi32.func("__stdcall", "RegCloseKey", "int32", ["void *"]),
      sendMessageTimeout: user32.func("__stdcall", "SendMessageTimeoutW", "intptr_t", [
        "intptr_t",
        "uint32",
        "uintptr_t",
        "str16",
        "uint32",
        "uint32",
        koffi.out(koffi.pointer("uintptr_t")),
      ]),
    };
  };
  let bindings: ReturnType<typeof bind> | undefined;
  const getBindings = () =>
    (bindings ??= bind().catch((error: unknown) => {
      bindings = undefined;
      throw error;
    }));

  return {
    read: async () => {
      const { getValue } = await getBindings();
      const data = Buffer.alloc(128 * 1024);
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32LE(data.length);
      const status = await callAsync(
        getValue,
        HKEY_CURRENT_USER,
        subKey,
        "Path",
        RRF_NOEXPAND | RRF_RT_PATH_STRING,
        null,
        data,
        bytes,
      );
      if (status === ERROR_FILE_NOT_FOUND) return "";
      if (status !== 0) throw new Error(`RegGetValueW failed with status ${status}`);
      const value = data.subarray(0, bytes.readUInt32LE()).toString("utf16le");
      if (!value.endsWith("\0") || value.indexOf("\0") !== value.length - 1) {
        throw new Error("Unexpected Windows PATH encoding");
      }
      return value.slice(0, -1);
    },
    write: async (value: string) => {
      const { createKey, queryValue, setValue, closeKey, sendMessageTimeout } = await getBindings();
      const handle: [unknown] = [null];
      const createStatus = await callAsync(
        createKey,
        HKEY_CURRENT_USER,
        subKey,
        0,
        null,
        0,
        KEY_QUERY_VALUE | KEY_SET_VALUE,
        null,
        handle,
        null,
      );
      if (createStatus !== 0 || handle[0] == null) {
        throw new Error(`RegCreateKeyExW failed with status ${createStatus}`);
      }
      try {
        const type = Buffer.alloc(4);
        const queryStatus = queryValue(handle[0], "Path", null, type, null, null) as number;
        let kind = REG_EXPAND_SZ;
        if (queryStatus === 0) {
          kind = type.readUInt32LE();
          if (kind !== REG_SZ && kind !== REG_EXPAND_SZ) {
            throw new Error(`Windows user PATH has unexpected registry type ${kind}`);
          }
        } else if (queryStatus !== ERROR_FILE_NOT_FOUND) {
          throw new Error(`RegQueryValueExW failed with status ${queryStatus}`);
        }
        const encoded = Buffer.from(`${value}\0`, "utf16le");
        const setStatus = await callAsync(
          setValue,
          handle[0],
          "Path",
          0,
          kind,
          encoded,
          encoded.length,
        );
        if (setStatus !== 0) throw new Error(`RegSetValueExW failed with status ${setStatus}`);
      } finally {
        closeKey(handle[0]);
      }
      // HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG, 5s: the PATH is already written.
      await callAsync(
        sendMessageTimeout,
        0xffff,
        0x001a,
        0,
        "Environment",
        0x0002,
        5000,
        [0],
      ).catch(() => undefined);
    },
  };
}

/** Native `HKCU\Environment\Path` access, provided by the Electron entry point. */
export const WindowsUserPathStore = Context.Reference<WindowsUserPathStoreService | undefined>(
  "@t3tools/desktop/app/DesktopCliCommand/WindowsUserPathStore",
  { defaultValue: () => undefined },
);

// Preserve REG_EXPAND_SZ and %VAR% expansion; notify Explorer with WM_SETTINGCHANGE.
// Failed reads must exit nonzero to prevent replacing PATH wholesale.
const WINDOWS_USER_PATH_SCRIPT = `
$ErrorActionPreference = 'Stop'
if ($env:T3_SET -eq '1') {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  if ($key.GetValueNames() -contains 'Path' -and $key.GetValueKind('Path') -eq 'String') {
    $kind = [Microsoft.Win32.RegistryValueKind]::String
  }
  $key.SetValue('Path', $env:T3_PATH, $kind)
  Add-Type -Namespace T3 -Name Env -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);'
  $result = [System.UIntPtr]::Zero
  [void][T3.Env]::SendMessageTimeout([System.IntPtr]0xffff, 0x1A, [System.UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
} else {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  $value = if ($key) { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$value)))
}
`;

export class DesktopCliCommand extends Context.Service<
  DesktopCliCommand,
  {
    readonly state: Effect.Effect<DesktopCliCommandState>;
    readonly install: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    readonly uninstall: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    /** Adds the installed command's folder to PATH in the user's shell startup file. */
    readonly addToPath: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    /** Installs the command on a fresh install's first launch; removing it in Settings sticks. */
    readonly installOnFirstLaunch: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopCliCommand") {}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Read the live env: shell discovery patches PATH after startup, and Windows variable
  // names are case-insensitive only on process.env, not on Config's copy of it.
  const env = yield* HostProcess.Environment;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const wslEnvironment = yield* DesktopWslEnvironment.DesktopWslEnvironment;
  const userPathStore = yield* WindowsUserPathStore;
  const windowsPathRegistry = yield* WindowsPathRegistry;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const shimPath = DesktopCliShim.launcherPath(environment);
  const launcher = windows ? shimPath : path.resolve(shimPath);
  const binDirectory = path.dirname(launcher);
  const ownedPathMarker = path.join(environment.stateDir, "cli-command-path-entry");
  // Written before PATH changes, so a retry can claim an entry whose record failed.
  const pendingPathMarker = path.join(environment.stateDir, "cli-command-path-entry-pending");
  const firstLaunchMarker = path.join(environment.stateDir, "cli-command-first-launch");

  const fail = (message: string) => new DesktopCliCommandError({ message });
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  // Read before this launch writes either one: an app that ran before left its launcher or
  // settings. Its user may have removed t3 or chosen another, so only Settings installs there.
  const freshInstall =
    !(yield* exists(launcher)) && !(yield* exists(environment.desktopSettingsPath));
  const writableDirectory = (directory: string) =>
    fs.access(directory, { writable: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const isOurLink = Effect.fn("DesktopCliCommand.isOurLink")(
    function* (link: string) {
      yield* fs.readLink(link);
      // The launcher is a few KB; never read a large binary another `t3` links to.
      const info = yield* fs.stat(link);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      const content = yield* fs.readFileString(link);
      return content.includes(DesktopCliShim.MARKER);
    },
    Effect.orElseSucceed(() => false),
  );

  // All T3 homes share the directory. Its lock survives the symlink swap and the OS
  // releases it when the descriptor closes, including on process exit.
  const lockLink = Effect.fn("DesktopCliCommand.lockLink")(function* (link: string) {
    const unavailable = () => fail(`Could not lock ${link} for an update. Try again.`);
    const flock = yield* Effect.tryPromise({
      try: async () => (await import("koffi")).load(null).func("int flock(int fd, int operation)"),
      catch: unavailable,
    });
    const directory = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => NodeFSP.open(path.dirname(link), "r"), catch: unavailable }),
      (handle) => Effect.promise(() => handle.close()),
    );
    const LOCK_EX = 2;
    const LOCK_NB = 4;
    if (flock(directory.fd, LOCK_EX | LOCK_NB) !== 0) return yield* unavailable();
  });

  // PATH can reach the regular launcher directly; removal still requires isOurLink.
  const runsOurLauncher = Effect.fn("DesktopCliCommand.runsOurLauncher")(
    // Another T3 home's link is marked too, so compare where it leads, not the marker alone.
    function* (candidate: string) {
      const [resolved, ours] = yield* Effect.all([fs.realPath(candidate), fs.realPath(launcher)]);
      if (windows ? !sameWindowsPath(resolved, ours) : resolved !== ours) return false;
      const info = yield* fs.stat(candidate);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      return (yield* fs.readFileString(candidate)).includes(DesktopCliShim.MARKER);
    },
    Effect.orElseSucceed(() => false),
  );

  const powershell = (overrides: Record<string, string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = env.SystemRoot ?? env.WINDIR;
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_USER_PATH_SCRIPT],
            { stdin: "ignore", stderr: "ignore", env: overrides, extendEnv: true },
          ),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) return yield* Effect.fail(`powershell exited with ${exitCode}`);
        return stdout;
      }),
    );
  // Native registry access first; PowerShell stays the fallback when koffi or Win32 fails.
  const native = <A>(call: (store: WindowsUserPathStoreService) => Promise<A>) =>
    Effect.tryPromise({
      try: () =>
        userPathStore === undefined
          ? Promise.reject(new Error("No native store"))
          : call(userPathStore),
      catch: () => "NativeFailed" as const,
    });
  // Explicit, so an inherited T3_SET=1 can never turn a read into a PATH write.
  const readUserPath = native((store) => store.read()).pipe(
    Effect.catch(() =>
      powershell({ T3_SET: "0" }).pipe(
        Effect.map((encoded) => Buffer.from(encoded.trim(), "base64").toString("utf8")),
      ),
    ),
    Effect.mapError(() => fail("Could not read your PATH, so it was left unchanged.")),
  );
  const writeUserPath = (value: string) =>
    native((store) => store.write(value)).pipe(
      Effect.catch(() => powershell({ T3_SET: "1", T3_PATH: value })),
      Effect.asVoid,
      Effect.mapError(() => fail("Could not update your PATH.")),
    );

  const isExecutableFile = Effect.fn("DesktopCliCommand.isExecutableFile")(
    function* (target: string) {
      if ((yield* fs.stat(target)).type !== "File") return false;
      yield* Effect.tryPromise({
        try: () => NodeFSP.access(target, NodeFSP.constants.X_OK),
        catch: () => fail(`${target} is not executable.`),
      });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const firstOnPath = Effect.gen(function* () {
    if (windows) {
      // A new terminal gets the machine and user PATH. The desktop's own PATH is no substitute when
      // they cannot be read: it has folders that only shell discovery added.
      const registryPath = yield* readWindowsRegistryPath({ ...env, PATH: "" }).pipe(
        Effect.provideService(WindowsPathRegistry, windowsPathRegistry),
      );
      if (registryPath === undefined) return Option.none<string>();
      const [first] = yield* resolveCommandPaths("t3", {
        env: { ...env, PATH: registryPath },
        until: () => true,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(Path.Path, path),
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      return Option.fromUndefinedOr(first);
    }
    for (const directory of pathEntries(env.PATH, ":")) {
      const candidate = path.join(directory, "t3");
      if (yield* isExecutableFile(candidate)) return Option.some(candidate);
    }
    return Option.none<string>();
  });

  const foreignFirstOnPath = Effect.gen(function* () {
    const first = yield* firstOnPath;
    if (Option.isNone(first) || (yield* runsOurLauncher(first.value))) return Option.none<string>();
    return first;
  });

  /** A link to this home's launcher; another home's link is marked too. */
  const leadsHere = Effect.fn("DesktopCliCommand.leadsHere")(
    function* (link: string) {
      const target = yield* fs.readLink(link);
      if (path.isAbsolute(target)) return target === launcher;
      if (path.resolve(path.dirname(link), target) !== launcher) return false;
      // A symlinked bin directory can change where a relative ".." actually lands.
      return (yield* fs.realPath(link)) === (yield* fs.realPath(launcher));
    },
    Effect.orElseSucceed(() => false),
  );

  const installedAt = Effect.gen(function* () {
    if (windows) {
      if (!(yield* exists(ownedPathMarker))) return Option.none<string>();
      const entries = pathEntries(yield* readUserPath, ";");
      return entries.some((entry) => sameWindowsPath(entry, binDirectory))
        ? Option.some(launcher)
        : Option.none<string>();
    }
    // Only explicit Install can take over another home's link. Keep it as a fallback
    // while looking for this home's link in the remaining directories.
    let otherHome: string | undefined;
    for (const directory of knownLocations(environment.homeDirectory, environment.platform)) {
      const link = path.join(directory, "t3");
      if (!(yield* isOurLink(link))) continue;
      if (yield* leadsHere(link)) return Option.some(link);
      otherHome ??= link;
    }
    return Option.fromNullishOr(otherHome);
  });

  const startupLine = (installedPath: string) => {
    const setup = pathSetup({
      directory: path.dirname(installedPath),
      home: environment.homeDirectory,
      // A Finder or desktop launch may not set SHELL.
      shell: env.SHELL || readUserLoginShell(),
      platform: environment.platform,
      configHome: env.XDG_CONFIG_HOME,
      zdotdir: env.ZDOTDIR,
    });
    if (setup === undefined) return undefined;
    const file = setup.file.startsWith("~/")
      ? path.join(environment.homeDirectory, setup.file.slice(2))
      : setup.file;
    return { ...setup, path: file };
  };
  const hasLine = (setup: { readonly path: string; readonly line: string }) =>
    fs.readFileString(setup.path).pipe(
      Effect.map((content) => content.split("\n").some((line) => line.trim() === setup.line)),
      Effect.orElseSucceed(() => false),
    );

  const folderOnPath = (link: string) =>
    Effect.sync(() =>
      pathEntries(env.PATH, ":").some((entry) => entry.replace(/\/+$/, "") === path.dirname(link)),
    );

  // The same check the backend makes: in WSL-only mode `t3` must reach the server in the distro.
  const wslDistro = Effect.gen(function* () {
    if (!windows) return Option.none<string | null>();
    const current = yield* settings.get;
    if (
      !current.localEnvironmentEnabled ||
      !current.wslOnly ||
      !current.wslBackendEnabled ||
      !(yield* wslEnvironment.isAvailable)
    ) {
      return Option.none<string | null>();
    }
    return Option.some(current.wslDistro);
  });

  const runInWsl = Effect.fn("DesktopCliCommand.runInWsl")(function* (
    distro: string | null,
    action: WslCliCommandAction,
  ) {
    const unreachable = fail(`Could not reach WSL (${distro ?? "default distro"}).`);
    const stdout = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "wsl.exe",
            [...(distro === null ? [] : ["-d", distro]), "--exec", "sh", "-s"],
            {
              stdin: Stream.encodeText(Stream.make(buildWslCliCommandScript(action))),
              stderr: "ignore",
            },
          ),
        );
        const [output] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return output;
      }),
    ).pipe(
      // Up to two login-shell probes of 10 s each, plus starting the distro.
      Effect.timeoutOption(Duration.seconds(45)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const report = parseWslCliCommandReport(Option.getOrElse(stdout, () => ""));
    if (report.distro === null) return yield* unreachable;
    if (report.error !== null) return yield* fail(report.error);
    return {
      supported: true,
      installedPath: report.installedPath,
      onPath: report.onPath,
      // The Windows launcher still runs on the host, e.g. for the boot-error triage command.
      launcherPath: (yield* exists(launcher)) ? launcher : null,
      wslDistro: report.distro,
      ...(report.shadowedBy === null ? {} : { shadowedBy: report.shadowedBy }),
    } satisfies DesktopCliCommandState;
  });

  const state: DesktopCliCommand["Service"]["state"] = Effect.gen(function* () {
    if (!environment.isPackaged) {
      return { supported: false, installedPath: null, onPath: false, launcherPath: null } as const;
    }
    const launcherPath = (yield* exists(launcher)) ? launcher : null;
    const distro = yield* wslDistro;
    if (Option.isSome(distro)) {
      // Unreachable WSL still leaves the Windows launcher for the boot-error triage command.
      return yield* runInWsl(distro.value, "state").pipe(
        Effect.orElseSucceed(() => ({
          supported: false,
          installedPath: null,
          onPath: false,
          launcherPath,
        })),
      );
    }
    const found = yield* installedAt;
    // Our link into another T3 home is not this app's command; Install updates it in place.
    const installed =
      windows || (Option.isSome(found) && (yield* leadsHere(found.value)))
        ? found
        : Option.none<string>();
    const first = yield* firstOnPath;
    const runsOurs = Option.isSome(first) && (yield* runsOurLauncher(first.value));
    const shadowedBy = runsOurs
      ? Option.none<string>()
      : first.pipe(Option.filter((candidate) => candidate !== Option.getOrUndefined(found)));
    const shadow = Option.isSome(shadowedBy) ? { shadowedBy: shadowedBy.value } : {};
    const onPath = windows ? Option.isSome(installed) && Option.isNone(shadowedBy) : runsOurs;
    // Only a folder missing from PATH, with no other t3 first: with one, the added folder (last
    // on PATH) would still not run this t3.
    const setup =
      onPath ||
      Option.isSome(shadowedBy) ||
      Option.isNone(installed) ||
      (yield* folderOnPath(installed.value))
        ? undefined
        : startupLine(installed.value);
    return {
      supported: true,
      installedPath: Option.getOrNull(installed),
      onPath,
      launcherPath,
      ...shadow,
      ...(setup === undefined
        ? {}
        : { pathSetup: { file: setup.file, added: yield* hasLine(setup) } }),
    };
  }).pipe(
    Effect.orElseSucceed(() => ({
      supported: false,
      installedPath: null,
      onPath: false,
      launcherPath: null,
    })),
  );

  const ensureLauncher = DesktopCliShim.install.pipe(
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(fail(`Could not set up the t3 launcher at ${launcher}.`)),
        onSome: () => Effect.void,
      }),
    ),
  );

  const install: DesktopCliCommand["Service"]["install"] = Effect.gen(function* () {
    if (!environment.isPackaged) return yield* fail("The t3 command needs an installed app.");
    const distro = yield* wslDistro;
    if (Option.isSome(distro)) return yield* runInWsl(distro.value, "install");
    yield* ensureLauncher;
    if (windows) {
      const shadowedBy = yield* foreignFirstOnPath;
      if (Option.isSome(shadowedBy)) {
        return yield* fail(
          `Another t3 at ${shadowedBy.value} runs first in a new terminal. Remove it, or run the launcher directly at ${launcher}.`,
        );
      }
      // PATH would split the folder at the `;`, leaving two wrong entries behind.
      if (binDirectory.includes(";")) {
        return yield* fail(
          `T3 Code cannot put ${binDirectory} on PATH because it has a ";". Run ${launcher} directly.`,
        );
      }
      const entries = pathEntries(yield* readUserPath, ";");
      const present = entries.some((entry) => sameWindowsPath(entry, binDirectory));
      if (!present) {
        yield* fs
          .writeFileString(pendingPathMarker, `${binDirectory}\n`)
          .pipe(
            Effect.mapError(() =>
              fail("Could not record t3 on your PATH, so it was left unchanged."),
            ),
          );
        // PowerShell can fail after setting PATH (e.g. on the change notification), so the pending
        // record is dropped only when the entry did not land.
        yield* writeUserPath([...entries, binDirectory].join(";")).pipe(
          Effect.tapError(() =>
            readUserPath.pipe(
              Effect.map((value) =>
                pathEntries(value, ";").some((entry) => sameWindowsPath(entry, binDirectory)),
              ),
              Effect.orElseSucceed(() => false),
              Effect.flatMap((landed) =>
                landed ? Effect.void : fs.remove(pendingPathMarker).pipe(Effect.ignore),
              ),
            ),
          ),
        );
      }
      // An entry already present is ours only if an earlier install began adding it.
      if (!present || (!(yield* exists(ownedPathMarker)) && (yield* exists(pendingPathMarker)))) {
        yield* fs
          .writeFileString(ownedPathMarker, `${binDirectory}\n`)
          .pipe(Effect.mapError(() => fail("Added t3 to your PATH but could not record it.")));
        yield* fs.remove(pendingPathMarker).pipe(Effect.ignore);
        // All known by now, so PATH is not searched a second time.
        return { supported: true, installedPath: launcher, onPath: true, launcherPath: launcher };
      }
      return yield* state;
    }
    const candidates = userCandidates(environment.homeDirectory);
    let replaced = Option.getOrUndefined(yield* installedAt);
    if (replaced !== undefined) {
      yield* lockLink(replaced);
      if (!(yield* isOurLink(replaced))) replaced = undefined;
      else if (yield* leadsHere(replaced)) return yield* state;
    }
    const shadowedBy = yield* foreignFirstOnPath;
    // Our own link into another T3 home runs first too; it is the one this install updates.
    if (Option.isSome(shadowedBy) && shadowedBy.value !== replaced) {
      return yield* fail(
        `Another t3 at ${shadowedBy.value} runs first in a new terminal. Remove it, or run the launcher directly at ${launcher}.`,
      );
    }
    // An old link of ours is updated where it is, so a t3 that works now keeps working. It is
    // removed only once a new link exists elsewhere.
    const onPath = pathEntries(env.PATH, ":").map((entry) => entry.replace(/\/+$/, ""));
    for (const directory of new Set([
      ...(replaced === undefined ? [] : [path.dirname(replaced)]),
      ...candidates.filter((candidate) => onPath.includes(candidate)),
      ...candidates.filter((candidate) => !onPath.includes(candidate)),
    ])) {
      const link = path.join(directory, "t3");
      const created = (yield* exists(directory))
        ? yield* writableDirectory(directory)
        : yield* fs.makeDirectory(directory, { recursive: true }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      if (!created) continue;
      // Our own link is swapped in place; anything else there makes symlink fail and stays.
      const staging = `${link}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
      const linked = yield* (
        link === replaced
          ? fs
              .symlink(launcher, staging)
              .pipe(
                Effect.andThen(
                  fs
                    .rename(staging, link)
                    .pipe(Effect.tapError(() => fs.remove(staging).pipe(Effect.ignore))),
                ),
              )
          : fs.symlink(launcher, link)
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!linked) continue;
      if (replaced !== undefined && replaced !== link) {
        yield* fs.remove(replaced).pipe(Effect.ignore);
      }
      return yield* state;
    }
    return yield* fail(
      `Another t3 command is already in ~/.local/bin and ~/bin, or neither is writable. Run the launcher directly at ${launcher}.`,
    );
  }).pipe(Effect.scoped, Effect.withSpan("desktop.cliCommand.install"));

  const uninstall: DesktopCliCommand["Service"]["uninstall"] = Effect.gen(function* () {
    // A first launch put off for the shell PATH must not bring back what the user removed.
    yield* fs.writeFileString(firstLaunchMarker, "").pipe(Effect.ignore);
    const distro = yield* wslDistro;
    if (Option.isSome(distro)) return yield* runInWsl(distro.value, "uninstall");
    if (windows) {
      if (yield* exists(ownedPathMarker)) {
        const entries = pathEntries(yield* readUserPath, ";");
        const kept = entries.filter((entry) => !sameWindowsPath(entry, binDirectory));
        if (kept.length !== entries.length) yield* writeUserPath(kept.join(";"));
        yield* fs.remove(ownedPathMarker).pipe(Effect.ignore);
      }
      yield* fs.remove(pendingPathMarker).pipe(Effect.ignore);
      return yield* state;
    }
    for (const directory of knownLocations(environment.homeDirectory, environment.platform)) {
      const link = path.join(directory, "t3");
      if (!(yield* leadsHere(link))) continue;
      yield* lockLink(link);
      if ((yield* isOurLink(link)) && (yield* leadsHere(link))) {
        yield* fs.remove(link).pipe(Effect.mapError(() => fail(`Could not remove ${link}.`)));
      }
    }
    return yield* state;
  }).pipe(Effect.scoped, Effect.withSpan("desktop.cliCommand.uninstall"));

  // One at a time, so Settings and onboarding cannot both append the line.
  const addToPathPermit = yield* Semaphore.make(1);
  const addToPath: DesktopCliCommand["Service"]["addToPath"] = Effect.gen(function* () {
    const installed = yield* installedAt;
    if (Option.isNone(installed) || !(yield* leadsHere(installed.value))) {
      return yield* fail("Install the t3 command first.");
    }
    const setup = startupLine(installed.value);
    if (setup === undefined) return yield* fail("T3 Code cannot add t3 to this shell's PATH.");
    const shadowedBy = yield* foreignFirstOnPath;
    if (Option.isSome(shadowedBy)) {
      return yield* fail(
        `Another t3 at ${shadowedBy.value} runs first; T3 Code leaves it in place.`,
      );
    }
    if (!(yield* folderOnPath(installed.value)) && !(yield* hasLine(setup))) {
      yield* fs.makeDirectory(path.dirname(setup.path), { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(setup.path, `\n# Added by T3 Code\n${setup.line}\n`, { flag: "a" }),
        ),
        Effect.mapError(() => fail(`Could not add t3 to ${setup.file}.`)),
      );
    }
    return yield* state;
  }).pipe(addToPathPermit.withPermits(1), Effect.withSpan("desktop.cliCommand.addToPath"));

  const installOnFirstLaunch: DesktopCliCommand["Service"]["installOnFirstLaunch"] = Effect.gen(
    function* () {
      if (!environment.isPackaged || (yield* exists(firstLaunchMarker))) return;
      // Mark first so a failed or removed install is never retried behind the user's back.
      yield* fs.writeFileString(firstLaunchMarker, "");
      if (!freshInstall) {
        return yield* logInfo("left the t3 command to Settings on an existing install");
      }
      // Another T3 home's app owns the existing link; only Install in Settings may take it over.
      const existing = Option.getOrUndefined(yield* installedAt);
      if (existing !== undefined && !(yield* leadsHere(existing))) {
        return yield* logInfo("left another T3 Code app's t3 command in place", { existing });
      }
      // A t3 that is not ours in these folders, even off PATH, means the user has one already. On
      // Windows the app never writes there, so any t3 there is someone else's.
      for (const directory of userCandidates(environment.homeDirectory)) {
        for (const name of windows ? ["t3.cmd", "t3.exe"] : ["t3"]) {
          const other = path.join(directory, name);
          const present =
            (yield* exists(other)) || Option.isSome(yield* fs.readLink(other).pipe(Effect.option));
          if (present && (windows || !(yield* isOurLink(other)) || !(yield* leadsHere(other)))) {
            return yield* logInfo("left the t3 command to Settings beside another t3", { other });
          }
        }
      }
      const installed = yield* install;
      yield* logInfo("installed the t3 command on first launch", {
        installedPath: installed.installedPath,
        onPath: installed.onPath,
      });
    },
  ).pipe(
    // Our own messages are short and name only paths; anything else is logged as a category.
    Effect.catch((error) =>
      logWarning("did not install the t3 command on first launch", {
        reason: error._tag === "DesktopCliCommandError" ? error.message : "state-write-failed",
      }),
    ),
    Effect.withSpan("desktop.cliCommand.installOnFirstLaunch"),
  );

  return DesktopCliCommand.of({ state, install, uninstall, addToPath, installOnFirstLaunch });
});

export const layer = Layer.effect(DesktopCliCommand, make);
