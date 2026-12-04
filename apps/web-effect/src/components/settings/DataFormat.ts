import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { currentLocale } from "../../i18n/messages.ts";
import { formatRelativeTime } from "../../lib/time.ts";

// apps/web's data-settings formatters that lib/time.ts doesn't cover: lib/formatBytes,
// ResourceTelemetryDiagnostics, DiagnosticsSettings.logic and ScheduledTasksSettings.

const formats = new Map<string, Intl.NumberFormat>();

function formatFixed(value: number, digits: number): string {
  const locale = currentLocale();
  const key = `${locale}:${digits}`;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    formats.set(key, format);
  }
  return format.format(value);
}

function roundScaled(value: number): { readonly rounded: number; readonly digits: number } {
  const twoDecimals = Number(value.toFixed(2));
  if (twoDecimals < 10) return { rounded: twoDecimals, digits: 2 };
  const oneDecimal = Number(value.toFixed(1));
  if (oneDecimal < 100) return { rounded: oneDecimal, digits: 1 };
  return { rounded: Number(value.toFixed(0)), digits: 0 };
}

/** A byte size in the app language's decimal separator, as apps/web's formatBytes. */
export function formatBytes(value: number): string {
  if (Math.round(value) < 1_024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let next = value / 1_024;
  let unitIndex = 0;
  let scaled = roundScaled(next);
  // Pick the unit after rounding, so 1023.6 KB reads "1.00 MB", not "1024 KB".
  while (scaled.rounded >= 1_024 && unitIndex < units.length - 1) {
    next /= 1_024;
    unitIndex += 1;
    scaled = roundScaled(next);
  }
  return `${formatFixed(scaled.rounded, scaled.digits)} ${units[unitIndex]}`;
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

export function formatHistoryWindowLabel(windowMs: number, m: M): string {
  const minutes = Math.round(windowMs / 60_000);
  const hours = Math.round(minutes / 60);
  return minutes < 60
    ? m(msg({ context: "diagnostics history period in minutes" })`${{ value: minutes }}m`)
    : m(msg({ context: "diagnostics history period in hours" })`${{ value: hours }}h`);
}

export function formatCpuTime(seconds: number, m: M): string {
  const format = (value: number) => trimZeros(value.toFixed(value >= 10 ? 1 : 2));
  // Pick the unit after rounding so 59.97 seconds never renders as "60s".
  const shortSeconds = format(seconds);
  if (Number(shortSeconds) < 60) {
    return m(msg({ context: "CPU time in seconds" })`${{ value: shortSeconds }}s`);
  }
  const shortMinutes = format(seconds / 60);
  if (Number(shortMinutes) < 60) {
    return m(msg({ context: "CPU time in minutes" })`${{ value: shortMinutes }}m`);
  }
  return m(
    msg({ context: "CPU time in hours" })`${{ value: trimZeros((seconds / 3_600).toFixed(2)) }}h`,
  );
}

/** A past or upcoming run, as apps/web's ScheduledRelativeLabel words it. */
export function formatScheduledRelative(iso: string | null, nowMs: number, m: M): string {
  if (!iso) return m(msg("Not scheduled"));
  const diffMs = Date.parse(iso) - nowMs;
  if (!(diffMs > 0)) {
    return formatRelativeTime(iso, nowMs, m)?.label ?? m(msg("Not scheduled"));
  }
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes < 2) return m(msg("in under a minute"));
  if (minutes < 60) return m(msg`in ${{ minutes }}m`);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return m(msg`in ${{ hours }}h`);
  return m(msg`in ${{ days: Math.round(hours / 24) }}d`);
}
