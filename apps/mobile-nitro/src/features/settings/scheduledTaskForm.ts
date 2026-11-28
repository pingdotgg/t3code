import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6] as const;
const WEEKDAYS = [1, 2, 3, 4, 5] as const;

export type ScheduleDraft =
  | {
      readonly mode: "fixed_time";
      readonly timeOfDay: string;
      readonly weekdays: ReadonlyArray<number>;
    }
  | { readonly mode: "interval"; readonly intervalMinutes: string };

export const DEFAULT_SCHEDULE_DRAFT: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  weekdays: WEEKDAYS,
};

/** The editable draft for a timer task; one-time and webhook schedules stay as they are. */
export function scheduleDraftFor(schedule: ScheduledTask["schedule"]): ScheduleDraft | null {
  switch (schedule.type) {
    case "fixed_time":
      return {
        mode: "fixed_time",
        timeOfDay: schedule.timeOfDay,
        weekdays:
          schedule.weekdays === undefined || schedule.weekdays.length === 0
            ? EVERY_DAY
            : [...new Set(schedule.weekdays)].sort((left, right) => left - right),
      };
    case "interval":
      return {
        mode: "interval",
        intervalMinutes: String(Math.max(1, Math.round(schedule.everyMs / 60_000))),
      };
    case "once":
    case "webhook":
      return null;
  }
}

const TIME_OF_DAY = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** The schedule to save, or why the draft cannot be saved. */
export function scheduleFromDraft(
  draft: ScheduleDraft,
): { readonly schedule: ScheduledTaskUpsertSchedule } | { readonly error: string } {
  if (draft.mode === "interval") {
    const minutes = Number(draft.intervalMinutes.trim());
    if (!Number.isInteger(minutes) || minutes * 60_000 < MIN_SCHEDULED_TASK_INTERVAL_MS) {
      return { error: "Enter a whole number of minutes, at least 1." };
    }
    return { schedule: { type: "interval", everyMs: minutes * 60_000 } };
  }
  const timeOfDay = draft.timeOfDay.trim();
  if (!TIME_OF_DAY.test(timeOfDay)) return { error: "Enter a time as HH:MM, such as 09:30." };
  if (draft.weekdays.length === 0) return { error: "Pick at least one day." };
  return {
    schedule: {
      type: "fixed_time",
      timeOfDay,
      ...(draft.weekdays.length === 7 ? {} : { weekdays: [...draft.weekdays] }),
    },
  };
}

function formatInterval(everyMs: number): string {
  const minutes = Math.round(everyMs / 60_000);
  if (minutes >= 1440 && minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? "Every day" : `Every ${days} days`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
}

function formatDays(weekdays: ReadonlyArray<number> | undefined): string {
  const days = weekdays === undefined || weekdays.length === 0 ? EVERY_DAY : weekdays;
  const unique = [...new Set(days)].sort((left, right) => left - right);
  if (unique.length === 7) return "Every day";
  if (unique.join() === WEEKDAYS.join()) return "Weekdays";
  if (unique.join() === "0,6") return "Weekends";
  return unique.map((day) => WEEKDAY_NAMES[day] ?? "?").join(", ");
}

export function describeSchedule(schedule: ScheduledTask["schedule"]): string {
  switch (schedule.type) {
    case "fixed_time":
      return `${formatDays(schedule.weekdays)} at ${schedule.timeOfDay}`;
    case "interval":
      return formatInterval(schedule.everyMs);
    case "once":
      return `Once at ${new Date(schedule.runAt).toLocaleString()}`;
    case "webhook":
      return "When its webhook is called";
  }
}

export function toggleWeekday(weekdays: ReadonlyArray<number>, day: number): ReadonlyArray<number> {
  return weekdays.includes(day)
    ? weekdays.filter((entry) => entry !== day)
    : [...weekdays, day].sort((left, right) => left - right);
}

export { WEEKDAY_NAMES };
