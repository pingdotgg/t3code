import type { EDITORS, RemoteEditorLaunchInput } from "@t3tools/contracts/editor";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import { isCommandAvailable, resolveCommandPath, resolveCommandPaths } from "./shell.ts";

type Editor = (typeof EDITORS)[number];

// The nearest Zed folder identifies the channel, even below a user named zedpreview.
const isPrereleaseZedPath = (filePath: string) => {
  const install = filePath
    .split(/[\\/]/)
    .slice(0, -1)
    .findLast((folder) => folder.toLowerCase().includes("zed"))
    ?.toLowerCase();
  return install !== undefined && (install.includes("nightly") || install.includes("preview"));
};

const installNames: Partial<Record<Editor["id"], ReadonlyArray<string>>> = {
  vscode: ["Visual Studio Code"],
  "vscode-insiders": ["Visual Studio Code - Insiders"],
  // `Antigravity.app` is the separate Hub, not the IDE.
  antigravity: ["Antigravity IDE"],
  idea: ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate"],
  pycharm: ["PyCharm", "PyCharm CE"],
  rider: ["Rider", "JetBrains Rider"],
  zed: ["Zed", "Zed Preview", "Zed Nightly", "Zed Dev"],
  winc: ["winc", "Winc"],
};

// Prefix-only matches could select Insiders when resolving stable VS Code.
const isVersionedBundle = (entry: string, name: string) => {
  if (!entry.startsWith(`${name} `) || !entry.endsWith(".app")) return false;
  return /^\d[\d.]*$/.test(entry.slice(name.length + 1, -".app".length));
};

// OpenZFS's event daemon is also named zed, and the Cursor Agent CLI installs a cursor script
// that fails without an IDE behind it; both reject `--version` instead of starting.
const isEditorCommand = Effect.fn("editor.isEditorCommand")(
  function* (command: string, isZed: boolean) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, ["--version"], {
        stdin: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    // Drain stdout so the probe sees a prefix split across writes, but keep only that prefix.
    const [prefix, exitCode] = yield* Effect.all(
      [
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (head, text) => (head + text).slice(0, "Zed".length),
          ),
        ),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return exitCode === 0 && (!isZed || prefix === "Zed");
  },
  Effect.scoped,
  // A slow first start after an update must not hide a working Cursor.
  (probe, _command, isZed) =>
    Effect.timeoutOrElse(probe, { duration: "2 seconds", orElse: () => Effect.succeed(!isZed) }),
  Effect.catchCause(() => Effect.succeed(false)),
);

// The IDE launcher's `bin` sits beside or in `resources/app`; only Kiro's router needs `ide`.
const isIdeLauncher = Effect.fn("editor.isIdeLauncher")(function* (command: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = yield* fs.realPath(command).pipe(Effect.orElseSucceed(() => command));
  const install = path.dirname(path.dirname(real));
  if (/[\\/]resources[\\/]app$/i.test(install)) return true;
  return yield* fs
    .exists(path.join(install, "resources", "app"))
    .pipe(Effect.orElseSucceed(() => false));
});

// IDE installers put bin (idea.bat beside idea64.exe) on PATH. Launched detached, each piped
// line of the .bat opens its own console window, so start the executable instead.
const resolveJetBrainsWindowsLauncher = Effect.fn("editor.resolveJetBrainsWindowsLauncher")(
  function* (command: string, env: NodeJS.ProcessEnv) {
    const resolved = yield* resolveCommandPath(command, { env });
    if (resolved === null) return null;
    if (!/\.(bat|cmd)$/i.test(resolved)) return command;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const name of [`${command}64.exe`, `${command}.exe`]) {
      const executable = path.join(path.dirname(resolved), name);
      if (yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false))) return executable;
    }
    return command;
  },
);

const WINC_MAX_AUTHORITY_BYTES = 200;
const WINC_SSH_NAME_PATTERN = /^[A-Za-z0-9._@-]+$/u;
const WINC_USERNAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const WINC_IPV6_ZONE_PATTERN = /^[A-Za-z0-9._-]+$/u;
const WINC_PORT_PATTERN = /^[1-9][0-9]{0,4}$/u;
const WINC_DRIVE_PATH_PATTERN = /^[A-Za-z]:(?:[\\/]|$)/u;
const WINC_UNC_PATH_PATTERN = /^(?:\\\\|\/\/)/u;
const WINC_WINDOWS_LAUNCHER_ARGS = ["--launcher"] as const;

const isWincSshName = (value: string): boolean =>
  value.length > 0 && !value.startsWith("-") && WINC_SSH_NAME_PATTERN.test(value);

const isWincIpv6 = (value: string): boolean => {
  const zoneSeparator = value.indexOf("%");
  const address = zoneSeparator === -1 ? value : value.slice(0, zoneSeparator);
  const zone = zoneSeparator === -1 ? undefined : value.slice(zoneSeparator + 1);
  if (!address.includes(":") || (zone !== undefined && !WINC_IPV6_ZONE_PATTERN.test(zone))) {
    return false;
  }
  try {
    return new URL(`http://[${address}]`).protocol === "http:";
  } catch {
    return false;
  }
};

// Matches Winc's Target::new split: only a colon after the last closing bracket can be a port.
const splitWincTarget = (value: string) => {
  const bracketEnd = value.lastIndexOf("]") + 1;
  const rest = value.slice(bracketEnd);
  const portSeparator = rest.indexOf(":");
  if (portSeparator === -1) return { host: value, port: undefined };
  return {
    host: value.slice(0, bracketEnd + portSeparator),
    port: rest.slice(portSeparator + 1),
  };
};

const isWincSshHost = (value: string): boolean => {
  const bracket = value.indexOf("[");
  if (bracket === -1) return isWincSshName(value);
  const user = value.slice(0, bracket);
  const address = value.slice(bracket + 1);
  return (
    (user === "" || (user.endsWith("@") && isWincSshName(user))) &&
    address.endsWith("]") &&
    isWincIpv6(address.slice(0, -1))
  );
};

const isWincSshTarget = (value: string): boolean => {
  const { host, port } = splitWincTarget(value);
  return (
    isWincSshHost(host) &&
    (port === undefined || (WINC_PORT_PATTERN.test(port) && Number(port) <= 65_535))
  );
};

const normalizeWincAuthority = (rawHost: string, rawUsername?: string): string | undefined => {
  const host = rawHost.trim();
  const username = rawUsername?.trim();
  if (
    host.length === 0 ||
    (username !== undefined &&
      (username.includes("@") ||
        !WINC_USERNAME_PATTERN.test(username) ||
        !isWincSshName(username) ||
        host.includes("@")))
  ) {
    return undefined;
  }
  // Winc's ssh URL parser decodes %25 before Target::new validates the authority.
  const decodedHost = host.replaceAll("%25", "%");
  const normalizedHost = isWincIpv6(decodedHost) ? `[${decodedHost}]` : decodedHost;
  const authority = username === undefined ? normalizedHost : `${username}@${normalizedHost}`;
  if (
    new TextEncoder().encode(authority).length > WINC_MAX_AUTHORITY_BYTES ||
    !isWincSshTarget(authority)
  ) {
    return undefined;
  }
  return authority.replaceAll("%", "%25");
};

const toWincRemotePath = (absolutePath: string): string | undefined => {
  if (WINC_DRIVE_PATH_PATTERN.test(absolutePath)) {
    return `/${absolutePath[0]!.toUpperCase()}:${absolutePath.slice(2).replaceAll("\\", "/")}`;
  }
  if (WINC_UNC_PATH_PATTERN.test(absolutePath)) {
    const [server = "", share = "", ...rest] = absolutePath
      .slice(2)
      .replaceAll("\\", "/")
      .split("/");
    if (
      server.length === 0 ||
      share.length === 0 ||
      server === "." ||
      server === ".." ||
      server === "?" ||
      share === "." ||
      share === ".."
    ) {
      return undefined;
    }
    return ["", "UNC", server, share, ...rest.filter((segment) => segment.length > 0)].join("/");
  }
  return absolutePath.startsWith("/") ? absolutePath : `/${absolutePath}`;
};

// Match Winc's own URL path encoder: only unreserved URL characters and `/` stay literal.
const encodeWincPath = (path: string): string => {
  let encoded = "";
  for (const byte of new TextEncoder().encode(path)) {
    const isUnreserved =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2f ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f ||
      byte === 0x7e;
    encoded += isUnreserved
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
};

export function buildWincSshTarget(
  input: Pick<RemoteEditorLaunchInput, "host" | "username" | "absolutePath" | "position">,
): string | undefined {
  if (input.absolutePath.length === 0 || input.absolutePath.includes("\0")) return undefined;
  const authority = normalizeWincAuthority(input.host, input.username);
  const remotePath = toWincRemotePath(input.absolutePath);
  if (authority === undefined || remotePath === undefined) return undefined;
  const line = input.position?.line;
  const column = input.position?.column;
  if (line !== undefined && (!Number.isInteger(line) || line < 1)) return undefined;
  if (column !== undefined && (!Number.isInteger(column) || column < 1)) return undefined;
  const suffix = line === undefined ? "" : column === undefined ? `:${line}` : `:${line}:${column}`;
  return `ssh://${authority}${encodeWincPath(remotePath)}${suffix}`;
}

const resolveWincWindowsLauncher = Effect.fn("editor.resolveWincWindowsLauncher")(function* (
  command: string,
  env: NodeJS.ProcessEnv,
) {
  const resolved = yield* resolveCommandPath(command, { env });
  if (resolved === null) return Option.none();
  if (!/\.(?:cmd|bat)$/iu.test(resolved)) {
    return Option.some({ command: resolved, baseArgs: WINC_WINDOWS_LAUNCHER_ARGS });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executable = path.resolve(path.dirname(resolved), "..", "winc.exe");
  const exists = yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false));
  return Option.some(
    exists
      ? { command: executable, baseArgs: WINC_WINDOWS_LAUNCHER_ARGS }
      : { command: resolved, baseArgs: [] },
  );
});

export const resolveEditorCommand = Effect.fn("editor.resolveEditorCommand")(function* (
  editor: Editor,
  env: NodeJS.ProcessEnv,
) {
  if (editor.commands === null) return Option.none();
  const baseArgs = "baseArgs" in editor ? editor.baseArgs : [];
  const platform = yield* HostProcess.Platform;
  // Prefer Zed's macOS bundle because OpenZFS also installs a zed executable.
  const preferBundle = platform === "darwin" && editor.id === "zed";
  const preferZeditor = platform === "linux" && editor.id === "zed";
  const probeCursor = editor.id === "cursor" && platform !== "win32";
  // Under WSL the Windows launcher downloads Cursor Server before it answers `--version`, and a
  // killed probe leaves the archive behind. A launcher in the IDE's install layout is not run.
  const isWsl =
    platform === "linux" && (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined);
  if (platform === "win32" && editor.id === "zed") {
    const isStable = (resolved: string) => !isPrereleaseZedPath(resolved);
    let firstCommand: string | undefined;
    for (const command of editor.commands) {
      const matches = yield* resolveCommandPaths(command, { env, until: isStable });
      const stable = matches.find(isStable);
      // Bypass PATH only when stable is behind a prerelease install.
      if (stable !== undefined) {
        const isFirst = firstCommand === undefined && stable === matches[0];
        return Option.some({ command: isFirst ? command : stable, baseArgs });
      }
      if (firstCommand === undefined && matches.length > 0) firstCommand = command;
    }
    if (firstCommand !== undefined) return Option.some({ command: firstCommand, baseArgs });
  } else if (!preferBundle && !preferZeditor && !probeCursor) {
    for (const command of editor.commands) {
      // Launch the uncached match that was classified, so a newer PATH entry cannot swap it.
      if (editor.id === "kiro") {
        const [match] = yield* resolveCommandPaths(command, { env, until: () => true });
        if (match === undefined) continue;
        const resolved = (yield* Path.Path).resolve(match);
        const ide = yield* isIdeLauncher(resolved);
        return Option.some({ command: resolved, baseArgs: ide ? [] : baseArgs });
      }
      if (platform === "win32" && editor.id === "winc") {
        const launcher = yield* resolveWincWindowsLauncher(command, env);
        if (Option.isSome(launcher)) return launcher;
        continue;
      }
      if (platform === "win32" && editor.launchStyle === "line-column") {
        const launcher = yield* resolveJetBrainsWindowsLauncher(command, env);
        if (launcher !== null) return Option.some({ command: launcher, baseArgs });
        continue;
      }
      if (yield* isCommandAvailable(command, { env })) return Option.some({ command, baseArgs });
    }
  }

  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const home = env.HOME;
  const names = installNames[editor.id] ?? [editor.label];
  const command = editor.commands[0];
  const jetbrains = editor.launchStyle === "line-column";
  const candidates: string[] = probeCursor ? [...editor.commands] : [];
  let toolbox: { dir: string; suffix: string } | undefined;

  if (platform === "darwin") {
    const roots = [...(home ? [path.join(home, "Applications")] : []), "/Applications"];
    for (const root of roots) {
      // JetBrains Toolbox appends versions to bundle names; accept exact and versioned names.
      const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      const bundles = new Set(names.map((name) => `${name}.app`));
      for (const entry of entries) {
        if (names.some((name) => entry === `${name}.app` || isVersionedBundle(entry, name))) {
          bundles.add(entry);
        }
      }
      for (const bundle of bundles) {
        const contents = path.join(root, bundle, "Contents");
        candidates.push(
          ...(jetbrains || editor.id === "zed" || editor.id === "winc"
            ? [
                path.join(
                  contents,
                  "MacOS",
                  editor.id === "winc" ? "winc" : editor.id === "zed" ? "cli" : command,
                ),
              ]
            : [
                path.join(contents, "Resources/app/bin", command),
                path.join(contents, "Resources/app/bin/code"),
              ]),
        );
      }
    }
    if (editor.id === "zed") {
      // Channel before folder: a user-folder Preview must not shadow a system-wide stable Zed.
      const channel = (cli: string) => {
        const bundle = path.basename(path.dirname(path.dirname(path.dirname(cli))));
        return names.findIndex(
          (name) => bundle === `${name}.app` || isVersionedBundle(bundle, name),
        );
      };
      candidates.sort((a, b) => channel(a) - channel(b));
    }
    if (home && jetbrains) {
      toolbox = {
        dir: path.join(home, "Library/Application Support/JetBrains/Toolbox/scripts"),
        suffix: "",
      };
      candidates.push(path.join(toolbox.dir, command));
    }
  } else if (platform === "win32") {
    const roots = [
      ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Programs")] : []),
      ...[env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432].filter(
        (root): root is string => !!root,
      ),
    ];
    if (editor.id === "winc") {
      for (const root of roots) {
        for (const name of names) {
          candidates.push(path.join(root, name, "winc.exe"));
          candidates.push(path.join(root, name, "bin", "winc.cmd"));
        }
      }
    } else if (jetbrains) {
      if (env.LOCALAPPDATA) {
        toolbox = { dir: path.join(env.LOCALAPPDATA, "JetBrains/Toolbox/scripts"), suffix: ".cmd" };
        candidates.push(path.join(toolbox.dir, `${command}.cmd`));
      }
      for (const directory of roots.flatMap((root) => [root, path.join(root, "JetBrains")])) {
        const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
        for (const entry of entries) {
          if (names.some((name) => entry === name || entry.startsWith(`${name} `))) {
            candidates.push(path.join(directory, entry, "bin", `${command}64.exe`));
            candidates.push(path.join(directory, entry, "bin", `${command}.exe`));
          }
        }
      }
    } else {
      const name =
        editor.id === "vscode"
          ? "Microsoft VS Code"
          : editor.id === "vscode-insiders"
            ? "Microsoft VS Code Insiders"
            : editor.label;
      for (const root of roots) {
        candidates.push(
          path.join(root, name, "resources/app/bin", `${command}.cmd`),
          path.join(root, name, "resources/app/bin/code.cmd"),
          path.join(root, name, "bin", `${command}.cmd`),
          path.join(root, name, "bin/code.cmd"),
        );
        if (editor.id === "zed") {
          candidates.push(
            path.join(root, name, "bin", "zed.exe"),
            path.join(root, name, "zed.exe"),
          );
        }
      }
    }
  } else if (platform === "linux") {
    const dirs = [
      ...(home ? [path.join(home, ".local/bin")] : []),
      "/usr/local/bin",
      "/usr/bin",
      "/snap/bin",
    ];
    const dataHome = env.XDG_DATA_HOME || (home ? path.join(home, ".local/share") : undefined);
    if (jetbrains && dataHome) {
      toolbox = { dir: path.join(dataHome, "JetBrains/Toolbox/scripts"), suffix: "" };
      dirs.push(toolbox.dir);
    }
    if (preferZeditor) {
      // Linux packages use zeditor because OpenZFS owns the zed command.
      for (const name of ["zeditor", "zed"]) {
        candidates.push(name, ...dirs.map((dir) => path.join(dir, name)));
      }
    } else {
      for (const dir of dirs) {
        for (const name of editor.commands) candidates.push(path.join(dir, name));
      }
    }
  }

  if (preferBundle) candidates.push(...editor.commands);
  if (toolbox) {
    // Toolbox names a launch script `idea1`, `idea2`, ... while `idea` is taken, and keeps that
    // name after the other install is removed. Try these only after every canonical candidate.
    const { dir, suffix } = toolbox;
    const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    candidates.push(
      ...entries
        .filter(
          (entry) =>
            entry.startsWith(command) &&
            entry.endsWith(suffix) &&
            /^\d+$/.test(entry.slice(command.length, entry.length - suffix.length)),
        )
        .sort((a, b) => a.length - b.length || a.localeCompare(b))
        .map((entry) => path.join(dir, entry)),
    );
  }
  // Older Linux distributions and some setups expose only the `bin/idea.sh`-style shell launcher.
  if (platform === "linux" && jetbrains) candidates.push(`${command}.sh`);
  const probeZed = editor.id === "zed" && platform !== "win32";
  const rejected = new Set<string>();
  for (const candidate of candidates) {
    // An earlier PATH entry can hold OpenZFS zed or the Cursor Agent CLI's cursor script.
    const matches =
      (probeZed || probeCursor) && candidate === command
        ? yield* resolveCommandPaths(candidate, { env, until: () => false })
        : [yield* resolveCommandPath(candidate, { env })];
    for (const resolved of matches) {
      if (resolved === null || rejected.has(resolved)) continue;
      const probed = probeCursor || (probeZed && path.basename(candidate) === "zed");
      const accepted =
        !probed ||
        (probeCursor && isWsl && (yield* isIdeLauncher(resolved))) ||
        (yield* isEditorCommand(resolved, probeZed));
      if (!accepted) {
        rejected.add(resolved);
        continue;
      }
      const resolvedCommand = resolved === matches[0] ? candidate : resolved;
      return Option.some({
        command: resolvedCommand,
        baseArgs:
          editor.id === "winc" && platform === "win32" && /\.exe$/iu.test(resolvedCommand)
            ? WINC_WINDOWS_LAUNCHER_ARGS
            : editor.id === "kiro" && (platform !== "linux" || (yield* isIdeLauncher(resolved)))
              ? []
              : baseArgs,
      });
    }
  }
  return Option.none();
});
