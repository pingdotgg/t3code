import type {
  HostMonitorMetricTriplet,
  HostMonitorMode,
  HostMonitorMount,
  HostMonitorSnapshot,
} from "@t3tools/contracts";
import type { ReactNode } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { formatPercent, metricValue, pressureLevel, sparklinePath } from "./hostMonitor.logic";

const SPARK_WIDTH = 100;
const SPARK_HEIGHT = 32;
const MAX_MOUNTS = 3;

function pressureText(fraction: number | null) {
  const level = pressureLevel(fraction);
  return level === "critical"
    ? "text-error"
    : level === "warning"
      ? "text-warning"
      : "text-primary";
}

function pressureFill(fraction: number | null) {
  const level = pressureLevel(fraction);
  return level === "critical" ? "bg-error" : level === "warning" ? "bg-warning" : "bg-primary";
}

function Sparkline({
  values,
  maxValue,
  tone,
}: {
  values: ReadonlyArray<number | null>;
  maxValue: number;
  tone: string;
}) {
  const path = sparklinePath(values, SPARK_WIDTH, SPARK_HEIGHT, maxValue);
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      preserveAspectRatio="none"
      className={cn("h-7 w-full sm:h-8", tone)}
    >
      {path ? (
        <>
          <path d={path.area} fill="currentColor" fillOpacity={0.12} />
          <path
            d={path.line}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </>
      ) : null}
    </svg>
  );
}

function Card({
  title,
  suffix,
  value,
  fraction,
  children,
}: {
  title: string;
  suffix: ReactNode;
  value: ReactNode;
  fraction: number | null;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-1.5 rounded-xl border bg-card p-2.5 text-card-foreground sm:gap-2 sm:p-3"
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{suffix}</span>
        <span
          className={cn(
            "shrink-0 text-lg font-semibold tabular-nums",
            pressureLevel(fraction) !== "normal" && pressureText(fraction),
          )}
        >
          {value}
        </span>
      </div>
      {children}
    </section>
  );
}

function Bar({ fraction }: { fraction: number | null }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn(
          "h-full rounded-full",
          pressureFill(fraction),
          (fraction ?? 0) > 0 && "min-w-0.5",
        )}
        style={{ width: `${Math.min(100, Math.max(0, (fraction ?? 0) * 100))}%` }}
      />
    </div>
  );
}

function historyValues(
  snapshot: HostMonitorSnapshot,
  pick: (point: HostMonitorSnapshot["history"][number]) => HostMonitorMetricTriplet,
  mode: HostMonitorMode,
) {
  return snapshot.history.map((point) => metricValue(pick(point), mode));
}

function CpuCard({ snapshot, mode }: { snapshot: HostMonitorSnapshot; mode: HostMonitorMode }) {
  const cpu = metricValue(snapshot.cpuTotal, mode);
  return (
    <Card
      title="CPU"
      suffix={snapshot.cpuCount === 1 ? "1 core" : `${snapshot.cpuCount} cores`}
      value={formatPercent(cpu === null ? null : cpu * 100)}
      fraction={cpu}
    >
      <Sparkline
        values={historyValues(snapshot, (point) => point.cpu, mode)}
        maxValue={1}
        tone={pressureText(cpu)}
      />
      {snapshot.cpuCores.length > 0 ? (
        <div className="flex h-4.5 items-end gap-px" aria-hidden>
          {snapshot.cpuCores.map((core) => {
            const value = metricValue(core.utilization, mode);
            return (
              <div
                key={core.id}
                className="flex h-full min-w-px flex-1 items-end rounded-sm bg-muted"
              >
                <div
                  className={cn("w-full rounded-sm", pressureFill(value))}
                  style={{ height: `${Math.min(100, Math.max(0, (value ?? 0) * 100))}%` }}
                />
              </div>
            );
          })}
        </div>
      ) : null}
    </Card>
  );
}

function MemoryCard({ snapshot, mode }: { snapshot: HostMonitorSnapshot; mode: HostMonitorMode }) {
  const total = snapshot.memoryTotalBytes;
  const used = metricValue(snapshot.memoryUsedBytes, mode);
  const fraction = used === null || total <= 0 ? null : used / total;
  const cache = snapshot.memoryCacheBytes;
  const cacheFraction =
    cache === null || total <= 0 ? 0 : Math.max(0, Math.min(cache / total, 1 - (fraction ?? 0)));
  const breakdown =
    snapshot.memoryActiveBytes !== null && cache !== null
      ? `Active ${formatBytes(snapshot.memoryActiveBytes)} · Cache ${formatBytes(cache)}`
      : null;
  return (
    <Card
      title="Memory"
      suffix={used === null ? null : `${formatBytes(used)} / ${formatBytes(total)}`}
      value={formatPercent(fraction === null ? null : fraction * 100)}
      fraction={fraction}
    >
      <Sparkline
        values={historyValues(snapshot, (point) => point.memoryUsedFraction, mode)}
        maxValue={1}
        tone={pressureText(fraction)}
      />
      <div className="flex flex-col gap-1.5">
        <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
          <div
            className={cn("h-full", pressureFill(fraction))}
            style={{ width: `${(fraction ?? 0) * 100}%` }}
          />
          <div className="h-full bg-primary/30" style={{ width: `${cacheFraction * 100}%` }} />
        </div>
        {breakdown ? (
          <span className="truncate text-xs text-muted-foreground tabular-nums">{breakdown}</span>
        ) : null}
      </div>
    </Card>
  );
}

function shownMounts(mounts: ReadonlyArray<HostMonitorMount>) {
  return mounts
    .toSorted((left, right) =>
      left.mountPoint === "/"
        ? -1
        : right.mountPoint === "/"
          ? 1
          : right.totalBytes - left.totalBytes,
    )
    .slice(0, MAX_MOUNTS);
}

function formatRate(value: number | null) {
  return value === null ? "–" : `${formatBytes(value)}/s`;
}

function DiskCard({ snapshot, mode }: { snapshot: HostMonitorSnapshot; mode: HostMonitorMode }) {
  const mounts = shownMounts(snapshot.mounts);
  const primary = mounts[0];
  const primaryFraction =
    primary && primary.totalBytes > 0 ? primary.usedBytes / primary.totalBytes : null;
  const read = metricValue(snapshot.diskReadBytesPerSec, mode);
  const write = metricValue(snapshot.diskWriteBytesPerSec, mode);
  const throughput = snapshot.history.map((point) => {
    const pointRead = metricValue(point.diskReadBytesPerSec, mode);
    const pointWrite = metricValue(point.diskWriteBytesPerSec, mode);
    return pointRead === null && pointWrite === null ? null : (pointRead ?? 0) + (pointWrite ?? 0);
  });
  const peak = Math.max(0, ...throughput.map((value) => value ?? 0));
  return (
    <Card
      title="Disk"
      suffix={`R ${formatRate(read)} · W ${formatRate(write)}`}
      value={formatPercent(primaryFraction === null ? null : primaryFraction * 100)}
      fraction={primaryFraction}
    >
      <Sparkline values={throughput} maxValue={peak} tone="text-primary" />
      <div className="flex flex-col gap-1.5">
        {mounts.map((mount) => {
          const fraction = mount.totalBytes > 0 ? mount.usedBytes / mount.totalBytes : null;
          return (
            <div key={mount.mountPoint} className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-baseline gap-2 text-xs">
                <SharedTooltipTrigger
                  render={<span className="min-w-0 flex-1 truncate font-mono" />}
                  label={mount.mountPoint}
                  variant="code"
                >
                  {mount.mountPoint}
                </SharedTooltipTrigger>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {`${formatBytes(mount.freeBytes)} free`}
                </span>
              </div>
              <Bar fraction={fraction} />
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function HostMonitorCards({
  snapshot,
  mode,
}: {
  snapshot: HostMonitorSnapshot;
  mode: HostMonitorMode;
}) {
  return (
    <div className="grid grid-cols-1 gap-2 md:grid-cols-3 md:gap-3">
      <CpuCard snapshot={snapshot} mode={mode} />
      <MemoryCard snapshot={snapshot} mode={mode} />
      <DiskCard snapshot={snapshot} mode={mode} />
    </div>
  );
}
