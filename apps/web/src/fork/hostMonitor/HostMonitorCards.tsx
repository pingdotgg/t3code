import type { HostMonitorMode, HostMonitorMount, HostMonitorSnapshot } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { formatPercent, metricValue, pressureLevel } from "./hostMonitor.logic";

const MAX_MOUNTS = 3;
const RING_RADIUS = 25;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function pressureText(fraction: number | null) {
  if (fraction === null) return "text-muted-foreground";
  const level = pressureLevel(fraction);
  return level === "critical"
    ? "text-error"
    : level === "warning"
      ? "text-warning"
      : "text-foreground";
}

function pressureStroke(fraction: number | null) {
  const level = pressureLevel(fraction);
  if (level === "critical") return "stroke-error";
  if (level === "warning") return "stroke-warning";
  return "stroke-[#2d7d68] dark:stroke-[#5ba892]";
}

function pressureFill(fraction: number | null) {
  const level = pressureLevel(fraction);
  if (level === "critical") return "bg-error";
  if (level === "warning") return "bg-warning";
  return "bg-[#2d7d68] dark:bg-[#5ba892]";
}

function corePercentTone(fraction: number | null) {
  const level = pressureLevel(fraction);
  if (level === "critical") return "text-error font-medium";
  if (level === "warning") return "text-warning font-medium";
  if (fraction === null || fraction < 0.08) return "text-muted-foreground";
  return "text-foreground";
}

function RingGauge({ fraction }: { fraction: number | null }) {
  const clamped = fraction === null ? 0 : Math.max(0, Math.min(1, fraction));
  const offset = RING_CIRCUMFERENCE * (1 - clamped);
  return (
    <div className="relative grid size-[62px] shrink-0 place-items-center">
      <svg viewBox="0 0 62 62" className="size-[62px] -rotate-90" aria-hidden>
        <circle
          cx={31}
          cy={31}
          r={RING_RADIUS}
          fill="none"
          strokeWidth={5.5}
          className="stroke-foreground/8"
        />
        <circle
          cx={31}
          cy={31}
          r={RING_RADIUS}
          fill="none"
          strokeWidth={5.5}
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE.toFixed(1)}
          strokeDashoffset={offset.toFixed(1)}
          className={cn(
            "transition-[stroke-dashoffset,stroke,opacity] duration-200 ease-out motion-reduce:transition-none",
            pressureStroke(fraction),
            clamped <= 0 && "opacity-0",
          )}
        />
      </svg>
      <span
        className={cn(
          "absolute text-sm font-semibold tracking-tight tabular-nums",
          pressureText(fraction),
        )}
      >
        {formatPercent(fraction === null ? null : fraction * 100)}
      </span>
    </div>
  );
}

function VitalSection({
  title,
  fraction,
  meta,
  divider = false,
  children,
}: {
  title: string;
  fraction: number | null;
  meta: ReactNode;
  divider?: boolean;
  children?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cn("flex min-w-0 flex-col gap-2.5", divider && "md:border-t md:pt-4.5")}
    >
      <div className="flex min-w-0 flex-col items-center gap-1.5 text-center md:flex-row md:items-center md:gap-3.5 md:text-start">
        <RingGauge fraction={fraction} />
        <div className="flex min-w-0 max-w-full flex-col gap-0.5">
          <h2 className="text-sm leading-4 font-semibold text-foreground">{title}</h2>
          {meta}
        </div>
      </div>
      {children}
    </section>
  );
}

function CpuSection({ snapshot, mode }: { snapshot: HostMonitorSnapshot; mode: HostMonitorMode }) {
  const cpu = metricValue(snapshot.cpuTotal, mode);
  const manyCores = snapshot.cpuCores.length > 16;
  const compact = snapshot.cpuCores.length > 32;
  return (
    <VitalSection
      title="CPU"
      fraction={cpu}
      meta={
        <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
          {snapshot.cpuCount === 1 ? "1 core" : `${snapshot.cpuCount} cores`}
        </span>
      }
    >
      {snapshot.cpuCores.length > 0 ? (
        <div
          className={cn(
            "hidden md:grid",
            manyCores ? "grid-cols-4 gap-x-2 gap-y-1.5" : "grid-cols-2 gap-x-2.5 gap-y-1.5",
          )}
        >
          {snapshot.cpuCores.map((core) => {
            const value = metricValue(core.utilization, mode);
            return (
              <div
                key={core.id}
                className={cn("flex min-w-0 items-center", manyCores ? "gap-1" : "gap-1.5")}
              >
                <span
                  className={cn(
                    "w-3.5 shrink-0 text-end text-muted-foreground tabular-nums",
                    manyCores ? "text-3xs" : "text-2xs",
                  )}
                >
                  {core.id}
                </span>
                <div
                  className="h-1.25 min-w-0 flex-1 overflow-hidden rounded-full bg-foreground/8"
                  aria-hidden
                >
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width,background-color] duration-200 ease-out motion-reduce:transition-none",
                      pressureFill(value),
                      (value ?? 0) > 0 && "min-w-0.5",
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, (value ?? 0) * 100))}%` }}
                  />
                </div>
                {!compact ? (
                  <span
                    className={cn(
                      "shrink-0 text-end tabular-nums",
                      manyCores ? "w-4.5 text-3xs" : "w-7 text-2xs",
                      corePercentTone(value),
                    )}
                  >
                    {manyCores
                      ? value === null
                        ? "–"
                        : String(Math.round(value * 100))
                      : formatPercent(value === null ? null : value * 100)}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </VitalSection>
  );
}

function MemorySection({
  snapshot,
  mode,
}: {
  snapshot: HostMonitorSnapshot;
  mode: HostMonitorMode;
}) {
  const total = snapshot.memoryTotalBytes;
  const used = metricValue(snapshot.memoryUsedBytes, mode);
  const fraction = used === null || total <= 0 ? null : used / total;
  const cache = snapshot.memoryCacheBytes;
  const cacheFraction =
    cache === null || total <= 0 ? 0 : Math.max(0, Math.min(cache / total, 1 - (fraction ?? 0)));
  return (
    <VitalSection
      title="Memory"
      fraction={fraction}
      divider
      meta={
        <>
          {used !== null ? (
            <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
              {`${formatBytes(used)} / ${formatBytes(total)}`}
            </span>
          ) : null}
          {cache !== null ? (
            <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
              {`Cache ${formatBytes(cache)}`}
            </span>
          ) : null}
        </>
      }
    >
      <div
        className="hidden h-1.75 w-full overflow-hidden rounded-full bg-foreground/8 md:flex"
        aria-hidden
      >
        <div
          className={cn(
            "h-full transition-[width,background-color] duration-200 ease-out motion-reduce:transition-none",
            pressureFill(fraction),
            (fraction ?? 0) > 0 && "min-w-0.5",
          )}
          style={{ width: `${Math.min(100, Math.max(0, (fraction ?? 0) * 100))}%` }}
        />
        {cacheFraction > 0 ? (
          <div
            className="h-full bg-muted-foreground/30 transition-[width] duration-200 ease-out motion-reduce:transition-none"
            style={{ width: `${cacheFraction * 100}%` }}
          />
        ) : null}
      </div>
    </VitalSection>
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

function DiskSection({ snapshot, mode }: { snapshot: HostMonitorSnapshot; mode: HostMonitorMode }) {
  const mounts = shownMounts(snapshot.mounts);
  const primary = mounts[0];
  const primaryFraction =
    primary && primary.totalBytes > 0 ? primary.usedBytes / primary.totalBytes : null;
  const read = metricValue(snapshot.diskReadBytesPerSec, mode);
  const write = metricValue(snapshot.diskWriteBytesPerSec, mode);
  return (
    <VitalSection
      title="Disk"
      fraction={primaryFraction}
      divider
      meta={
        <>
          <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
            {`R ${formatRate(read)}`}
          </span>
          <span className="truncate text-xs leading-4 text-muted-foreground tabular-nums">
            {`W ${formatRate(write)}`}
          </span>
        </>
      }
    >
      {mounts.length > 0 ? (
        <div className="hidden flex-col gap-2 md:flex">
          {mounts.map((mount) => {
            const fraction = mount.totalBytes > 0 ? mount.usedBytes / mount.totalBytes : null;
            return (
              <div key={mount.mountPoint} className="flex min-w-0 flex-col gap-1">
                <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                  <SharedTooltipTrigger
                    render={
                      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground/80" />
                    }
                    label={mount.mountPoint}
                    variant="code"
                  >
                    {mount.mountPoint}
                  </SharedTooltipTrigger>
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    {`${formatBytes(mount.freeBytes)} free`}
                  </span>
                </div>
                <div
                  className="h-1 w-full overflow-hidden rounded-full bg-foreground/8"
                  aria-hidden
                >
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width,background-color] duration-200 ease-out motion-reduce:transition-none",
                      pressureFill(fraction),
                      (fraction ?? 0) > 0 && "min-w-0.5",
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, (fraction ?? 0) * 100))}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </VitalSection>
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
    <aside
      aria-label="System vitals"
      className="grid shrink-0 grid-cols-3 gap-2.5 border-b bg-muted/30 px-3.5 py-3 md:flex md:min-h-0 md:min-w-0 md:flex-col md:gap-5 md:overflow-y-auto md:border-e md:border-b-0 md:px-4 md:py-4.5"
    >
      <CpuSection snapshot={snapshot} mode={mode} />
      <MemorySection snapshot={snapshot} mode={mode} />
      <DiskSection snapshot={snapshot} mode={mode} />
    </aside>
  );
}
