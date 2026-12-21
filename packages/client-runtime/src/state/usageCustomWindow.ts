// oxlint-disable effecttsgo/global-date -- Custom windows use the viewer's local calendar and Intl labels, outside an Effect runtime.
import { MAX_CUSTOM_USAGE_WINDOW_MS, UsageDay, type UsageSummaryInput } from "@t3tools/contracts";

const HOUR_MS = 60 * 60 * 1_000;
const HOURS_24_MS = 24 * HOUR_MS;

export interface CustomUsageBounds {
  readonly sinceTime: string;
  readonly untilTime: string;
}

export function localDay(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function localUsageTime(date: Date): string {
  return [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

export function localUsageInstant(day: Date, time: string): Date | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const date = localDay(day);
  const instant = new Date(`${date}T${time}`);
  // Date uses the earlier instant for repeated wall times and advances through DST gaps.
  return localDay(instant) === date && localUsageTime(instant) === time ? instant : null;
}

/** Last day in `timeZone` with usage in [since, until): an end at midnight excludes that day. */
export function lastCustomChartDay(untilTime: string, timeZone: string): UsageDay {
  const dayFormat = cachedFormatter("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return UsageDay.make(dayFormat.format(new Date(Date.parse(untilTime) - 1)));
}

export function customUsageBoundsError(bounds: CustomUsageBounds, now: number) {
  const start = Date.parse(bounds.sinceTime);
  const end = Date.parse(bounds.untilTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "invalidTime";
  if (start > now || end > now) return "future";
  if (start >= end) return "order";
  if (end - start > MAX_CUSTOM_USAGE_WINDOW_MS) return "duration";
  return null;
}

export function makeCustomUsageWindow(bounds: CustomUsageBounds): UsageSummaryInput {
  const start = new Date(bounds.sinceTime);
  const end = new Date(bounds.untilTime);
  return {
    ...bounds,
    sinceDay: UsageDay.make(localDay(start)),
    untilDay: UsageDay.make(localDay(end)),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    resolution: end.getTime() - start.getTime() <= HOURS_24_MS ? "hour" : "boundedDay",
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function cachedFormatter(
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  // A formatter without a zone keeps the system zone it was created in.
  if (options.timeZone === undefined) return new Intl.DateTimeFormat(locale, options);
  const key = `${locale ?? ""}|${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, formatter);
  }
  return formatter;
}

function formatLocale(locale: string | undefined): string {
  return locale === undefined || locale === "en" ? "en-US" : locale;
}

function yearInZone(date: Date, timeZone: string | undefined): string {
  try {
    return cachedFormatter("en-CA", {
      ...(timeZone === undefined ? {} : { timeZone }),
      year: "numeric",
    }).format(date);
  } catch {
    return String(date.getFullYear());
  }
}

function formatUsageDateTime(
  instant: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
  includeYear = false,
  includeTimeZoneName = false,
): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return instant;
  const options: Intl.DateTimeFormatOptions = {
    ...(timeZone === undefined ? {} : { timeZone }),
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
    ...(hour12
      ? { hour: "numeric", minute: "2-digit", hour12: true }
      : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    ...(includeTimeZoneName ? { timeZoneName: "short" } : {}),
  };
  try {
    return cachedFormatter(formatLocale(locale), options).format(date);
  } catch {
    const { timeZone: _ignored, ...fallbackOptions } = options;
    return cachedFormatter(formatLocale(locale), fallbackOptions).format(date);
  }
}

function isRepeatedWallMinute(date: Date, timeZone: string | undefined): boolean {
  try {
    const wallFormat = cachedFormatter("en-CA", {
      ...(timeZone === undefined ? {} : { timeZone }),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const wall = wallFormat.format(date);
    // Antarctica/Troll falls back two hours; every other zone falls back by one or less.
    return [-2 * HOUR_MS, -HOUR_MS, HOUR_MS, 2 * HOUR_MS].some(
      (offset) => wallFormat.format(new Date(date.getTime() + offset)) === wall,
    );
  } catch {
    return false;
  }
}

export function formatCustomHourShort(
  hourStart: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
  now = new Date(),
): string {
  const date = new Date(hourStart);
  if (Number.isNaN(date.getTime())) return hourStart;
  const includeYear = yearInZone(date, timeZone) !== yearInZone(now, timeZone);
  const repeated = isRepeatedWallMinute(date, timeZone);
  return formatUsageDateTime(hourStart, timeZone, hour12, locale, includeYear, repeated);
}

export function formatUsageWindowBounds(
  sinceTime: string,
  untilTime: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
  now = new Date(),
): { readonly start: string; readonly end: string } {
  const startDate = new Date(sinceTime);
  const endDate = new Date(untilTime);
  const currentYear = yearInZone(now, timeZone);
  const includeYear =
    (!Number.isNaN(startDate.getTime()) && yearInZone(startDate, timeZone) !== currentYear) ||
    (!Number.isNaN(endDate.getTime()) && yearInZone(endDate, timeZone) !== currentYear);
  return {
    start: formatUsageDateTime(sinceTime, timeZone, hour12, locale, includeYear),
    end: formatUsageDateTime(untilTime, timeZone, hour12, locale, includeYear),
  };
}

const MAX_RECENT_CUSTOM_WINDOWS = 5;

export function withRecentCustomWindow(
  recent: readonly CustomUsageBounds[],
  bounds: CustomUsageBounds,
): readonly CustomUsageBounds[] {
  return [
    bounds,
    ...recent.filter(
      (entry) => entry.sinceTime !== bounds.sinceTime || entry.untilTime !== bounds.untilTime,
    ),
  ].slice(0, MAX_RECENT_CUSTOM_WINDOWS);
}
