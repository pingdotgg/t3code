import type { RoutineImportNote } from "@t3tools/contracts/routineImport";
import type { ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const int = (value: string, min: number, max: number) =>
  /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max ? Number(value) : null;

const step = (value: string, max: number) => {
  const match = /^\*\/(\d+)$/.exec(value);
  return match === null ? null : int(match[1]!, 1, max);
};

/** Cron weekdays as a sorted list; 7 is Sunday too. Null for anything but numbers, lists and ranges. */
function weekdays(value: string): Array<number> | null {
  const days = new Set<number>();
  for (const part of value.split(",")) {
    const [start, end] = part.split("-");
    const from = int(start ?? "", 0, 7);
    const to = end === undefined ? from : int(end, 0, 7);
    if (from === null || to === null || to < from) return null;
    for (let day = from; day <= to; day++) days.add(day % 7);
  }
  return [...days].toSorted((a, b) => a - b);
}

/**
 * The T3 schedule that runs like a five-field cron, or null when none does: T3 has daily and
 * weekly times and fixed intervals, not general cron.
 */
export function cronToSchedule(cron: string): {
  readonly schedule: ScheduledTaskUpsertSchedule;
  readonly notes: Array<RoutineImportNote>;
} | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (dayOfMonth !== "*" || month !== "*") return null;
  const everyMinutes = step(minute, 59);
  if (everyMinutes !== null && hour === "*" && dayOfWeek === "*") {
    return { schedule: { type: "interval", everyMs: everyMinutes * MINUTE_MS }, notes: [] };
  }
  const atMinute = int(minute, 0, 59);
  if (atMinute === null) return null;
  const everyHours = step(hour, 23);
  if (everyHours !== null && dayOfWeek === "*") {
    return {
      schedule: { type: "interval", everyMs: everyHours * HOUR_MS },
      notes: ["approximate_interval"],
    };
  }
  const atHour = int(hour, 0, 23);
  if (atHour === null) return null;
  const timeOfDay = `${String(atHour).padStart(2, "0")}:${String(atMinute).padStart(2, "0")}`;
  if (dayOfWeek === "*") return { schedule: { type: "fixed_time", timeOfDay }, notes: [] };
  const days = weekdays(dayOfWeek);
  if (days === null) return null;
  return {
    schedule:
      days.length === 7
        ? { type: "fixed_time", timeOfDay }
        : { type: "fixed_time", timeOfDay, weekdays: days },
    notes: [],
  };
}
