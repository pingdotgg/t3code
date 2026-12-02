import type { HostMonitorMode, HostMonitorMount, HostMonitorSnapshot } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { formatPercent, metricValue, pressureLevel } from "./hostMonitor.logic";

const MAX_MOUNTS = 3;

function pressureText(fraction: number | null) {
  const level = pressureLevel(fraction);
  return level === "critical" ? "text-error" : level === "warning" ? "text-warning" : undefined;
}

function pressureFill(fraction: number | null) {
  const level = pressureLevel(fraction);
  return level === "critical" ? "bg-error" : level === "warning" ? "bg-warning" : "bg-primary";
}

function corePercentTone(fraction: number | null) {
  const level = pressureLevel(fraction);
  if (level === "critical") return "text-error font-medium";
  if (level === "warning") return "text-warning font-medium";
  if (fraction === null || fraction < 0.05) return "text-muted-foreground";
  return "text-foreground";
}

function coreGridClass(count: number) {
  if (count > 32) return "grid-cols-4 sm:grid-cols-8";
  if (count > 12) return "grid-cols-2 sm:grid-cols-4";
  return "grid-cols-1 sm:grid-cols-2";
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
      className="flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-2.5 text-card-foreground sm:p-3"
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{suffix}</span>
        <span className={cn("shrink-0 text-lg font-semibold tabular-nums", pressureText(fraction))}>
          {value}
        </span>
      </div>
      {children}
    </section>
  );
}

function Bar({ fraction }: { fraction: number | null }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-sm bg-muted" aria-hidden>
      <div
        className={cn(
          "h-full rounded-sm",
          pressureFill(fraction),
          (fraction ?? 0) > 0 && "min-w-0.5",
        )}
        style={{ width: `${Math.min(100, Math.max(0, (fraction ?? 0) * 100))}%` }}
      />
    </div>
  );
}

function CpuCard({ snapshot, mode }: { snapshot: HostMonitorSnapshot; mode: HostMonitorMode }) {
  const cpu = metricValue(snapshot.cpuTotal, mode);
  const compact = snapshot.cpuCores.length > 32;
  return (
    <Card
      title="CPU"
      suffix={snapshot.cpuCount === 1 ? "1 core" : `${snapshot.cpuCount} cores`}
      value={formatPercent(cpu === null ? null : cpu * 100)}
      fraction={cpu}
    >
      {snapshot.cpuCores.length > 0 ? (
        <div className={cn("grid gap-x-4 gap-y-1.5", coreGridClass(snapshot.cpuCores.length))}>
          {snapshot.cpuCores.map((core) => {
            const value = metricValue(core.utilization, mode);
            return (
              <div key={core.id} className="flex min-w-0 items-center gap-2">
                <span className="w-5 shrink-0 text-end text-xs text-muted-foreground tabular-nums">
                  {core.id}
                </span>
                <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-sm bg-muted" aria-hidden>
                  <div
                    className={cn(
                      "h-full rounded-sm",
                      pressureFill(value),
                      (value ?? 0) > 0 && "min-w-0.5",
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, (value ?? 0) * 100))}%` }}
                  />
                </div>
                {!compact ? (
                  <span
                    className={cn(
                      "w-9 shrink-0 text-end text-xs tabular-nums",
                      corePercentTone(value),
                    )}
                  >
                    {formatPercent(value === null ? null : value * 100)}
                  </span>
                ) : null}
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
  return (
    <Card
      title="Memory"
      suffix={used === null ? null : `${formatBytes(used)} / ${formatBytes(total)}`}
      value={formatPercent(fraction === null ? null : fraction * 100)}
      fraction={fraction}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex h-2 w-full overflow-hidden rounded-sm bg-muted" aria-hidden>
          <div
            className={cn("h-full", pressureFill(fraction), (fraction ?? 0) > 0 && "min-w-0.5")}
            style={{ width: `${Math.min(100, Math.max(0, (fraction ?? 0) * 100))}%` }}
          />
          {cacheFraction > 0 ? (
            <div className="h-full bg-primary/25" style={{ width: `${cacheFraction * 100}%` }} />
          ) : null}
        </div>
        {cache !== null ? (
          <span className="truncate text-xs text-muted-foreground tabular-nums">
            {`Cache ${formatBytes(cache)}`}
          </span>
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
  return (
    <Card
      title="Disk"
      suffix={`R ${formatRate(read)} · W ${formatRate(write)}`}
      value={formatPercent(primaryFraction === null ? null : primaryFraction * 100)}
      fraction={primaryFraction}
    >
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
    <div className="flex min-w-0 flex-col gap-2.5">
      <CpuCard snapshot={snapshot} mode={mode} />
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <MemoryCard snapshot={snapshot} mode={mode} />
        <DiskCard snapshot={snapshot} mode={mode} />
      </div>
    </div>
  );
}
