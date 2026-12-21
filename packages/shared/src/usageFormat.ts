// oxlint-disable effecttsgo/global-date -- Usage windows are calendar days in the viewer's zone, derived from wall-clock "now" via Intl.
import {
  UsageDay,
  type UsageProviderKind,
  type UsageResolution,
  type UsageSource,
  type UsageSummaryInput,
} from "@t3tools/contracts";

import { sourceIdentity, type DailyTotals } from "./usageMerge.ts";

let currencyFormatter: Intl.NumberFormat | undefined;
let integerFormatter: Intl.NumberFormat | undefined;

function getCurrencyFormatter(): Intl.NumberFormat {
  return (currencyFormatter ??= new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }));
}

function getIntegerFormatter(): Intl.NumberFormat {
  return (integerFormatter ??= new Intl.NumberFormat("en-US"));
}

// Clients pass their UI locale; English (and the server, which passes none) keeps en-US.
function formatLocale(locale: string | undefined): string {
  return locale === undefined || locale === "en" ? "en-US" : locale;
}

const numberFormatters = new Map<string, Intl.NumberFormat>();

function numberFormatter(locale: string, currency: boolean): Intl.NumberFormat {
  if (locale === "en-US") return currency ? getCurrencyFormatter() : getIntegerFormatter();
  const key = `${locale}:${currency}`;
  let formatter = numberFormatters.get(key);
  if (formatter === undefined) {
    formatter = currency
      ? new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })
      : new Intl.NumberFormat(locale);
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatMalformedUsageWarning(count: number): string {
  return `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`;
}

export function usageSourceMessages(
  sources: readonly UsageSource[],
  malformedWarning: (count: number) => string = formatMalformedUsageWarning,
): readonly string[] {
  const sourceKey = sourceIdentity(sources.map((source) => source.fingerprint));
  const messages = new Set<string>();
  const malformedBySource = new Map<string, number>();
  for (const source of sources) {
    if (
      source.status !== "partial" &&
      source.status !== "failed" &&
      source.fingerprint.provider !== "cursor" &&
      !(source.status === "missing" && source.malformedRecords > 0)
    ) {
      continue;
    }
    let message = source.message;
    if (source.malformedRecords > 0) {
      const key = sourceKey(source.fingerprint);
      malformedBySource.set(
        key,
        Math.max(malformedBySource.get(key) ?? 0, source.malformedRecords),
      );
      // Servers also append this warning to message; retain any preceding read failure.
      const warning = formatMalformedUsageWarning(source.malformedRecords);
      if (message?.endsWith(warning)) message = message.slice(0, -warning.length).trim();
    }
    if (message) messages.add(message);
  }
  const malformedRecords = [...malformedBySource.values()].reduce(
    (total, count) => total + count,
    0,
  );
  if (malformedRecords > 0) messages.add(malformedWarning(malformedRecords));
  return [...messages];
}

export function formatUsd(value: number, locale?: string): string {
  return numberFormatter(formatLocale(locale), true).format(value);
}

export function formatCount(value: number, locale?: string): string {
  return numberFormatter(formatLocale(locale), false).format(Math.round(value));
}

const TOKEN_SUFFIXES = ["K", "M", "B", "T"] as const;

export function formatTokens(value: number, locale?: string): string {
  if (Math.abs(Math.round(value)) < 1e3) return getIntegerFormatter().format(Math.round(value));
  let scaled = value / 1e3;
  let unit = 0;
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(Number(trim(scaled))) >= 1e3 && unit < TOKEN_SUFFIXES.length - 1) {
    scaled /= 1e3;
    unit += 1;
  }
  return `${trim(scaled, formatLocale(locale))}${TOKEN_SUFFIXES[unit]}`;
}

const tokenFormatters = new Map<string, Intl.NumberFormat>();

function tokenFormatter(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = tokenFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    tokenFormatters.set(key, formatter);
  }
  return formatter;
}

function trim(value: number, locale = "en-US"): string {
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const fixed = value.toFixed(digits).replace(/\.0+$/, "");
  if (locale === "en-US") return fixed;
  return tokenFormatter(locale, fixed.includes(".") ? digits : 0).format(Number(fixed));
}

const percentFormatters = new Map<string, Intl.NumberFormat>();

function percentFormatter(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = percentFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      style: "percent",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    percentFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatPercent(share: number, digits = 1, locale?: string): string {
  const format = (percent: number) =>
    percentFormatter(formatLocale(locale), digits).format(Number(percent.toFixed(digits)) / 100);
  const percent = share * 100;
  const smallest = 10 ** -digits;
  if (percent > 0 && percent < smallest) return `<${format(smallest)}`;
  // A share short of the whole must not round up to 100%, as a nonzero one must not read 0%.
  const largest = 100 - smallest;
  if (percent < 100 && percent > largest) return `>${format(largest)}`;
  return format(percent);
}

export function formatDayShort(
  day: string,
  locale?: string,
  options?: { includeYear?: boolean },
): string {
  const [year, month, dayOfMonth] = day.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || dayOfMonth === undefined) return day;
  const includeYear = options?.includeYear === true;
  const intlLocale = formatLocale(locale);
  if (intlLocale !== "en-US") {
    const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
    return Number.isNaN(date.getTime())
      ? day
      : dateTimeFormatter(intlLocale, {
          timeZone: "UTC",
          month: "short",
          day: "numeric",
          ...(includeYear ? { year: "numeric" as const } : {}),
        }).format(date);
  }
  const MONTHS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const base = `${MONTHS[month - 1] ?? ""} ${dayOfMonth}`;
  return includeYear ? `${base}, ${year}` : base;
}

export function enumerateDays(sinceDay: string, untilDay: string): readonly string[] {
  const days: string[] = [];
  const start = Date.parse(`${sinceDay}T00:00:00Z`);
  const end = Date.parse(`${untilDay}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return days;

  for (let cursor = start; cursor <= end; cursor += 86_400_000) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

const HOUR_MS = 60 * 60 * 1000;

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function dateTimeFormatter(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  if (options.timeZone === undefined) return new Intl.DateTimeFormat(locale, options);
  const key = JSON.stringify([locale, options]);
  let formatter = dateTimeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, options);
    if (dateTimeFormatters.size >= 16) dateTimeFormatters.clear();
    dateTimeFormatters.set(key, formatter);
  }
  return formatter;
}

export function enumerateHourStarts(sinceTime: string, untilTime: string): readonly string[] {
  const starts: string[] = [];
  const start = Date.parse(sinceTime);
  const end = Date.parse(untilTime);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return starts;

  for (let cursor = start; cursor < end; cursor += HOUR_MS) {
    starts.push(new Date(cursor).toISOString());
  }
  return starts;
}

function hourOptions(hour12: boolean): Intl.DateTimeFormatOptions {
  return hour12 ? { hour: "numeric", hour12: true } : { hour: "2-digit", hourCycle: "h23" };
}

function formatHour(formatter: Intl.DateTimeFormat, date: Date, hour12: boolean): string {
  if (hour12) return formatter.format(date);
  // Rolling buckets can start between whole hours, but their labels always name the hour.
  return formatter
    .formatToParts(date)
    .map((part) => (part.type === "hour" ? `${part.value}:00` : part.value))
    .join("");
}

/**
 * Repeated wall-clock hours during a fall-back transition include their short zone name so the
 * two distinct buckets remain distinguishable.
 */
export function formatHourShort(
  hourStart: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
): string {
  const instant = new Date(hourStart);
  if (Number.isNaN(instant.getTime())) return hourStart;
  const options = timeZone === undefined ? {} : { timeZone };
  const intlLocale = formatLocale(locale);
  const hourFormat = dateTimeFormatter(intlLocale, {
    ...options,
    ...hourOptions(hour12),
  });
  const wallHourFormat = dateTimeFormatter("en-CA", {
    ...options,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const wallHour = wallHourFormat.format(instant);
  const isRepeatedHour = [-HOUR_MS, HOUR_MS].some(
    (offset) => wallHourFormat.format(new Date(instant.getTime() + offset)) === wallHour,
  );

  if (!isRepeatedHour) return formatHour(hourFormat, instant, hour12);
  const zonedHourFormat = dateTimeFormatter(intlLocale, {
    ...options,
    ...hourOptions(hour12),
    timeZoneName: "short",
  });
  return formatHour(zonedHourFormat, instant, hour12);
}

export function formatDateTimeShort(
  instant: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return instant;
  const dateHourFormat = dateTimeFormatter(formatLocale(locale), {
    ...(timeZone === undefined ? {} : { timeZone }),
    month: "short",
    day: "numeric",
    ...hourOptions(hour12),
  });
  return formatHour(dateHourFormat, date, hour12);
}

export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  relativeDay: (hour: string, daysAgo: 0 | 1) => string = (hour, daysAgo) =>
    daysAgo === 0 ? `${hour} today` : `${hour} yesterday`,
  locale?: string,
): string {
  const instant = new Date(hourStart);
  const reference = new Date(relativeTo);
  if (Number.isNaN(instant.getTime()) || Number.isNaN(reference.getTime())) {
    return formatDateTimeShort(hourStart, timeZone, hour12, locale);
  }

  const dayFormat = dateTimeFormatter("en-CA", {
    ...(timeZone === undefined ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const instantDay = Date.parse(`${dayFormat.format(instant)}T00:00:00Z`);
  const referenceDay = Date.parse(`${dayFormat.format(reference)}T00:00:00Z`);
  const calendarDaysAgo = Math.round((referenceDay - instantDay) / (24 * HOUR_MS));
  const hour = formatHourShort(hourStart, timeZone, hour12, locale);

  if (calendarDaysAgo === 0 || calendarDaysAgo === 1) return relativeDay(hour, calendarDaysAgo);
  return formatDateTimeShort(hourStart, timeZone, hour12, locale);
}

/** Window length meaning "every available day"; not a literal day count. */
export const ALL_TIME_DAYS = 0 as const;

/**
 * Sentinel start for All time requests. Earlier than any plausible T3 usage record, safely
 * representable (years 0000-0099 would misparse in JS Date), and clamped to the earliest
 * recorded day for display, so it is never shown as an arbitrary multi-decade range.
 */
export const ALL_TIME_SINCE_DAY = "1999-01-01";

/**
 * Long daily windows show at most this many chart/breakdown columns; consecutive days are
 * aggregated into groups keyed by their first day. Totals elsewhere stay per-record exact.
 */
export const USAGE_MAX_CHART_PERIODS = 180 as const;

export function makeWindow(
  days: number,
  now = new Date(),
  resolution: UsageResolution = "day",
): UsageSummaryInput {
  let timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let format: Intl.DateTimeFormat;
  try {
    format = dateTimeFormatter("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    timeZone = "UTC";
    format = dateTimeFormatter("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  const untilDay = format.format(now);
  if (resolution === "hour") {
    const untilTimeMs = Math.floor(now.getTime() / 60_000) * 60_000;
    const sinceTimeMs = untilTimeMs - 24 * HOUR_MS;
    const sinceTime = new Date(sinceTimeMs);
    const untilTime = new Date(untilTimeMs);
    return {
      sinceDay: UsageDay.make(format.format(sinceTime)),
      untilDay: UsageDay.make(format.format(untilTime)),
      timeZone,
      resolution,
      sinceTime: sinceTime.toISOString(),
      untilTime: untilTime.toISOString(),
    };
  }
  if (days <= 0) {
    // All time: one request spanning every retained record; retention is a server setting.
    return {
      sinceDay: UsageDay.make(ALL_TIME_SINCE_DAY),
      untilDay: UsageDay.make(untilDay),
      timeZone,
      resolution,
    };
  }
  // Use calendar arithmetic in UTC; fixed millisecond subtraction crosses DST days incorrectly.
  const [year = 0, month = 1, dayOfMonth = 1] = untilDay
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  const start = new Date(Date.UTC(year, month - 1, dayOfMonth - (days - 1)));
  return {
    sinceDay: UsageDay.make(start.toISOString().slice(0, 10)),
    untilDay: UsageDay.make(untilDay),
    timeZone,
    resolution,
  };
}

function addDailyTotals(
  target: {
    costUsd: number;
    totalTokens: number;
    byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
  },
  entry: DailyTotals | undefined,
): void {
  if (entry === undefined) return;
  target.costUsd += entry.costUsd;
  target.totalTokens += entry.totalTokens;
  for (const [provider, value] of entry.byProvider) {
    const current = target.byProvider.get(provider);
    target.byProvider.set(provider, {
      costUsd: (current?.costUsd ?? 0) + value.costUsd,
      totalTokens: (current?.totalTokens ?? 0) + value.totalTokens,
    });
  }
}

export type DownsampledDailyTotals = DailyTotals & { readonly endDay?: string };

/**
 * Aggregates a long daily series into at most `maxPeriods` groups of consecutive days, each
 * keyed by its first day. Sums once per source day, so totals match the unaggregated series.
 */
export function downsampleDailyTotals(
  periods: readonly string[],
  daily: readonly DailyTotals[],
  maxPeriods: number = USAGE_MAX_CHART_PERIODS,
): readonly DownsampledDailyTotals[] {
  if (periods.length <= maxPeriods) return daily;
  const byDay = new Map(daily.map((entry) => [entry.day, entry]));
  const groupSize = Math.ceil(periods.length / maxPeriods);
  const groups: DownsampledDailyTotals[] = [];
  for (let start = 0; start < periods.length; start += groupSize) {
    const bucket = periods.slice(start, start + groupSize);
    const day = bucket[0]!;
    const endDay = bucket[bucket.length - 1] ?? day;
    const group: { day: string; endDay?: string; costUsd: number; totalTokens: number; byProvider: Map<any, any> } = {
      day,
      endDay: endDay !== day ? endDay : undefined,
      costUsd: 0,
      totalTokens: 0,
      byProvider: new Map(),
    };
    for (const period of bucket) {
      addDailyTotals(group, byDay.get(period));
    }
    groups.push(group as DownsampledDailyTotals);
  }
  return groups;
}
