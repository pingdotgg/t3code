// oxlint-disable effecttsgo/node-builtin-import -- The interpreter sits beside the launcher it belongs to.
import * as Context from "effect/Context";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface AzureCliInstall {
  /**
   * The interpreter the launcher runs: paths that exist, or command names for PATH, in the
   * launcher's order of preference.
   */
  readonly interpreters: ReadonlyArray<string>;
  /** The interpreter options to run `azure.cli` with, which are the launcher's except as noted. */
  readonly options: ReadonlyArray<string>;
  /** What the launcher sets before it runs the interpreter. */
  readonly env: NodeJS.ProcessEnv;
}

export interface AzureCliLauncherFiles {
  readonly exists: (filePath: string) => boolean;
  /** Null for anything that is not a short text file. */
  readonly read: (filePath: string) => string | null;
  readonly realPath: (filePath: string) => string;
}

const MAX_LAUNCHER_BYTES = 4096;

const nodeFiles: AzureCliLauncherFiles = {
  exists: NodeFS.existsSync,
  read: (filePath) => {
    try {
      const stat = NodeFS.statSync(filePath);
      return stat.isFile() && stat.size <= MAX_LAUNCHER_BYTES
        ? NodeFS.readFileSync(filePath, "utf8")
        : null;
    } catch {
      return null;
    }
  },
  realPath: (filePath) => {
    try {
      return NodeFS.realpathSync(filePath);
    } catch {
      return filePath;
    }
  },
};

const WINDOWS_INSTALLERS_BY_LAUNCHER_DIRECTORY: Readonly<Record<string, string>> = {
  wbin: "MSI",
  bin: "ZIP",
};

/** The MSI and ZIP builds both launch the interpreter beside the install root, from `wbin` and `bin`. */
const windowsInstall = (
  launcherPath: string,
  files: AzureCliLauncherFiles,
): AzureCliInstall | undefined => {
  const path = NodePath.win32;
  const extension = path.extname(launcherPath).toLowerCase();
  if (extension !== ".cmd" && extension !== ".bat") return undefined;
  const launcherDirectory = path.dirname(launcherPath);
  const installer =
    WINDOWS_INSTALLERS_BY_LAUNCHER_DIRECTORY[path.basename(launcherDirectory).toLowerCase()];
  if (installer === undefined) return undefined;
  const install = path.dirname(launcherDirectory);
  // Another tool's `bin\az.cmd` beside a `python.exe` is not the CLI; the CLI ships its own packages.
  const cliPackage = path.join(install, "Lib", "site-packages", "azure", "cli");
  if (!files.exists(cliPackage)) return undefined;
  const interpreter = path.join(install, "python.exe");
  return files.exists(interpreter)
    ? { interpreters: [interpreter], options: ["-I"], env: { AZ_INSTALLER: installer } }
    : undefined;
};

const BIN_DIR = '(?:bin_dir=`cd "\\$\\(dirname "\\$BASH_SOURCE\\[0\\]"\\)"; pwd`\\n)';
const FILE_PATH = "\\/[\\w./@+-]+";

/**
 * Each pattern is a packaged launcher in full, comments and blank lines removed. A script that
 * does anything else may set up what its `az` needs, and is left to run by itself.
 */
// Debian, Homebrew and Arch: one command running an interpreter the package owns.
const PACKAGED_LAUNCHER = new RegExp(
  `^${BIN_DIR}?(?:AZ_INSTALLER=(?<installer>[A-Z]+) )?(?:exec )?` +
    `(?:"\\$bin_dir"(?<relative>${FILE_PATH})|(?<quote>"?)(?<absolute>${FILE_PATH})\\k<quote>) ` +
    `-(?<isolated>I?)m azure\\.cli "\\$@"$`,
  "u",
);
// RPM: the distribution's Python, with the CLI's packages put on its path.
const RPM_LAUNCHER = new RegExp(
  `^${BIN_DIR}python_cmd=(?<fallback>[\\w.]+)\\n` +
    `if command -v (?<preferred>[\\w.]+) &>\\/dev\\/null; then python_cmd=\\k<preferred>; fi\\n` +
    `AZ_INSTALLER=RPM PYTHONPATH="\\$bin_dir(?<packages>${FILE_PATH})" \\$python_cmd -(?<options>sP?)m azure\\.cli "\\$@"$`,
  "u",
);
// pip: a Python script that runs its own interpreter again with `src` beside it on the path.
const PIP_LAUNCHER = new RegExp(
  `^#!(?:\\/usr\\/bin\\/env )?(?<interpreter>[\\w./@+-]+)\\n` +
    [
      "import sys",
      "import os",
      "dir = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'src')",
      "if not os.environ.get('PYTHONPATH'):",
      "    os.environ['PYTHONPATH'] = dir",
      "else:",
      "    os.environ['PYTHONPATH'] = os.pathsep.join([",
      "        dir,",
      "        os.environ.get('PYTHONPATH'),",
      "    ])",
      "if os.environ.get('AZ_INSTALLER') is None:",
      "    os.environ['AZ_INSTALLER'] = 'PIP'",
      "os.execl(sys.executable, sys.executable, '-P', '-m', 'azure.cli', *sys.argv[1:])",
    ]
      .join("\n")
      .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") +
    "$",
  "u",
);

const posixInstall = (
  launcherPath: string,
  environment: NodeJS.ProcessEnv,
  files: AzureCliLauncherFiles,
): AzureCliInstall | undefined => {
  const script = files.read(launcherPath);
  if (script === null || !script.startsWith("#!")) return undefined;
  const path = NodePath.posix;
  const binDirectory = path.dirname(launcherPath);
  const [shebang, ...lines] = script.split("\n");
  const body = lines.filter((line) => line.trim().length > 0 && !line.startsWith("#")).join("\n");

  const packaged = PACKAGED_LAUNCHER.exec(body)?.groups;
  if (packaged !== undefined) {
    const interpreter = packaged.absolute ?? path.join(binDirectory, packaged.relative ?? "");
    if (!files.exists(interpreter)) return undefined;
    return {
      interpreters: [interpreter],
      // Arch's runs unisolated. The batch starts outside the checkout, so it takes `-P`: without
      // it Python would import from whichever directory is current.
      options: packaged.isolated === "I" ? ["-I"] : ["-P"],
      env: packaged.installer === undefined ? {} : { AZ_INSTALLER: packaged.installer },
    };
  }
  const rpm = RPM_LAUNCHER.exec(body)?.groups;
  if (rpm?.preferred !== undefined && rpm.fallback !== undefined) {
    return {
      interpreters: [rpm.preferred, rpm.fallback],
      options: [`-${rpm.options}`],
      env: { AZ_INSTALLER: "RPM", PYTHONPATH: path.join(binDirectory, rpm.packages ?? "") },
    };
  }
  const pip = PIP_LAUNCHER.exec(`${shebang}\n${body}`)?.groups;
  if (pip?.interpreter !== undefined) {
    if (pip.interpreter.includes("/") && !files.exists(pip.interpreter)) return undefined;
    const source = path.join(path.dirname(files.realPath(launcherPath)), "src");
    return {
      interpreters: [pip.interpreter],
      options: ["-P"],
      env: {
        PYTHONPATH: environment.PYTHONPATH
          ? `${source}${path.delimiter}${environment.PYTHONPATH}`
          : source,
        AZ_INSTALLER: environment.AZ_INSTALLER ?? "PIP",
      },
    };
  }
  return undefined;
};

/** How the launcher at this path starts `az`, where it is one this reads in full. */
export const azureCliInstall = (
  launcherPath: string,
  environment: NodeJS.ProcessEnv = {},
  files: AzureCliLauncherFiles = nodeFiles,
): AzureCliInstall | undefined =>
  launcherPath.startsWith("/")
    ? posixInstall(launcherPath, environment, files)
    : windowsInstall(launcherPath, files);

/** The launcher path comes from the host's PATH, so this reads the layout or script it names. */
export const AzureCliInstallLocation = Context.Reference<
  (launcherPath: string, environment: NodeJS.ProcessEnv) => AzureCliInstall | undefined
>("@t3tools/source-control-azure-devops/azureCliInstallLocation", {
  defaultValue: () => azureCliInstall,
});
