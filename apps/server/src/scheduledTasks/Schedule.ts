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
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  const fromWeekday = DateTime.toParts(from).weekDay;
  for (let offset = -1; offset <= 7; offset += 1) {
    if (weekdays !== null && !weekdays.has((fromWeekday + offset + 7) % 7)) continue;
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

const DAY_MINUTES = 24 * 60;
const MIN_ZONE_OFFSET_MINUTES = -12 * 60;
const MAX_ZONE_OFFSET_MINUTES = 14 * 60;

/**
 * Where a fixed-time slot saved in another time zone belongs in the zone of `now`: the same
 * calendar day, at the scheduled time. Null when the slot already fits this zone, or when its
 * time here has passed; the saved slot then still stands for that day's run.
 */
export function rezonedFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  now: DateTime.Zoned,
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time") return null;
  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const slotMs = DateTime.toEpochMillis(slot);
  const fitting = nextScheduledRunAt(
    schedule,
    DateTime.setZone(DateTime.makeUnsafe(slotMs - 1), now.zone),
  );
  if (fitting === null || DateTime.toEpochMillis(fitting) === slotMs) return null;

  // The old zone is not stored, but the slot was at `timeOfDay` there, which gives its offset
  // and so its day. Offsets a day apart (-11 and +13) both fit; the nearer result wins.
  const slotMinutes = Math.floor(slotMs / MINUTE_MS) % DAY_MINUTES;
  let nearest: DateTime.DateTime | null = null;
  for (
    let offset = time.hour * 60 + time.minute - slotMinutes - DAY_MINUTES;
    offset <= MAX_ZONE_OFFSET_MINUTES;
    offset += DAY_MINUTES
  ) {
    if (offset < MIN_ZONE_OFFSET_MINUTES) continue;
    const day = DateTime.toPartsUtc(DateTime.makeUnsafe(slotMs + offset * MINUTE_MS));
    if (schedule.weekdays?.length && !schedule.weekdays.includes(day.weekDay)) continue;
    const candidate = DateTime.makeZonedUnsafe(
      {
        year: day.year,
        month: day.month,
        day: day.day,
        hour: time.hour,
        minute: time.minute,
        second: 0,
        millisecond: 0,
      },
      { timeZone: now.zone, adjustForTimeZone: true },
    );
    if (
      nearest === null ||
      Math.abs(DateTime.toEpochMillis(candidate) - slotMs) <
        Math.abs(DateTime.toEpochMillis(nearest) - slotMs)
    ) {
      nearest = candidate;
    }
  }
  return nearest !== null && DateTime.isGreaterThan(nearest, now) ? nearest : null;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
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
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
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
