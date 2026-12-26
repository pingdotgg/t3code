// Effect-free so the service launcher shares the pre-lock owner identity check with server startup.
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";

export const legacyOwnerStartTimeCommand = (
  pid: number,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
) => {
  const windows = platform === "win32";
  return {
    command: windows ? windowsPowerShellPath(hostEnv) : "ps",
    args: windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ]
      : ["-p", String(pid), "-o", "lstart="],
    env: { LC_ALL: "C", TZ: "UTC" },
  };
};

/** Epoch milliseconds from `legacyOwnerStartTimeCommand`'s output; NaN when unreadable. */
export const parseProcessStartTime = (output: string, platform: NodeJS.Platform): number =>
  Date.parse(platform === "win32" ? output.trim() : `${output.trim()} UTC`);

// ps reports whole seconds. Unknown identity (no output) stays conservative.
export const legacyOwnerStartedBeforeRecord = (
  output: string | undefined,
  recordedAt: number,
  platform: NodeJS.Platform,
): boolean => {
  if (output === undefined) return true;
  const startedAt = parseProcessStartTime(output, platform);
  return !Number.isFinite(startedAt) || startedAt <= recordedAt + 1_000;
};
