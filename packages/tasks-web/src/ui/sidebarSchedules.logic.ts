import type { ScheduledTask, ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";

export type SidebarSchedulePreset = "later" | "in_1h" | "tomorrow_9am" | "daily_9am" | "hourly";

export interface BuiltPresetSchedule {
  readonly enabled: boolean;
  readonly schedule: ScheduledTaskUpsertSchedule;
}

function nextLocalMorningIso(now: Date): string {
  const next = new Date(now.getTime());
  next.setDate(next.getDate() + 1);
  next.setHours(9, 0, 0, 0);
  return next.toISOString();
}

/** Turns a quick-add preset chip into an exact ScheduledTaskUpsertSchedule + enabled flag. */
export function buildPresetSchedule(
  preset: SidebarSchedulePreset,
  now: Date = new Date(),
): BuiltPresetSchedule {
  switch (preset) {
    case "later":
      return {
        enabled: false,
        schedule: {
          type: "once",
          runAt: nextLocalMorningIso(now),
        },
      };
    case "in_1h":
      return {
        enabled: true,
        schedule: {
          type: "once",
          runAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
        },
      };
    case "tomorrow_9am":
      return {
        enabled: true,
        schedule: {
          type: "once",
          runAt: nextLocalMorningIso(now),
        },
      };
    case "daily_9am":
      return {
        enabled: true,
        schedule: {
          type: "fixed_time",
          timeOfDay: "09:00",
        },
      };
    case "hourly":
      return {
        enabled: true,
        schedule: {
          type: "interval",
          everyMs: 60 * 60 * 1000,
        },
      };
  }
}

/** Derives a compact title from a quick-add input while preserving the full text as the prompt. */
export function deriveScheduleTitle(rawInput: string, maxLength = 64): string {
  const firstLine =
    rawInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstLine.length <= maxLength) return firstLine;
  return `${firstLine.slice(0, maxLength - 1).trimEnd()}…`;
}

/** A one-time schedule that already ran: still enabled, but nothing left to run. */
export function isFinishedOnceSchedule(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "nextRunAt" | "lastRunStatus">,
): boolean {
  return (
    task.enabled &&
    task.schedule.type === "once" &&
    task.nextRunAt === null &&
    task.lastRunStatus !== "never" &&
    task.lastRunStatus !== "running"
  );
}

function schedulePriorityRank(task: ScheduledTask): number {
  if (task.lastRunStatus === "running") return 0;
  if (task.lastRunStatus === "failed") return 1;
  if (isFinishedOnceSchedule(task)) return 3;
  if (task.enabled) return 2;
  return 4;
}

const FAILED_SCHEDULE_ATTENTION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Only surface failed schedules in "Needs you" when they are enabled, failed recently (<=24h),
 * and their bound thread hasn't already been settled or archived.
 */
export function isActionableFailedSchedule(
  task: Pick<ScheduledTask, "enabled" | "lastRunStatus" | "lastRunAt">,
  boundThread: { readonly settledAt: string | null; readonly archivedAt: string | null } | null,
  nowMs: number,
): boolean {
  if (!task.enabled || task.lastRunStatus !== "failed") return false;
  if (boundThread && (boundThread.settledAt !== null || boundThread.archivedAt !== null)) {
    return false;
  }
  if (!task.lastRunAt) return false;
  const lastRunMs = Date.parse(task.lastRunAt);
  return Number.isFinite(lastRunMs) && nowMs - lastRunMs <= FAILED_SCHEDULE_ATTENTION_WINDOW_MS;
}

/** Orders schedules for the sidebar: running, failed, active (soonest nextRunAt), then paused. */
export function sortSidebarSchedules(
  tasks: ReadonlyArray<ScheduledTask>,
): ReadonlyArray<ScheduledTask> {
  return [...tasks].sort((a, b) => {
    const rankDiff = schedulePriorityRank(a) - schedulePriorityRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (a.enabled && b.enabled) {
      if (a.nextRunAt && b.nextRunAt) {
        const nextDiff = a.nextRunAt.localeCompare(b.nextRunAt);
        if (nextDiff !== 0) return nextDiff;
      } else if (a.nextRunAt) {
        return -1;
      } else if (b.nextRunAt) {
        return 1;
      }
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}
