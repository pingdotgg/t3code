import { type TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { DEFAULT_LOCALE } from "./i18n/locales";
import { getActiveLocale, m, type MessageResolver } from "./i18n/messages";

function getTimestampFormatOptions(
  timestampFormat: TimestampFormat,
  includeSeconds: boolean,
): Intl.DateTimeFormatOptions {
  const baseOptions: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    ...(includeSeconds ? { second: "2-digit" } : {}),
  };

  if (timestampFormat === "locale") {
    return baseOptions;
  }

  return {
    ...baseOptions,
    hour12: timestampFormat === "12-hour",
  };
}

function resolveTimestampLocale(systemLocale: string | null | undefined): string | undefined {
  const tag = systemLocale?.trim();
  if (!tag) return undefined;

  try {
    // Reject structurally invalid tags; let ICU fall back for valid tags it lacks data for.
    Intl.DateTimeFormat.supportedLocalesOf([tag]);
    return tag;
  } catch {
    return undefined;
  }
}

function readHostSystemLocale(): string | null {
  if (typeof window === "undefined") return null;
  return window.desktopBridge?.getSystemLocale() ?? null;
}

const timestampLocale = resolveTimestampLocale(readHostSystemLocale());

/**
 * Intl takes date patterns from the language, but macOS writes an override region's numeric
 * dates in that region's own patterns (English in Germany: 04.05.26), so numeric dates use them.
 */
function resolveNumericLocale(locale: string | undefined): string | undefined {
  if (!locale) return locale;
  try {
    const current = new Intl.Locale(locale);
    if (!current.region) return locale;
    const regional = new Intl.Locale(`und-${current.region}`).maximize();
    if (regional.language === current.language) return locale;
    return new Intl.Locale(
      `${regional.language}-${current.region}`,
      current.hourCycle ? { hourCycle: current.hourCycle } : {},
    ).toString();
  } catch {
    return locale;
  }
}

const numericLocale = resolveNumericLocale(timestampLocale);

const WEEKDAY_INDEXES = [0, 1, 2, 3, 4, 5, 6] as const;
type WeekdayIndex = (typeof WEEKDAY_INDEXES)[number];

type LocaleWithWeekInfo = Intl.Locale & {
  readonly weekInfo?: { readonly firstDay: number };
  getWeekInfo?: () => { readonly firstDay: number };
};

/**
 * First weekday of a locale as a `Date#getDay` index (0 is Sunday), or
 * `undefined` when the runtime has no week data, so callers keep their own
 * default.
 */
function resolveWeekStartsOn(locale: string | undefined): WeekdayIndex | undefined {
  try {
    const resolved: LocaleWithWeekInfo = new Intl.Locale(
      locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    );
    // Week info counts Monday as 1 and Sunday as 7.
    const firstDay = resolved.getWeekInfo?.().firstDay ?? resolved.weekInfo?.firstDay;
    return firstDay === undefined ? undefined : WEEKDAY_INDEXES[firstDay % 7];
  } catch {
    return undefined;
  }
}

export const weekStartsOn = resolveWeekStartsOn(timestampLocale);

// A formatter keeps the default zone it was built in, so default-zone formatters run in UTC
// on the wall-clock time, which Date reads from the current zone.
function wallClockAsUtc(date: Date): Date {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
}

const timestampFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTimestampFormatter(
  timestampFormat: TimestampFormat,
  includeSeconds: boolean,
  timeZone = "UTC",
  locale = timestampLocale,
): Intl.DateTimeFormat {
  const cacheKey = `${timestampFormat}:${includeSeconds ? "seconds" : "minutes"}:${timeZone}:${locale ?? ""}`;
  const cachedFormatter = timestampFormatterCache.get(cacheKey);
  if (cachedFormatter) {
    return cachedFormatter;
  }

  const hourCycle =
    timestampFormat === "locale" && locale !== timestampLocale
      ? getTimestampFormatter(timestampFormat, includeSeconds).resolvedOptions().hourCycle
      : undefined;
  const formatter = new Intl.DateTimeFormat(locale, {
    ...getTimestampFormatOptions(timestampFormat, includeSeconds),
    ...(hourCycle === undefined ? {} : { hourCycle }),
    timeZone,
  });
  timestampFormatterCache.set(cacheKey, formatter);
  return formatter;
}

function formatTime(date: Date, timestampFormat: TimestampFormat, timeZone?: string): string {
  return timeZone
    ? getTimestampFormatter(timestampFormat, false, timeZone).format(date)
    : getTimestampFormatter(timestampFormat, false).format(wallClockAsUtc(date));
}

export function resolveHour12(timestampFormat: TimestampFormat): boolean {
  return getTimestampFormatter(timestampFormat, false).resolvedOptions().hour12 ?? false;
}

export function parseTimestampDate(isoDate: string): Date | null {
  const date = new Date(isoDate);
  return Number.isNaN(date.getTime()) ? null : date;
}

// English keeps its ordinal day-before-month form; other UI languages use their own long date.
const monthNameFormatter = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
const longDateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getLongDateFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = longDateFormatterCache.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
    longDateFormatterCache.set(locale, formatter);
  }
  return formatter;
}

function ordinalSuffix(day: number): string {
  const lastTwo = day % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return "th";
  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

export function formatChatTimestampTooltip(
  isoDate: string,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const time = formatTime(date, timestampFormat);
  const locale = getActiveLocale();
  if (locale !== DEFAULT_LOCALE) {
    const longDate = getLongDateFormatter(locale).format(wallClockAsUtc(date));
    return resolve(
      msg("{time}, {date}", { time, date: longDate, $context: "message time, then its date" }),
    );
  }
  const day = date.getDate();
  const month = monthNameFormatter.format(wallClockAsUtc(date));
  const year = date.getFullYear();
  return `${time}, ${day}${ordinalSuffix(day)} ${month} ${year}`;
}

export function formatFullTimestamp(isoDate: string, timestampFormat: TimestampFormat): string {
  return new Date(isoDate).toLocaleString(
    timestampLocale,
    timestampFormat === "locale" ? undefined : { hour12: timestampFormat === "12-hour" },
  );
}

export function formatShortTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  locale?: string,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  return getTimestampFormatter(timestampFormat, false, "UTC", locale).format(wallClockAsUtc(date));
}

const dateTimeFormatterCache = new Map<TimestampFormat, Intl.DateTimeFormat>();

export function formatDateTimeTimestamp(isoDate: string, timestampFormat: TimestampFormat): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  let formatter = dateTimeFormatterCache.get(timestampFormat);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(timestampLocale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
      ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    });
    dateTimeFormatterCache.set(timestampFormat, formatter);
  }
  return formatter.format(wallClockAsUtc(date));
}

const numericDateTimeFormatterCache = new Map<TimestampFormat, Intl.DateTimeFormat>();

/** Date and time in digits only, as the system writes them: 04.05.26, 09:05 in Germany. */
export function formatNumericDateTime(isoDate: string, timestampFormat: TimestampFormat): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  let formatter = numericDateTimeFormatterCache.get(timestampFormat);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(numericLocale, {
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "UTC",
      ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    });
    numericDateTimeFormatterCache.set(timestampFormat, formatter);
  }
  return formatter.format(wallClockAsUtc(date));
}

/** A wall-clock `H:MM` or `HH:MM` that names no date or zone, such as a daily schedule's time. */
export function formatTimeOfDay(timeOfDay: string, timestampFormat: TimestampFormat): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay);
  if (!match) return timeOfDay;
  // Default-zone formatters run in UTC, so the host zone cannot shift the wall time.
  return getTimestampFormatter(timestampFormat, false).format(
    Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])),
  );
}

const numericDateOptions: Intl.DateTimeFormatOptions = { month: "numeric", day: "numeric" };
const numericDateWithYearOptions: Intl.DateTimeFormatOptions = {
  ...numericDateOptions,
  year: "numeric",
};
const numericDateFormatter = new Intl.DateTimeFormat(numericLocale, {
  ...numericDateOptions,
  timeZone: "UTC",
});
const numericDateWithYearFormatter = new Intl.DateTimeFormat(numericLocale, {
  ...numericDateWithYearOptions,
  timeZone: "UTC",
});

interface CalendarDay {
  year: number;
  /** Days since the epoch, so differences are whole days across DST shifts. */
  index: number;
}

function calendarDay(date: Date, timeZone: string | undefined): CalendarDay {
  if (!timeZone) {
    const year = date.getFullYear();
    return { year, index: Date.UTC(year, date.getMonth(), date.getDate()) / 86_400_000 };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const year = part("year");
  return { year, index: Date.UTC(year, part("month") - 1, part("day")) / 86_400_000 };
}

function formatNumericDate(date: Date, sameYear: boolean, timeZone: string | undefined): string {
  if (!timeZone) {
    return (sameYear ? numericDateFormatter : numericDateWithYearFormatter).format(
      wallClockAsUtc(date),
    );
  }
  return new Intl.DateTimeFormat(numericLocale, {
    ...(sameYear ? numericDateOptions : numericDateWithYearOptions),
    timeZone,
  }).format(date);
}

export function formatDayAwareTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  nowMs: number = Date.now(),
  timeZone?: string,
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const time = formatTime(date, timestampFormat, timeZone);

  const today = calendarDay(new Date(nowMs), timeZone);
  const messageDay = calendarDay(date, timeZone);
  const dayDiff = today.index - messageDay.index;

  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return resolve(msg("yesterday at {time}", { time }));
  return `${formatNumericDate(date, messageDay.year === today.year, timeZone)} ${time}`;
}

/** `timeZone` overrides the system's current zone. */
export function formatUpcomingTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  nowMs: number = Date.now(),
  timeZone?: string,
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const time = formatTime(date, timestampFormat, timeZone);

  const today = calendarDay(new Date(nowMs), timeZone);
  const targetDay = calendarDay(date, timeZone);
  const dayDiff = targetDay.index - today.index;

  if (dayDiff < 0) {
    return formatDayAwareTimestamp(isoDate, timestampFormat, nowMs, timeZone, resolve);
  }
  if (dayDiff === 0) return time;
  if (dayDiff === 1) return resolve(msg("tomorrow at {time}", { time }));
  return `${formatNumericDate(date, targetDay.year === today.year, timeZone)} ${time}`;
}

/** `label` is the whole phrase ("5m ago"); `value` and `suffix` split it for styled layouts. */
type RelativeTimeParts = { value: string; suffix: string | null; label: string };
export type RelativeTimeState =
  | { status: "missing" }
  | { status: "invalid" }
  | ({ status: "relative" } & RelativeTimeParts);

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function relativeTimeUnitMs(elapsedMs: number): number {
  if (elapsedMs < HOUR_MS) return MINUTE_MS;
  if (elapsedMs < DAY_MS) return HOUR_MS;
  return DAY_MS;
}

/** Elapsed time floored to formatRelativeTime precision; equal labels yield equal values. */
export function relativeTimeElapsedMs(isoDate: string, nowMs: number = Date.now()): number | null {
  const date = parseTimestampDate(isoDate);
  if (!date) return null;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const unitMs = relativeTimeUnitMs(elapsedMs);
  return Math.floor(elapsedMs / unitMs) * unitMs;
}

export function msUntilRelativeTimeChange(
  isoDate: string,
  nowMs: number = Date.now(),
): number | null {
  const date = parseTimestampDate(isoDate);
  if (!date) return null;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const unitMs = relativeTimeUnitMs(elapsedMs);
  const nextChangeMs = date.getTime() + (Math.floor(elapsedMs / unitMs) + 1) * unitMs;
  // Delays above 2^31-1 fire immediately; cap safely and let callers reschedule.
  return Math.min(nextChangeMs - nowMs, DAY_MS);
}

const secondsLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}s", { count, $context: "seconds, abbreviated" }));
const minutesLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}m", { count, $context: "minutes, abbreviated" }));
const hoursLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}h", { count, $context: "hours, abbreviated" }));
const daysLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}d", { count, $context: "days, abbreviated" }));

function relativeElapsedLabel(elapsedMs: number, resolve: MessageResolver): string {
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return resolve(msg("just now"));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return resolve(msg("{count}m ago", { count: minutes }));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg("{count}h ago", { count: hours }));
  return resolve(msg("{count}d ago", { count: Math.floor(hours / 24) }));
}

export function formatRelativeElapsed(
  elapsedMs: number,
  resolve: MessageResolver = m,
): RelativeTimeParts {
  const label = relativeElapsedLabel(elapsedMs, resolve);
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return { value: label, suffix: null, label };
  const ago = resolve(msg("ago", { $context: "follows an elapsed time such as 5m" }));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: minutesLabel(minutes, resolve), suffix: ago, label };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: hoursLabel(hours, resolve), suffix: ago, label };
  const days = Math.floor(hours / 24);
  return { value: daysLabel(days, resolve), suffix: ago, label };
}

export function formatRelativeTime(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): RelativeTimeParts | null {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? null : formatRelativeElapsed(elapsedMs, resolve);
}

export function formatRelativeTimeLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
) {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : relativeElapsedLabel(elapsedMs, resolve);
}

export function formatElapsedDurationLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const diffMs = nowMs - date.getTime();
  if (diffMs <= 0) return resolve(msg("just now"));

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 5) return resolve(msg("just now"));
  if (seconds < 60) return secondsLabel(seconds, resolve);

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutesLabel(minutes, resolve);

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hoursLabel(hours, resolve);

  const days = Math.floor(hours / 24);
  return daysLabel(days, resolve);
}

/** Pass nowMs to match a parent-driven render tick. */
export function formatExpiresInLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const diffMs = date.getTime() - nowMs;
  if (diffMs <= 0) return resolve(msg("Expired"));

  const totalSeconds = Math.floor(diffMs / 1000);
  if (totalSeconds < 5) return resolve(msg("Expires in a moment"));
  const expiresIn = (parts: string[]) =>
    resolve(msg("Expires in {duration}", { duration: parts.join(" ") }));
  if (totalSeconds < 60) return expiresIn([secondsLabel(totalSeconds, resolve)]);

  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0
      ? expiresIn([minutesLabel(minutes, resolve)])
      : expiresIn([minutesLabel(minutes, resolve), secondsLabel(seconds, resolve)]);
  }

  if (totalSeconds < 86_400) {
    const hours = Math.floor(totalSeconds / 3600);
    const rem = totalSeconds % 3600;
    const minutes = Math.floor(rem / 60);
    const seconds = rem % 60;
    const parts = [hoursLabel(hours, resolve)];
    if (minutes > 0) parts.push(minutesLabel(minutes, resolve));
    if (seconds > 0) parts.push(secondsLabel(seconds, resolve));
    return expiresIn(parts);
  }

  const days = Math.floor(totalSeconds / 86_400);
  const remAfterDays = totalSeconds % 86_400;
  if (remAfterDays === 0) return expiresIn([daysLabel(days, resolve)]);
  const hours = Math.floor(remAfterDays / 3600);
  const rem = remAfterDays % 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem % 60;
  const parts = [daysLabel(days, resolve)];
  if (hours > 0) parts.push(hoursLabel(hours, resolve));
  if (minutes > 0) parts.push(minutesLabel(minutes, resolve));
  if (seconds > 0) parts.push(secondsLabel(seconds, resolve));
  return expiresIn(parts);
}
