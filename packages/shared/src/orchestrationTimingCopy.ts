import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const tenthFormats = new Map<string | undefined, Intl.NumberFormat>();
const durationFormats = new Map<string | undefined, Intl.NumberFormat>();

/** Format a duration number with the app's formatting locale (`undefined` follows the host's). */
export function formatDurationNumber(value: number, locale?: string): string {
  let format = durationFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    durationFormats.set(locale, format);
  }
  return format.format(value);
}

/** `locale` is the app's formatting locale; `undefined` follows the host's, like `Intl`. */
export function formatLiveDuration(
  elapsedMs: number,
  resolve: M = mSource,
  locale: string | undefined,
): string {
  if (elapsedMs >= 10_000) return formatDuration(elapsedMs, resolve, locale);
  const tenths = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 100)) : 0;
  let format = tenthFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    tenthFormats.set(locale, format);
  }
  return resolve(msg`${{ seconds: format.format(tenths / 10) }}s`);
}

export function formatWholeSecondsDuration(
  durationMs: number,
  resolve: M = mSource,
  locale?: string,
): string {
  const totalSeconds =
    Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(durationMs / 1_000) : 0;
  if (totalSeconds < 60) {
    return resolve(msg`${{ seconds: formatDurationNumber(totalSeconds, locale) }}s`);
  }
  return formatDuration(totalSeconds * 1_000, resolve, locale);
}

/** @public */
export function formatDuration(durationMs: number, resolve: M = mSource, locale?: string): string {
  const n = (value: number) => formatDurationNumber(value, locale);
  if (!Number.isFinite(durationMs) || durationMs < 0) return resolve(msg`${{ ms: n(0) }}ms`);
  if (durationMs < 1_000) {
    return resolve(msg`${{ ms: n(Math.max(1, Math.round(durationMs))) }}ms`);
  }
  if (durationMs < 10_000) {
    return resolve(msg`${{ seconds: n(Math.round(durationMs / 100) / 10) }}s`);
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  // Choose the unit after rounding so 59.5 seconds never renders as "60s".
  if (totalSeconds < 60) return resolve(msg`${{ seconds: n(totalSeconds) }}s`);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours === 0) return resolve(msg`${{ minutes: n(minutes) }}m ${{ seconds: n(seconds) }}s`);
  if (minutes > 0) {
    return resolve(
      msg`${{ hours: n(hours) }}h ${{ minutes: n(minutes) }}m ${{ seconds: n(seconds) }}s`,
    );
  }
  return seconds > 0
    ? resolve(msg`${{ hours: n(hours) }}h ${{ seconds: n(seconds) }}s`)
    : resolve(msg`${{ hours: n(hours) }}h`);
}
