import { formatHourShort } from "@t3tools/shared/usageFormat";

const HOUR_MS = 60 * 60 * 1000;

/** Hour in the UI language, with the zone name on a repeated fall-back hour like the shared one. */
export function usageAxisHourLabel(
  hourStart: string,
  locale: string,
  is24Hour: boolean,
  timeZone?: string,
): string {
  if (locale.startsWith("en")) return formatHourShort(hourStart, timeZone, !is24Hour, locale);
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
