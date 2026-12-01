import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { formatRelativeTime } from "../../lib/time.ts";

// apps/web's data-settings formatters that lib/time.ts doesn't cover: lib/formatBytes,
// ResourceTelemetryDiagnostics, DiagnosticsSettings.logic and ScheduledTasksSettings.

function formatScaled(value: number): string {
  const twoDecimals = value.toFixed(2);
  if (Number(twoDecimals) < 10) return twoDecimals;
  const oneDecimal = value.toFixed(1);
  if (Number(oneDecimal) < 100) return oneDecimal;
  return value.toFixed(0);
}

export function formatBytes(value: number): string {
  if (Math.round(value) < 1_024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let next = value / 1_024;
  let unitIndex = 0;
  // Pick the unit after rounding, so 1023.6 KB reads "1.00 MB", not "1024 KB".
  while (Number(formatScaled(next)) >= 1_024 && unitIndex < units.length - 1) {
    next /= 1_024;
    unitIndex += 1;
  }
  return `${formatScaled(next)} ${units[unitIndex]}`;
}

export const formatRate = (value: number) => `${formatBytes(value)}/s`;

const trimZeros = (value: string) => value.replace(/\.0+$/, "");

export function formatDurationMicros(value: number): string {
  if (value < 1_000) return `${Math.round(value)} µs`;
  if (value < 1_000_000) return `${trimZeros((value / 1_000).toFixed(2))} ms`;
  return `${trimZeros((value / 1_000_000).toFixed(2))} s`;
}

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  return `${trimZeros((value / 1_000).toFixed(value >= 10_000 ? 1 : 2))} s`;
}

export function formatCpuTime(seconds: number, m: MFunctionType): string {
  const format = (value: number) => trimZeros(value.toFixed(value >= 10 ? 1 : 2));
  // Pick the unit after rounding so 59.97 seconds never renders as "60s".
  const shortSeconds = format(seconds);
  if (Number(shortSeconds) < 60) {
    return m(msg("{value}s", { value: shortSeconds, $context: "CPU time in seconds" }));
  }
  const shortMinutes = format(seconds / 60);
  if (Number(shortMinutes) < 60) {
    return m(msg("{value}m", { value: shortMinutes, $context: "CPU time in minutes" }));
  }
  return m(
    msg("{value}h", {
      value: trimZeros((seconds / 3_600).toFixed(2)),
      $context: "CPU time in hours",
    }),
  );
}

/** A past or upcoming run, as apps/web's ScheduledRelativeLabel words it. */
export function formatScheduledRelative(
  iso: string | null,
  nowMs: number,
  m: MFunctionType,
): string {
  if (!iso) return m(msg("Not scheduled"));
  const diffMs = Date.parse(iso) - nowMs;
  if (!(diffMs > 0)) {
    return formatRelativeTime(iso, nowMs, m)?.label ?? m(msg("Not scheduled"));
  }
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes < 2) return m(msg("in under a minute"));
  if (minutes < 60) return m(msg("in {minutes}m", { minutes }));
  const hours = Math.round(minutes / 60);
  if (hours < 24) return m(msg("in {hours}h", { hours }));
  return m(msg("in {days}d", { days: Math.round(hours / 24) }));
}
