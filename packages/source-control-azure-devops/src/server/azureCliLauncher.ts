// oxlint-disable effecttsgo/node-builtin-import -- The interpreter sits beside the launcher it belongs to.
import * as Context from "effect/Context";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The `AZ_INSTALLER` value each launcher sets, which `az` only reads for its user agent. */
export type AzureCliInstaller = "MSI" | "ZIP" | "DEB" | "RPM" | "HOMEBREW" | "POSIX";

export interface AzureCliInstall {
  /** The interpreter the launcher runs: `<install>/python -IBm azure.cli`. */
  readonly interpreter: string;
  readonly installer?: AzureCliInstaller;
}

const INSTALLERS_BY_LAUNCHER_DIRECTORY: Readonly<Record<string, "MSI" | "ZIP">> = {
  wbin: "MSI",
  bin: "ZIP",
};

const POSIX_INSTALLERS = new Set<AzureCliInstaller>(["DEB", "RPM", "HOMEBREW", "POSIX"]);
const MAX_POSIX_LAUNCHER_BYTES = 4096;
const PYTHON_FLAG_TOKEN = /^-[IBEsuO]+$/u;
const PYTHON_MODULE_FLAG_TOKEN = /^-[IBEsuO]*m$/u;

const KNOWN_BIN_DIR_ASSIGNMENTS = new Set([
  'bin_dir=`cd "$(dirname "$BASH_SOURCE[0]")"; pwd`',
  'bin_dir=`cd "$(dirname "${BASH_SOURCE[0]}")"; pwd`',
  'bin_dir=`cd "$(dirname "$0")"; pwd`',
  'bin_dir=$(cd "$(dirname "$BASH_SOURCE[0]")"; pwd)',
  'bin_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")"; pwd)',
  'bin_dir=$(cd "$(dirname "$0")"; pwd)',
  'bin_dir=$(cd "$(dirname "$0")" && pwd)',
  'bin_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)',
  'bin_dir="$(cd "$(dirname "$0")" && pwd)"',
  'bin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
  'bin_dir=$(dirname "$0")',
  'bin_dir=$(dirname -- "$0")',
  'bin_dir="$(dirname "$0")"',
  'bin_dir="$(dirname -- "$0")"',
]);

const readSmallFile = (filePath: string): string | null => {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_POSIX_LAUNCHER_BYTES) return null;
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
};

/**
 * Linear-time shell word splitter for simple single-command launcher lines.
 * Rejects unclosed quotes and shell control operators (`;`, `|`, `&`, `<`, `>`, `` ` ``, `$()`).
 */
function tokenizeSimpleLauncherLine(line: string): ReadonlyArray<string> | null {
  const words: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && (ch === "`" || ch === "\\")) return null;
      if (quote === '"' && ch === "$" && line[i + 1] === "(") return null;
      current += ch;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "<" ||
      ch === ">" ||
      ch === "`" ||
      ch === "\\" ||
      (ch === "$" && line[i + 1] === "(")
    ) {
      return null;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) words.push(current);
  return words;
}

function parseAzInstallerAssignment(token: string): AzureCliInstaller | null {
  if (!token.startsWith("AZ_INSTALLER=")) return null;
  const value = token.slice("AZ_INSTALLER=".length);
  return POSIX_INSTALLERS.has(value as AzureCliInstaller) ? (value as AzureCliInstaller) : null;
}

/**
 * Resolves the Python interpreter behind a POSIX `az` wrapper script (Debian/Ubuntu DEB, RPM,
 * Homebrew, or venv launcher) without executing the script. Returns `undefined` for unrecognized
 * or custom wrappers so callers fall back to spawning `az` directly.
 */
export const azureCliPosixInstall = (
  launcherPath: string,
  readFile: (filePath: string) => string | null = readSmallFile,
  pathExists: (filePath: string) => boolean = NodeFS.existsSync,
): AzureCliInstall | undefined => {
  const contents = readFile(launcherPath);
  if (
    contents === null ||
    contents.length === 0 ||
    contents.length > MAX_POSIX_LAUNCHER_BYTES ||
    contents.includes("\0") ||
    !contents.startsWith("#!")
  ) {
    return undefined;
  }
  const binDir = NodePath.posix.dirname(launcherPath);
  const lines = contents
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length === 0 || lines.length > 4) return undefined;

  let hasBinDir = false;
  let installer: AzureCliInstaller | undefined;
  let commandLine: string | null = null;

  for (const line of lines) {
    if (KNOWN_BIN_DIR_ASSIGNMENTS.has(line)) {
      if (hasBinDir || commandLine !== null) return undefined;
      hasBinDir = true;
      continue;
    }
    const words = tokenizeSimpleLauncherLine(line);
    if (words === null || words.length === 0) return undefined;
    if (words.length === 1) {
      const assigned = parseAzInstallerAssignment(words[0]!);
      if (assigned === null || commandLine !== null) return undefined;
      installer = assigned;
      continue;
    }
    if (words.length === 2 && words[0] === "export") {
      const assigned = parseAzInstallerAssignment(words[1]!);
      if (assigned === null || commandLine !== null) return undefined;
      installer = assigned;
      continue;
    }
    if (commandLine !== null) return undefined;
    commandLine = line;
  }

  if (commandLine === null) return undefined;
  const tokens = tokenizeSimpleLauncherLine(commandLine);
  if (tokens === null || tokens.length < 4) return undefined;

  let index = 0;
  const inlineInstaller = parseAzInstallerAssignment(tokens[index]!);
  if (inlineInstaller !== null) {
    installer = inlineInstaller;
    index += 1;
  }
  if (tokens[index] === "exec") {
    index += 1;
  }
  const rawInterpreter = tokens[index];
  if (rawInterpreter === undefined) return undefined;
  // Reject any other inline `KEY=VAL` environment assignment before the interpreter.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(rawInterpreter)) return undefined;
  index += 1;

  // Remaining tokens must be standard isolated-mode Python flags (`-I` + `-m azure.cli "$@"`).
  // Wrappers without `-I` may depend on user-site packages or PYTHONPATH, which `-IBm` disables.
  let sawIsolatedFlag = false;
  let sawModuleFlag = false;
  while (index < tokens.length) {
    const flag = tokens[index]!;
    if (PYTHON_MODULE_FLAG_TOKEN.test(flag)) {
      if (flag.includes("I")) sawIsolatedFlag = true;
      sawModuleFlag = true;
      index += 1;
      break;
    }
    if (PYTHON_FLAG_TOKEN.test(flag)) {
      if (flag.includes("I")) sawIsolatedFlag = true;
      index += 1;
      continue;
    }
    return undefined;
  }
  if (!sawIsolatedFlag || !sawModuleFlag) return undefined;
  if (tokens[index] !== "azure.cli" || tokens[index + 1] !== "$@" || index + 2 !== tokens.length) {
    return undefined;
  }

  let expanded = rawInterpreter;
  if (expanded.startsWith("$bin_dir/") || expanded.startsWith("${bin_dir}/")) {
    if (!hasBinDir) return undefined;
    expanded = NodePath.posix.resolve(
      binDir,
      expanded.replace(/^\$(?:bin_dir|\{bin_dir\})\//u, ""),
    );
  } else if (expanded.includes("$") || !NodePath.posix.isAbsolute(expanded)) {
    return undefined;
  }
  const interpreter = NodePath.posix.normalize(expanded);
  if (!pathExists(interpreter)) return undefined;
  return installer === undefined ? { interpreter } : { interpreter, installer };
};

/** The MSI and ZIP builds both launch the interpreter beside the install root, from `wbin` and `bin`. */
export const azureCliInstall = (
  launcherPath: string,
  pathExists: (filePath: string) => boolean = NodeFS.existsSync,
  readFile: (filePath: string) => string | null = readSmallFile,
): AzureCliInstall | undefined => {
  const winPath = NodePath.win32;
  const extension = winPath.extname(launcherPath).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    const launcherDirectory = winPath.dirname(launcherPath);
    const installer =
      INSTALLERS_BY_LAUNCHER_DIRECTORY[winPath.basename(launcherDirectory).toLowerCase()];
    if (installer === undefined) return undefined;
    const install = winPath.dirname(launcherDirectory);
    // Another tool's `bin\az.cmd` beside a `python.exe` is not the CLI; the CLI ships its own packages.
    const cliPackage = winPath.join(install, "Lib", "site-packages", "azure", "cli");
    if (!pathExists(cliPackage)) return undefined;
    const interpreter = winPath.join(install, "python.exe");
    return pathExists(interpreter) ? { interpreter, installer } : undefined;
  }
  return azureCliPosixInstall(launcherPath, readFile, pathExists);
};

/** The launcher path comes from the host's PATH, so this reads the platform layout it names. */
export const AzureCliInstallLocation = Context.Reference<
  (launcherPath: string) => AzureCliInstall | undefined
>("@t3tools/source-control-azure-devops/azureCliInstallLocation", {
  defaultValue: () => azureCliInstall,
});
