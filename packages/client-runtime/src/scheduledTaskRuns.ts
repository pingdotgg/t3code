import { reportedScheduledRunStatus, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg, type Msg } from "gt-i18n";

type ReportedRunStatus = ReturnType<typeof reportedScheduledRunStatus>;

export const SCHEDULED_TASK_RUN_STATUS_LABELS: Readonly<Record<ReportedRunStatus, string | Msg>> = {
  never: msg("Never run"),
  queued: msg({ context: "scheduled task run status" })`Queued`,
  running: msg({ context: "scheduled task run status" })`Running`,
  succeeded: msg("Succeeded"),
  failed: msg({ context: "scheduled task run status" })`Failed`,
};

/** How the last run went, for a task's row; null for a task that never ran. */
export function scheduledTaskLastRun(
  task: Pick<
    ScheduledTask,
    "lastRunStatus" | "lastRunQueued" | "lastRunInProgress" | "lastRunError"
  >,
): {
  readonly label: string | Msg;
  readonly failed: boolean;
  readonly error: string | null;
} | null {
  const status = reportedScheduledRunStatus(task);
  if (status === "never") return null;
  return {
    label: SCHEDULED_TASK_RUN_STATUS_LABELS[status],
    failed: status === "failed",
    error: task.lastRunError,
  };
}
