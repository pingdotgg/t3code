import type {
  ResourceTelemetryProcessCategory,
  ResourceTelemetrySourceStatus,
} from "@t3tools/contracts/resourceTelemetry";
import { type M, mSource, msg } from "gt-i18n";

/** The periods resource history can cover, with the width of one bar. */
export const RESOURCE_HISTORY_WINDOWS = [
  { windowMs: 5 * 60_000, bucketMs: 15_000 },
  { windowMs: 15 * 60_000, bucketMs: 30_000 },
  { windowMs: 30 * 60_000, bucketMs: 60_000 },
  { windowMs: 60 * 60_000, bucketMs: 2 * 60_000 },
] as const;

export function formatProcessName({
  command,
  name,
}: {
  readonly command: string;
  readonly name?: string;
}): string {
  if (name?.trim()) return name;
  // A quoted path can hold spaces.
  const [, , quoted, bare] = /^(?:(['"])(.+?)\1|(\S+))/.exec(command.trim()) ?? [];
  const normalized = (quoted ?? bare)?.replace(/^['"]|['"]$/g, "");
  if (!normalized) return command;
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) ?? normalized;
}

/** The server refused because the process is not, or no longer, one of its own. */
export function isStaleProcessSignalMessage(message: string | undefined): boolean {
  return (
    message !== undefined &&
    (message.includes("not a live descendant") ||
      message.includes("no longer matches the selected process"))
  );
}

export function processCategoryLabel(
  category: ResourceTelemetryProcessCategory,
  resolve: M = mSource,
): string {
  switch (category) {
    case "server":
      return resolve(msg("Server"));
    case "server-child":
      return resolve(msg("Backend child"));
    case "provider-root":
      return resolve(msg("Provider"));
    case "terminal-root":
      return resolve(msg("Terminal"));
    case "electron-main":
      return resolve(msg("Electron main"));
    case "electron-renderer":
      return resolve(msg("Renderer"));
    case "electron-gpu":
      return "GPU";
    case "electron-utility":
      return resolve(msg("Electron utility"));
    case "resource-monitor":
      return resolve(msg("Monitor"));
    case "unknown-t3":
      return resolve(msg("T3 process"));
  }
}

export function shouldShowResourceMonitorRetry(input: {
  readonly nativeStatus: ResourceTelemetrySourceStatus | null;
  readonly error: string | null;
}): boolean {
  return (
    (input.nativeStatus === null && input.error !== null) ||
    input.nativeStatus === "degraded" ||
    input.nativeStatus === "unavailable" ||
    input.nativeStatus === "stopped"
  );
}

export function resourceHistoryBarHeight(input: {
  readonly value: number;
  readonly max: number;
  readonly minimumVisiblePercent: number;
}): number {
  if (input.value <= 0) return 0;
  return Math.max(input.minimumVisiblePercent, (input.value / Math.max(1, input.max)) * 100);
}

export function resourceHistoryCpuScaleMax(
  buckets: ReadonlyArray<{ readonly avgCpuPercent: number }>,
): number {
  return Math.max(1, ...buckets.map((bucket) => bucket.avgCpuPercent));
}
