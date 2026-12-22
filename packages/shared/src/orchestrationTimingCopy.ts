import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const numberFormats = new Map<string, Intl.NumberFormat>();

/**
 * Messages print a raw number as ASCII digits with a dot, so localize it first. `locale` is the
 * app's formatting locale; `undefined` follows the host's, like `Intl`.
 */
export function formatTimingNumber(
  value: number,
  locale: string | undefined,
  { integerDigits = 1, fractionDigits = 0 } = {},
): string {
  const key = `${locale}:${integerDigits}:${fractionDigits}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumIntegerDigits: integerDigits,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: 1,
      useGrouping: false,
    });
    numberFormats.set(key, format);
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
  return resolve(
    msg`${{ seconds: formatTimingNumber(tenths / 10, locale, { fractionDigits: 1 }) }}s`,
  );
}

/** `locale` is the app's formatting locale; `undefined` follows the host's, like `Intl`. */
export function formatDuration(
  durationMs: number,
  resolve: M = mSource,
  locale: string | undefined,
): string {
  const format = (value: number) => formatTimingNumber(value, locale);
  if (!Number.isFinite(durationMs) || durationMs < 0) return resolve(msg`${{ ms: format(0) }}ms`);
  if (durationMs < 1_000) {
    return resolve(msg`${{ ms: format(Math.max(1, Math.round(durationMs))) }}ms`);
  }
  if (durationMs < 10_000) {
    return resolve(msg`${{ seconds: format(Math.round(durationMs / 100) / 10) }}s`);
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  // Choose the unit after rounding so 59.5 seconds never renders as "60s".
  if (totalSeconds < 60) return resolve(msg`${{ seconds: format(totalSeconds) }}s`);
  const wholeHours = Math.floor(totalSeconds / 3_600);
  const wholeMinutes = Math.floor((totalSeconds % 3_600) / 60);
  const hours = format(wholeHours);
  const minutes = format(wholeMinutes);
  const seconds = format(totalSeconds % 60);
  if (wholeHours === 0) return resolve(msg`${{ minutes }}m ${{ seconds }}s`);
  if (wholeMinutes > 0) {
    return resolve(msg`${{ hours }}h ${{ minutes }}m ${{ seconds }}s`);
  }
  return totalSeconds % 60 > 0
    ? resolve(msg`${{ hours }}h ${{ seconds }}s`)
    : resolve(msg`${{ hours }}h`);
}
