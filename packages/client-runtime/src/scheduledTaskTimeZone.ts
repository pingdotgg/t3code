import * as DateTime from "effect/DateTime";

export function toDateTimeLocalValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// The device's time zone can change between showing the local input and saving it.
export function scheduledRunAtDraft(iso?: string) {
  if (!iso) return { runAt: "", savedRunAt: null };
  const runAt = toDateTimeLocalValue(DateTime.toDateUtc(DateTime.makeUnsafe(iso)));
  return { runAt, savedRunAt: { iso, local: runAt } };
}

export function nextLocalHour(now: number): Date {
  const next = DateTime.toDate(DateTime.makeUnsafe(now));
  const offset = next.getTimezoneOffset();
  next.setHours(next.getHours() + 1, 0, 0, 0);
  // A repeated local hour can resolve to its earlier, already past occurrence.
  if (next.getTime() <= now) {
    next.setUTCMinutes(next.getUTCMinutes() + offset - next.getTimezoneOffset());
  }
  // A partial-hour DST gap can normalize a nonexistent 02:00 to 02:30.
  if (next.getMinutes() !== 0) next.setMinutes(60, 0, 0);
  return next;
}

const zoneNameFormats = new Map<string, Intl.DateTimeFormat>();

/**
 * Short label for the server zone a fixed-time schedule runs in. With a run time it names
 * that instant's offset (PST/PDT); without one it uses the generic name (PT).
 */
export function scheduleTimeZoneLabel(
  timeZone: string | undefined,
  runAt?: string | null,
): string | undefined {
  if (timeZone === undefined) return undefined;
  if (timeZone === "Etc/UTC" || timeZone === "UTC" || timeZone === "GMT") return "UTC";
  const timeZoneName = runAt ? "short" : "shortGeneric";
  const key = `${timeZoneName} ${timeZone}`;
  try {
    let format = zoneNameFormats.get(key);
    if (format === undefined) {
      format = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName });
      zoneNameFormats.set(key, format);
    }
    return format
      .formatToParts(runAt ? DateTime.toEpochMillis(DateTime.makeUnsafe(runAt)) : undefined)
      .find((part) => part.type === "timeZoneName")?.value;
  } catch {
    return undefined;
  }
}

export function scheduledTaskClockMinutes(value: string): number | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function isIntervalWindowRange(start: string, end: string): boolean {
  const from = scheduledTaskClockMinutes(start);
  const to = scheduledTaskClockMinutes(end);
  return from !== null && to !== null && to > from;
}

export function intervalWindowFromDraft(start: string, end: string, days: Iterable<number>) {
  const weekdays = [...new Set(days)].sort((a, b) => a - b);
  if (
    !isIntervalWindowRange(start, end) ||
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  )
    return null;
  return { start: start.trim(), end: end.trim(), ...(weekdays.length === 7 ? {} : { weekdays }) };
}
