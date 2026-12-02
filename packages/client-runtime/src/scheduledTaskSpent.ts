import type { ScheduledTask } from "@t3tools/contracts";

/** Mirrors the server: a one-time task that started at or after its run time can never run again. */
export function isSpentOnceTask(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt" | "lastRunAt">,
): boolean {
  return (
    task.schedule.type === "once" &&
    task.nextRunAt === null &&
    task.lastRunAt !== null &&
    Date.parse(task.lastRunAt) >= Date.parse(task.schedule.runAt)
  );
}
