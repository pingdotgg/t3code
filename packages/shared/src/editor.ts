import type { EDITORS } from "@t3tools/contracts/editor";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import {
  isCommandAvailable,
  resolveCommandPath,
  resolveCommandPaths,
  resolveSpawnCommand,
} from "./shell.ts";

type Editor = (typeof EDITORS)[number];

// One editor entry per Zed channel, named after upstream's `ReleaseChannel` display names.
// The nearest Zed folder identifies the channel, even below a user named zedpreview.
type ZedChannel = "zed" | "zed-preview" | "zed-nightly" | "zed-dev";
const zedChannelOfPath = (filePath: string): ZedChannel | undefined => {
  const parts = filePath.split(/[\\/]/);
  // Drop the executable name, but keep a trailing `.app` bundle: in a macOS `--version`
  // line the bundle folder is the only component that carries the channel.
  const folders = parts.filter(
    (folder, index) => index < parts.length - 1 || folder.endsWith(".app"),
  );
  const install = folders.findLast((folder) => folder.toLowerCase().includes("zed"))?.toLowerCase();
  if (install === undefined) return undefined;
  if (install.includes("nightly")) return "zed-nightly";
  if (install.includes("preview")) return "zed-preview";
  if (install.includes("dev")) return "zed-dev";
  return "zed";
};

// `cli --version` prints "Zed preview <version> – <path>" on Linux/Windows and
// "Zed <version> – <bundle path>" on macOS; stable carries no channel marker.
const zedChannelOfVersion = (line: string): ZedChannel | undefined => {
  if (!line.startsWith("Zed")) return undefined;
  const word = line.trim().split(/\s+/)[1]?.toLowerCase();
  if (word === "preview") return "zed-preview";
  if (word === "nightly") return "zed-nightly";
  if (word === "dev") return "zed-dev";
  const path = line.split("–").at(-1);
  return (path !== undefined && path !== line ? zedChannelOfPath(path.trim()) : undefined) ?? "zed";
};

const isZedEditor = (id: Editor["id"]) =>
  id === "zed" || id === "zed-preview" || id === "zed-nightly" || id === "zed-dev";

const installNames: Partial<Record<Editor["id"], ReadonlyArray<string>>> = {
  vscode: ["Visual Studio Code"],
  "vscode-insiders": ["Visual Studio Code - Insiders"],
  // `Antigravity.app` is the separate Hub, not the IDE.
  antigravity: ["Antigravity IDE"],
  idea: ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate"],
  pycharm: ["PyCharm", "PyCharm CE"],
  rider: ["Rider", "JetBrains Rider"],
  zed: ["Zed"],
  "zed-preview": ["Zed Preview"],
  "zed-nightly": ["Zed Nightly"],
  "zed-dev": ["Zed Dev"],
};

// Prefix-only matches could select Insiders when resolving stable VS Code.
const isVersionedBundle = (entry: string, name: string) => {
  if (!entry.startsWith(`${name} `) || !entry.endsWith(".app")) return false;
  return /^\d[\d.]*$/.test(entry.slice(name.length + 1, -".app".length));
};

// OpenZFS's event daemon is also named zed, and the Cursor Agent CLI installs a cursor script
// that fails without an IDE behind it; both reject `--version` instead of starting. The caller
// reads Zed's channel out of the version line, so keep enough of it to hold the trailing path.
const probeEditorCommand = Effect.fn("editor.probeEditorCommand")(
  function* (command: string, isZed: boolean, env: NodeJS.ProcessEnv) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Spawn through the same dispatch launch uses: Windows rejects direct .cmd/.bat spawns.
    const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], { env });
    const handle = yield* spawner.spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        stdin: "ignore",
        stderr: "ignore",
        shell: spawnCommand.shell,
        forceKillAfter: "1 second",
      }),
    );
    // Drain stdout so the probe sees text split across writes, but keep only that prefix.
    const [line, exitCode] = yield* Effect.all(
      [
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (head, text) => (head + text).slice(0, 512),
          ),
        ),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { ok: exitCode === 0 && (!isZed || line.startsWith("Zed")), line };
  },
  Effect.scoped,
  // A slow first start after an update must not hide a working Cursor.
  (probe, _command, isZed) =>
    Effect.timeoutOrElse(probe, {
      duration: "2 seconds",
      orElse: () => Effect.succeed({ ok: !isZed, line: "" }),
    }),
  Effect.catchCause(() => Effect.succeed({ ok: false, line: "" })),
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

export const resolveEditorCommand = Effect.fn("editor.resolveEditorCommand")(function* (
  editor: Editor,
  env: NodeJS.ProcessEnv,
) {
  if (editor.commands === null) return Option.none();
  const baseArgs = "baseArgs" in editor ? editor.baseArgs : [];
  const platform = yield* HostProcess.Platform;
  const zedEditor = isZedEditor(editor.id);
  // Prefer Zed's macOS bundle because OpenZFS also installs a zed executable.
  const preferBundle = platform === "darwin" && zedEditor;
  const preferZeditor = platform === "linux" && zedEditor;
  const probeCursor = editor.id === "cursor" && platform !== "win32";
  // Under WSL the Windows launcher downloads Cursor Server before it answers `--version`, and a
  // killed probe leaves the archive behind. A launcher in the IDE's install layout is not run.
  const isWsl =
    platform === "linux" && (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined);
  if (platform === "win32" && zedEditor) {
    // Every channel installs the same `zed`/`zeditor` names; only this channel's PATH hit
    // counts, and a hit behind another channel's install launches by absolute path.
    for (const command of editor.commands) {
      const matches = yield* resolveCommandPaths(command, { env, until: () => false });
      for (const resolved of matches) {
        // A PATH hit outside any recognizable install folder is classified by its
        // `--version` line instead of being assumed stable.
        let channel = zedChannelOfPath(resolved);
        if (channel === undefined) {
          const probe = yield* probeEditorCommand(resolved, true, env);
          channel = probe.ok ? zedChannelOfVersion(probe.line) : undefined;
        }
        if (channel === editor.id) {
          return Option.some({ command: resolved === matches[0] ? command : resolved, baseArgs });
        }
      }
    }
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
          ...(jetbrains || zedEditor
            ? [path.join(contents, "MacOS", zedEditor ? "cli" : command)]
            : [
                path.join(contents, "Resources/app/bin", command),
                path.join(contents, "Resources/app/bin/code"),
              ]),
        );
      }
    }
    if (zedEditor) {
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
    if (jetbrains) {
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
    } else if (zedEditor) {
      // Scoped to this channel's install name by `installNames` above.
      for (const name of names) {
        for (const root of roots) {
          const install = path.join(root, name);
          // Each candidate costs several stats, so skip channels that are not installed.
          if (!(yield* fs.exists(install).pipe(Effect.orElseSucceed(() => false)))) continue;
          candidates.push(path.join(install, "bin", "zed.exe"), path.join(install, "zed.exe"));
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
      // The official installer keeps each channel in its own `~/.local/zed[-channel].app`;
      // the shared `~/.local/bin` symlink belongs to whichever channel installed last.
      if (home) {
        const suffix = editor.id === "zed" ? "" : editor.id.slice("zed".length);
        candidates.push(path.join(home, `.local/zed${suffix}.app/bin/zed`));
      }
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
  const probeZed = zedEditor && platform !== "win32";
  const rejected = new Set<string>();
  for (const candidate of candidates) {
    // An earlier PATH entry can hold OpenZFS zed or the Cursor Agent CLI's cursor script.
    // Bare zed/zeditor names resolve to every PATH match so each can be channel-classified.
    const matches =
      (probeZed || probeCursor) && (candidate === command || candidate === "zeditor")
        ? yield* resolveCommandPaths(candidate, { env, until: () => false })
        : [yield* resolveCommandPath(candidate, { env })];
    for (const resolved of matches) {
      if (resolved === null || rejected.has(resolved)) continue;
      const binary = path.basename(candidate);
      const probed = probeCursor || (probeZed && (binary === "zed" || binary === "zeditor"));
      let accepted = !probed;
      if (!accepted && probeCursor && isWsl) accepted = yield* isIdeLauncher(resolved);
      if (!accepted && probed) {
        const probe = yield* probeEditorCommand(resolved, probeZed, env);
        // A shared PATH binary belongs to exactly one channel; claim it only for that entry.
        accepted = probe.ok && (!probeZed || zedChannelOfVersion(probe.line) === editor.id);
      }
      if (!accepted) {
        rejected.add(resolved);
        continue;
      }
      return Option.some({
        command: resolved === matches[0] ? candidate : resolved,
        baseArgs:
          editor.id === "kiro" && (platform !== "linux" || (yield* isIdeLauncher(resolved)))
            ? []
            : baseArgs,
      });
    }
  }
  return Option.none();
});
