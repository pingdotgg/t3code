// electron-updater picks the first of gksudo, kdesudo, pkexec and beesu that exists, but those
// helpers need a graphical session to prompt. Headless hosts have none, and pkexec is always run
// with --disable-internal-agent, so it exits 127 without asking. Without a display T3 Code
// therefore uses non-interactive sudo instead.

export type LinuxElevationEnvironment = {
  readonly DISPLAY?: string | undefined;
  readonly WAYLAND_DISPLAY?: string | undefined;
};

/** Non-interactive sudo: succeeds with passwordless sudo and fails at once otherwise. */
export const NON_INTERACTIVE_SUDO: ReadonlyArray<string> = ["sudo", "-n"];

const GRAPHICAL_ELEVATION_HELPERS: ReadonlySet<string> = new Set([
  "gksudo",
  "kdesudo",
  "pkexec",
  "beesu",
]);

/** Whether an authentication dialog can be shown to the user on this host. */
export const hasGraphicalSession = (env: LinuxElevationEnvironment): boolean =>
  Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());

/** Whether a helper only works when it can open a dialog in the user's graphical session. */
export const isGraphicalElevationHelper = (command: string): boolean =>
  GRAPHICAL_ELEVATION_HELPERS.has(command);

/**
 * Whether a graphical helper failed before the package manager ran. pkexec exits 127 when no
 * authentication agent answers or authorization is denied; dpkg itself never exits with 127.
 */
export const isMissingElevationAgentFailure = (command: string, exitCode: number | null): boolean =>
  exitCode === 127 && isGraphicalElevationHelper(command);
