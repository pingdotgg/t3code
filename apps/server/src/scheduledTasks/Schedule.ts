import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTaskSchedule,
  type ScheduledTask,
} from "@t3tools/contracts/scheduledTask";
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

const HALF_DAY_MS = 12 * 60 * MINUTE_MS;
// The widest gap between two zones, from UTC-12 to UTC+14.
const MAX_ZONE_SHIFT_MS = 26 * 60 * MINUTE_MS;

/**
 * Where a fixed-time slot saved in another time zone belongs in the zone of `now`: the
 * scheduled time nearest to it, so the runs before and after stay about half a day away or
 * more. Null when the slot already fits this zone, or when it should stand because the
 * nearest time has passed or is another occurrence.
 */
export function rezonedFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  now: DateTime.Zoned,
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time") return null;
  const slotMs = DateTime.toEpochMillis(slot);
  const nearest = nextScheduledRunAt(
    schedule,
    DateTime.setZone(DateTime.makeUnsafe(slotMs - HALF_DAY_MS), now.zone),
  );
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

export const CATCHUP_WINDOW_MS = 10 * MINUTE_MS;

export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > CATCHUP_WINDOW_MS;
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
    DateTime.subtract(now, { milliseconds: CATCHUP_WINDOW_MS + 1 }),
  );
  return slot !== null && DateTime.toEpochMillis(slot) <= DateTime.toEpochMillis(now) ? slot : null;
}

export function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next))
      ? DateTime.formatIso(next)
      : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
export function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    intervalDueAt,
  );
}

export function interruptedRunTiming(task: ScheduledTask, now: DateTime.Zoned) {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  // A clock step back across the interrupted slot must not hide it from the receipt check.
  const recoveryTime = Option.isSome(startedAt)
    ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
    : now;
  const slot = task.enabled ? currentFixedTimeSlot(task.schedule, recoveryTime) : null;
  const scheduledNext = task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
  // A slot still on time that came after the interrupted run started was never sent,
  // unless an edit or re-enable during the run already saved a later occurrence. A
  // stored time between the two (another host zone's today) still means today's slot.
  const laterOccurrence = slot === null ? null : nextScheduledRunAt(task.schedule, slot);
  const next =
    slot !== null &&
    Option.isSome(startedAt) &&
    DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot) &&
    !(
      laterOccurrence !== null &&
      Option.isSome(scheduledNext) &&
      DateTime.toEpochMillis(scheduledNext.value) >= DateTime.toEpochMillis(laterOccurrence)
    )
      ? DateTime.formatIso(slot)
      : nextRunAfterRun(task, now);
  // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
  // run that was due when it started (not a Run now ahead of it) commits its dispatch
  // with an accepted receipt; without one, run it again.
  const hasIntervalSlot =
    task.enabled && task.schedule.type === "interval" && Option.isSome(scheduledNext);
  const retryAt =
    next === null && task.enabled && task.schedule.type === "once"
      ? DateTime.make(task.schedule.runAt)
      : slot !== null &&
          Option.isSome(startedAt) &&
          DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
          Option.isSome(scheduledNext) &&
          DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
        ? Option.some(slot)
        : hasIntervalSlot &&
            Option.isSome(startedAt) &&
            DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(startedAt.value)
          ? scheduledNext
          : Option.none();
  // An edit during dispatch can move the interval slot into the future. Its receipt
  // still determines cadence even though that slot cannot be retried.
  return { startedAt, next, retryAt, hasIntervalSlot };
}
