import { formatDayShort, formatHourShort } from "@t3tools/shared/usageFormat";

import { DEFAULT_LOCALE } from "../../i18n/locales";

const HOUR_MS = 60 * 60 * 1000;

/** Month name in the UI language; English keeps the shared formatter's output. */
export function usageAxisDayLabel(day: string, locale: string): string {
  if (locale === DEFAULT_LOCALE) return formatDayShort(day);
  const [year, month, dayOfMonth] = day.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || dayOfMonth === undefined) return day;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(Date.UTC(year, month - 1, dayOfMonth));
}

/** Hour in the UI language on the phone's clock, with the zone name on a repeated fall-back hour. */
export function usageAxisHourLabel(
  hourStart: string,
  locale: string,
  is24Hour: boolean,
  timeZone?: string,
): string {
  if (locale === DEFAULT_LOCALE) return formatHourShort(hourStart, timeZone, !is24Hour);
  const instant = new Date(hourStart);
  if (Number.isNaN(instant.getTime())) return hourStart;
  const zone = timeZone === undefined ? {} : { timeZone };
  const wallHourFormat = new Intl.DateTimeFormat("en-CA", {
    ...zone,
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
  return new Intl.DateTimeFormat(locale, {
    ...zone,
    hour: "numeric",
    hourCycle: is24Hour ? "h23" : "h12",
    ...(isRepeatedHour ? { timeZoneName: "short" as const } : {}),
  }).format(instant);
}
