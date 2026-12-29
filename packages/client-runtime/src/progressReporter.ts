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

function progressValue(row: Pick<ProgressLaneSnapshot, "state" | "percent" | "etaSeconds">, m: M) {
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
    status,
  };
}

export function progressRow(row: ProgressLaneSnapshot, m: M) {
  const count = row.current != null && row.total != null ? `${row.current}/${row.total}` : "";
  const rate = formatProgressRate(row.rate, row.rateUnit ?? row.unit);
  return {
    ...progressValue(row, m),
    rate: [count, rate].filter(Boolean).join(" · "),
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
  const count = visible.length;
  const single = count === 1 ? visible[0] : undefined;
  const lanes = visible.reduce(
    (sum, task) => sum + task.lanes.filter((lane) => lane.state !== "completed").length,
    0,
  );
  const summary = summarizeProgress(visible, false);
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
  const pill = [buildsLabel, percent].filter(Boolean).join(" · ");
  return { tasks: visible, single, summary, compact, title, buildsLabel, lanesLabel, pill };
}

export function progressStrip(view: ReturnType<typeof progressOverview>, m: M) {
  const { single, tasks, summary, lanesLabel } = view;
  // Never let two lanes from the first build crowd a simultaneous build out of the summary.
  const rows = single ? single.lanes.filter((lane) => lane.state !== "completed") : tasks;
  const previews =
    rows.length > 1
      ? rows.slice(0, 2).map((row) => {
          const display = progressValue(row, m);
          return {
            id: row.id,
            label: row.label,
            state: row.state,
            width: display.width,
            value:
              row.state === "error" || row.state === "paused" ? display.status : display.percent,
          };
        })
      : [];
  const lane = single && rows.length === 1 ? rows[0] : undefined;
  const activity = lane ? [lane.label, lane.detail].filter(Boolean).join(" · ") : "";
  const label = single?.label ?? view.buildsLabel;
  const detail = lanesLabel || single?.detail;
  const state =
    single?.state ??
    (tasks.some((task) => task.state === "error")
      ? "error"
      : tasks.every((task) => task.state === "paused")
        ? "paused"
        : summary.percent === null
          ? "indeterminate"
          : "normal");
  const row = single ?? { ...summary, state };
  const display = progressValue(row, m);
  const status =
    state === "normal" && row.etaSeconds ? formatProgressEta(row.etaSeconds) : display.status;
  const resources = [
    formatProgressCpu(row.resources?.cpuPercent),
    row.resources?.memoryBytes != null ? formatBytes(row.resources.memoryBytes) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const accessibilityLabel = [
    single
      ? [
          label,
          detail,
          activity,
          display.percent,
          display.status,
          ...resourceLabels(row.resources, m).slice(0, 2),
        ]
          .filter(Boolean)
          .join(" · ")
      : view.title,
    ...previews.map((item) => [item.label, item.value].filter(Boolean).join(" ")),
  ].join(" · ");
  return {
    label,
    detail: activity ? "" : detail,
    activity,
    previews,
    accessibilityLabel,
    resources,
    stats: [display.percent, status].filter(Boolean).join(" · "),
    state,
    width: display.width,
    percent: row.percent,
  };
}
