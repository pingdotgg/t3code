import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

interface NumberSymbols {
  readonly digits: ReadonlyArray<string>;
  readonly decimal: string;
  readonly plain: boolean;
}

const symbolsByLocale = new Map<string | undefined, NumberSymbols>();

function numberSymbols(locale: string | undefined): NumberSymbols {
  let symbols = symbolsByLocale.get(locale);
  if (!symbols) {
    const format = new Intl.NumberFormat(locale, { useGrouping: false });
    const digits = Array.from({ length: 10 }, (_, digit) => format.format(digit));
    const decimal = format.format(1.5).slice(digits[1]!.length, -digits[5]!.length);
    symbols = { digits, decimal, plain: digits[0] === "0" && decimal === "." };
    symbolsByLocale.set(locale, symbols);
  }
  return symbols;
}

/**
 * Messages print a raw number as ASCII digits with a dot, so localize it first. Takes whole
 * numbers and tenths, never negative. `locale` is the app's formatting locale; `undefined`
 * follows the host's, like `Intl`. Rebuilding a timeline formats every turn's duration, so this
 * asks `Intl` for a locale's symbols once instead of formatting each number with it.
 */
export function formatTimingNumber(
  value: number,
  locale: string | undefined,
  { integerDigits = 1, fractionDigits = 0 } = {},
): string {
  const text = (fractionDigits > 0 ? value.toFixed(fractionDigits) : String(value)).padStart(
    integerDigits,
    "0",
  );
  const { digits, decimal, plain } = numberSymbols(locale);
  return plain
    ? text
    : text.replace(/[\d.]/g, (char) => (char === "." ? decimal : digits[Number(char)]!));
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
