import type { ScheduledTask } from "@t3tools/contracts";

/**
 * Mirrors the server: a one-time task whose run time has passed can't be scheduled again, so
 * resuming it fails. A run in progress keeps its controls until it finishes.
 */
export function isSpentOnceTask(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt" | "lastRunStatus">,
  now: number,
): boolean {
  return (
    task.schedule.type === "once" &&
    task.nextRunAt === null &&
    task.lastRunStatus !== "running" &&
    Date.parse(task.schedule.runAt) <= now
  );
}
