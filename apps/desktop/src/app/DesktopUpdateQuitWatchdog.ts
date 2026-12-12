// @effect-diagnostics nodeBuiltinImport:off -- Spawned from the updater's synchronous quit event, outside any fiber.
import * as NodeChildProcess from "node:child_process";

import * as Context from "effect/Context";

// Installers have reached the locked app files 25 s or more after the quit, so this lands well before.
export const GRACE_MS = 10_000;

export interface Target {
  readonly pid: number;
  readonly createdAtMs: number;
  readonly graceMs: number;
}

// Holding the handle first pins the pid to one process; the creation time proves it is the app.
export const script = ({ pid, createdAtMs, graceMs }: Target): string =>
  [
    "try {",
    `  $app = [System.Diagnostics.Process]::GetProcessById(${pid})`,
    "  $null = $app.SafeHandle",
    `  $expected = [DateTimeOffset]::FromUnixTimeMilliseconds(${createdAtMs}).UtcDateTime`,
    "  if ([Math]::Abs(($app.StartTime.ToUniversalTime() - $expected).TotalSeconds) -gt 1) { exit 0 }",
    `  if (-not $app.WaitForExit(${graceMs})) { $app.Kill() }`,
    "} catch {}",
  ].join("\n");

export const powerShellPath = () => {
  const root = process.env.SystemRoot ?? process.env.WINDIR;
  return root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe";
};

export const powerShellArgs = (target: Target): ReadonlyArray<string> => [
  "-NoLogo",
  "-NoProfile",
  "-NonInteractive",
  "-EncodedCommand",
  Buffer.from(script(target), "utf16le").toString("base64"),
];

// Not detached: libuv's kill-on-close job ends the helper with an app that exits on its own,
// so only an app stuck in teardown is still there for it to end.
export const spawnWatchdog = (target: Target): void => {
  const child = NodeChildProcess.spawn(powerShellPath(), powerShellArgs(target), {
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => undefined);
  child.unref();
};

/** Ends this app if it is still alive `graceMs` after an updater-controlled quit. */
export const armForCurrentProcess = (graceMs: number): boolean => {
  const createdAtMs = process.getCreationTime();
  if (createdAtMs === null) return false;
  spawnWatchdog({ pid: process.pid, createdAtMs: Math.round(createdAtMs), graceMs });
  return true;
};

/**
 * On Windows the main process can hang in teardown after Electron's quit, keeping the install
 * folder locked, so the updater's quit arms this.
 */
export const Arm = Context.Reference<(graceMs: number) => boolean>(
  "@t3tools/desktop/app/DesktopUpdateQuitWatchdog/Arm",
  { defaultValue: () => armForCurrentProcess },
);
