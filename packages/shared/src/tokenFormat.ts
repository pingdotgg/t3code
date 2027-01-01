const TOKEN_SUFFIXES = ["K", "M", "B", "T"] as const;
const MAX_CACHED_FORMATTERS = 32;
const formatterCache = new Map<string, Intl.NumberFormat>();

function numberFormatter(locale: string, maximumFractionDigits: number): Intl.NumberFormat {
  const key = `${locale}\0${maximumFractionDigits}`;
  let formatter = formatterCache.get(key);
  if (formatter === undefined) {
    if (formatterCache.size >= MAX_CACHED_FORMATTERS) {
      formatterCache.clear();
    }
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits });
    formatterCache.set(key, formatter);
  }
  return formatter;
}

function fractionDigits(value: number): number {
  const abs = Math.abs(value);
  return abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
}

export function formatTokens(value: number, locale = "en-US"): string {
  const roundedInt = Math.round(value);
  if (Math.abs(roundedInt) < 1e3) {
    return numberFormatter(locale, 0).format(roundedInt === 0 ? 0 : roundedInt);
  }
  let unit = 0;
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(value) / 1e3 ** (unit + 1) >= 999.5 && unit < TOKEN_SUFFIXES.length - 1) {
    unit += 1;
  }
  const digits = fractionDigits(value / 1e3 ** (unit + 1));
  // Round the count itself half-up: toFixed rounds the binary value, and Hermes on iOS
  // rounds Intl.NumberFormat half-even.
  const rounded =
    (Math.sign(value) * Math.round(Math.abs(value) / 10 ** (3 * (unit + 1) - digits))) /
    10 ** digits;
  return `${numberFormatter(locale, digits).format(rounded)}${TOKEN_SUFFIXES[unit]}`;
}
