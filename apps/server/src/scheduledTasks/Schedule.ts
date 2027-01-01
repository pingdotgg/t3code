import {
  MAX_START_TIME_INTERVAL_MS,
  scheduledTaskEffectiveIntervalMs,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** Its slots are times of day in the server's zone, not a duration after the last one. */
function runsAtClockTimes(schedule: ScheduledTaskSchedule): boolean {
  return (
    schedule.type === "fixed_time" ||
    (schedule.type === "interval" && schedule.startTime !== undefined)
  );
}

/**
 * Counts slots on the wall clock and starts over at `startTime` each day, so every day has the
 * same run times, also when the interval does not divide a day or a clock change falls between.
 */
function nextSlotFromStartTime(
  everyMs: number,
  startTime: string,
  from: DateTime.DateTime,
): DateTime.DateTime | null {
  const time = parseTimeOfDay(startTime);
  if (time === null) return null;
  const interval = Math.min(scheduledTaskEffectiveIntervalMs(everyMs), MAX_START_TIME_INTERVAL_MS);
  const startMs = time.hour * HOUR_MS + time.minute * MINUTE_MS;
  const wallMs = (at: DateTime.DateTime) => DateTime.withDate(at, (date) => date.getTime());
  const sinceStart = (wall: number) => (((wall - startMs) % DAY_MS) + DAY_MS) % DAY_MS;
  const slotAfter = (wall: number) => {
    const since = sinceStart(wall);
    return wall - since + Math.min((Math.floor(since / interval) + 1) * interval, DAY_MS);
  };
  const fromWall = wallMs(from);
  let wall = slotAfter(fromWall);
  if (HOUR_MS % interval === 0) {
    // The repeated hour needs its runs too, so count elapsed time while that stays on the slots.
    const next = DateTime.addDuration(from, wall - fromWall);
    if (sinceStart(wallMs(next)) % interval === 0) return next;
  }
  let shifted: DateTime.DateTime | null = null;
  for (; ; wall = slotAfter(wall)) {
    const next = DateTime.mutate(from, (date) => {
      date.setTime(wall);
    });
    // `from` is in the repeated hour and this slot had its turn the first time around.
    if (DateTime.toEpochMillis(next) <= DateTime.toEpochMillis(from)) continue;
    if (wallMs(next) !== wall) {
      // The clock skips this slot. It runs late, unless another slot comes before that.
      shifted ??= next;
      continue;
    }
    return shifted !== null && DateTime.toEpochMillis(shifted) < DateTime.toEpochMillis(next)
      ? shifted
      : next;
  }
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
    if (schedule.startTime !== undefined) {
      return nextSlotFromStartTime(schedule.everyMs, schedule.startTime, from);
    }
    // Intervals advance elapsed time, including across daylight-saving changes.
    const interval = scheduledTaskEffectiveIntervalMs(schedule.everyMs);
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

// The widest gap between two zones, from UTC-12 to UTC+14.
const MAX_ZONE_SHIFT_MS = 26 * HOUR_MS;

/**
 * Where a clock-time slot saved in another time zone belongs in the zone of `now`: the
 * scheduled time nearest to it, so the runs before and after stay about half the usual gap
 * away or more. Null when the slot already fits this zone, or when it should stand because the
 * nearest time has passed or is another occurrence.
 */
export function rezonedSlot(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  now: DateTime.Zoned,
): DateTime.DateTime | null {
  if (!runsAtClockTimes(schedule)) return null;
  const slotMs = DateTime.toEpochMillis(slot);
  const gapMs =
    schedule.type === "interval" ? scheduledTaskEffectiveIntervalMs(schedule.everyMs) : DAY_MS / 2;
  let nearest = nextScheduledRunAt(
    schedule,
    DateTime.setZone(DateTime.makeUnsafe(slotMs - gapMs), now.zone),
  );
  // The gap before a start time can be shorter than the interval, so compare the slots themselves.
  while (schedule.type === "interval" && nearest !== null) {
    const later = nextScheduledRunAt(schedule, nearest);
    const distance = (at: DateTime.DateTime) => Math.abs(DateTime.toEpochMillis(at) - slotMs);
    if (later === null || distance(later) > distance(nearest)) break;
    nearest = later;
  }
  if (nearest === null) return null;
  const nearestMs = DateTime.toEpochMillis(nearest);
  return nearestMs !== slotMs &&
    nearestMs > DateTime.toEpochMillis(now) &&
    nearestMs - slotMs <= MAX_ZONE_SHIFT_MS
    ? nearest
    : null;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

/** Compares parsed times so padded-hour edits do not reschedule pending runs. */
function isSameTimeOfDay(a: string, b: string): boolean {
  const aTime = parseTimeOfDay(a);
  const bTime = parseTimeOfDay(b);
  return (
    aTime !== null && bTime !== null && aTime.hour === bTime.hour && aTime.minute === bTime.minute
  );
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return (
      b.type === "interval" &&
      scheduledTaskEffectiveIntervalMs(a.everyMs) === scheduledTaskEffectiveIntervalMs(b.everyMs) &&
      (a.startTime === undefined || b.startTime === undefined
        ? a.startTime === b.startTime
        : isSameTimeOfDay(a.startTime, b.startTime))
    );
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (b.type !== "fixed_time") return false;
  return (
    isSameTimeOfDay(a.timeOfDay, b.timeOfDay) && weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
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
 * Where a slot belongs when the clock that saved it at `savedAt` turned out to be ahead of
 * `now`. Null when the slot stands. A slot more than one plain interval away proves that by
 * itself; a clock time further away can also come from another time zone.
 */
function slotSavedAhead(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  savedAt: DateTime.DateTime | undefined,
  now: DateTime.DateTime,
  lastRunAt?: DateTime.DateTime,
): DateTime.DateTime | null {
  // After a small step back, the next clock time can be the one that just ran.
  if (
    (schedule.type !== "interval" || schedule.startTime !== undefined) &&
    (savedAt === undefined ||
      DateTime.toEpochMillis(savedAt) - DateTime.toEpochMillis(now) <= MISSED_FIXED_TIME_GRACE_MS)
  ) {
    return null;
  }
  let next = nextScheduledRunAt(schedule, now);
  // A clock time that already ran stays used, whichever clock it ran on.
  if (next !== null && runsAtClockTimes(schedule) && lastRunAt !== undefined) {
    const sinceSlotMs = DateTime.toEpochMillis(lastRunAt) - DateTime.toEpochMillis(next);
    if (sinceSlotMs >= 0 && sinceSlotMs <= MISSED_FIXED_TIME_GRACE_MS) {
      next = nextScheduledRunAt(schedule, next);
    }
  }
  return next !== null && DateTime.toEpochMillis(next) < DateTime.toEpochMillis(slot) ? next : null;
}

// Longer than any poll interval, and shorter than a step back that moves a fixed time.
const CLOCK_RETURN_MS = MINUTE_MS;

/**
 * Corrects slots after the clock steps back. Nothing tells whether the clock was ahead before
 * the step or is behind after it, so a corrected slot is remembered and comes back when the
 * clock jumps forward again to where it was. Call `observe` once per poll, before `correct`.
 */
export const makeSlotCorrections = () => {
  type Correction = {
    readonly slotMs: number;
    readonly original: DateTime.DateTime;
    readonly savedAtMs: number;
  };
  let seenMs: number | undefined;
  let latestMs = -Infinity;
  const corrections = new Map<string, Correction>();
  const returning = new Map<string, Correction>();
  return {
    observe: (nowMs: number) => {
      const jumped = seenMs !== undefined && nowMs - seenMs > CLOCK_RETURN_MS;
      seenMs = nowMs;
      latestMs = Math.max(latestMs, nowMs);
      returning.clear();
      for (const [id, correction] of corrections) {
        if (correction.savedAtMs > nowMs) continue;
        corrections.delete(id);
        if (jumped) returning.set(id, correction);
      }
      return { behind: nowMs < latestMs, returned: returning.size > 0 };
    },
    /** The slot to save instead of `slot`, or null when it stands. */
    correct: (
      id: string,
      schedule: ScheduledTaskSchedule,
      slot: DateTime.DateTime,
      now: DateTime.DateTime,
      savedAt: DateTime.DateTime | undefined,
      lastRunAt?: DateTime.DateTime,
    ): DateTime.DateTime | null => {
      const slotMs = DateTime.toEpochMillis(slot);
      const back = returning.get(id);
      if (back?.slotMs === slotMs) return back.original;
      const corrected = slotSavedAhead(schedule, slot, savedAt, now, lastRunAt);
      if (corrected === null) return null;
      const correctedMs = DateTime.toEpochMillis(corrected);
      const earlier = corrections.get(id);
      corrections.set(id, {
        ...(earlier?.slotMs === slotMs
          ? earlier
          : {
              original: slot,
              // Without a save time this is an interval, saved at most one interval before its slot.
              savedAtMs:
                savedAt === undefined
                  ? slotMs - (correctedMs - DateTime.toEpochMillis(now))
                  : DateTime.toEpochMillis(savedAt),
            }),
        slotMs: correctedMs,
      });
      return corrected;
    },
  };
};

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
