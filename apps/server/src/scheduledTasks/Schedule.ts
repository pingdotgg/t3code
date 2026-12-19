import { MIN_SCHEDULED_TASK_INTERVAL_MS, type ScheduledTaskSchedule } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MINUTE_MS = 60_000;

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function effectiveIntervalMs(everyMs: number): number {
  return Math.max(everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
}

export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  intervalDueAt?: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    const runAt = DateTime.make(schedule.runAt);
    return Option.isSome(runAt) &&
      DateTime.toEpochMillis(runAt.value) > DateTime.toEpochMillis(from)
      ? runAt.value
      : null;
  }
  if (schedule.type === "interval") {
    // Intervals advance elapsed time, including across daylight-saving changes.
    const interval = effectiveIntervalMs(schedule.everyMs);
    if (intervalDueAt === undefined) return DateTime.addDuration(from, interval);
    // Count from the slot that was due, so a late poll or a slow dispatch does not push
    // every later occurrence back; slots that already passed are skipped.
    const elapsed = DateTime.toEpochMillis(from) - DateTime.toEpochMillis(intervalDueAt);
    if (elapsed < 0) return intervalDueAt;
    return DateTime.addDuration(from, interval - (elapsed % interval));
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const weekdays = selection(schedule.weekdays);
  const monthDays = selection(schedule.monthDays);
  const months = selection(schedule.months);
  const { year, month, day } = DateTime.toParts(from);
  // Step through calendar days in UTC, where no DST gap can push a day onto the next one.
  const fromDay = DateTime.makeUnsafe({ year, month, day });
  for (let offset = -1; offset <= MAX_LOOKAHEAD_DAYS; offset += 1) {
    const targetDay = DateTime.add(fromDay, { days: offset });
    const parts = DateTime.toParts(targetDay);
    if (months !== null && !months.has(parts.month)) continue;
    if (weekdays !== null && !weekdays.has(parts.weekDay)) continue;
    if (monthDays !== null && !matchesMonthDay(monthDays, targetDay)) continue;
    // Set day and time together so the zone resolves once, for the final wall time: an
    // intermediate time in a DST gap could shift the weekday, and keeping the offset of
    // `from` would pick the repeated fall-back hour twice.
    const candidate = DateTime.mutate(from, (date) => {
      date.setUTCDate(date.getUTCDate() + offset);
      date.setUTCHours(time.hour, time.minute, 0, 0);
    });
    if (DateTime.toEpochMillis(candidate) <= DateTime.toEpochMillis(from)) continue;
    return candidate;
  }
  return null;
}

// One month filter can put the next run a year away, and a weekday filter can
// push it up to six days further.
const MAX_LOOKAHEAD_DAYS = 366 + 6;

function selection(values: ReadonlyArray<number> | undefined): ReadonlySet<number> | null {
  return values && values.length > 0 ? new Set(values) : null;
}

function matchesMonthDay(monthDays: ReadonlySet<number>, date: DateTime.DateTime): boolean {
  const { day } = DateTime.toParts(date);
  if (monthDays.has(day)) return true;
  // A day the month doesn't have runs on its last day, so 31 means "month end".
  const lastDay = DateTime.toParts(DateTime.endOf(date, "month")).day;
  return day === lastDay && [...monthDays].some((monthDay) => monthDay > lastDay);
}

type FixedTimeSchedule = Extract<ScheduledTaskSchedule, { readonly type: "fixed_time" }>;

/**
 * Omitted month days and months keep the stored ones, so a client that predates them can re-save
 * a task without clearing them. An empty list clears, and chosen weekdays replace month days.
 */
export function withStoredCalendar(
  schedule: FixedTimeSchedule,
  stored: ScheduledTaskSchedule | undefined,
): FixedTimeSchedule {
  const { monthDays: inputMonthDays, months: inputMonths, ...rest } = schedule;
  const previous = stored?.type === "fixed_time" ? stored : undefined;
  const monthDays = inputMonthDays ?? (schedule.weekdays?.length ? undefined : previous?.monthDays);
  const months = inputMonths ?? previous?.months;
  return {
    ...rest,
    ...(monthDays?.length ? { monthDays } : {}),
    ...(months?.length ? { months } : {}),
  };
}

/** Normalizes a selection where none and all mean the same thing: no filter. */
function selectionKey(values: ReadonlyArray<number> | undefined, all: number): string {
  const unique = [...new Set(values ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === all) return "all";
  return unique.join(",");
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return (
      b.type === "interval" && effectiveIntervalMs(a.everyMs) === effectiveIntervalMs(b.everyMs)
    );
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (b.type !== "fixed_time") return false;
  // Compare parsed times so padded-hour edits do not reschedule pending runs.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    selectionKey(a.weekdays, 7) === selectionKey(b.weekdays, 7) &&
    selectionKey(a.monthDays, 31) === selectionKey(b.monthDays, 31) &&
    selectionKey(a.months, 12) === selectionKey(b.months, 12)
  );
}

const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}

/**
 * The fixed-time slot that `now` is no more than the grace period past, if any. A server
 * back after missing one slot can still be on time for a later one.
 */
export function currentFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  now: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time") return null;
  // The search starts after `from`, so start just before the earliest slot still on time.
  const slot = nextScheduledRunAt(
    schedule,
    DateTime.subtract(now, { milliseconds: MISSED_FIXED_TIME_GRACE_MS + 1 }),
  );
  return slot !== null && DateTime.toEpochMillis(slot) <= DateTime.toEpochMillis(now) ? slot : null;
}
