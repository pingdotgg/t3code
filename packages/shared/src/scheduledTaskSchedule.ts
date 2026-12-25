import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTask,
  type ScheduledTaskSchedule,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskWebhookFilter,
  scheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import { type ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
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
  const unique = [...new Set(weekdays ?? [])].sort((x, y) => x - y);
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
 * Where a slot belongs when the clock that saved it at `savedAt` turned out to be ahead of
 * `now`. Null when the slot stands. An interval slot more than one interval away proves
 * that by itself; a fixed time further away can also come from another time zone.
 */
function slotSavedAhead(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  savedAt: DateTime.DateTime | undefined,
  now: DateTime.DateTime,
  lastRunAt?: DateTime.DateTime,
): DateTime.DateTime | null {
  // After a small step back, the next fixed time can be the one that just ran.
  if (
    schedule.type !== "interval" &&
    (savedAt === undefined ||
      DateTime.toEpochMillis(savedAt) - DateTime.toEpochMillis(now) <= MISSED_FIXED_TIME_GRACE_MS)
  ) {
    return null;
  }
  let next = nextScheduledRunAt(schedule, now);
  // A fixed time that already ran stays used, whichever clock it ran on.
  if (next !== null && schedule.type === "fixed_time" && lastRunAt !== undefined) {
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

const iso = (value: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(value));

export function scheduledTaskNextRunAt(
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
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

/**
 * What saving `input` over the stored task makes: the task as stored (without its webhook
 * endpoint), and whether its schedule restarts. `initial` is the task as the edit read it, so a
 * concurrent toggle or departure disable survives an unrelated edit.
 */
export function scheduledTaskSave(options: {
  readonly id: ScheduledTaskId;
  readonly input: ScheduledTaskUpsertInput;
  readonly existing: ScheduledTask | null;
  readonly initial: ScheduledTask | null;
  readonly now: DateTime.DateTime;
}) {
  const { id, input, existing, initial, now } = options;
  const enabled =
    initial?.enabled === input.enabled && existing !== null ? existing.enabled : input.enabled;
  const threadMode = resolveThreadMode(input, existing ?? initial);
  const keptThreadId =
    input.threadId ?? (input.unbindThread === true ? null : (existing?.threadId ?? null));
  // A bound thread belongs to its project, so moving the task leaves it for a new one.
  const movedOffThread =
    existing !== null &&
    existing.projectId !== input.projectId &&
    keptThreadId === existing.threadId;
  const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
  const schedule: ScheduledTask["schedule"] =
    input.schedule.type === "webhook"
      ? {
          type: "webhook",
          signature:
            input.schedule.signature == null
              ? null
              : {
                  header: input.schedule.signature.header.toLowerCase(),
                  encoding: input.schedule.signature.encoding,
                  prefix: input.schedule.signature.prefix,
                },
          maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
          ...(input.schedule.dedupe === undefined
            ? existing?.schedule.type === "webhook" && existing.schedule.dedupe !== undefined
              ? { dedupe: existing.schedule.dedupe }
              : {}
            : { dedupe: input.schedule.dedupe }),
          ...webhookFilters(
            // Omitted keeps the stored filters, so a client that predates them can re-save a
            // task without clearing them.
            input.schedule.filters ??
              (existing?.schedule.type === "webhook" ? existing.schedule.filters : undefined),
          ),
        }
      : input.schedule.type === "once"
        ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
        : input.schedule;
  // Editing a title or prompt must not postpone (or resurrect) a due run: only schedule and
  // enabled changes restart the clock.
  const scheduleUnchanged =
    existing !== null &&
    existing.enabled === enabled &&
    isSameSchedule(existing.schedule, schedule);
  const gateScript = input.gateScript === undefined ? existing?.gateScript : input.gateScript;
  const { createdFrom } = existing ?? initial ?? input;
  const task: ScheduledTask = {
    id,
    title: input.title,
    prompt: input.prompt,
    enabled,
    schedule,
    projectId: input.projectId,
    threadId,
    threadMode,
    // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
    sendMode: input.sendMode ?? existing?.sendMode ?? "queue",
    workspaceStrategy: input.workspaceStrategy,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    createdBy: existing?.createdBy ?? initial?.createdBy ?? input.createdBy ?? "user",
    creationSource: input.creationSource ?? "web",
    ...(createdFrom === undefined ? {} : { createdFrom }),
    createdAt: existing?.createdAt ?? iso(now),
    updatedAt: iso(now),
    nextRunAt:
      scheduleUnchanged && existing !== null
        ? existing.nextRunAt
        : scheduledTaskNextRunAt({ enabled, schedule }, now),
    lastRunAt: existing?.lastRunAt ?? null,
    lastRunStatus: existing?.lastRunStatus ?? "never",
    lastRunError: existing?.lastRunError ?? null,
    ...(existing?.lastRunQueued === true ? { lastRunQueued: true } : {}),
    ...(existing?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
    runCount: existing?.runCount ?? 0,
    ...(gateScript == null ? {} : { gateScript }),
  };
  return { task, scheduleUnchanged };
}
