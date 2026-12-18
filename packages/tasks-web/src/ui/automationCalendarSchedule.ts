import { mSource, msg, n, ordinal, part, type M } from "gt-react";

export type CalendarScheduleMode = "daily" | "weekly" | "monthly" | "custom";

export interface CalendarSchedule {
  readonly mode: CalendarScheduleMode;
  readonly time: string;
  readonly weekdays: readonly number[];
  readonly monthDay: number;
  readonly customCron: string;
}

export const WEEKDAYS = [
  { value: 1, shortLabel: msg("Mo"), label: msg("Monday") },
  { value: 2, shortLabel: msg("Tu"), label: msg("Tuesday") },
  { value: 3, shortLabel: msg("We"), label: msg("Wednesday") },
  { value: 4, shortLabel: msg("Th"), label: msg("Thursday") },
  { value: 5, shortLabel: msg("Fr"), label: msg("Friday") },
  { value: 6, shortLabel: msg("Sa"), label: msg("Saturday") },
  { value: 0, shortLabel: msg("Su"), label: msg("Sunday") },
] as const;

const WEEKDAY_ORDER = new Map<number, number>(WEEKDAYS.map((day, index) => [day.value, index]));

function parseInteger(value: string, minimum: number, maximum: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

function parseWeekdays(value: string): readonly number[] | null {
  const selected = new Set<number>();
  for (const part of value.split(",")) {
    const range = part.split("-");
    if (range.length === 1) {
      const day = parseInteger(range[0] ?? "", 0, 7);
      if (day === null) return null;
      selected.add(day === 7 ? 0 : day);
      continue;
    }
    if (range.length !== 2) return null;
    const start = parseInteger(range[0] ?? "", 0, 7);
    const end = parseInteger(range[1] ?? "", 0, 7);
    if (start === null || end === null || start > end) return null;
    for (let day = start; day <= end; day += 1) selected.add(day === 7 ? 0 : day);
  }
  return [...selected].sort(
    (left, right) => (WEEKDAY_ORDER.get(left) ?? 0) - (WEEKDAY_ORDER.get(right) ?? 0),
  );
}

function timeFromParts(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function calendarScheduleFromCron(cron: string): CalendarSchedule {
  const fallback: CalendarSchedule = {
    mode: "custom",
    time: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    monthDay: 1,
    customCron: cron,
  };
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return fallback;
  const [minuteValue, hourValue, monthDayValue, monthValue, weekdayValue] = fields;
  const minute = parseInteger(minuteValue ?? "", 0, 59);
  const hour = parseInteger(hourValue ?? "", 0, 23);
  if (minute === null || hour === null || monthValue !== "*") return fallback;
  const time = timeFromParts(hour, minute);

  if (monthDayValue === "*" && weekdayValue === "*") {
    return { ...fallback, mode: "daily", time };
  }
  if (monthDayValue === "*") {
    const weekdays = parseWeekdays(weekdayValue ?? "");
    if (weekdays && weekdays.length > 0) {
      return { ...fallback, mode: "weekly", time, weekdays };
    }
  }
  if (weekdayValue === "*") {
    const monthDay = parseInteger(monthDayValue ?? "", 1, 31);
    if (monthDay !== null) return { ...fallback, mode: "monthly", time, monthDay };
  }
  return fallback;
}

function cronTime(time: string): { readonly hour: number; readonly minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const hour = parseInteger(match[1] ?? "", 0, 23);
  const minute = parseInteger(match[2] ?? "", 0, 59);
  return hour === null || minute === null ? null : { hour, minute };
}

export function calendarScheduleToCron(schedule: CalendarSchedule): string | null {
  if (schedule.mode === "custom") {
    const cron = schedule.customCron.trim();
    const count = cron.split(/\s+/).filter(Boolean).length;
    return count === 5 || count === 6 ? cron : null;
  }
  const time = cronTime(schedule.time);
  if (!time) return null;
  const prefix = `${time.minute} ${time.hour}`;
  if (schedule.mode === "daily") return `${prefix} * * *`;
  if (schedule.mode === "monthly") {
    if (schedule.monthDay < 1 || schedule.monthDay > 31) return null;
    return `${prefix} ${schedule.monthDay} * *`;
  }
  const weekdays = [...new Set(schedule.weekdays)].sort(
    (left, right) => (WEEKDAY_ORDER.get(left) ?? 0) - (WEEKDAY_ORDER.get(right) ?? 0),
  );
  if (weekdays.length === 0 || weekdays.some((day) => !WEEKDAY_ORDER.has(day))) return null;
  return `${prefix} * * ${weekdays.join(",")}`;
}

/**
 * The schedule in words. Components pass their `useMessages()`; without it the
 * text stays English.
 */
export function describeCalendarSchedule(schedule: CalendarSchedule, resolve: M = mSource): string {
  const { time } = schedule;
  if (schedule.mode === "custom") {
    return resolve(msg`Custom schedule · ${{ cron: schedule.customCron.trim() }}`);
  }
  if (schedule.mode === "daily") return resolve(msg`Every day at ${{ time }}`);
  if (schedule.mode === "monthly") {
    return resolve(
      msg`Monthly on the ${ordinal(
        { day: schedule.monthDay },
        {
          one: part`${n}st`,
          two: part`${n}nd`,
          few: part`${n}rd`,
          other: part`${n}th`,
        },
      )} at ${{ time }}`,
    );
  }
  const labels = WEEKDAYS.filter((day) => schedule.weekdays.includes(day.value)).map((day) =>
    resolve(day.shortLabel),
  );
  if (labels.length === 7) return resolve(msg`Every week on every day at ${{ time }}`);
  return resolve(msg`Every week on ${{ days: labels.join(", ") }} at ${{ time }}`);
}

export function describeCron(cron: string, resolve: M = mSource): string {
  return describeCalendarSchedule(calendarScheduleFromCron(cron), resolve);
}
