import * as DateTime from "effect/DateTime";

// The locale picks the language and the device picks the 12- or 24-hour clock.
function formatClockTime(value: Date, locale: string, timeZone?: string): string {
  return value.toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
    hourCycle: new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle,
    ...(timeZone === undefined ? {} : { timeZone }),
  });
}

// A stored wall time names no date or zone, so format it in UTC where nothing can shift it.
export function formatScheduledTimeOfDay(value: string, locale: string): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  return formatClockTime(
    DateTime.toDate(DateTime.makeUnsafe(Date.UTC(2000, 0, 1, hours ?? 9, minutes ?? 0))),
    locale,
    "UTC",
  );
}

export function formatRunAtDate(value: Date, locale: string): string {
  return value.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });
}

export function formatRunAtTime(value: Date, locale: string): string {
  return formatClockTime(value, locale);
}
