import * as DateTime from "effect/DateTime";

const whole = new Intl.NumberFormat("en");
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat("en", { style: "currency", currency: "USD" });
const compactUsd = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});
const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });

export const formatCount = (value: number) => whole.format(value);
export const formatTokens = (value: number) => compact.format(value);
/** What rounds to nothing is still not free. */
export const formatUsd = (micros: number) =>
  micros > 0 && micros < 5_000 ? "<$0.01" : usd.format(micros / 1_000_000);
export const formatDay = (date: string) =>
  day.format(DateTime.toEpochMillis(DateTime.makeUnsafe(date)));

const usdTick = (micros: number) =>
  micros >= 10_000_000_000 ? compactUsd.format(micros / 1_000_000) : usdAxis(micros / 1_000_000);
/** Whole dollars without cents, and as many decimals as a smaller amount needs. */
const usdAxis = (dollars: number) =>
  new Intl.NumberFormat("en", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Number.isInteger(dollars) ? 0 : 2,
    maximumFractionDigits: 6,
  }).format(dollars);

export const METRICS = [
  { key: "turnCount", label: "Turns", format: formatCount, tick: formatTokens },
  { key: "totalTokens", label: "Tokens", format: formatCount, tick: formatTokens },
  {
    key: "estimatedCostUsdMicros",
    label: "Estimated cost",
    format: formatUsd,
    tick: usdTick,
  },
] as const;
export type Metric = (typeof METRICS)[number];

/** Round steps from zero to the first one that `max` fits under. */
export const axisTicks = (max: number): ReadonlyArray<number> => {
  if (max <= 0) return [0];
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  // Every count is whole, so no step is smaller than one.
  const step = Math.max(1, [1, 2, 5, 10].find((times) => times * power >= rough)! * power);
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => index * step);
};
