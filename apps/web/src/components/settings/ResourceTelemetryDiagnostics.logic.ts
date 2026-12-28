import type {
  ResourceTelemetryProcess,
  ResourceTelemetrySourceStatus,
} from "@t3tools/contracts/resourceTelemetry";
import { mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { getFormattingLocale } from "../../i18n/runtime";
import { formatFixed } from "../../lib/formatBytes";

export function isStaleProcessSignalMessage(message: string | undefined): boolean {
  return (
    message?.includes("not a live descendant") === true ||
    message?.includes("no longer matches the selected process identity") === true
  );
}

export function processIdentityKey(process: Pick<ResourceTelemetryProcess, "identity">): string {
  return `${process.identity.pid}:${process.identity.startTimeMs}`;
}

export function visibleResourceTelemetryProcesses(
  processes: ReadonlyArray<ResourceTelemetryProcess>,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<ResourceTelemetryProcess> {
  const childrenByParent = new Map<number, ResourceTelemetryProcess[]>();
  for (const process of processes) {
    const children = childrenByParent.get(process.ppid) ?? [];
    children.push(process);
    childrenByParent.set(process.ppid, children);
  }

  const hidden = new Set<string>();
  const hideDescendants = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      // Depth 0 rows are their own roots, e.g. the server launched by Electron main.
      if (child.depth === 0) continue;
      const key = processIdentityKey(child);
      if (hidden.has(key)) continue;
      hidden.add(key);
      hideDescendants(child.identity.pid);
    }
  };
  for (const process of processes) {
    if (collapsed.has(processIdentityKey(process))) {
      hideDescendants(process.identity.pid);
    }
  }
  return processes.filter((process) => !hidden.has(processIdentityKey(process)));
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

export function formatCpuPercent(value: number): string {
  // Round like toFixed first: ICU rounds ties such as 0.15 up to 0.2.
  return formatFixed(Number(value.toFixed(1)), 1);
}

export function formatDurationSeconds(value: number): string {
  const rounded = Number(value.toFixed(2));
  return formatFixed(rounded, Number.isInteger(rounded) ? 0 : 2);
}

export function formatDurationMicros(value: number): string {
  // Pick the unit after rounding so 999,995 µs never renders as "1000 ms".
  if (Math.round(value) < 1_000) return `${formatFixed(Math.round(value), 0)} µs`;
  const milliseconds = value / 1_000;
  if (Number(milliseconds.toFixed(2)) < 1_000) return `${formatDurationSeconds(milliseconds)} ms`;
  return `${formatDurationSeconds(value / 1_000_000)} s`;
}

export function formatCpuTime(seconds: number, resolve: MessageResolver = mSource): string {
  const format = (value: number, digits: number) =>
    formatFixed(value, Number.isInteger(value) ? 0 : digits);
  // Pick the unit after rounding so 59.97 seconds never renders as "60s".
  const secondDigits = seconds >= 10 ? 1 : 2;
  const shortSeconds = Number(seconds.toFixed(secondDigits));
  if (shortSeconds < 60) {
    return resolve(
      msg({ context: "CPU time in seconds" })`${{ value: format(shortSeconds, secondDigits) }}s`,
    );
  }
  const minutes = seconds / 60;
  const minuteDigits = minutes >= 10 ? 1 : 2;
  const shortMinutes = Number(minutes.toFixed(minuteDigits));
  if (shortMinutes < 60) {
    return resolve(
      msg({ context: "CPU time in minutes" })`${{ value: format(shortMinutes, minuteDigits) }}m`,
    );
  }
  return resolve(
    msg({
      context: "CPU time in hours",
    })`${{ value: format(Number((seconds / 3_600).toFixed(2)), 2) }}h`,
  );
}

export function formatHistoryWindowLabel(
  windowMs: number,
  resolve: MessageResolver = mSource,
): string {
  const minutes = Math.round(windowMs / 60_000);
  const hours = Math.round(minutes / 60);
  return minutes < 60
    ? resolve(
        msg({
          context: "diagnostics history period in minutes",
        })`${{ value: formatFixed(minutes, 0) }}m`,
      )
    : resolve(
        msg({
          context: "diagnostics history period in hours",
        })`${{ value: formatFixed(hours, 0) }}h`,
      );
}

export function formatSamplingStatus(
  intervalMs: number,
  resolve: MessageResolver = mSource,
): string {
  // The server reports 0 while the native monitor is idle and samples only on request.
  if (intervalMs <= 0) return resolve(msg("Sampling on demand"));
  if (intervalMs < 1_000) {
    return resolve(msg`Sampling every ${{ ms: formatFixed(Math.round(intervalMs), 0) }} ms`);
  }
  const seconds = intervalMs / 1_000;
  const duration = seconds.toLocaleString(getFormattingLocale(), { maximumFractionDigits: 1 });
  return resolve(
    msg`${plural(
      { count: seconds },
      {
        one: part`Sampling every ${{ seconds: duration }} second`,
        other: part`Sampling every ${{ seconds: duration }} seconds`,
      },
    )}`,
  );
}
