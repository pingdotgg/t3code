// @effect-diagnostics nodeBuiltinImport:off -- path containment needs explicit win32/posix semantics independent of host OS.
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

export const CODEX_DELETE_GUARD_SUBCOMMAND = "__codex-delete-guard";
export const CODEX_DELETE_GUARD_STATUS_MESSAGE = "VENATOR delete guard";
export const CODEX_DELETE_GUARD_TIMEOUT_SEC = 15;

export class CodexCliConfigError extends Schema.TaggedError<CodexCliConfigError>()(
  "CodexCliConfigError",
  {
    reason: Schema.Literals([
      "invalid_toml",
      "project_untrusted",
      "unwritable_setting",
      "unsafe_path",
    ]),
    setting: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "invalid_toml":
        return "Codex config.toml is not valid TOML. Fix it, then open the Codex CLI again.";
      case "project_untrusted":
        return "Codex config.toml marks this project as untrusted. Change its trust_level, then open the Codex CLI again.";
      case "unwritable_setting":
        return `Could not set "${this.setting}" in Codex config.toml. Set it by hand, then open the Codex CLI again.`;
      case "unsafe_path":
        return `Refusing to start Codex CLI because the workspace overlaps ${this.setting ?? "a protected Codex directory"}.`;
    }
  }
}

export interface CodexCliConfigInput {
  readonly hookCommand: string;
  /** Canonical absolute workspace root. Trust is never written for a wider folder. */
  readonly workspaceRoot: string;
  readonly platform: NodeJS.Platform;
}

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const tryParse = (text: string): Table | undefined => {
  try {
    return parseToml(text);
  } catch {
    return undefined;
  }
};

const lookup = (value: unknown, path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>((current, key) => (isTable(current) ? current[key] : undefined), value);

const tomlString = (value: string): string =>
  // A literal string keeps Windows backslashes as written, but cannot hold a quote or newline.
  /['\u0000-\u001f\u007f]/.test(value) ? JSON.stringify(value) : `'${value}'`;

const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key));

function stripWindowsExtendedPrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

function normalizeForContainment(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return NodePath.win32.resolve(stripWindowsExtendedPrefix(value)).toLowerCase();
  }
  return NodePath.posix.resolve(value);
}

function isWithinOrEqual(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const pathImpl = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const relative = pathImpl.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${pathImpl.sep}`) &&
      !pathImpl.isAbsolute(relative))
  );
}

/** True when both paths normalize to the exact same location (case-insensitive on Windows). */
export function pathsEqual(a: string, b: string, platform: NodeJS.Platform): boolean {
  return normalizeForContainment(a, platform) === normalizeForContainment(b, platform);
}

/** True when either path equals or contains the other (case-insensitive on Windows). */
export function pathsOverlap(a: string, b: string, platform: NodeJS.Platform): boolean {
  const normalizedA = normalizeForContainment(a, platform);
  const normalizedB = normalizeForContainment(b, platform);
  return (
    isWithinOrEqual(normalizedA, normalizedB, platform) ||
    isWithinOrEqual(normalizedB, normalizedA, platform)
  );
}

/** Refuses if the workspace overlaps CODEX_HOME, token/secrets dirs, or VENATOR hook code roots. */
export function assertCodexCliPathsIsolated(input: {
  readonly workspaceRoot: string;
  readonly codexHomes: ReadonlyArray<string>;
  readonly tokenDir: string;
  readonly secretsDir?: string;
  readonly hookCodeRoots?: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
}): void {
  const protectedDirs: Array<readonly [label: string, dir: string]> = [
    ...input.codexHomes
      .filter((dir) => dir.trim().length > 0)
      .map((dir) => ["CODEX_HOME", dir] as const),
    ["the Codex CLI token directory", input.tokenDir] as const,
    ...(input.secretsDir && input.secretsDir.trim().length > 0
      ? ([["the VENATOR secrets directory", input.secretsDir]] as const)
      : []),
    ...(input.hookCodeRoots ?? [])
      .filter((dir) => dir.trim().length > 0)
      .map((dir) => ["the VENATOR hook code directory", dir] as const),
  ];
  for (const [label, dir] of protectedDirs) {
    if (pathsOverlap(input.workspaceRoot, dir, input.platform)) {
      throw new CodexCliConfigError({ reason: "unsafe_path", setting: label });
    }
  }
}

interface Section {
  readonly path: ReadonlyArray<string>;
  readonly array: boolean;
  /** Line index of the header. */
  readonly start: number;
  /** Line index after the last line of the body. */
  readonly end: number;
}

function headerPath(line: string): { path: Array<string>; array: boolean } | undefined {
  const parsed = tryParse(line);
  if (parsed === undefined) return undefined;
  const path: Array<string> = [];
  let current: unknown = parsed;
  while (isTable(current)) {
    const [key] = Object.keys(current);
    if (key === undefined) break;
    path.push(key);
    current = current[key];
    if (Array.isArray(current)) current = current[0];
  }
  return { path, array: line.trimStart().startsWith("[[") };
}

/** Table sections of a valid document. A bracket line inside a multi-line value is not a header. */
function sectionsOf(lines: ReadonlyArray<string>): Array<Section> {
  const headers: Array<Omit<Section, "end">> = [];
  lines.forEach((line, index) => {
    if (!line.trimStart().startsWith("[")) return;
    const header = headerPath(line);
    if (header === undefined || tryParse(lines.slice(0, index).join("\n")) === undefined) return;
    headers.push({ ...header, start: index });
  });
  return headers.map((header, index) => ({
    ...header,
    end: headers[index + 1]?.start ?? lines.length,
  }));
}

const samePath = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((part, index) => part === b[index]);

/**
 * Sets `key` in `table`, keeping every other line. Tries the existing table, then a new table, then
 * a root dotted key, and accepts the first that parses to the wanted value.
 */
function setValue(
  text: string,
  table: ReadonlyArray<string>,
  key: string,
  value: string | boolean,
): string {
  const lines = text.split("\n");
  const assignment = `${key} = ${typeof value === "string" ? JSON.stringify(value) : value}`;
  const keyLine = new RegExp(`^\\s*["']?${key}["']?\\s*=`);
  let candidates: Array<string>;
  if (table.length === 0) {
    const firstSection = sectionsOf(lines)[0]?.start ?? lines.length;
    const head = lines.slice(0, firstSection).filter((line) => !keyLine.test(line));
    const tail = lines.slice(firstSection);
    const body = head.some((line) => line.trim().length > 0)
      ? [...head, assignment, ...tail]
      : tail.length > 0
        ? [assignment, "", ...tail]
        : [assignment, ""];
    candidates = [body.join("\n")];
  } else {
    const existing = sectionsOf(lines).find(
      (section) => !section.array && samePath(section.path, table),
    );
    candidates = existing
      ? [
          [
            ...lines.slice(0, existing.start + 1),
            assignment,
            ...lines.slice(existing.start + 1, existing.end).filter((line) => !keyLine.test(line)),
            ...lines.slice(existing.end),
          ].join("\n"),
        ]
      : [
          appendBlock(text, [`[${table.map(tomlKey).join(".")}]`, assignment]),
          `${table.map(tomlKey).join(".")}.${assignment}\n${text}`,
        ];
  }
  const accepted = candidates.find(
    (candidate) => lookup(tryParse(candidate), [...table, key]) === value,
  );
  if (accepted === undefined) {
    throw new CodexCliConfigError({
      reason: "unwritable_setting",
      setting: [...table, key].join("."),
    });
  }
  return accepted;
}

function appendBlock(text: string, block: ReadonlyArray<string>): string {
  const head = text.trimEnd();
  return `${head === "" ? "" : `${head}\n\n`}${block.join("\n")}\n`;
}

const guardHandlerLines = (hookCommand: string) => [
  'type = "command"',
  `command = ${tomlString(hookCommand)}`,
  `timeout = ${CODEX_DELETE_GUARD_TIMEOUT_SEC}`,
  `statusMessage = ${JSON.stringify(CODEX_DELETE_GUARD_STATUS_MESSAGE)}`,
  'onFailure = "block"',
];

function hasGuardHook(config: Table, hookCommand: string): boolean {
  const groups = lookup(config, ["hooks", "PreToolUse"]);
  if (!Array.isArray(groups)) return false;
  return groups.some(
    (group) =>
      isTable(group) &&
      group.matcher === undefined &&
      Array.isArray(group.hooks) &&
      group.hooks.some(
        (hook) =>
          isTable(hook) &&
          hook.type === "command" &&
          hook.command === hookCommand &&
          typeof hook.timeout === "number" &&
          hook.timeout >= 10 &&
          hook.timeout <= 15 &&
          hook.statusMessage === CODEX_DELETE_GUARD_STATUS_MESSAGE &&
          hook.onFailure === "block" &&
          hook.async !== true,
      ),
  );
}

function installGuardHook(text: string, hookCommand: string): string {
  const config = tryParse(text);
  if (config !== undefined && hasGuardHook(config, hookCommand)) return text;

  const lines = text.split("\n");
  // A moved server path rewrites the old entry in place, so other hooks keep their positions
  // (Codex keys hook trust by position).
  const stale = sectionsOf(lines).find(
    (section) =>
      section.array &&
      samePath(section.path, ["hooks", "PreToolUse", "hooks"]) &&
      tryParse(lines.slice(section.start + 1, section.end).join("\n"))?.statusMessage ===
        CODEX_DELETE_GUARD_STATUS_MESSAGE,
  );
  const candidates = [
    ...(stale
      ? [
          [
            ...lines.slice(0, stale.start + 1),
            ...guardHandlerLines(hookCommand),
            "",
            ...lines.slice(stale.end),
          ].join("\n"),
        ]
      : []),
    appendBlock(text, [
      "[[hooks.PreToolUse]]",
      "",
      "[[hooks.PreToolUse.hooks]]",
      ...guardHandlerLines(hookCommand),
    ]),
  ];
  const accepted = candidates.find((candidate) => {
    const parsed = tryParse(candidate);
    return parsed !== undefined && hasGuardHook(parsed, hookCommand);
  });
  if (accepted === undefined) {
    throw new CodexCliConfigError({ reason: "unwritable_setting", setting: "hooks.PreToolUse" });
  }
  return accepted;
}

function trustWorkspace(text: string, input: CodexCliConfigInput): string {
  // Codex compares project keys without case on Windows only.
  const fold = (key: string) => (input.platform === "win32" ? key.toLowerCase() : key);
  const projects = lookup(tryParse(text), ["projects"]);
  const matches = Object.entries(isTable(projects) ? projects : {}).filter(
    ([key]) => fold(key) === fold(input.workspaceRoot),
  );
  if (matches.some(([, project]) => lookup(project, ["trust_level"]) === "untrusted")) {
    throw new CodexCliConfigError({ reason: "project_untrusted" });
  }
  if (matches.some(([, project]) => lookup(project, ["trust_level"]) === "trusted")) return text;
  return setValue(
    text,
    ["projects", matches[0]?.[0] ?? input.workspaceRoot],
    "trust_level",
    "trusted",
  );
}

/** Adds what a VENATOR Codex CLI session needs to config.toml. Running it twice changes nothing. */
export function prepareCodexCliConfig(source: string, input: CodexCliConfigInput): string {
  const original = source.replaceAll("\r\n", "\n");
  try {
    parseToml(original);
  } catch (cause) {
    throw new CodexCliConfigError({ reason: "invalid_toml", cause });
  }

  let text = original;
  if (lookup(tryParse(text), ["check_for_update_on_startup"]) !== false) {
    text = setValue(text, [], "check_for_update_on_startup", false);
  }
  if (lookup(tryParse(text), ["features", "hooks"]) !== true) {
    text = setValue(text, ["features"], "hooks", true);
  }
  if (lookup(tryParse(text), ["features", "apps"]) !== false) {
    text = setValue(text, ["features"], "apps", false);
  }
  if (lookup(tryParse(text), ["features", "plugins"]) !== false) {
    text = setValue(text, ["features"], "plugins", false);
  }
  if (lookup(tryParse(text), ["tui", "screen_reader_detection_done"]) !== true) {
    text = setValue(text, ["tui"], "screen_reader_detection_done", true);
  }
  if (input.platform === "win32") {
    const sandbox = lookup(tryParse(text), ["windows", "sandbox"]);
    // "elevated" is the stronger sandbox, so it stays.
    if (sandbox !== "unelevated" && sandbox !== "elevated") {
      text = setValue(text, ["windows"], "sandbox", "unelevated");
    }
  }
  text = installGuardHook(text, input.hookCommand);
  text = trustWorkspace(text, input);
  return text === original ? source : text;
}

/**
 * A command line for PowerShell on Windows and a POSIX shell elsewhere, which is how Codex runs
 * hooks. A shell that cannot run it fails the hook, and `onFailure = "block"` blocks the call.
 */
export function codexShellCommandLine(
  platform: NodeJS.Platform,
  command: string,
  args: ReadonlyArray<string>,
): string {
  if (platform === "win32") {
    // PowerShell also reads the typographic single quotes as quote characters.
    const quote = (value: string) => `'${value.replace(/['‘-‛]/g, "$&$&")}'`;
    return ["&", ...[command, ...args].map(quote)].join(" ");
  }
  return [command, ...args].map((value) => `'${value.replaceAll("'", `'\\''`)}'`).join(" ");
}
