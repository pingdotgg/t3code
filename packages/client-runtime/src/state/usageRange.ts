// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
// oxlint-disable effecttsgo/global-date -- The calendar controls work with local Date objects outside an Effect runtime.
import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { makeWindow } from "@t3tools/shared/usageFormat";

/** A custom window of whole days, both ends included, as YYYY-MM-DD in the local zone. */
export interface UsageDayRange {
  readonly sinceDay: string;
  readonly untilDay: string;
}

/** Longest custom range, so the daily chart and breakdown stay readable. */
export const MAX_RANGE_DAYS = 366;

export function dayString(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function parseDay(day: string) {
  const [year = 1970, month = 1, dayOfMonth = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  return new Date(year, month - 1, dayOfMonth);
}

export function daysBetween(since: Date, until: Date) {
  return Math.round((until.getTime() - since.getTime()) / 86_400_000) + 1;
}

/**
 * The usage window for a custom range. A single day reads hour by hour, like Past 24h; longer
 * ranges read day by day.
 */
export function makeRangeWindow(range: UsageDayRange, now = new Date()): UsageSummaryInput {
  const { timeZone } = makeWindow(1, now);
  const sinceDay = UsageDay.make(range.sinceDay);
  const untilDay = UsageDay.make(range.untilDay);
  if (range.sinceDay !== range.untilDay) return { sinceDay, untilDay, timeZone, resolution: "day" };
  const start = parseDay(range.sinceDay);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const untilMs = Math.min(end.getTime(), Math.floor(now.getTime() / 60_000) * 60_000);
  // Hourly queries reject zero-length windows and the 25-hour day when clocks go back.
  if (untilMs <= start.getTime() || untilMs - start.getTime() > 86_400_000)
    return { sinceDay, untilDay, timeZone, resolution: "day" };
  return {
    sinceDay,
    untilDay,
    timeZone,
    resolution: "hour",
    sinceTime: start.toISOString(),
    untilTime: new Date(untilMs).toISOString(),
  };
}

export function usageCalendar(month: string, start: string | null, today: string, locale: string) {
  const date = parseDay(month);
  const year = date.getFullYear();
  const index = date.getMonth();
  const first = new Date(year, index, 1);
  const previous = dayString(new Date(year, index - 1, 1));
  const next = dayString(new Date(year, index + 1, 1));
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const full = new Intl.DateTimeFormat(locale, { dateStyle: "full" });
  const anchor = start ? parseDay(start) : null;
  const offset = first.getDay();
  const count = new Date(year, index + 1, 0).getDate();
  const weeks = Array.from({ length: Math.ceil((offset + count) / 7) }, (_, week) =>
    Array.from({ length: 7 }, (_, column) => {
      const number = week * 7 + column - offset + 1;
      if (number < 1 || number > count) return null;
      const value = new Date(year, index, number);
      const day = dayString(value);
      const valid =
        day <= today && (!anchor || Math.abs(daysBetween(value, anchor) - 1) < MAX_RANGE_DAYS);
      return { day, number, valid, label: full.format(value) };
    }),
  );
  return {
    label: new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(first),
    previous,
    next: next <= today ? next : null,
    weekdays: Array.from({ length: 7 }, (_, column) =>
      weekday.format(new Date(year, index, 1 - offset + column)),
    ),
    weeks,
  };
}

export function selectUsageDay(start: string, day: string): UsageDayRange {
  return start <= day ? { sinceDay: start, untilDay: day } : { sinceDay: day, untilDay: start };
}

export function usageWindowSelection(period: number | UsageDayRange) {
  return typeof period === "number"
    ? { days: period, window: makeWindow(period, undefined, period === 1 ? "hour" : "day") }
    : { days: null, window: makeRangeWindow(period) };
}

export function calendarSelection(range: UsageDayRange) {
  return { month: range.untilDay, today: dayString(new Date()), start: null as string | null };
}

export function formatDayRange(range: UsageDayRange, locale: string) {
  const format = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const since = format.format(parseDay(range.sinceDay));
  return range.sinceDay === range.untilDay
    ? since
    : `${since} – ${format.format(parseDay(range.untilDay))}`;
}
