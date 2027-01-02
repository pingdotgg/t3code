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
    const parts = format.formatToParts(
      runAt ? DateTime.toEpochMillis(DateTime.makeUnsafe(runAt)) : undefined,
    );
    // Hermes on iOS splits "GMT+1" into a "GMT" name and literals. The zone comes last in en-US.
    const start = parts.findIndex((part) => part.type === "timeZoneName");
    if (start === -1) return undefined;
    return parts
      .slice(start)
      .map((part) => part.value)
      .join("");
  } catch {
    return undefined;
  }
}
