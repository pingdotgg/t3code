import * as DateTime from "effect/DateTime";

export interface ScheduledTaskTimeFormat {
  readonly locale: string;
  readonly hourCycle: Intl.DateTimeFormatOptions["hourCycle"];
}

/**
 * The app's language with the device's 12- or 24-hour clock. Bare "en" means US dates, so a device
 * in another English region keeps its own. Reading the device builds a formatter, which is slow on
 * Hermes: make one per screen, not per label.
 */
export function scheduledTaskTimeFormat(locale: string): ScheduledTaskTimeFormat {
  const device = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
  const keepEnglishRegion = locale === "en" && /^en(?:-|$)/i.test(device.locale);
  return { locale: keepEnglishRegion ? device.locale : locale, hourCycle: device.hourCycle };
}

// A stored wall time names no date or zone, so format it in UTC where nothing can shift it.
export function formatScheduledTimeOfDay(value: string, format: ScheduledTaskTimeFormat): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  return DateTime.toDate(
    DateTime.makeUnsafe(Date.UTC(2000, 0, 1, hours ?? 9, minutes ?? 0)),
  ).toLocaleTimeString(format.locale, {
    hour: "numeric",
    minute: "2-digit",
    hourCycle: format.hourCycle,
    timeZone: "UTC",
  });
}

export function formatRunAtDate(value: Date, format: ScheduledTaskTimeFormat): string {
  return value.toLocaleDateString(format.locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatRunAtTime(value: Date, format: ScheduledTaskTimeFormat): string {
  return value.toLocaleTimeString(format.locale, {
    hour: "numeric",
    minute: "2-digit",
    hourCycle: format.hourCycle,
  });
}
