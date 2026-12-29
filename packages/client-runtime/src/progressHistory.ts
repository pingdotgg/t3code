import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { type M, msg } from "gt-i18n";
import { formatProgressDuration, progressDisplayTask, progressRow } from "./progressReporter.ts";

export const buildHistoryLabel = msg("Build history");

export function threadBuildHistory(tasks: readonly ProgressTaskSnapshot[], threadId: string) {
  return tasks
    .filter(
      (task) =>
        task.threadId === threadId && (task.state === "completed" || task.state === "error"),
    )
    .map((task) => progressDisplayTask(task));
}

export function buildHistoryRow(row: ProgressLaneSnapshot, m: M) {
  const display = progressRow(row, m);
  return {
    status:
      row.state === "normal" || row.state === "indeterminate" ? m(msg("Running")) : display.status,
    duration: formatProgressDuration(row),
    details: [
      display.direction,
      row.detail,
      display.transfer && display.count,
      ...display.resources,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function buildHistorySubtitle(row: ProgressLaneSnapshot, m: M) {
  const { status, duration, details } = buildHistoryRow(row, m);
  const updatedAt = Date.parse(row.updatedAt);
  const timestamp = "lanes" in row && Number.isFinite(updatedAt) ? dateTime.format(updatedAt) : "";
  return { duration, subtitle: [status, timestamp, details].filter(Boolean).join(" · ") };
}
