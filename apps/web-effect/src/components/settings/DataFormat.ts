import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { currentLocale } from "../../i18n/messages.ts";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";

// apps/web's data-settings formatters that lib/time.ts doesn't cover: lib/formatBytes,
// ResourceTelemetryDiagnostics, DiagnosticsSettings.logic and ScheduledTasksSettings.

const formats = new Map<string, Intl.NumberFormat>();

export function formatFixed(value: number, digits: number): string {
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
  if (Math.round(value) < 1_024) return `${formatFixed(Math.round(value), 0)} B`;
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

/** Database space, as apps/web's DatabaseStorageNotice words it. */
export const formatGiB = (bytes: number) => `${formatFixed(bytes / 1024 ** 3, 1)} GiB`;

/** A CPU percentage in the app language, rounded like toFixed (ICU rounds ties such as 0.15 up). */
export const formatCpuPercent = (value: number) => formatFixed(Number(value.toFixed(1)), 1);

/** A count with the app language's thousands separator. */
export const formatCount = (value: number) => new Intl.NumberFormat(currentLocale()).format(value);

/** Rounded to `digits`, without the decimals when the result is whole. */
const formatTrimmed = (value: number, digits: number) => {
  const rounded = Number(value.toFixed(digits));
  return formatFixed(rounded, Number.isInteger(rounded) ? 0 : digits);
};

export const formatDurationSeconds = (value: number) => formatTrimmed(value, 2);

export function formatDurationMicros(value: number): string {
  // Pick the unit after rounding so 999,995 µs never renders as "1000 ms".
  if (Math.round(value) < 1_000) return `${formatFixed(Math.round(value), 0)} µs`;
  const milliseconds = value / 1_000;
  if (Number(milliseconds.toFixed(2)) < 1_000) return `${formatDurationSeconds(milliseconds)} ms`;
  return `${formatDurationSeconds(value / 1_000_000)} s`;
}

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${formatFixed(milliseconds, 0)} ms`;
  return `${formatTrimmed(value / 1_000, value >= 10_000 ? 1 : 2)} s`;
}

export function formatHistoryWindowLabel(windowMs: number, m: M): string {
  const minutes = Math.round(windowMs / 60_000);
  const hours = Math.round(minutes / 60);
  return minutes < 60
    ? m(
        msg({
          context: "diagnostics history period in minutes",
        })`${{ value: formatFixed(minutes, 0) }}m`,
      )
    : m(
        msg({
          context: "diagnostics history period in hours",
        })`${{ value: formatFixed(hours, 0) }}h`,
      );
}

export function formatCpuTime(seconds: number, m: M): string {
  const digitsFor = (value: number) => (value >= 10 ? 1 : 2);
  // Pick the unit after rounding so 59.97 seconds never renders as "60s".
  if (Number(seconds.toFixed(digitsFor(seconds))) < 60) {
    const value = formatTrimmed(seconds, digitsFor(seconds));
    return m(msg({ context: "CPU time in seconds" })`${{ value }}s`);
  }
  const minutes = seconds / 60;
  if (Number(minutes.toFixed(digitsFor(minutes))) < 60) {
    const value = formatTrimmed(minutes, digitsFor(minutes));
    return m(msg({ context: "CPU time in minutes" })`${{ value }}m`);
  }
  return m(msg({ context: "CPU time in hours" })`${{ value: formatTrimmed(seconds / 3_600, 2) }}h`);
}

/** A past or upcoming run, as apps/web's ScheduledRelativeLabel words it. */
export function formatScheduledRelative(iso: string | null, nowMs: number, m: M): string {
  if (!iso) return m(msg("Not scheduled"));
  const diffMs = Date.parse(iso) - nowMs;
  if (!(diffMs > 0)) {
    return formatRelativeTimeLabel(iso, m, nowMs) || m(msg("Not scheduled"));
  }
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes < 2) return m(msg("in under a minute"));
  if (minutes < 60) return m(msg`in ${{ minutes }}m`);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return m(msg`in ${{ hours }}h`);
  return m(msg`in ${{ days: Math.round(hours / 24) }}d`);
}

export function formatSamplingStatus(intervalMs: number, m: M): string {
  // The server reports 0 while the native monitor is idle and samples only on request.
  if (intervalMs <= 0) return m(msg("Sampling on demand"));
  if (intervalMs < 1_000) {
    return m(msg`Sampling every ${{ ms: formatFixed(Math.round(intervalMs), 0) }} ms`);
  }
  const seconds = intervalMs / 1_000;
  const duration = seconds.toLocaleString(currentLocale(), { maximumFractionDigits: 1 });
  return m(
    msg`${plural(
      { count: seconds },
      {
        one: part`Sampling every ${{ seconds: duration }} second`,
        other: part`Sampling every ${{ seconds: duration }} seconds`,
      },
    )}`,
  );
}
