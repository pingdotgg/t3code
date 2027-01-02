// oxlint-disable effecttsgo/node-builtin-import -- The interpreter sits beside the launcher it belongs to.
import * as Context from "effect/Context";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The `AZ_INSTALLER` value each launcher sets, which `az` only reads for its user agent. */
export type AzureCliInstaller = "MSI" | "ZIP" | "DEB" | "HOMEBREW";

export interface AzureCliInstall {
  /** The interpreter the launcher runs: `<interpreter> -m azure.cli`. */
  readonly interpreter: string;
  /** Whether it runs isolated (`-I`), without the user's own Python packages and settings. */
  readonly isolated: boolean;
  readonly installer?: AzureCliInstaller;
}

const INSTALLERS_BY_LAUNCHER_DIRECTORY: Readonly<Record<string, AzureCliInstaller>> = {
  wbin: "MSI",
  bin: "ZIP",
};

const MAX_POSIX_LAUNCHER_BYTES = 4096;

/**
 * The whole script the Debian, Homebrew and Arch packages install as `az`, comments removed. A
 * wrapper that does anything more, as the RPM's does, may set up what `az` needs.
 */
const POSIX_LAUNCHER =
  /^(?:bin_dir=`cd "\$\(dirname "\$BASH_SOURCE\[0\]"\)"; pwd`\n)?(?:AZ_INSTALLER=(?<installer>DEB|HOMEBREW) )?(?:exec )?(?:"\$bin_dir"(?<relative>\/[\w./@+-]+)|(?<quote>"?)(?<absolute>\/[\w./@+-]+)\k<quote>) (?<isolated>-I(?: -)?|-)m azure\.cli "\$@"$/u;

const readLauncher = (filePath: string): string | null => {
  try {
    const stat = NodeFS.statSync(filePath);
    return stat.isFile() && stat.size <= MAX_POSIX_LAUNCHER_BYTES
      ? NodeFS.readFileSync(filePath, "utf8")
      : null;
  } catch {
    return null;
  }
};

const azureCliPosixInstall = (
  launcherPath: string,
  pathExists: (filePath: string) => boolean,
  readFile: (filePath: string) => string | null,
): AzureCliInstall | undefined => {
  const script = readFile(launcherPath);
  if (script === null || !script.startsWith("#!")) return undefined;
  const body = script
    .split("\n")
    .filter((line) => line.trim().length > 0 && !line.startsWith("#"))
    .join("\n");
  const groups = POSIX_LAUNCHER.exec(body)?.groups;
  if (groups === undefined) return undefined;
  const interpreter =
    groups.absolute ??
    NodePath.posix.join(NodePath.posix.dirname(launcherPath), groups.relative ?? "");
  if (!pathExists(interpreter)) return undefined;
  const isolated = groups.isolated !== "-";
  return groups.installer === undefined
    ? { interpreter, isolated }
    : { interpreter, isolated, installer: groups.installer as AzureCliInstaller };
};

/** The MSI and ZIP builds both launch the interpreter beside the install root, from `wbin` and `bin`. */
export const azureCliInstall = (
  launcherPath: string,
  pathExists: (filePath: string) => boolean = NodeFS.existsSync,
  readFile: (filePath: string) => string | null = readLauncher,
): AzureCliInstall | undefined => {
  if (launcherPath.startsWith("/")) return azureCliPosixInstall(launcherPath, pathExists, readFile);
  const path = NodePath.win32;
  const extension = path.extname(launcherPath).toLowerCase();
  if (extension !== ".cmd" && extension !== ".bat") return undefined;
  const launcherDirectory = path.dirname(launcherPath);
  const installer =
    INSTALLERS_BY_LAUNCHER_DIRECTORY[path.basename(launcherDirectory).toLowerCase()];
  if (installer === undefined) return undefined;
  const install = path.dirname(launcherDirectory);
  // Another tool's `bin\az.cmd` beside a `python.exe` is not the CLI; the CLI ships its own packages.
  const cliPackage = path.join(install, "Lib", "site-packages", "azure", "cli");
  if (!pathExists(cliPackage)) return undefined;
  const interpreter = path.join(install, "python.exe");
  return pathExists(interpreter) ? { interpreter, isolated: true, installer } : undefined;
};

/** The launcher path comes from the host's PATH, so this reads the platform layout it names. */
export const AzureCliInstallLocation = Context.Reference<
  (launcherPath: string) => AzureCliInstall | undefined
>("@t3tools/source-control-azure-devops/azureCliInstallLocation", {
  defaultValue: () => azureCliInstall,
});
