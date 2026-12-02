// Downtime-recovery contracts: the recovery ledger entry shapes and the pure
// catch-up calculator that collapses a run of missed occurrences down to only
// the last one, so a restart never replays a backlog.
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId } from "./bot.ts";
import { MIN_SCHEDULED_TASK_INTERVAL_MS } from "./scheduledTask.ts";
import type { ScheduledTaskSchedule } from "./scheduledTask.ts";

export const DEFAULT_RECOVERY_CATCH_UP_WINDOW_MS = 12 * 60 * 60 * 1000;

export const RecoveryMissedReason = Schema.Literals([
  "server_offline",
  "server_restarted",
  "bot_disabled",
  "usage_limit",
  "outside_window",
]);
export type RecoveryMissedReason = typeof RecoveryMissedReason.Type;

export const RecoveryEntryStatus = Schema.Literals(["pending", "resumed", "cancelled", "skipped"]);
export type RecoveryEntryStatus = typeof RecoveryEntryStatus.Type;

export const RecoveryLedgerEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** `<taskId>:<scheduledForIso>`: stable across restarts, so a duplicate can never fire twice. */
  occurrenceKey: TrimmedNonEmptyString,
  taskId: ScheduledTaskId,
  taskTitle: Schema.String,
  botId: Schema.optionalKey(BotId),
  projectId: ProjectId,
  scheduledFor: IsoDateTime,
  detectedAt: IsoDateTime,
  missedCount: Schema.Int,
  reason: RecoveryMissedReason,
  reasonDetail: Schema.String,
  status: RecoveryEntryStatus,
  safeToAutoCatchUp: Schema.Boolean,
  threadId: Schema.optionalKey(ThreadId),
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type RecoveryLedgerEntry = typeof RecoveryLedgerEntry.Type;

export const DowntimeRecoveryListInput = Schema.Struct({
  includeResolved: Schema.optionalKey(Schema.Boolean),
});
export type DowntimeRecoveryListInput = typeof DowntimeRecoveryListInput.Type;

export const DowntimeRecoveryListResult = Schema.Struct({
  entries: Schema.Array(RecoveryLedgerEntry),
});
export type DowntimeRecoveryListResult = typeof DowntimeRecoveryListResult.Type;

export const DowntimeRecoveryResumeInput = Schema.Struct({
  entryId: TrimmedNonEmptyString,
});
export type DowntimeRecoveryResumeInput = typeof DowntimeRecoveryResumeInput.Type;

export const DowntimeRecoveryResumeResult = Schema.Struct({
  entry: RecoveryLedgerEntry,
  threadId: Schema.NullOr(ThreadId),
});
export type DowntimeRecoveryResumeResult = typeof DowntimeRecoveryResumeResult.Type;

export const DowntimeRecoveryCancelInput = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type DowntimeRecoveryCancelInput = typeof DowntimeRecoveryCancelInput.Type;

export const DowntimeRecoveryCancelResult = Schema.Struct({
  entry: RecoveryLedgerEntry,
});
export type DowntimeRecoveryCancelResult = typeof DowntimeRecoveryCancelResult.Type;

export class DowntimeRecoveryError extends Schema.TaggedError<DowntimeRecoveryError>()(
  "DowntimeRecoveryError",
  {
    message: Schema.String,
    entryId: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** `<taskId>:<scheduledForIso>`: deterministic, so every restart derives the same key. */
export const makeOccurrenceKey = (taskId: string, scheduledForIso: string): string =>
  `${taskId}:${scheduledForIso}`;

const MAX_FIXED_TIME_SCAN_DAYS = 365;

/**
 * The catch-up calculator. N missed occurrences collapse to the last one only:
 * replaying a backlog would repeat external actions the user never asked for.
 * Returns null when nothing is missed or the schedule cannot be caught up.
 */
export const computeLastMissedOccurrence = (input: {
  readonly schedule: ScheduledTaskSchedule;
  readonly firstMissedAtMs: number;
  readonly nowMs: number;
  readonly windowMs?: number;
}): {
  readonly lastMissedAtMs: number;
  readonly missedCount: number;
  readonly withinWindow: boolean;
} | null => {
  const { schedule, firstMissedAtMs, nowMs } = input;
  const windowMs = input.windowMs ?? DEFAULT_RECOVERY_CATCH_UP_WINDOW_MS;

  let lastMissedAtMs: number;
  let missedCount: number;

  if (schedule.type === "webhook") return null;

  if (schedule.type === "once") {
    if (firstMissedAtMs > nowMs) return null;
    lastMissedAtMs = firstMissedAtMs;
    missedCount = 1;
  } else if (schedule.type === "interval") {
    // Arithmetic, not iteration: however long the outage, this stays O(1).
    const stepMs = Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
    if (firstMissedAtMs >= nowMs) return null;
    // Occurrences strictly before now: one due exactly now is not missed yet.
    missedCount = Math.ceil((nowMs - firstMissedAtMs) / stepMs);
    lastMissedAtMs = firstMissedAtMs + (missedCount - 1) * stepMs;
  } else {
    // fixed_time: one occurrence per matching day at the local time of day.
    const [hours, minutes] = schedule.timeOfDay.split(":").map(Number);
    const weekdays =
      schedule.weekdays !== undefined && schedule.weekdays.length > 0
        ? new Set(schedule.weekdays)
        : null;
    const localZone = DateTime.zoneMakeLocal();
    const start = DateTime.makeZonedUnsafe(firstMissedAtMs, { timeZone: localZone });
    missedCount = 0;
    lastMissedAtMs = -1;
    let day = DateTime.setParts(start, { hour: 0, minute: 0, second: 0, millisecond: 0 });
    for (let scanned = 0; scanned <= MAX_FIXED_TIME_SCAN_DAYS; scanned += 1) {
      if (DateTime.toEpochMillis(day) > nowMs) break;
      const matchesWeekday = weekdays === null || weekdays.has(DateTime.toParts(day).weekDay);
      if (matchesWeekday) {
        const occurrence = DateTime.setParts(day, {
          hour: hours ?? 0,
          minute: minutes ?? 0,
          second: 0,
          millisecond: 0,
        });
        const occurrenceMs = DateTime.toEpochMillis(occurrence);
        if (occurrenceMs >= firstMissedAtMs && occurrenceMs < nowMs) {
          missedCount += 1;
          lastMissedAtMs = occurrenceMs;
        }
      }
      day = DateTime.add(day, { days: 1 });
    }
    if (missedCount === 0) return null;
  }

  return {
    lastMissedAtMs,
    missedCount,
    withinWindow: nowMs - lastMissedAtMs <= windowMs,
  };
};
