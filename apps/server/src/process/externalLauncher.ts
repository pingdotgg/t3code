import * as NodeModule from "node:module";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  EDITORS,
  ExternalLauncherError,
  ExternalLauncherBrowserSpawnError,
  ExternalLauncherCommandNotFoundError,
  ExternalLauncherEditorSpawnError,
  ExternalLauncherNoDesktopSessionError,
  ExternalLauncherRevealTargetMissingError,
  ExternalLauncherUnknownEditorError,
  ExternalLauncherUnsupportedEditorError,
  ExternalLauncherUnsupportedTargetError,
  type EditorId,
  type FileManagerRevealKind,
  type LaunchEditorInput,
} from "@t3tools/contracts/editor";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { resolveEditorCommand } from "@t3tools/shared/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "@t3tools/shared/path";
import { isCommandAvailable, resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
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

import { SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";
import { makeStaleWhileRevalidate } from "../environment/staleWhileRevalidate.ts";
import * as WindowsShellOpen from "./windowsShellOpen.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { WindowsVerbatimSpawn } from "./windowsVerbatimSpawn.ts";
export {
  ExternalLauncherError,
  ExternalLauncherBrowserSpawnError,
  ExternalLauncherCommandNotFoundError,
  ExternalLauncherEditorSpawnError,
  ExternalLauncherNoDesktopSessionError,
  ExternalLauncherRevealTargetMissingError,
  ExternalLauncherUnknownEditorError,
  ExternalLauncherUnsupportedEditorError,
  ExternalLauncherUnsupportedTargetError,
} from "@t3tools/contracts/editor";
export type { LaunchEditorInput };
interface EditorLaunch {
  readonly editor: EditorId;
  readonly target: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly detached?: boolean;
  readonly waitForExit?: boolean;
}

interface ProcessLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: ChildProcess.CommandOptions & { readonly env?: NodeJS.ProcessEnv };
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

// Windows applies a hidden launch's SW_HIDE to the first window the process shows, which would be
// the Explorer window already open on the folder. A throwaway form takes it instead.
const ABSORB_HIDDEN_LAUNCH_SOURCE =
  "$ProgressPreference = 'SilentlyContinue'; Add-Type -AssemblyName System.Windows.Forms; $form = New-Object System.Windows.Forms.Form; $form.Show(); $form.Dispose(); ";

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

const readBrowserLaunchEnv = BrowserLaunchEnvConfig.pipe(Effect.orElseSucceed(() => ({})));
const readCommandLookupEnv = CommandLookupEnvConfig.pipe(Effect.orElseSucceed(() => ({})));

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

const hasUsableLinuxDirectoryHandler = Effect.fn("externalLauncher.hasUsableLinuxDirectoryHandler")(
  function* (
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<
    boolean,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    if (!(yield* isCommandAvailable("xdg-mime", { env }))) {
      return false;
    }

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // On desktops xdg-utils does not recognize, xdg-mime runs `xprop -root`, and a compositor
    // with on-demand Xwayland then starts an X server. The query only reads mimeapps.list.
    const { DISPLAY: _display, ...hostEnv } = yield* HostProcess.Environment;
    return yield* spawner
      .spawn(
        ChildProcess.make("xdg-mime", ["query", "default", "inode/directory"], {
          env: hostEnv,
          extendEnv: false,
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
        Effect.map(([stdout, exitCode]) => exitCode === 0 && stdout.trim().length > 0),
        Effect.scoped,
        Effect.timeout(LINUX_DIRECTORY_HANDLER_PROBE_TIMEOUT),
        Effect.orElseSucceed(() => false),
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
    return command !== "xdg-open" || (yield* hasUsableLinuxDirectoryHandler(env));
  },
);

// WSL may lack Explorer on PATH or a distro name while WSLg still offers a Linux file manager.
const resolveUsableFileManagerCommand = Effect.fn(
  "externalLauncher.resolveUsableFileManagerCommand",
)(function* (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<
  string | undefined,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const command = fileManagerCommandForPlatform(platform, env);
  if (command !== undefined && (yield* isUsableFileManagerCommand(command, env))) {
    return command;
  }
  if (
    shouldUseWindowsHostFromWsl(platform, env) &&
    hasGraphicalLinuxSession(env) &&
    (yield* isUsableFileManagerCommand("xdg-open", env))
  ) {
    return "xdg-open";
  }
  return undefined;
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
  ReadonlyArray<EditorId>,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const available: EditorId[] = [];

  for (const editor of EDITORS) {
    if (editor.commands === null) {
      if ((yield* resolveUsableFileManagerCommand(platform, env)) !== undefined) {
        available.push(editor.id);
      }
      continue;
    }

    const command = yield* resolveEditorCommand(editor, env);
    if (Option.isSome(command)) {
      available.push(editor.id);
    }
  }

  return available;
});

const resolveBrowserLaunch = Effect.fn("externalLauncher.resolveBrowserLaunch")(function* (
  target: string,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* readBrowserLaunchEnv;
  return { launch: buildBrowserLaunch(target, platform, env), env };
});

/** What a WSL service lacks from a WSL shell; undefined everywhere else. */
interface WslServiceSession {
  readonly distro: string;
  readonly systemDrive: string;
  readonly windowsPath: ReadonlyArray<string>;
}

const withWslSession = (
  env: NodeJS.ProcessEnv,
  wsl: WslServiceSession | undefined,
): NodeJS.ProcessEnv =>
  wsl === undefined
    ? env
    : {
        ...env,
        WSL_DISTRO_NAME: wsl.distro,
        PATH: [...(env.PATH ? [env.PATH] : []), ...wsl.windowsPath].join(":"),
      };

// Editors and the file manager open on the desktop session, so a boot-started
// server discovers and launches them with that session's display.
const readEditorEnv = Effect.fn("externalLauncher.readEditorEnv")(function* (
  wsl: WslServiceSession | undefined,
) {
  const env = withWslSession(
    { ...(yield* readBrowserLaunchEnv), ...(yield* readCommandLookupEnv) },
    wsl,
  );
  return hasGraphicalLinuxSession(env) ? env : { ...env, ...(yield* readGraphicalSessionEnv()) };
});

const resolveAvailableEditors = Effect.fn("externalLauncher.resolveAvailableEditors")(function* (
  wslSession: Effect.Effect<WslServiceSession | undefined>,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* readEditorEnv(yield* wslSession);
  return yield* buildAvailableEditors(platform, env);
});

const resolveFileManagerRevealKind = Effect.fn("externalLauncher.resolveFileManagerRevealKind")(
  function* (wslSession: Effect.Effect<WslServiceSession | undefined>) {
    const platform = yield* HostProcess.Platform;
    const env = yield* readEditorEnv(yield* wslSession);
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
  wsl: WslServiceSession | undefined,
): Effect.fn.Return<
  EditorLaunch,
  ExternalLauncherError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const platform = yield* HostProcess.Platform;
  const env = yield* readEditorEnv(wsl);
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

  const command = yield* resolveUsableFileManagerCommand(platform, env);
  if (command === undefined) {
    return yield* new ExternalLauncherUnsupportedEditorError({ editor: input.editor });
  }
  const hostTarget = yield* toHostDrivePath(target);
  const parsedTarget =
    position === undefined ? parseTargetPathAndPosition(hostTarget) : Option.none();
  // Without a position, `a.js:12` is a diagnostic suffix unless that literal name exists.
  const fileManagerTarget =
    Option.isSome(parsedTarget) &&
    !(yield* (yield* FileSystem.FileSystem)
      .exists(hostTarget)
      .pipe(Effect.orElseSucceed(() => true)))
      ? parsedTarget.value.path
      : hostTarget;

  if (input.reveal === true) {
    // Explorer answers /select of a missing path by opening its default folder, not the parent.
    const exists = yield* (yield* FileSystem.FileSystem)
      .exists(fileManagerTarget)
      .pipe(Effect.orElseSucceed(() => true));
    if (!exists) {
      return yield* new ExternalLauncherRevealTargetMissingError({ editor: editorDef.id, target });
    }
    return yield* resolveFileManagerRevealLaunch(fileManagerTarget, platform, env, command);
  }

  if (platform === "win32") {
    // ShellExecute honours replacement folder handlers that explorer.exe bypasses.
    return {
      ...powerShellFileManagerLaunch(
        fileManagerTarget,
        `${ABSORB_HIDDEN_LAUNCH_SOURCE}Invoke-Item -LiteralPath ${escapePowerShellStringLiteral(normalizeWindowsFileManagerPath(fileManagerTarget))}`,
        resolvePowerShellPath(env),
      ),
      detached: WINDOWS_POWERSHELL_DETACHED,
    };
  }

  return {
    editor: editorDef.id,
    target: fileManagerTarget,
    command,
    args:
      command === "explorer.exe" && env.WSL_DISTRO_NAME !== undefined
        ? [yield* resolveWslFileManagerPath(fileManagerTarget, env.WSL_DISTRO_NAME)]
        : [fileManagerTarget],
  };
});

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

const HKEY_CLASSES_ROOT = -0x80000000;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_MORE_DATA = 234;
const ERROR_UNSUPPORTED_TYPE = 1630;
const RRF_NOEXPAND = 0x10000000;
const RRF_RT_STRING = 0x6; // RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ
const INITIAL_REG_VALUE_BYTES = 4096;
const MAX_REG_VALUE_BYTES = 64 * 1024;

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

type KoffiExternalLauncherModule = Pick<typeof import("koffi"), "load" | "out" | "pointer">;

export type WindowsRegistryStringResult =
  | { readonly _tag: "value"; readonly value: string }
  | { readonly _tag: "not-found" }
  | { readonly _tag: "error" };

export interface WindowsNativeProbesService {
  readonly queryProcessSessionId: (pid: number) => number | null;
  readonly readClassesRootString: (
    subKey: string,
    valueName: string | null,
  ) => Promise<WindowsRegistryStringResult>;
}

const decodeUtf16LeRegistryString = (buffer: Buffer, byteLength: number): string => {
  const clamped = Math.min(byteLength, buffer.length);
  const raw = buffer.subarray(0, clamped).toString("utf16le");
  const nulIndex = raw.indexOf("\0");
  return (nulIndex >= 0 ? raw.slice(0, nulIndex) : raw).trim();
};

export function makeWindowsNativeProbes(
  loadKoffi: () => KoffiExternalLauncherModule,
): WindowsNativeProbesService {
  let kernel32SessionFn: ((pid: number, sessionOut: [number]) => number) | undefined;
  let advapi32GetValueFn:
    | {
        readonly async: (
          root: number,
          subKey: string,
          valueName: string | null,
          flags: number,
          typeOut: null,
          data: Buffer,
          bytes: Buffer,
          callback: (error: Error | null, status: number) => void,
        ) => void;
      }
    | undefined;

  const getSessionFn = () => {
    if (kernel32SessionFn !== undefined) return kernel32SessionFn;
    const koffi = loadKoffi();
    const fn = koffi
      .load("kernel32.dll")
      .func("__stdcall", "ProcessIdToSessionId", "int", [
        "uint32",
        koffi.out(koffi.pointer("uint32")),
      ]);
    kernel32SessionFn = (pid, sessionOut) => fn(pid, sessionOut) as number;
    return kernel32SessionFn;
  };

  const getRegValueFn = () => {
    if (advapi32GetValueFn !== undefined) return advapi32GetValueFn;
    const koffi = loadKoffi();
    advapi32GetValueFn = koffi
      .load("advapi32.dll")
      .func("__stdcall", "RegGetValueW", "int32", [
        "intptr_t",
        "str16",
        "str16",
        "uint32",
        "void *",
        "void *",
        "void *",
      ]) as unknown as NonNullable<typeof advapi32GetValueFn>;
    return advapi32GetValueFn;
  };

  const readValue = (
    regGetValueW: NonNullable<typeof advapi32GetValueFn>,
    subKey: string,
    valueName: string | null,
    bufferSize: number,
  ) =>
    new Promise<{ readonly status: number; readonly data: Buffer; readonly bytes: number }>(
      (resolve, reject) => {
        const data = Buffer.alloc(bufferSize);
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32LE(data.length, 0);
        regGetValueW.async(
          HKEY_CLASSES_ROOT,
          subKey,
          valueName,
          RRF_NOEXPAND | RRF_RT_STRING,
          null,
          data,
          bytes,
          (error, status) =>
            error ? reject(error) : resolve({ status, data, bytes: bytes.readUInt32LE(0) }),
        );
      },
    );

  return {
    queryProcessSessionId: (pid) => {
      const sessionId: [number] = [0];
      const ok = getSessionFn()(pid, sessionId);
      return ok === 0 ? null : sessionId[0];
    },
    readClassesRootString: async (subKey, valueName) => {
      const regGetValueW = getRegValueFn();
      let response = await readValue(regGetValueW, subKey, valueName, INITIAL_REG_VALUE_BYTES);
      if (response.status === ERROR_MORE_DATA) {
        if (response.bytes <= 0 || response.bytes > MAX_REG_VALUE_BYTES) {
          return { _tag: "error" };
        }
        response = await readValue(regGetValueW, subKey, valueName, response.bytes);
      }
      if (response.status === ERROR_FILE_NOT_FOUND || response.status === ERROR_UNSUPPORTED_TYPE) {
        return { _tag: "not-found" };
      }
      if (response.status !== ERROR_SUCCESS) {
        return { _tag: "error" };
      }
      return {
        _tag: "value",
        value: decodeUtf16LeRegistryString(response.data, response.bytes),
      };
    },
  };
}

const defaultWindowsNativeProbes = makeWindowsNativeProbes(
  () => requireForKoffi("koffi") as KoffiExternalLauncherModule,
);

/** Native Win32 session and HKCR registry probes via `koffi`; `null` forces subprocess fallbacks. */
export const WindowsNativeProbes = Context.Reference<WindowsNativeProbesService | null>(
  "t3/process/externalLauncher/WindowsNativeProbes",
  {
    defaultValue: () => defaultWindowsNativeProbes,
  },
);

const queryWindowsRegistryValue = Effect.fn("externalLauncher.queryWindowsRegistryValue")(
  function* (systemRoot: string, key: string, value: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(`${systemRoot}\\System32\\reg.exe`, ["query", key, ...value], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return undefined;
    return /REG_(?:EXPAND_)?SZ[ \t]*(.*)$/m.exec(stdout)?.[1]?.trim();
  },
  Effect.scoped,
);

const EXPLORER_DELEGATE_EXECUTE = "{11dbb47c-a525-400b-9e80-a54615a090c0}";
const EXPLORER_COMMAND = /^\s*"?(?:[^"]*[\\/])?explorer\.exe(?:["\s]|$)/i;

type WindowsFolderHandlers = ReadonlyMap<string, "stock" | "replaced">;

const windowsFolderHandlerNative = Effect.fn("externalLauncher.windowsFolderHandlerNative")(
  function* (native: WindowsNativeProbesService, folderClass: string) {
    const subKey = `${folderClass}\\shell`;
    const verbResult = yield* Effect.tryPromise({
      try: () => native.readClassesRootString(subKey, null),
      catch: () => "RegistryReadFailed" as const,
    });
    if (verbResult._tag === "error") return undefined;
    if (verbResult._tag === "not-found") return "stock" as const;
    const verb = verbResult.value.trim();
    if (verb.length === 0 || verb.toLowerCase() === "none") return "stock" as const;

    const commandSubKey = `${subKey}\\${verb}\\command`;
    const [handlerResult, delegateResult] = yield* Effect.all(
      [
        Effect.tryPromise({
          try: () => native.readClassesRootString(commandSubKey, null),
          catch: () => "RegistryReadFailed" as const,
        }),
        Effect.tryPromise({
          try: () => native.readClassesRootString(commandSubKey, "DelegateExecute"),
          catch: () => "RegistryReadFailed" as const,
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (handlerResult._tag === "error" || delegateResult._tag === "error") return undefined;
    const handler = handlerResult._tag === "value" ? handlerResult.value.trim() : undefined;
    const delegate = delegateResult._tag === "value" ? delegateResult.value.trim() : undefined;
    return delegate?.toLowerCase() === EXPLORER_DELEGATE_EXECUTE ||
      EXPLORER_COMMAND.test(handler ?? "")
      ? ("stock" as const)
      : ("replaced" as const);
  },
);

// The same test the PowerShell reveal makes: a verb other than none whose handler is not Explorer.
const windowsFolderHandler = Effect.fn("externalLauncher.windowsFolderHandler")(function* (
  systemRoot: string,
  folderClass: string,
) {
  const key = `HKCR\\${folderClass}\\shell`;
  const verb = yield* queryWindowsRegistryValue(systemRoot, key, ["/ve"]);
  if (verb === undefined) return undefined;
  // Folder\shell has no default on stock Windows, which reg.exe prints as a localized
  // "(value not set)"; the PowerShell reveal treats that and an empty verb as stock too.
  if (/^(?:none|\(.*\))?$/i.test(verb)) return "stock";
  const command = `${key}\\${verb}\\command`;
  const [handler, delegate] = yield* Effect.all(
    [
      queryWindowsRegistryValue(systemRoot, command, ["/ve"]),
      queryWindowsRegistryValue(systemRoot, command, ["/v", "DelegateExecute"]),
    ],
    { concurrency: "unbounded" },
  );
  return delegate?.toLowerCase() === EXPLORER_DELEGATE_EXECUTE ||
    EXPLORER_COMMAND.test(handler ?? "")
    ? "stock"
    : "replaced";
});

// Stock Windows answers "none"; any other verb may be a replacement file manager. A class whose
// lookup failed is left out. Reading stdout is about 600 ms faster than spawner.string here.
const windowsFolderHandlers = Effect.fn("externalLauncher.windowsFolderHandlers")(
  function* () {
    const classes = ["Directory", "Drive", "Folder"];
    const native = yield* WindowsNativeProbes;
    if (native !== null) {
      const nativeHandlers = yield* Effect.forEach(
        classes,
        (folderClass) => windowsFolderHandlerNative(native, folderClass),
        { concurrency: "unbounded" },
      ).pipe(Effect.option);
      if (Option.isSome(nativeHandlers)) {
        return new Map(
          classes.flatMap((folderClass, index) => {
            const handler = nativeHandlers.value[index];
            return handler === undefined ? [] : [[folderClass, handler] as const];
          }),
        );
      }
    }
    const systemRoot = resolveWindowsRoot(yield* readBrowserLaunchEnv);
    const handlers = yield* Effect.forEach(
      classes,
      (folderClass) => windowsFolderHandler(systemRoot, folderClass),
      { concurrency: "unbounded" },
    );
    return new Map(
      classes.flatMap((folderClass, index) => {
        const handler = handlers[index];
        return handler === undefined ? [] : [[folderClass, handler] as const];
      }),
    );
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed((): WindowsFolderHandlers => new Map()),
);

// Session 0 has no desktop: Explorer started there runs but never shows a window.
const isWindowsServiceSession = Effect.fn("externalLauncher.isWindowsServiceSession")(
  function* () {
    const native = yield* WindowsNativeProbes;
    if (native !== null) {
      const sessionId = yield* Effect.try({
        try: () => native.queryProcessSessionId(process.pid),
        catch: () => "ProcessSessionProbeFailed" as const,
      }).pipe(Effect.option);
      if (Option.isSome(sessionId) && sessionId.value !== null) {
        return sessionId.value === 0;
      }
    }
    const systemRoot = resolveWindowsRoot(yield* readBrowserLaunchEnv);
    const output = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).string(
      ChildProcess.make(
        `${systemRoot}\\System32\\tasklist.exe`,
        ["/fi", `PID eq ${process.pid}`, "/fo", "csv", "/nh"],
        { stdin: "ignore", stderr: "ignore" },
      ),
    );
    // Image name, PID, session name (localized), session number, memory.
    return /^"[^"]*","\d+","[^"]*","0"/m.test(output);
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => false),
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
  folderHandlers: Effect.Effect<WindowsFolderHandlers>,
  serviceSession: Effect.Effect<boolean>,
  revealInDesktopApp: (path: string) => Effect.Effect<boolean>,
  openFolder: WindowsShellOpen.WindowsFolderOpener,
  wslSession: Effect.Effect<WslServiceSession | undefined>,
) {
  // Clients send `~/` host paths as written, and launches run without a shell to expand them.
  const home = yield* HostProcess.HomeDirectory;
  const wsl = yield* wslSession;
  const { isAbsolute, resolve } = yield* Path.Path;
  // Windows launchers start in another folder, where a relative path would name something else.
  const toTarget = (raw: string) => {
    const target = expandHomePath(raw, home);
    return wsl === undefined || isAbsolute(target) || isWindowsAbsolutePath(target)
      ? target
      : resolve(target);
  };
  const launch = yield* resolveEditorLaunch(
    {
      ...input,
      cwd: toTarget(input.cwd),
      projectRoot: input.projectRoot === undefined ? undefined : toTarget(input.projectRoot),
    },
    wsl,
  );
  if (input.editor === "file-manager" && input.reveal === true) {
    const platform = yield* HostProcess.Platform;
    if (
      platform === "linux" &&
      launch.command === "xdg-open" &&
      (yield* tryRevealLinuxItem(launch.target))
    ) {
      return;
    }
    if (platform === "win32") {
      if (yield* serviceSession) {
        return yield* new ExternalLauncherNoDesktopSessionError({
          editor: "file-manager",
          target: launch.target,
        });
      }
      // Mirror the PowerShell reveal: Folder plus the class of the folder being opened.
      const handlers = yield* folderHandlers;
      const path = yield* Path.Path.pipe(Effect.provide(NodePath.layerWin32));
      const parent = path.dirname(normalizeWindowsFileManagerPath(launch.target));
      const folder = handlers.get("Folder");
      const ownClass = handlers.get(windowsFolderClass(parent));
      if (folder === "stock" && ownClass === "stock") {
        // Each explorer.exe /select leaves an Explorer process running after its window closes;
        // the desktop app selects the file in the running Explorer instead.
        if (yield* revealInDesktopApp(normalizeWindowsFileManagerPath(launch.target))) return;
        return yield* revealWindowsItem(launch.target);
      }
      // A replacement manager opens the parent like the PowerShell reveal's Invoke-Item, without
      // paying PowerShell's startup on every reveal.
      if (folder === "replaced" || ownClass === "replaced") {
        const opened = yield* Effect.promise(() => openFolder(parent));
        if (opened === "opened") return;
        // A late open may still finish; the PowerShell reveal too could open the folder twice.
        if (opened === "timed-out") {
          return yield* Effect.logWarning("Opening the folder in the file manager timed out", {
            path: parent,
          });
        }
      }
    }
  }
  yield* launchEditorProcess(launch, wsl);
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

// Services started by systemd in WSL lack the distro name and Windows PATH that a WSL shell gets.
const readWslServiceSession = Effect.fn("externalLauncher.readWslServiceSession")(
  function* (): Effect.fn.Return<
    WslServiceSession | undefined,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner | Path.Path
  > {
    const env = yield* HostProcess.Environment;
    if (
      (yield* HostProcess.Platform) !== "linux" ||
      !env[SERVICE_UNIT_ENV]?.trim() ||
      env.WSL_DISTRO_NAME !== undefined ||
      !(yield* HostProcess.KernelRelease).toLowerCase().includes("microsoft")
    ) {
      return undefined;
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const [root, systemDrive] = yield* Effect.all(
      [
        spawner.string(
          ChildProcess.make("wslpath", ["-w", "/"], { stdin: "ignore", stderr: "ignore" }),
        ),
        toHostDrivePath("C:\\"),
      ],
      { concurrency: "unbounded" },
    );
    // `\\wsl.localhost\Ubuntu\`, or `\\wsl$\Ubuntu\` on older builds.
    const distro = root.trim().split("\\")[3];
    if (!distro || !systemDrive.startsWith("/")) return undefined;
    // `set` prints values without expanding them, and /u keeps non-ASCII user folders intact.
    const output = yield* spawner
      .spawn(
        ChildProcess.make(
          path.join(systemDrive, "Windows/System32/cmd.exe"),
          ["/u", "/d", "/c", "set PATH"],
          { cwd: systemDrive, stdin: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(
        Effect.flatMap((handle) =>
          handle.stdout.pipe(Stream.decodeText({ encoding: "utf-16le" }), Stream.mkString),
        ),
        Effect.scoped,
      );
    const pathLine = output.split("\r\n").find((line) => /^path=/i.test(line)) ?? "";
    const mounts = path.dirname(systemDrive);
    const windowsPath = pathLine
      .slice("path=".length)
      .split(";")
      .filter(isWindowsDrivePath)
      .map((entry) =>
        path.resolve(
          mounts,
          entry.charAt(0).toLowerCase(),
          `.${entry.slice(2).replaceAll("\\", "/")}`,
        ),
      );
    return { distro, systemDrive, windowsPath };
  },
  // Usually well under a second, but slow while WSL and the server are both still starting.
  Effect.timeout("10 seconds"),
);

// Stopping the systemd service SIGKILLs its whole cgroup, detached apps included; a scope leaves it.
const resolveServiceScopeLaunch = Effect.fn("externalLauncher.resolveServiceScopeLaunch")(
  function* (
    launch: ProcessLaunch,
  ): Effect.fn.Return<ProcessLaunch, never, FileSystem.FileSystem | Path.Path> {
    const env = { ...(yield* HostProcess.Environment), ...launch.options.env };
    if (
      (yield* HostProcess.Platform) !== "linux" ||
      !env[SERVICE_UNIT_ENV]?.trim() ||
      !env.XDG_RUNTIME_DIR ||
      // systemd-run would hide a missing command's spawn error, which callers report or fall back on.
      !(yield* isCommandAvailable(launch.command, { env })) ||
      !(yield* isCommandAvailable("systemd-run", { env }))
    ) {
      return launch;
    }
    return {
      ...launch,
      command: "systemd-run",
      args: ["--user", "--scope", "--quiet", "--collect", "--", launch.command, ...launch.args],
    };
  },
);

const launchProcess = Effect.fn("externalLauncher.launchProcess")(function* (
  requestedLaunch: ProcessLaunch,
  onError: (cause: unknown) => ExternalLauncherError,
): Effect.fn.Return<
  void,
  ExternalLauncherError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const launch = yield* resolveServiceScopeLaunch(requestedLaunch);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Inherited ELECTRON_RUN_AS_NODE would make Electron apps opened by this launcher run as Node and exit.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = yield* HostProcess.Environment;
  const command = ChildProcess.make(launch.command, launch.args, {
    ...launch.options,
    env: { ...stripAppImageRuntimeEnv(env), ...launch.options.env },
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
): Effect.fn.Return<
  void,
  ExternalLauncherError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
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
  wsl: WslServiceSession | undefined,
): Effect.fn.Return<
  void,
  ExternalLauncherError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const env = withWslSession(yield* readCommandLookupEnv, wsl);
  const resolved = yield* resolveCommandPath(launch.command, { env });
  if (resolved === null) {
    return yield* new ExternalLauncherCommandNotFoundError({
      editor: launch.editor,
      command: launch.command,
    });
  }

  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, { env });
  if (spawnCommand.shell && launch.args.some((arg) => WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(arg))) {
    return yield* new ExternalLauncherUnsupportedTargetError({ editor: launch.editor });
  }
  // A Linux editor starts exactly as it would without the Windows host.
  const path = yield* Path.Path;
  const windowsHost = wsl?.windowsPath.includes(path.dirname(resolved)) ? wsl : undefined;
  yield* launchProcess(
    {
      command: spawnCommand.command,
      args: spawnCommand.args,
      waitForExit: launch.waitForExit ?? false,
      options: {
        detached: launch.detached ?? true,
        shell: spawnCommand.shell,
        // Outside a WSL session, Windows programs fail to start from a folder on the Linux disk.
        ...(windowsHost && { cwd: windowsHost.systemDrive }),
        env: {
          ...(yield* readGraphicalSessionEnv()),
          ...(windowsHost && { WSL_DISTRO_NAME: windowsHost.distro, PATH: env.PATH }),
        },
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

  const provideCommandResolutionServices = <A, E, R>(
    effect: Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  // Shared by both scans and every launch, so opening an editor does not wait for Windows.
  const cachedWslSession = yield* makeStaleWhileRevalidate(
    provideCommandResolutionServices(readWslServiceSession()).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      // The cache keeps only successes, so a defect makes the next caller try again.
      Effect.orDie,
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );
  const wslServiceSession = {
    read: cachedWslSession.read.pipe(Effect.catchDefect(() => Effect.undefined)),
    settled: cachedWslSession.settled.pipe(Effect.catchDefect(() => Effect.undefined)),
  };
  const cachedAvailableEditors = yield* makeStaleWhileRevalidate(
    provideCommandResolutionServices(resolveAvailableEditors(wslServiceSession.settled)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );
  const cachedFileManagerRevealKind = yield* makeStaleWhileRevalidate(
    provideCommandResolutionServices(resolveFileManagerRevealKind(wslServiceSession.settled)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );
  const nativeProbes = yield* WindowsNativeProbes;
  const { read: cachedWindowsFolderHandlers } = yield* makeStaleWhileRevalidate(
    windowsFolderHandlers().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(WindowsNativeProbes, nativeProbes),
    ),
    EDITOR_DISCOVERY_CACHE_TTL,
  );

  const cachedWindowsServiceSession = yield* Effect.cached(
    isWindowsServiceSession().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(WindowsNativeProbes, nativeProbes),
    ),
  );

  // Optional: only a server hosted by the desktop app has one, and the CLI builds this layer too.
  const desktop = yield* Effect.serviceOption(DesktopTelemetryReceiver.DesktopTelemetryReceiver);
  const revealInDesktopApp = (target: string) =>
    Option.match(desktop, {
      onNone: () => Effect.succeed(false),
      onSome: (receiver) =>
        receiver.revealItemInFolder(target).pipe(Effect.orElseSucceed(() => false)),
    });
  const openFolder =
    (yield* WindowsShellOpen.Opener) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
      }).pipe(Effect.map(WindowsShellOpen.makeWorkerOpener)),
      (opener) => Effect.sync(opener.close),
    )).open;

  // Forwarders retain the underlying launcher and discovery spans.
  return ExternalLauncher.of({
    resolveAvailableEditors: Effect.fnUntraced(function* () {
      return yield* cachedAvailableEditors.read;
    }),
    resolveSettledAvailableEditors: Effect.fnUntraced(function* () {
      return yield* cachedAvailableEditors.settled;
    }),
    resolveFileManagerRevealKind: Effect.fnUntraced(function* () {
      return yield* cachedFileManagerRevealKind.read;
    }),
    resolveSettledFileManagerRevealKind: Effect.fnUntraced(function* () {
      return yield* cachedFileManagerRevealKind.settled;
    }),
    launchBrowser: Effect.fnUntraced(
      function* (target) {
        return yield* provideCommandResolutionServices(launchBrowser(target));
      },
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    launchEditor: Effect.fnUntraced(
      function* (input) {
        return yield* provideCommandResolutionServices(
          launchEditor(
            input,
            cachedWindowsFolderHandlers,
            cachedWindowsServiceSession,
            revealInDesktopApp,
            openFolder,
            wslServiceSession.read,
          ),
        );
      },
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  });
});

export const layer = Layer.effect(ExternalLauncher, make);
