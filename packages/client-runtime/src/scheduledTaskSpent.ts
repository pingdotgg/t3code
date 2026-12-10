import type { ScheduledTask } from "@t3tools/contracts";

/**
 * Mirrors the server: a one-time task whose run time has passed can't be scheduled again, so
 * resuming it fails. A run in progress keeps Pause until it finishes; a paused one can't resume.
 */
export function isSpentOnceTask(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt" | "lastRunStatus" | "enabled">,
  now: number,
): boolean {
  return (
    task.schedule.type === "once" &&
    task.nextRunAt === null &&
    (task.lastRunStatus !== "running" || !task.enabled) &&
    Date.parse(task.schedule.runAt) <= now
  );
}

/** The epoch ms at which each one-time task's spent state can next change. */
export function onceTaskRunAts(tasks: ReadonlyArray<Pick<ScheduledTask, "schedule">>): number[] {
  return tasks.flatMap((task) =>
    task.schedule.type === "once" ? [Date.parse(task.schedule.runAt)] : [],
  );
}
