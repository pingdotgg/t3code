import type { FileManagerSource } from "@t3tools/contracts";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export interface FileManagerChoice {
  readonly name: string;
  readonly source: FileManagerSource;
  /** The command and its own arguments; the folder is appended as one more element. */
  readonly argv: ReadonlyArray<string>;
  /** A terminal file manager, which runs inside the user's terminal. */
  readonly terminal: boolean;
}

// Opening a folder with any of these starts a shell, never a file manager.
const TERMINAL_EMULATORS: ReadonlyArray<string> = [
  "xdg-terminal-exec",
  "ghostty",
  "alacritty",
  "kitty",
  "foot",
  "footclient",
  "wezterm",
  "wezterm-gui",
  "konsole",
  "gnome-terminal",
  "gnome-terminal-server",
  "kgx",
  "ptyxis",
  "xfce4-terminal",
  "tilix",
  "terminator",
  "lxterminal",
  "mate-terminal",
  "qterminal",
  "terminology",
  "sakura",
  "tilda",
  "guake",
  "yakuake",
  "rio",
  "contour",
  "cool-retro-term",
  "deepin-terminal",
  "warp-terminal",
  "blackbox",
  "st",
  "urxvt",
  "rxvt",
  "uxterm",
  "xterm",
];
const TERMINAL_EMULATOR_SET: ReadonlySet<string> = new Set(TERMINAL_EMULATORS);

const TERMINAL_FILE_MANAGERS: ReadonlySet<string> = new Set([
  "yazi",
  "ranger",
  "lf",
  "nnn",
  "vifm",
  "mc",
  "broot",
  "joshuto",
  "xplr",
  "superfile",
  "spf",
  "felix",
  "clifm",
]);

// Tried in order when nothing else names a file manager.
const KNOWN_FILE_MANAGERS: ReadonlyArray<string> = [
  "nautilus",
  "dolphin",
  "thunar",
  "nemo",
  "caja",
  "pcmanfm-qt",
  "pcmanfm",
  "spacefm",
  "yazi",
  "ranger",
  "lf",
  "nnn",
];

const commandName = (command: string) =>
  (command.split(/[\\/]/).at(-1) ?? command).replace(/\.exe$/i, "");

const isTerminalEmulator = (command: string) =>
  TERMINAL_EMULATOR_SET.has(commandName(command).toLowerCase());

const isTerminalFileManager = (command: string) =>
  TERMINAL_FILE_MANAGERS.has(commandName(command).toLowerCase());

/**
 * Splits a command line into argv the way a POSIX shell would for plain words and quotes.
 * Returns undefined for anything that needs a real shell (substitution, pipes, redirects).
 */
export function splitCommandLine(
  input: string,
  options: { readonly backslashEscapes: boolean } = { backslashEscapes: true },
): ReadonlyArray<string> | undefined {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    // Inside double quotes a backslash escapes only $, `, ", \ and newline, as in POSIX sh.
    const escapable = quote === '"' ? '$`"\\\n' : undefined;
    const next = input[index + 1];
    if (
      options.backslashEscapes &&
      char === "\\" &&
      next !== undefined &&
      (escapable === undefined || escapable.includes(next))
    ) {
      current += next;
      index += 1;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "$" || char === "`") return undefined;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else if ("$`|;&<>()".includes(char)) {
      return undefined;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote !== null) return undefined;
  if (started) args.push(current);
  return args.length > 0 ? args : undefined;
}

/**
 * Drops session launchers (`uwsm app --`, `uwsm-app --`, `app2unit --`, `setsid`) and unwraps
 * `terminal -e program`. A bare terminal is not a file manager, so it yields undefined.
 */
export function unwrapLaunchCommand(
  argv: ReadonlyArray<string>,
): { readonly argv: ReadonlyArray<string>; readonly terminal: boolean } | undefined {
  let rest = [...argv];
  for (;;) {
    const head = rest[0] === undefined ? undefined : commandName(rest[0]);
    if (head === "uwsm" && rest[1] === "app") {
      rest = dropLauncherOptions(rest.slice(2));
    } else if (head === "uwsm-app" || head === "app2unit") {
      rest = dropLauncherOptions(rest.slice(1));
    } else if (head === "setsid" || head === "exec") {
      rest = rest.slice(1);
    } else {
      break;
    }
  }
  const head = rest[0];
  if (head === undefined) return undefined;
  if (!isTerminalEmulator(head)) {
    return { argv: rest, terminal: isTerminalFileManager(head) };
  }
  const execFlag = rest.findIndex(isExecFlag);
  const inner =
    execFlag >= 0
      ? rest.slice(execFlag + 1)
      : DIRECT_PROGRAM_TERMINALS.has(commandName(head)) && !rest[1]?.startsWith("-")
        ? rest.slice(1)
        : [];
  if (inner[0] === undefined || isTerminalEmulator(inner[0])) return undefined;
  return { argv: inner, terminal: true };
}

const isExecFlag = (arg: string) => arg === "-e" || arg === "--" || arg === "--command";

function dropLauncherOptions(argv: ReadonlyArray<string>): string[] {
  let index = 0;
  while (argv[index]?.startsWith("-")) {
    if (argv[index] === "--") return argv.slice(index + 1);
    index += 1;
  }
  return argv.slice(index);
}

// These run a program given straight after their name, without `-e`.
const DIRECT_PROGRAM_TERMINALS: ReadonlySet<string> = new Set([
  "xdg-terminal-exec",
  "foot",
  "footclient",
  "kitty",
]);

/** The argv that runs `program` in `terminal`; each emulator spells "run this" differently. */
export function terminalLaunchArgv(
  terminal: ReadonlyArray<string>,
  program: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const last = terminal.at(-1);
  if (last !== undefined && terminal.length > 1 && isExecFlag(last)) {
    return [...terminal, ...program];
  }
  const name = commandName(terminal[0] ?? "");
  if (DIRECT_PROGRAM_TERMINALS.has(name)) return [...terminal, ...program];
  switch (name) {
    case "gnome-terminal":
    case "kgx":
    case "ptyxis":
      return [...terminal, "--", ...program];
    case "wezterm":
      return [...terminal, "start", "--", ...program];
    default:
      return [...terminal, "-e", ...program];
  }
}

interface HyprlandBind {
  readonly keys: string;
  readonly description: string | undefined;
  readonly command: string;
  readonly rawCommand: string;
}

export interface HyprlandConfig {
  readonly binds: ReadonlyArray<HyprlandBind>;
  readonly variables: ReadonlyMap<string, string>;
}

const normalizeVariableName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

const normalizeKeys = (keys: string) =>
  keys
    .toUpperCase()
    .split(/[\s,+_]+/)
    .filter((part) => part.length > 0)
    .toSorted()
    .join("+");

function substituteVariables(value: string, variables: ReadonlyMap<string, string>): string {
  return value.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name: string) => {
    // Hyprland matches the longest defined name, so `$terminalFlags` is not `$terminal` + text.
    for (let end = name.length; end > 0; end -= 1) {
      const resolved = variables.get(name.slice(0, end));
      if (resolved !== undefined) return resolved + name.slice(end);
    }
    return match;
  });
}

type ConfigReader = (path: string) => Effect.Effect<string | undefined>;
type DirectoryLister = (path: string) => Effect.Effect<ReadonlyArray<string>>;

const MAX_SOURCE_DEPTH = 8;

/** Reads `hyprland.conf` and the files it sources, plus Lua binds under the same folder. */
export const readHyprlandConfig = Effect.fn("fileManagerDetection.readHyprlandConfig")(function* (
  configDir: string,
  home: string,
): Effect.fn.Return<HyprlandConfig | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read: ConfigReader = (file) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
  const list: DirectoryLister = (directory) =>
    fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));

  const variables = new Map<string, string>();
  const binds: HyprlandBind[] = [];
  const visited = new Set<string>();
  let found = false;

  // `$mainMod, E` and `SUPER, E` name the same keys once variables resolve.
  const addBind = (keys: string, description: string | undefined, rawCommand: string) => {
    binds.push({
      keys: normalizeKeys(substituteVariables(keys, variables)),
      description,
      rawCommand,
      command: substituteVariables(rawCommand, variables),
    });
  };
  const unbind = (keys: string) => {
    const normalized = normalizeKeys(substituteVariables(keys, variables));
    for (let index = binds.length - 1; index >= 0; index -= 1) {
      if (binds[index]!.keys === normalized) binds.splice(index, 1);
    }
  };

  const expandPath = (value: string, baseDir: string) => {
    const expanded = value.replace(/^~(?=\/|$)/, home);
    return path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);
  };

  // Hyprland globs sourced files, which Omarchy's `source = …/*.conf` relies on.
  const sourcedFiles = (pattern: string): Effect.Effect<ReadonlyArray<string>> => {
    const base = path.basename(pattern);
    if (!base.includes("*")) return Effect.succeed([pattern]);
    const directory = path.dirname(pattern);
    const matcher = new RegExp(
      `^${base.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
    );
    return list(directory).pipe(
      Effect.map((entries) =>
        entries
          .filter((entry) => matcher.test(entry))
          .toSorted()
          .map((entry) => path.join(directory, entry)),
      ),
    );
  };

  const parseConf: (file: string, depth: number) => Effect.Effect<void> = Effect.fn(
    "fileManagerDetection.parseHyprlandConf",
  )(function* (file, depth) {
    if (depth > MAX_SOURCE_DEPTH || visited.has(file)) return;
    visited.add(file);
    const content = yield* read(file);
    if (content === undefined) return;
    found = true;
    for (const rawLine of content.split(/\r?\n/)) {
      // `##` is Hyprland's escaped literal `#`.
      const line = rawLine
        .replace(/(?<!#)#(?!#).*$/, "")
        .replaceAll("##", "#")
        .trim();
      const separator = line.indexOf("=");
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      if (key.startsWith("$")) {
        variables.set(key.slice(1), substituteVariables(value, variables));
      } else if (key === "source") {
        const target = expandPath(substituteVariables(value, variables), path.dirname(file));
        for (const sourced of yield* sourcedFiles(target)) {
          yield* parseConf(sourced, depth + 1);
        }
      } else if (key === "unbind") {
        unbind(value);
      } else if (/^bind[a-z]*$/.test(key)) {
        const hasDescription = key.slice(4).includes("d");
        const parts = value.split(",");
        const fields = hasDescription ? 4 : 3;
        if (parts.length <= fields) continue;
        const [mods, keyName, ...rest] = parts;
        const description = hasDescription ? rest.shift()?.trim() : undefined;
        const dispatcher = rest.shift()?.trim();
        if (dispatcher !== "exec" && dispatcher !== "execr") continue;
        addBind(`${mods},${keyName}`, description, rest.join(",").trim());
      }
    }
  });

  yield* parseConf(path.join(configDir, "hyprland.conf"), 0);

  // Omarchy's Lua config binds with `bind("SUPER + SHIFT + F", "File manager", { launch = "…" })`.
  const luaCall =
    /\b(unbind|bind)\(\s*(["'])(.*?)\2\s*(?:,\s*(["'])(.*?)\4\s*,\s*\{[^}]*?\b(?:launch|exec)\s*=\s*(["'])(.*?)\6)?/g;
  for (const entry of (yield* list(configDir)).filter((name) => name.endsWith(".lua")).toSorted()) {
    const content = yield* read(path.join(configDir, entry));
    if (content === undefined) continue;
    found = true;
    for (const match of stripLuaComments(content).matchAll(luaCall)) {
      const [, call, , keys = "", , description, , command] = match;
      if (call === "unbind") unbind(keys);
      else if (command !== undefined) addBind(keys, description, command);
    }
  }

  return found ? { binds, variables } : undefined;
});

/** Drops `--` and `--[[ ]]` comments, leaving quoted strings such as `"uwsm-app -- x"` intact. */
function stripLuaComments(source: string): string {
  let output = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote !== null) {
      output += char;
      if (char === "\\") output += source[(index += 1)] ?? "";
      else if (char === quote || char === "\n") quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += char;
    } else if (source.startsWith("--", index)) {
      const block = /^--\[(=*)\[/.exec(source.slice(index, index + 64));
      const end = block ? source.indexOf(`]${block[1]}]`, index) : source.indexOf("\n", index);
      if (end < 0) break;
      index = block ? end + block[1]!.length + 1 : end - 1;
    } else {
      output += char;
    }
  }
  return output;
}

const FILE_MANAGER_DESCRIPTION = /\bfile\s*manager\b/i;

const isFileManagerVariable = (name: string) => normalizeVariableName(name) === "filemanager";

/** The file manager the user's Hyprland binds launch, with launchers stripped. */
export function hyprlandFileManager(config: HyprlandConfig): FileManagerChoice | undefined {
  const referencesFileManager = (command: string) =>
    [...command.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)].some(([, name]) =>
      isFileManagerVariable(name ?? ""),
    );
  const candidates = [
    ...config.binds
      .filter(
        (bind) =>
          (bind.description !== undefined && FILE_MANAGER_DESCRIPTION.test(bind.description)) ||
          referencesFileManager(bind.rawCommand),
      )
      // A variable defined after its bind still resolves once the whole config is read.
      .map((bind) => substituteVariables(bind.command, config.variables)),
    ...[...config.variables]
      .filter(([name]) => isFileManagerVariable(name))
      .map(([, value]) => value),
  ];
  for (const command of candidates) {
    const argv = splitCommandLine(command);
    const unwrapped = argv === undefined ? undefined : unwrapLaunchCommand(argv);
    if (unwrapped === undefined) continue;
    return {
      name: commandName(unwrapped.argv[0]!),
      source: "compositor",
      argv: unwrapped.argv,
      terminal: unwrapped.terminal,
    };
  }
  return undefined;
}

/** The terminal the user's Hyprland config names in `$terminal`, launchers stripped. */
export function hyprlandTerminal(config: HyprlandConfig): ReadonlyArray<string> | undefined {
  const value = [...config.variables].find(([name]) => normalizeVariableName(name) === "terminal");
  const argv = value === undefined ? undefined : splitCommandLine(value[1]);
  if (argv === undefined) return undefined;
  let rest = [...argv];
  while (rest[0] !== undefined && ["uwsm", "uwsm-app", "app2unit"].includes(commandName(rest[0]))) {
    rest = dropLauncherOptions(rest.slice(commandName(rest[0]) === "uwsm" ? 2 : 1));
  }
  return rest.length > 0 ? rest : undefined;
}

interface DesktopEntry {
  readonly name: string | undefined;
  readonly exec: ReadonlyArray<string> | undefined;
  readonly terminal: boolean;
  readonly categories: ReadonlyArray<string>;
}

function parseDesktopEntry(content: string): DesktopEntry {
  const fields = new Map<string, string>();
  let inEntry = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inEntry = line === "[Desktop Entry]";
      continue;
    }
    const separator = line.indexOf("=");
    if (!inEntry || separator <= 0 || line.startsWith("#")) continue;
    const key = line.slice(0, separator).trim();
    if (!fields.has(key)) fields.set(key, line.slice(separator + 1).trim());
  }
  const exec = fields.get("Exec");
  return {
    name: fields.get("Name") || undefined,
    // Field codes (%f, %U, …) mark where the folder goes; it is appended instead.
    exec:
      exec === undefined
        ? undefined
        : splitCommandLine(exec.replace(/%[fFuUdDnNickvm]/g, "").replaceAll("%%", "%")),
    terminal: fields.get("Terminal")?.toLowerCase() === "true",
    categories: (fields.get("Categories") ?? "").split(";").filter((part) => part.length > 0),
  };
}

const isTerminalEmulatorEntry = (id: string, entry: DesktopEntry) =>
  entry.categories.includes("TerminalEmulator") ||
  isTerminalEmulator(
    id
      .replace(/\.desktop$/, "")
      .split(".")
      .at(-1) ?? id,
  ) ||
  (entry.exec?.[0] !== undefined && isTerminalEmulator(entry.exec[0]));

export interface LinuxFileManagerEnv {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  /** `xdg-mime query default inode/directory`, or undefined when it names nothing. */
  readonly directoryHandler: string | undefined;
}

const readDesktopEntry = Effect.fn("fileManagerDetection.readDesktopEntry")(function* (
  id: string,
  env: NodeJS.ProcessEnv,
  home: string,
): Effect.fn.Return<DesktopEntry | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dataDirs = [
    env.XDG_DATA_HOME || path.join(home, ".local", "share"),
    ...(env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean),
  ];
  for (const dataDir of dataDirs) {
    const content = yield* fileSystem
      .readFileString(path.join(dataDir, "applications", id))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (content !== undefined) return parseDesktopEntry(content);
  }
  return undefined;
});

const hyprlandConfigDir = (env: NodeJS.ProcessEnv, home: string, path: Path.Path) =>
  path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "hypr");

// A desktop that says it is something else is not running the Hyprland config on disk.
const mayUseHyprland = (env: NodeJS.ProcessEnv) =>
  env.HYPRLAND_INSTANCE_SIGNATURE !== undefined ||
  env.XDG_CURRENT_DESKTOP === undefined ||
  /hyprland/i.test(env.XDG_CURRENT_DESKTOP);

const readSessionHyprlandConfig = Effect.fn("fileManagerDetection.readSessionHyprlandConfig")(
  function* (env: NodeJS.ProcessEnv, home: string) {
    if (!mayUseHyprland(env)) return undefined;
    const path = yield* Path.Path;
    return yield* readHyprlandConfig(hyprlandConfigDir(env, home, path), home);
  },
);

/**
 * Linux file manager by preference: compositor binds, the `inode/directory` default, then a
 * known file manager on PATH, then plain `xdg-open`. Terminal emulators are never chosen.
 */
export const detectLinuxFileManager = Effect.fn("fileManagerDetection.detectLinuxFileManager")(
  function* ({
    env,
    home,
    directoryHandler,
  }: LinuxFileManagerEnv): Effect.fn.Return<
    FileManagerChoice | undefined,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const hyprland = yield* readSessionHyprlandConfig(env, home);
    const compositor = hyprland === undefined ? undefined : hyprlandFileManager(hyprland);
    if (compositor !== undefined && (yield* isCommandAvailable(compositor.argv[0]!, { env }))) {
      return compositor;
    }

    const handler = directoryHandler?.trim();
    const entry =
      handler === undefined || handler.length === 0
        ? undefined
        : yield* readDesktopEntry(handler, env, home);
    if (handler && entry !== undefined && !isTerminalEmulatorEntry(handler, entry)) {
      const name = entry.name ?? handler.replace(/\.desktop$/, "");
      if (entry.terminal && entry.exec !== undefined) {
        return { name, source: "os-default", argv: entry.exec, terminal: true };
      }
      if (!entry.terminal && (yield* isCommandAvailable("xdg-open", { env }))) {
        return { name, source: "os-default", argv: ["xdg-open"], terminal: false };
      }
    }

    for (const candidate of KNOWN_FILE_MANAGERS) {
      if (yield* isCommandAvailable(candidate, { env })) {
        return {
          name: candidate,
          source: "fallback",
          argv: [candidate],
          terminal: isTerminalFileManager(candidate),
        };
      }
    }

    // A handler without a readable entry may still work through xdg-open; a terminal never does.
    if (
      handler &&
      entry === undefined &&
      !isTerminalEmulator(
        handler
          .replace(/\.desktop$/, "")
          .split(".")
          .at(-1) ?? handler,
      ) &&
      (yield* isCommandAvailable("xdg-open", { env }))
    ) {
      return {
        name: handler.replace(/\.desktop$/, ""),
        source: "fallback",
        argv: ["xdg-open"],
        terminal: false,
      };
    }
    return undefined;
  },
);

/** The user's terminal: `$TERMINAL`, `xdg-terminal-exec`, Hyprland's `$terminal`, then PATH. */
export const resolveUserTerminal = Effect.fn("fileManagerDetection.resolveUserTerminal")(function* (
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): Effect.fn.Return<ReadonlyArray<string> | undefined, never, FileSystem.FileSystem | Path.Path> {
  const candidates: Array<ReadonlyArray<string> | undefined> = [
    env.TERMINAL === undefined
      ? undefined
      : splitCommandLine(env.TERMINAL, { backslashEscapes: platform !== "win32" }),
  ];
  if (platform === "win32") {
    candidates.push(["wt.exe"]);
  } else if (platform !== "darwin") {
    candidates.push(["xdg-terminal-exec"]);
    const hyprland = yield* readSessionHyprlandConfig(env, home);
    candidates.push(hyprland === undefined ? undefined : hyprlandTerminal(hyprland));
    candidates.push(...TERMINAL_EMULATORS.slice(1).map((terminal) => [terminal]));
  }
  for (const candidate of candidates) {
    if (candidate?.[0] !== undefined && (yield* isCommandAvailable(candidate[0], { env }))) {
      return candidate;
    }
  }
  return undefined;
});

/** The explicit file manager setting, split into argv; undefined when unset. */
export function fileManagerFromSetting(
  setting: { readonly command: string; readonly runsInTerminal: boolean },
  platform: NodeJS.Platform,
): FileManagerChoice | undefined {
  const argv = splitCommandLine(setting.command, { backslashEscapes: platform !== "win32" });
  // A bare terminal emulator is never a file manager, even when chosen; detection takes over.
  const unwrapped = argv === undefined ? undefined : unwrapLaunchCommand(argv);
  const name = unwrapped?.argv[0] === undefined ? "" : commandName(unwrapped.argv[0]);
  if (unwrapped === undefined || name === "") return undefined;
  return {
    name,
    source: "setting",
    argv: unwrapped.argv,
    terminal: setting.runsInTerminal || unwrapped.terminal,
  };
}
