import type {
  ProgressLaneSnapshot,
  ProgressResourceUsage,
  ProgressTaskSnapshot,
} from "@t3tools/contracts/progress";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  formatProgressCpu,
  formatProgressDisk,
  formatProgressEta,
  formatProgressRate,
  summarizeProgress,
} from "@t3tools/shared/progressReporter";
import { type M, msg, part, plural } from "gt-i18n";

function resourceLabels(usage: ProgressResourceUsage | null | undefined, m: M) {
  if (!usage) return [];
  const disk = formatProgressDisk(usage);
  const labels = [];
  if (usage.cpuPercent != null)
    labels.push(m(msg`${{ value: formatProgressCpu(usage.cpuPercent) }} CPU`));
  if (usage.memoryBytes != null)
    labels.push(m(msg`${{ value: formatBytes(usage.memoryBytes) }} RAM`));
  if (usage.peakMemoryBytes != null)
    labels.push(m(msg`Peak ${{ value: formatBytes(usage.peakMemoryBytes) }}`));
  if (disk) labels.push(m(msg`Disk I/O ${{ disk }}`));
  if (usage.processCount != null) labels.push(m(msg`Procs ${{ count: usage.processCount }}`));
  if (usage.threadCount != null) labels.push(m(msg`OS threads ${{ count: usage.threadCount }}`));
  if (usage.gpuPercent != null)
    labels.push(m(msg`${{ value: formatProgressCpu(usage.gpuPercent) }} GPU`));
  if (usage.gpuMemoryBytes != null)
    labels.push(m(msg`${{ value: formatBytes(usage.gpuMemoryBytes) }} VRAM`));
  return labels;
}

function timeLabel(seconds: number | null, m: M) {
  const eta = formatProgressEta(seconds);
  return seconds && eta ? m(msg`ETA ${{ eta }}`) : "";
}

function formatDisplayPercent(
  percent: number | null,
  state: ProgressTaskSnapshot["state"],
): string {
  if (percent == null) return "";
  if (state === "completed") return "100%";
  const rounded = Math.round(percent);
  if (rounded >= 100) return "99.9%";
  return `${rounded}%`;
}

export function progressRow(row: ProgressLaneSnapshot, m: M) {
  const count = row.current != null && row.total != null ? `${row.current}/${row.total}` : "";
  const rate = formatProgressRate(row.rate, row.rateUnit ?? row.unit);
  const status =
    row.state === "completed"
      ? m(msg("Completed"))
      : row.state === "paused"
        ? m(msg("Paused"))
        : row.state === "error"
          ? m(msg("Error"))
          : timeLabel(row.etaSeconds, m);
  return {
    percent: formatDisplayPercent(row.percent, row.state),
    width: `${row.percent ?? 35}%` as const,
    rate: [count, rate].filter(Boolean).join(" · "),
    status,
    resources: resourceLabels(row.resources, m),
  };
}

export function formatProgressDuration(row: ProgressLaneSnapshot) {
  const seconds = (Date.parse(row.updatedAt) - Date.parse(row.startedAt)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0
    ? seconds < 1
      ? "<1s"
      : formatProgressEta(seconds)
    : "";
}

function lanePriority(row: ProgressLaneSnapshot) {
  return row.state === "completed" ? 2 : row.state === "paused" ? 1 : 0;
}

export function progressOverview(tasks: readonly ProgressTaskSnapshot[], m: M, threadId?: string) {
  const visible = tasks
    .filter(
      (task) =>
        task.state !== "completed" && (!threadId || !task.threadId || task.threadId === threadId),
    )
    .map((task) =>
      task.lanes.length < 2
        ? task
        : { ...task, lanes: [...task.lanes].sort((a, b) => lanePriority(a) - lanePriority(b)) },
    )
    .sort(
      (a, b) =>
        lanePriority(a) - lanePriority(b) ||
        a.startedAt.localeCompare(b.startedAt) ||
        a.id.localeCompare(b.id),
    );
  const active = visible.filter((task) => task.state !== "completed");
  const count = active.length;
  const lanes = active.reduce(
    (sum, task) => sum + task.lanes.filter((lane) => lane.state !== "completed").length,
    0,
  );
  const running = active.flatMap((task) =>
    task.lanes.filter((lane) => lane.state === "normal" || lane.state === "indeterminate"),
  );
  const current = running
    .slice(0, 2)
    .map((lane) => lane.label)
    .join("  /  ");
  const activity =
    running.length > 2
      ? `${current}  +${running.length - 2}`
      : running.length === 1 && running[0]?.detail
        ? `${current} · ${running[0].detail}`
        : current;
  const summary = summarizeProgress(active, false);
  const buildsLabel = m(
    msg`${plural({ count }, { one: part`${{ count }} build`, other: part`${{ count }} builds` })}`,
  );
  const lanesLabel = lanes
    ? m(
        msg`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`,
      )
    : "";
  const percent = formatDisplayPercent(summary.percent, count > 0 ? "normal" : "completed");
  const compact = [buildsLabel, lanesLabel, percent].filter(Boolean).join(" · ");
  const title = count
    ? [
        compact,
        timeLabel(summary.etaSeconds, m),
        ...resourceLabels(summary.resources, m).slice(0, 2),
      ]
        .filter(Boolean)
        .join(" · ")
    : m(msg("Completed"));
  const multiple = visible.length > 1 || lanes > 1;
  return {
    tasks: visible,
    activity,
    compact,
    title,
    multiple,
    showToggle: !threadId || multiple || !!visible[0]?.lanes.length,
  };
}
