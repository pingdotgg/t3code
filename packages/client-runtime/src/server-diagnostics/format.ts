import { type M, mSource, msg, part, plural } from "gt-i18n";

/** The tag numbers are written in; undefined for the runtime's own. */
export type FormattingLocale = string | undefined;

const formats = new Map<string, Intl.NumberFormat>();

export function formatFixed(value: number, digits: number, locale: FormattingLocale): string {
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

export function formatBytes(value: number, locale: FormattingLocale): string {
  if (Math.round(value) < 1_024) return `${formatFixed(Math.round(value), 0, locale)} B`;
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
  return `${formatFixed(scaled.rounded, scaled.digits, locale)} ${units[unitIndex]}`;
}

export function formatDiagnosticsDuration(value: number, locale: FormattingLocale): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${formatFixed(milliseconds, 0, locale)} ms`;
  const digits = value >= 10_000 ? 1 : 2;
  const seconds = Number((value / 1_000).toFixed(digits));
  return `${formatFixed(seconds, Number.isInteger(seconds) ? 0 : digits, locale)} s`;
}

export function formatCpuPercent(value: number, locale: FormattingLocale): string {
  // Round like toFixed first: ICU rounds ties such as 0.15 up to 0.2.
  return formatFixed(Number(value.toFixed(1)), 1, locale);
}

export function formatDurationSeconds(value: number, locale: FormattingLocale): string {
  const rounded = Number(value.toFixed(2));
  return formatFixed(rounded, Number.isInteger(rounded) ? 0 : 2, locale);
}

export function formatDurationMicros(value: number, locale: FormattingLocale): string {
  // Pick the unit after rounding so 999,995 µs never renders as "1000 ms".
  if (Math.round(value) < 1_000) return `${formatFixed(Math.round(value), 0, locale)} µs`;
  const milliseconds = value / 1_000;
  if (Number(milliseconds.toFixed(2)) < 1_000) {
    return `${formatDurationSeconds(milliseconds, locale)} ms`;
  }
  return `${formatDurationSeconds(value / 1_000_000, locale)} s`;
}

export function formatCpuTime(
  seconds: number,
  locale: FormattingLocale,
  resolve: M = mSource,
): string {
  const format = (value: number, digits: number) =>
    formatFixed(value, Number.isInteger(value) ? 0 : digits, locale);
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
  locale: FormattingLocale,
  resolve: M = mSource,
): string {
  const minutes = Math.round(windowMs / 60_000);
  const hours = Math.round(minutes / 60);
  return minutes < 60
    ? resolve(
        msg({
          context: "diagnostics history period in minutes",
        })`${{ value: formatFixed(minutes, 0, locale) }}m`,
      )
    : resolve(
        msg({
          context: "diagnostics history period in hours",
        })`${{ value: formatFixed(hours, 0, locale) }}h`,
      );
}

export function formatSamplingStatus(
  intervalMs: number,
  locale: FormattingLocale,
  resolve: M = mSource,
): string {
  // The server reports 0 while the native monitor is idle and samples only on request.
  if (intervalMs <= 0) return resolve(msg("Sampling on demand"));
  if (intervalMs < 1_000) {
    return resolve(
      msg`Sampling every ${{ ms: formatFixed(Math.round(intervalMs), 0, locale) }} ms`,
    );
  }
  const seconds = intervalMs / 1_000;
  const duration = seconds.toLocaleString(locale, { maximumFractionDigits: 1 });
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
