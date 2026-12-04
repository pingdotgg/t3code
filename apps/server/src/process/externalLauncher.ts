import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  EDITORS,
  ExternalLauncherError,
  ExternalLauncherBrowserSpawnError,
  ExternalLauncherCommandNotFoundError,
  ExternalLauncherEditorSpawnError,
  ExternalLauncherRevealTargetMissingError,
  ExternalLauncherUnknownEditorError,
  ExternalLauncherUnsupportedEditorError,
  ExternalLauncherUnsupportedTargetError,
  type EditorId,
  type FileManagerRevealKind,
  type LaunchEditorInput,
  type ResolvedFileManager,
} from "@t3tools/contracts";
import { resolveEditorCommand } from "@t3tools/shared/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeStaleWhileRevalidate } from "../environment/staleWhileRevalidate.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import {
  detectLinuxFileManager,
  fileManagerFromSetting,
  resolveUserTerminal,
  terminalLaunchArgv,
  type FileManagerChoice,
} from "./fileManagerDetection.ts";
import { WindowsVerbatimSpawn } from "./windowsVerbatimSpawn.ts";
export {
  ExternalLauncherError,
  ExternalLauncherBrowserSpawnError,
  ExternalLauncherCommandNotFoundError,
  ExternalLauncherEditorSpawnError,
  ExternalLauncherRevealTargetMissingError,
  ExternalLauncherUnknownEditorError,
  ExternalLauncherUnsupportedEditorError,
  ExternalLauncherUnsupportedTargetError,
} from "@t3tools/contracts";
export type { LaunchEditorInput };
interface EditorLaunch {
  readonly editor: EditorId;
  readonly target: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly detached?: boolean;
  readonly waitForExit?: boolean;
}

interface FileManagerSetting {
  readonly command: string;
  readonly runsInTerminal: boolean;
}

/** The stock app a platform opens folders with, or an app chosen by name. */
type FileManagerResolution =
  | { readonly type: "platform"; readonly command: string }
  | { readonly type: "app"; readonly choice: FileManagerChoice };

interface EditorDiscovery {
  readonly editors: ReadonlyArray<EditorId>;
  readonly fileManager: ResolvedFileManager | undefined;
}

interface ProcessLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: ChildProcess.CommandOptions;
  readonly waitForExit?: boolean;
}

interface TargetPathAndPosition {
  readonly path: string;
  readonly line: string;
  readonly column: Option.Option<string>;
}

// cmd shims reparse %* after escaping is gone; newlines and quotes can expose shell operators.
const WINDOWS_SHIM_UNSAFE_ARG_PATTERN = /[\u0000-\u001f\u007f"]/;
const TARGET_WITH_POSITION_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;
const POWERSHELL_ARGUMENTS_PREFIX = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-EncodedCommand",
] as const;

// Detached Windows PowerShell exits 0 without executing; only WSL interop keeps detached launches.
const WINDOWS_POWERSHELL_DETACHED = false;

const DETACHED_IGNORE_STDIO_OPTIONS = {
  detached: true,
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
} as const satisfies ChildProcess.CommandOptions;

const compactEnv = (input: Record<string, Option.Option<string>>): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(input).flatMap(([key, value]) =>
      Option.match(value, {
        onNone: () => [],
        onSome: (resolved) => [[key, resolved]],
      }),
    ),
  );

const BrowserLaunchEnvConfig = Config.all({
  SYSTEMROOT: Config.String("SYSTEMROOT").pipe(Config.option),
  windir: Config.String("windir").pipe(Config.option),
  WSL_DISTRO_NAME: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
  WSL_INTEROP: Config.String("WSL_INTEROP").pipe(Config.option),
  SSH_CONNECTION: Config.String("SSH_CONNECTION").pipe(Config.option),
  SSH_TTY: Config.String("SSH_TTY").pipe(Config.option),
  container: Config.String("container").pipe(Config.option),
  DISPLAY: Config.String("DISPLAY").pipe(Config.option),
  WAYLAND_DISPLAY: Config.String("WAYLAND_DISPLAY").pipe(Config.option),
}).pipe(Config.map(compactEnv));

const CommandLookupEnvConfig = Config.all({
  PATH: Config.String("PATH").pipe(Config.option),
  Path: Config.String("Path").pipe(Config.option),
  path: Config.String("path").pipe(Config.option),
  PATHEXT: Config.String("PATHEXT").pipe(Config.option),
  HOME: Config.String("HOME").pipe(Config.option),
  LOCALAPPDATA: Config.String("LOCALAPPDATA").pipe(Config.option),
  ProgramFiles: Config.String("ProgramFiles").pipe(Config.option),
  ProgramW6432: Config.String("ProgramW6432").pipe(Config.option),
  XDG_DATA_HOME: Config.String("XDG_DATA_HOME").pipe(Config.option),
  "ProgramFiles(x86)": Config.String("ProgramFiles(x86)").pipe(Config.option),
}).pipe(Config.map(compactEnv));

const FileManagerEnvConfig = Config.all({
  TERMINAL: Config.String("TERMINAL").pipe(Config.option),
  XDG_CONFIG_HOME: Config.String("XDG_CONFIG_HOME").pipe(Config.option),
  XDG_DATA_DIRS: Config.String("XDG_DATA_DIRS").pipe(Config.option),
  XDG_CURRENT_DESKTOP: Config.String("XDG_CURRENT_DESKTOP").pipe(Config.option),
  HYPRLAND_INSTANCE_SIGNATURE: Config.String("HYPRLAND_INSTANCE_SIGNATURE").pipe(Config.option),
}).pipe(Config.map(compactEnv));

const readBrowserLaunchEnv = BrowserLaunchEnvConfig.pipe(Effect.orElseSucceed(() => ({})));
const readCommandLookupEnv = CommandLookupEnvConfig.pipe(Effect.orElseSucceed(() => ({})));
const readFileManagerEnv = FileManagerEnvConfig.pipe(Effect.orElseSucceed(() => ({})));

function parseTargetPathAndPosition(target: string): Option.Option<TargetPathAndPosition> {
  const match = TARGET_WITH_POSITION_PATTERN.exec(target);
  if (!match?.[1] || !match[2]) {
    return Option.none();
  }

  return Option.some({
    path: match[1],
    line: match[2],
    column: Option.fromUndefinedOr(match[3]),
  });
}

function resolveCommandEditorArgs(
  editor: (typeof EDITORS)[number],
  target: string,
  isDirectory: boolean,
  projectRoot: string | undefined,
  position: LaunchEditorInput["position"],
): ReadonlyArray<string> {
  const parsedTarget =
    position === undefined
      ? parseTargetPathAndPosition(target)
      : Option.fromUndefinedOr(position.line).pipe(
          Option.map((line) => ({
            path: target,
            line: String(line),
            column: Option.fromUndefinedOr(position.column).pipe(Option.map(String)),
          })),
        );
  const positionedTarget = Option.match(parsedTarget, {
    onNone: () => target,
    onSome: ({ path, line, column }) => [path, line, ...Option.toArray(column)].join(":"),
  });

  switch (editor.launchStyle) {
    case "direct-path":
      return [positionedTarget];
    case "goto":
      // An existing folder wins over a position: `build:2026` is a legal folder name.
      // Without a window flag, VS Code's window settings may replace the user's last active window.
      if (isDirectory) return ["--new-window", target];
      // VS Code splits every numeric colon segment, including ones inside the filename.
      if (
        position !== undefined &&
        target.split(":").some((segment) => !Number.isNaN(Number(segment)))
      )
        return [target];
      return Option.isSome(parsedTarget) ? ["--goto", positionedTarget] : [target];
    case "line-column":
      return Option.match(parsedTarget, {
        onNone: () => [target],
        onSome: ({ path, line, column }) => [
          // Only positioned targets get the root: a folder target would open as a second project.
          ...(projectRoot === undefined ? [] : [projectRoot]),
          "--line",
          line,
          // JetBrains IDEs count `--column` from 0; targets count columns from 1.
          ...Option.match(column, {
            onNone: () => [],
            onSome: (value) => ["--column", String(Math.max(0, Number(value) - 1))],
          }),
          path,
        ],
      });
  }
}

function encodeUtf16LeBase64(input: string): string {
  const bytes = new Uint8Array(input.length * 2);
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    bytes[index * 2] = code & 0xff;
    bytes[index * 2 + 1] = code >>> 8;
  }
  return Base64.encode(bytes);
}

function escapePowerShellStringLiteral(input: string): string {
  // PowerShell also recognises typographic apostrophes as single-quote delimiters.
  return `'${input.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

function resolveWindowsRoot(env: NodeJS.ProcessEnv): string {
  return env.SYSTEMROOT || env.windir || String.raw`C:\Windows`;
}

function resolvePowerShellPath(env: NodeJS.ProcessEnv = {}): string {
  return `${resolveWindowsRoot(env)}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

function resolveWslPowerShellPath(): string {
  return "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
}

// WSL automount roots vary; resolve PowerShell via PATH to match launchEditor's availability check.
const WSL_POWERSHELL_COMMAND = "powershell.exe";

function shouldUseWindowsHostFromWsl(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
): boolean {
  return (
    platform === "linux" &&
    (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined) &&
    env.SSH_CONNECTION === undefined &&
    env.SSH_TTY === undefined &&
    env.container === undefined
  );
}

function resolveWindowsBrowserLaunch(
  target: string,
  command: string,
  detached: boolean,
): ProcessLaunch {
  const encodedCommand = encodeUtf16LeBase64(
    `$ProgressPreference = 'SilentlyContinue'; Start ${escapePowerShellStringLiteral(target)}`,
  );
  return {
    command,
    args: [...POWERSHELL_ARGUMENTS_PREFIX, encodedCommand],
    options: {
      detached,
      shell: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  };
}

function hasGraphicalLinuxSession(env: NodeJS.ProcessEnv): boolean {
  return [env.DISPLAY, env.WAYLAND_DISPLAY].some(
    (value) => value !== undefined && value.trim().length > 0,
  );
}

function fileManagerCommandForPlatform(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  switch (platform) {
    case "darwin":
      return "open";
    case "win32":
      return "explorer";
    default:
      if (shouldUseWindowsHostFromWsl(platform, env)) {
        return env.WSL_DISTRO_NAME?.trim() ? "explorer.exe" : undefined;
      }
      return hasGraphicalLinuxSession(env) ? "xdg-open" : undefined;
  }
}

// xdg-open needs an inode/directory handler or detached launches silently fail.
// Bound xdg-mime below discovery's timeout so a hung probe drops only the file manager.
const LINUX_DIRECTORY_HANDLER_PROBE_TIMEOUT = "2 seconds";

const queryLinuxDirectoryHandler = Effect.fn("externalLauncher.queryLinuxDirectoryHandler")(
  function* (
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<
    string | undefined,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    if (!(yield* isCommandAvailable("xdg-mime", { env }))) {
      return undefined;
    }

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner
      .spawn(
        ChildProcess.make("xdg-mime", ["query", "default", "inode/directory"], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.flatMap((handle) =>
          Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], {
            concurrency: "unbounded",
          }),
        ),
        Effect.map(([stdout, exitCode]) =>
          exitCode === 0 && stdout.trim().length > 0 ? stdout.trim() : undefined,
        ),
        Effect.scoped,
        Effect.timeout(LINUX_DIRECTORY_HANDLER_PROBE_TIMEOUT),
        Effect.orElseSucceed(() => undefined),
      );
  },
);

const isUsableFileManagerCommand = Effect.fn("externalLauncher.isUsableFileManagerCommand")(
  function* (
    command: string,
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<
    boolean,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    if (!(yield* isCommandAvailable(command, { env }))) {
      return false;
    }
    return command !== "xdg-open" || (yield* queryLinuxDirectoryHandler(env)) !== undefined;
  },
);

// The explicit setting wins. Linux desktops detect the user's file manager, and WSL may lack
// Explorer on PATH or a distro name while WSLg still offers a Linux one.
const resolveFileManager = Effect.fn("externalLauncher.resolveFileManager")(function* (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  setting: FileManagerSetting | undefined,
): Effect.fn.Return<
  FileManagerResolution | undefined,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const chosen = setting === undefined ? undefined : fileManagerFromSetting(setting, platform);
  if (chosen !== undefined) return { type: "app", choice: chosen };

  const command = fileManagerCommandForPlatform(platform, env);
  if (
    command !== undefined &&
    command !== "xdg-open" &&
    (yield* isCommandAvailable(command, { env }))
  ) {
    return { type: "platform", command };
  }
  if (platform === "darwin" || platform === "win32" || !hasGraphicalLinuxSession(env)) {
    return undefined;
  }
  const choice = yield* detectLinuxFileManager({
    env,
    home: env.HOME ?? (yield* HostProcess.HomeDirectory),
    directoryHandler: yield* queryLinuxDirectoryHandler(env),
  });
  return choice === undefined ? undefined : { type: "app", choice };
});

// Reveal uses PowerShell on Windows/WSL, so probe it separately from Explorer availability.
// Linux relies on the file-manager gate's handler probe; WSL re-probes because the gate may use Explorer.
const fileManagerRevealKindForPlatform = Effect.fn(
  "externalLauncher.fileManagerRevealKindForPlatform",
)(function* (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<
  FileManagerRevealKind | undefined,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  if (platform === "darwin") return "finder";
  if (platform === "win32") {
    return (yield* isCommandAvailable(resolvePowerShellPath(env), { env }))
      ? "file-explorer"
      : undefined;
  }
  if (shouldUseWindowsHostFromWsl(platform, env)) {
    if (
      env.WSL_DISTRO_NAME?.trim() &&
      (yield* isCommandAvailable("explorer.exe", { env })) &&
      (yield* isCommandAvailable(WSL_POWERSHELL_COMMAND, { env }))
    ) {
      return "file-explorer";
    }
    return hasGraphicalLinuxSession(env) && (yield* isUsableFileManagerCommand("xdg-open", env))
      ? "files"
      : undefined;
  }
  return hasGraphicalLinuxSession(env) ? "files" : undefined;
});

function wslUncFallbackPath(target: string, distroName: string): string {
  const relativePath = target.replace(/^\/+/, "").replaceAll("/", "\\");
  return `\\\\wsl.localhost\\${distroName}${relativePath.length > 0 ? `\\${relativePath}` : ""}`;
}

// wslpath -w is mount-aware, so a drive remapped in /etc/wsl.conf resolves to the
// real letter and a Linux path resolves to the \\wsl.localhost UNC path. Fall back
// to the UNC form by hand when wslpath is missing or fails.
export const resolveWslFileManagerPath = Effect.fn("externalLauncher.resolveWslFileManagerPath")(
  function* (
    target: string,
    distroName: string,
  ): Effect.fn.Return<string, never, ChildProcessSpawner.ChildProcessSpawner> {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner
      .spawn(ChildProcess.make("wslpath", ["-w", target], { stdin: "ignore", stderr: "ignore" }))
      .pipe(
        Effect.flatMap((handle) =>
          Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], {
            concurrency: "unbounded",
          }),
        ),
        Effect.map(([stdout, exitCode]) => {
          const translated = stdout.trim();
          return exitCode === 0 && translated.length > 0
            ? translated
            : wslUncFallbackPath(target, distroName);
        }),
        Effect.scoped,
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => wslUncFallbackPath(target, distroName)),
      );
  },
);

function buildBrowserLaunch(
  target: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
): ProcessLaunch {
  if (platform === "darwin") {
    return {
      command: "open",
      args: [target],
      options: DETACHED_IGNORE_STDIO_OPTIONS,
    };
  }

  if (platform === "win32") {
    return resolveWindowsBrowserLaunch(
      target,
      resolvePowerShellPath(env),
      WINDOWS_POWERSHELL_DETACHED,
    );
  }

  if (shouldUseWindowsHostFromWsl(platform, env)) {
    return resolveWindowsBrowserLaunch(target, resolveWslPowerShellPath(), true);
  }

  return {
    command: "xdg-open",
    args: [target],
    options: DETACHED_IGNORE_STDIO_OPTIONS,
  };
}

const buildAvailableEditors = Effect.fn("externalLauncher.buildAvailableEditors")(function* (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<
  EditorDiscovery,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const editors: EditorId[] = [];
  let fileManager: ResolvedFileManager | undefined;

  for (const editor of EDITORS) {
    if (editor.commands === null) {
      const resolved = yield* resolveFileManager(platform, env, undefined);
      if (resolved !== undefined) {
        editors.push(editor.id);
        if (resolved.type === "app") {
          fileManager = { name: resolved.choice.name, source: resolved.choice.source };
        }
      }
      continue;
    }

    const command = yield* resolveEditorCommand(editor, env);
    if (Option.isSome(command)) {
      editors.push(editor.id);
    }
  }

  return { editors, fileManager };
});

const resolveBrowserLaunch = Effect.fn("externalLauncher.resolveBrowserLaunch")(function* (
  target: string,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* readBrowserLaunchEnv;
  return { launch: buildBrowserLaunch(target, platform, env), env };
});

// Editors and the file manager open on the desktop session, so a boot-started
// server discovers and launches them with that session's display.
const readEditorEnv = Effect.fn("externalLauncher.readEditorEnv")(function* () {
  const env = {
    ...(yield* readBrowserLaunchEnv),
    ...(yield* readCommandLookupEnv),
    ...(yield* readFileManagerEnv),
  };
  return hasGraphicalLinuxSession(env) ? env : { ...env, ...(yield* readGraphicalSessionEnv()) };
});

const resolveEditorDiscovery = Effect.fn("externalLauncher.resolveEditorDiscovery")(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* readEditorEnv();
  return yield* buildAvailableEditors(platform, env);
});

const resolveFileManagerRevealKind = Effect.fn("externalLauncher.resolveFileManagerRevealKind")(
  function* () {
    const platform = yield* HostProcess.Platform;
    const env = yield* readEditorEnv();
    return yield* fileManagerRevealKindForPlatform(platform, env);
  },
);

const EDITOR_DISCOVERY_CACHE_TTL = "60 seconds";

export class ExternalLauncher extends Context.Service<
  ExternalLauncher,
  {
    readonly resolveAvailableEditors: () => Effect.Effect<ReadonlyArray<EditorId>>;
    /** Requires file-manager in resolveAvailableEditors; Linux relies on its directory-handler probe. */
    readonly resolveFileManagerRevealKind: () => Effect.Effect<FileManagerRevealKind | undefined>;
    /** The app "file-manager" opens; undefined for stock Finder and File Explorer. */
    readonly resolveFileManager: () => Effect.Effect<ResolvedFileManager | undefined>;
    /** Settled variants wait for an expired value's refresh instead of answering stale. */
    readonly resolveSettledAvailableEditors: () => Effect.Effect<ReadonlyArray<EditorId>>;
    readonly resolveSettledFileManagerRevealKind: () => Effect.Effect<
      FileManagerRevealKind | undefined
    >;
    readonly launchBrowser: (target: string) => Effect.Effect<void, ExternalLauncherError>;
    readonly launchEditor: (input: LaunchEditorInput) => Effect.Effect<void, ExternalLauncherError>;
  }
>()("t3/process/externalLauncher") {}

const resolveEditorLaunch = Effect.fn("resolveEditorLaunch")(function* (
  input: LaunchEditorInput,
  fileManagerSetting: FileManagerSetting | undefined,
): Effect.fn.Return<
  EditorLaunch,
  ExternalLauncherError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const platform = yield* HostProcess.Platform;
  const env = yield* readEditorEnv();
  yield* Effect.annotateCurrentSpan({
    "externalLauncher.editor": input.editor,
    "externalLauncher.cwd": input.cwd,
    "externalLauncher.platform": platform,
  });
  const editorDef = EDITORS.find((editor) => editor.id === input.editor);
  if (!editorDef) {
    return yield* new ExternalLauncherUnknownEditorError({ editor: input.editor });
  }

  const target = input.cwd;
  let position = input.position;
  if (editorDef.id === "zed" && position?.line !== undefined) {
    // Zed resolves existing paths before positions, so ambiguous spellings must stay literal.
    const collision =
      /:\d+(?=:|$)/.test(target) ||
      (yield* (yield* FileSystem.FileSystem)
        .exists(`${target}:${position.line}${position.column ? `:${position.column}` : ""}`)
        .pipe(Effect.orElseSucceed(() => true)));
    if (collision) position = {};
  }

  if (editorDef.commands) {
    const resolved = yield* resolveEditorCommand(editorDef, env);
    if (Option.isNone(resolved)) {
      return yield* new ExternalLauncherCommandNotFoundError({
        editor: editorDef.id,
        command: editorDef.commands[0],
      });
    }
    const { command, baseArgs } = resolved.value;
    const isDirectory =
      editorDef.launchStyle === "goto" &&
      (yield* (yield* FileSystem.FileSystem).stat(target).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ));
    return {
      editor: editorDef.id,
      target: input.cwd,
      command,
      args: [
        ...baseArgs,
        ...resolveCommandEditorArgs(editorDef, target, isDirectory, input.projectRoot, position),
      ],
    };
  }

  if (editorDef.id !== "file-manager") {
    return yield* new ExternalLauncherUnsupportedEditorError({ editor: input.editor });
  }

  const fileManager = yield* resolveFileManager(platform, env, fileManagerSetting);
  if (fileManager === undefined) {
    return yield* new ExternalLauncherUnsupportedEditorError({ editor: input.editor });
  }

  if (input.reveal === true) {
    // Explorer answers /select of a missing path by opening its default folder, not the parent.
    const exists = yield* (yield* FileSystem.FileSystem)
      .exists(target)
      .pipe(Effect.orElseSucceed(() => true));
    if (!exists) {
      return yield* new ExternalLauncherRevealTargetMissingError({ editor: editorDef.id, target });
    }
    if (fileManager.type === "platform") {
      return yield* resolveFileManagerRevealLaunch(target, platform, env, fileManager.command);
    }
    const path = yield* Path.Path;
    return {
      ...(yield* resolveFileManagerAppLaunch(
        fileManager.choice,
        path.dirname(target),
        platform,
        env,
      )),
      target,
    };
  }

  if (fileManager.type === "app") {
    return yield* resolveFileManagerAppLaunch(fileManager.choice, target, platform, env);
  }
  const command = fileManager.command;

  if (platform === "win32") {
    // ShellExecute honours replacement folder handlers that explorer.exe bypasses.
    return {
      ...powerShellFileManagerLaunch(
        target,
        `Invoke-Item -LiteralPath ${escapePowerShellStringLiteral(normalizeWindowsFileManagerPath(target))}`,
        resolvePowerShellPath(env),
      ),
      detached: WINDOWS_POWERSHELL_DETACHED,
    };
  }

  return {
    editor: editorDef.id,
    target,
    command,
    args:
      command === "explorer.exe" && env.WSL_DISTRO_NAME !== undefined
        ? [yield* resolveWslFileManagerPath(target, env.WSL_DISTRO_NAME)]
        : [target],
  };
});

// Paths stay single argv elements, and the app starts in the server's cwd, never the folder.
const resolveFileManagerAppLaunch = Effect.fn("externalLauncher.resolveFileManagerAppLaunch")(
  function* (
    choice: FileManagerChoice,
    folder: string,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<EditorLaunch, ExternalLauncherError, FileSystem.FileSystem | Path.Path> {
    const program = [...choice.argv, folder];
    if (!choice.terminal) {
      return {
        editor: "file-manager",
        target: folder,
        command: program[0]!,
        args: program.slice(1),
      };
    }
    const terminal = yield* resolveUserTerminal(
      env,
      env.HOME ?? (yield* HostProcess.HomeDirectory),
      platform,
    );
    if (terminal === undefined) {
      return yield* new ExternalLauncherCommandNotFoundError({
        editor: "file-manager",
        command: "$TERMINAL",
      });
    }
    const [command, ...args] = terminalLaunchArgv(terminal, program);
    return { editor: "file-manager", target: folder, command: command!, args };
  },
);

function windowsFolderClass(parent: string): "Directory" | "Drive" {
  return /^[a-z]:\\$/i.test(parent) ? "Drive" : "Directory";
}

// Replacement managers can register under Directory, Drive, or Folder. Explorer
// needs its /select argument passed verbatim through PowerShell because Node's
// argument quoting changes how Explorer parses it.
function buildFileManagerRevealPowerShellSource(target: string, parent: string): string {
  const literal = escapePowerShellStringLiteral(target);
  const folderClass = windowsFolderClass(parent);
  // Explorer's ordinary open/explore handlers may also be explicit defaults.
  return String.raw`$ProgressPreference = 'SilentlyContinue'; $folderVerb = '${folderClass}', 'Folder' | ForEach-Object { $key = "Registry::HKEY_CLASSES_ROOT\$_\shell"; $verb = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).'(default)'; if ($verb -and $verb -ne 'none') { $handler = Get-ItemProperty -LiteralPath "$key\$verb\command" -ErrorAction SilentlyContinue; if ($handler.DelegateExecute -ne '{11dbb47c-a525-400b-9e80-a54615a090c0}' -and $handler.'(default)' -notmatch '^\s*"?(?:[^"]*[\\/])?explorer\.exe(?:["\s]|$)') { $verb } } }; if ($folderVerb) { Invoke-Item -LiteralPath ${escapePowerShellStringLiteral(parent)} } else { Start-Process 'explorer.exe' -ArgumentList ('/select,"' + ${literal} + '"') }`;
}

function powerShellFileManagerLaunch(
  target: string,
  source: string,
  powershellCommand: string,
): EditorLaunch {
  return {
    editor: "file-manager",
    target,
    command: powershellCommand,
    args: [...POWERSHELL_ARGUMENTS_PREFIX, encodeUtf16LeBase64(source)],
  };
}

function normalizeWindowsFileManagerPath(target: string): string {
  return target.replaceAll("/", "\\");
}

const resolveFileManagerRevealLaunch = Effect.fn("resolveFileManagerRevealLaunch")(function* (
  target: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  command: string,
): Effect.fn.Return<
  EditorLaunch,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  if (platform === "darwin") {
    // `open -R` reports targets Finder cannot reveal only through its exit status.
    return {
      editor: "file-manager",
      target,
      command: "open",
      args: ["-R", target],
      waitForExit: true,
    };
  }

  if (platform === "win32") {
    const path = yield* Path.Path.pipe(Effect.provide(NodePath.layerWin32));
    const windowsTarget = normalizeWindowsFileManagerPath(target);
    return {
      ...powerShellFileManagerLaunch(
        target,
        buildFileManagerRevealPowerShellSource(windowsTarget, path.dirname(windowsTarget)),
        resolvePowerShellPath(env),
      ),
      detached: WINDOWS_POWERSHELL_DETACHED,
    };
  }

  if (
    command === "explorer.exe" &&
    shouldUseWindowsHostFromWsl(platform, env) &&
    env.WSL_DISTRO_NAME !== undefined
  ) {
    if (yield* isCommandAvailable(WSL_POWERSHELL_COMMAND, { env })) {
      // WSL names may contain quotes that Explorer's /select cannot encode.
      // Open the parent through the shell so replacement managers still apply.
      const path = yield* Path.Path;
      // .NET path parsing rejects characters that are legal in WSL filenames.
      const [explorerTarget, parent] = yield* Effect.all(
        [
          resolveWslFileManagerPath(target, env.WSL_DISTRO_NAME),
          resolveWslFileManagerPath(path.dirname(target), env.WSL_DISTRO_NAME),
        ],
        { concurrency: "unbounded" },
      );
      const source = explorerTarget.includes('"')
        ? `Invoke-Item -LiteralPath ${escapePowerShellStringLiteral(parent)}`
        : buildFileManagerRevealPowerShellSource(explorerTarget, parent);
      return powerShellFileManagerLaunch(target, source, WSL_POWERSHELL_COMMAND);
    }
    if (hasGraphicalLinuxSession(env) && (yield* isUsableFileManagerCommand("xdg-open", env))) {
      const path = yield* Path.Path;
      return { editor: "file-manager", target, command: "xdg-open", args: [path.dirname(target)] };
    }
    const path = yield* Path.Path;
    return {
      editor: "file-manager",
      target,
      command: "explorer.exe",
      args: [yield* resolveWslFileManagerPath(path.dirname(target), env.WSL_DISTRO_NAME)],
    };
  }

  const path = yield* Path.Path;
  return { editor: "file-manager", target, command, args: [path.dirname(target)] };
});

const tryRevealLinuxItem = Effect.fn("externalLauncher.tryRevealLinuxItem")(
  function* (target: string) {
    const env = yield* readCommandLookupEnv;
    if (!(yield* isCommandAvailable("gdbus", { env }))) return false;

    const path = yield* Path.Path;
    const uri = yield* path.toFileUrl(target);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(
        "gdbus",
        [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.FileManager1",
          "--object-path",
          "/org/freedesktop/FileManager1",
          "--method",
          "org.freedesktop.FileManager1.ShowItems",
          // File URLs percent-encode the double quotes and backslashes GVariant would interpret.
          `["${uri.href}"]`,
          "",
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          // Timeout waits for scoped cleanup, even if the helper ignores SIGTERM.
          forceKillAfter: "1 second",
        },
      ),
    );
    return exitCode === 0;
  },
  Effect.timeout("2 seconds"),
  Effect.catchTags({
    BadArgument: () => Effect.succeed(false),
    PlatformError: () => Effect.succeed(false),
    TimeoutError: () => Effect.succeed(false),
  }),
);

const hasStockWindowsShellVerb = Effect.fn("externalLauncher.hasStockWindowsShellVerb")(function* (
  systemRoot: string,
  folderClass: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      `${systemRoot}\\System32\\reg.exe`,
      ["query", `HKCR\\${folderClass}\\shell`, "/ve"],
      { stdin: "ignore", stderr: "ignore" },
    ),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
    { concurrency: "unbounded" },
  );
  // Folder\shell has no default on stock Windows, which reg.exe prints as a localized
  // "(value not set)"; the PowerShell reveal treats that and an empty verb as stock too.
  return exitCode === 0 && /REG_SZ[ \t]*(?:none|\(.*\))?[ \t]*$/im.test(stdout);
}, Effect.scoped);

// Stock Windows answers "none"; any other verb may be a replacement file manager, which only
// the PowerShell reveal honors. Reading stdout is about 600 ms faster than spawner.string here.
const stockWindowsFolderClasses = Effect.fn("externalLauncher.stockWindowsFolderClasses")(
  function* () {
    const systemRoot = resolveWindowsRoot(yield* readBrowserLaunchEnv);
    const classes = ["Directory", "Drive", "Folder"];
    const stock = yield* Effect.forEach(
      classes,
      (folderClass) => hasStockWindowsShellVerb(systemRoot, folderClass),
      { concurrency: "unbounded" },
    );
    return new Set(classes.filter((_, index) => stock[index]));
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
);

// Explorer parses /select itself, so it needs the argument verbatim rather than Node's quoting.
const revealWindowsItem = Effect.fn("externalLauncher.revealWindowsItem")(function* (
  target: string,
) {
  const command = `${resolveWindowsRoot(yield* readBrowserLaunchEnv)}\\explorer.exe`;
  const args = [`/select,"${normalizeWindowsFileManagerPath(target)}"`];
  yield* (yield* WindowsVerbatimSpawn)(command, args).pipe(
    Effect.mapError(
      (cause) =>
        new ExternalLauncherEditorSpawnError({
          editor: "file-manager",
          target,
          command,
          args,
          cause,
        }),
    ),
  );
});

const launchEditor = Effect.fn("externalLauncher.launchEditor")(function* (
  input: LaunchEditorInput,
  stockFolderClasses: Effect.Effect<ReadonlySet<string>>,
  fileManagerSetting: FileManagerSetting | undefined,
) {
  // Clients send `~/` host paths as written, and launches run without a shell to expand them.
  const home = yield* HostProcess.HomeDirectory;
  const cwd = expandHomePath(input.cwd, home);
  const projectRoot =
    input.projectRoot === undefined ? undefined : expandHomePath(input.projectRoot, home);
  const launch = yield* resolveEditorLaunch({ ...input, cwd, projectRoot }, fileManagerSetting);
  if (input.editor === "file-manager" && input.reveal === true) {
    const platform = yield* HostProcess.Platform;
    if (
      platform === "linux" &&
      // FileManager1 may belong to any installed app, so only the xdg default defers to it.
      launch.command === "xdg-open" &&
      (yield* tryRevealLinuxItem(launch.target))
    ) {
      return;
    }
    // A chosen file manager opens the parent itself, so Explorer's /select never runs for it.
    if (platform === "win32" && fileManagerSetting === undefined) {
      // Mirror the PowerShell reveal: Folder plus the class of the folder being opened.
      const stock = yield* stockFolderClasses;
      const path = yield* Path.Path.pipe(Effect.provide(NodePath.layerWin32));
      const parent = path.dirname(normalizeWindowsFileManagerPath(launch.target));
      if (stock.has("Folder") && stock.has(windowsFolderClass(parent))) {
        return yield* revealWindowsItem(launch.target);
      }
    }
  }
  yield* launchEditorProcess(launch);
});

const GRAPHICAL_SESSION_ENV_KEYS: ReadonlySet<string> = new Set([
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
]);

// The user manager's environment over D-Bus. `systemctl show-environment` would
// shell-quote values with spaces as $'...', while this JSON carries them raw.
const decodeManagerEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.String) })),
);

// Boot services miss the desktop environment imported later into the systemd user manager.
const readGraphicalSessionEnv = Effect.fn("externalLauncher.readGraphicalSessionEnv")(
  function* () {
    const hostEnv = yield* HostProcess.Environment;
    if ((yield* HostProcess.Platform) !== "linux" || hasGraphicalLinuxSession(hostEnv)) {
      return {};
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(
      ChildProcess.make(
        "busctl",
        [
          "--user",
          "--json=short",
          "get-property",
          "org.freedesktop.systemd1",
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          "Environment",
        ],
        { stdin: "ignore", stderr: "ignore" },
      ),
    );
    const { data } = yield* decodeManagerEnvironment(output);
    return Object.fromEntries(
      data.flatMap((line) => {
        const separator = line.indexOf("=");
        const key = line.slice(0, separator);
        return separator > 0 && GRAPHICAL_SESSION_ENV_KEYS.has(key)
          ? [[key, line.slice(separator + 1)]]
          : [];
      }),
    );
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed((): NodeJS.ProcessEnv => ({})),
);

const launchProcess = Effect.fn("externalLauncher.launchProcess")(function* (
  launch: ProcessLaunch,
  onError: (cause: unknown) => ExternalLauncherError,
): Effect.fn.Return<void, ExternalLauncherError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Inherited ELECTRON_RUN_AS_NODE would make Electron apps opened by this launcher run as Node and exit.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = yield* HostProcess.Environment;
  const command = ChildProcess.make(launch.command, launch.args, {
    ...launch.options,
    env: { ...env, ...launch.options.env },
    extendEnv: false,
  });

  if (launch.waitForExit) {
    const exitCode = yield* spawner.exitCode(command).pipe(
      Effect.mapError(onError),
      Effect.catchDefect((cause) => Effect.fail(onError(cause))),
    );
    if (exitCode !== 0) {
      return yield* onError(new Error(`${launch.command} exited with status ${exitCode}`));
    }
    return;
  }

  yield* spawner.spawn(command).pipe(
    Effect.flatMap((handle) => handle.unref),
    Effect.asVoid,
    Effect.scoped,
    Effect.mapError(onError),
    // Node throws a missing command's ENOTDIR (PATH ending in a file) synchronously, as a defect.
    Effect.catchDefect((cause) => Effect.fail(onError(cause))),
  );
});

const isSpawnNotFound = (error: ExternalLauncherError) =>
  error._tag === "ExternalLauncherBrowserSpawnError" &&
  PlatformError.isPlatformError(error.cause) &&
  error.cause.reason._tag === "NotFound" &&
  error.cause.reason.method === "spawn";

const launchBrowser = Effect.fn("externalLauncher.launchBrowser")(function* (
  target: string,
): Effect.fn.Return<void, ExternalLauncherError, ChildProcessSpawner.ChildProcessSpawner> {
  const { launch, env } = yield* resolveBrowserLaunch(target);
  const spawnBrowser = (command: string) =>
    launchProcess(
      { ...launch, command },
      (cause) =>
        new ExternalLauncherBrowserSpawnError({ target, command, args: launch.args, cause }),
    );
  const wslDefault = launch.command === resolveWslPowerShellPath();
  const firstAttempt = yield* spawnBrowser(launch.command).pipe(Effect.result);
  if (firstAttempt._tag === "Success") return;
  if (!wslDefault || !isSpawnNotFound(firstAttempt.failure)) {
    return yield* firstAttempt.failure;
  }
  // Custom automount roots: only wslpath knows where the Windows root is; PATH interop is last.
  const mounted = yield* toHostDrivePath(resolvePowerShellPath(env));
  if (mounted.startsWith("/") && mounted !== launch.command) {
    const mountedAttempt = yield* spawnBrowser(mounted).pipe(Effect.result);
    if (mountedAttempt._tag === "Success") return;
    if (!isSpawnNotFound(mountedAttempt.failure)) return yield* mountedAttempt.failure;
  }
  return yield* spawnBrowser(WSL_POWERSHELL_COMMAND);
});

const launchEditorProcess = Effect.fn("externalLauncher.launchEditorProcess")(function* (
  launch: EditorLaunch,
): Effect.fn.Return<
  void,
  ExternalLauncherError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const env = yield* readCommandLookupEnv;
  if (!(yield* isCommandAvailable(launch.command, { env }))) {
    return yield* new ExternalLauncherCommandNotFoundError({
      editor: launch.editor,
      command: launch.command,
    });
  }

  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, { env });
  if (spawnCommand.shell && launch.args.some((arg) => WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(arg))) {
    return yield* new ExternalLauncherUnsupportedTargetError({ editor: launch.editor });
  }
  yield* launchProcess(
    {
      command: spawnCommand.command,
      args: spawnCommand.args,
      waitForExit: launch.waitForExit ?? false,
      options: {
        detached: launch.detached ?? true,
        shell: spawnCommand.shell,
        env: yield* readGraphicalSessionEnv(),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    },
    (cause) =>
      new ExternalLauncherEditorSpawnError({
        editor: launch.editor,
        target: launch.target,
        command: spawnCommand.command,
        args: spawnCommand.args,
        cause,
      }),
  );
});

/** @public */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Optional so a launcher built without settings, as the CLI's is, still detects one.
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const readFileManagerSetting: Effect.Effect<FileManagerSetting | undefined> = Option.match(
    settings,
    {
      onNone: () => Effect.undefined,
      onSome: (service) =>
        service.getSettings.pipe(
          Effect.map((current) =>
            current.fileManagerCommand.length > 0
              ? {
                  command: current.fileManagerCommand,
                  runsInTerminal: current.fileManagerRunsInTerminal,
                }
              : undefined,
          ),
          Effect.orElseSucceed(() => undefined),
        ),
    },
  );

  const provideCommandResolutionServices = <A, E, R>(
    effect: Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const cachedEditorDiscovery = yield* makeStaleWhileRevalidate(
    provideCommandResolutionServices(resolveEditorDiscovery()).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );
  const cachedFileManagerRevealKind = yield* makeStaleWhileRevalidate(
    provideCommandResolutionServices(resolveFileManagerRevealKind()).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );
  const { read: cachedStockWindowsFolderClasses } = yield* makeStaleWhileRevalidate(
    stockWindowsFolderClasses().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );

  // Forwarders retain the underlying launcher and discovery spans.
  // A setting the launcher would reject, such as a bare terminal, leaves detection in charge.
  const readChosenFileManager = Effect.gen(function* () {
    const setting = yield* readFileManagerSetting;
    return setting === undefined
      ? undefined
      : fileManagerFromSetting(setting, yield* HostProcess.Platform);
  });

  // Discovery is cached; the setting is read on every call so a change applies at once.
  const withChosenEditors = Effect.fnUntraced(function* (
    discovery: Effect.Effect<EditorDiscovery>,
  ) {
    const { editors } = yield* discovery;
    if (editors.includes("file-manager") || (yield* readChosenFileManager) === undefined) {
      return editors;
    }
    return EDITORS.flatMap((editor) =>
      editor.id === "file-manager" || editors.includes(editor.id) ? [editor.id] : [],
    );
  });
  const withChosenRevealKind = Effect.fnUntraced(function* (
    revealKind: Effect.Effect<FileManagerRevealKind | undefined>,
  ) {
    const kind = yield* revealKind;
    if (kind !== undefined || (yield* readChosenFileManager) === undefined) return kind;
    const platform = yield* HostProcess.Platform;
    return platform === "darwin" ? "finder" : platform === "win32" ? "file-explorer" : "files";
  });

  return ExternalLauncher.of({
    resolveAvailableEditors: Effect.fnUntraced(function* () {
      return yield* withChosenEditors(cachedEditorDiscovery.read);
    }),
    resolveSettledAvailableEditors: Effect.fnUntraced(function* () {
      return yield* withChosenEditors(cachedEditorDiscovery.settled);
    }),
    resolveFileManagerRevealKind: Effect.fnUntraced(function* () {
      return yield* withChosenRevealKind(cachedFileManagerRevealKind.read);
    }),
    resolveSettledFileManagerRevealKind: Effect.fnUntraced(function* () {
      return yield* withChosenRevealKind(cachedFileManagerRevealKind.settled);
    }),
    resolveFileManager: Effect.fnUntraced(function* () {
      const chosen = yield* readChosenFileManager;
      if (chosen !== undefined) return { name: chosen.name, source: chosen.source };
      return (yield* cachedEditorDiscovery.read).fileManager;
    }),
    launchBrowser: Effect.fnUntraced(
      function* (target) {
        return yield* launchBrowser(target);
      },
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    launchEditor: Effect.fnUntraced(
      function* (input) {
        return yield* provideCommandResolutionServices(
          launchEditor(input, cachedStockWindowsFolderClasses, yield* readFileManagerSetting),
        );
      },
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  });
});

export const layer = Layer.effect(ExternalLauncher, make);
