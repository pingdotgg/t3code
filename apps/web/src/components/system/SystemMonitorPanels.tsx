import {
  formatBytesPerSecond,
  summarizeHostResources,
  type HostStorageSummary,
  type SystemMonitorHistoryPoint,
} from "@t3tools/client-runtime/host-storage";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { part, plural, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CpuIcon,
  FanIcon,
  FlameIcon,
  GaugeIcon,
  HardDriveIcon,
  MemoryStickIcon,
  MicrochipIcon,
  NetworkIcon,
  ZapIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

export function loadBarClassName(percent: number): string {
  if (percent >= 90) return "bg-destructive";
  if (percent >= 75) return "bg-warning";
  return "bg-primary";
}

export function LiveBtopOverview({
  snapshot,
  resources,
  history,
}: {
  readonly snapshot: HostResourcesSnapshot;
  readonly resources: ReturnType<typeof summarizeHostResources>;
  readonly history: ReadonlyArray<SystemMonitorHistoryPoint>;
}) {
  const gt = useGT();
  const { memory, swap, cpuPercent, cpuCores, gpus } = resources;
  const cpuSeries = history.map((point) => point.cpuPercent ?? 0);
  const memSeries = history.map((point) => point.memoryPercent);

  return (
    <div className="space-y-4">
      {/* CPU Panel */}
      <div className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CpuIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium">
              {gt({ context: "machine load row label" })`CPU`}
            </span>
            {snapshot.cpuModel ? (
              <span className="truncate text-xs text-muted-foreground">{snapshot.cpuModel}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-xs tabular-nums text-muted-foreground">
            {resources.cpuFrequencyLabel ? (
              <span className="inline-flex items-center gap-1 font-mono">
                <GaugeIcon className="size-3" />
                {resources.cpuFrequencyLabel}
              </span>
            ) : null}
            {resources.cpuTemperatureC !== null ? (
              <span className="inline-flex items-center gap-1 font-mono">
                <FlameIcon className="size-3" />
                {`${Math.round(resources.cpuTemperatureC)}°C`}
              </span>
            ) : null}
            <span>
              {gt`${plural(
                { count: snapshot.cpuCount },
                {
                  one: part`${{ count: snapshot.cpuCount }} CPU`,
                  other: part`${{ count: snapshot.cpuCount }} CPUs`,
                },
              )}`}
            </span>
            <span className="font-mono text-sm font-semibold text-foreground">
              {cpuPercent === null ? gt`Unavailable` : `${cpuPercent}%`}
            </span>
          </div>
        </div>

        <SparklineGraph
          primary={cpuSeries}
          maxValue={100}
          height={76}
          label={gt`CPU utilization history`}
        />

        {cpuCores.length > 0 ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-2xs text-muted-foreground">
              <span>{gt`Per-core load`}</span>
              <span className="font-mono tabular-nums">
                {gt`${{ count: cpuCores.length }} threads`}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-8">
              {cpuCores.map((core) => (
                <div
                  key={core.id}
                  className="rounded border border-border/50 bg-muted/20 px-1.5 py-1 space-y-1"
                >
                  <div className="flex items-center justify-between font-mono text-2xs tabular-nums">
                    <span className="text-muted-foreground">{core.label}</span>
                    <span className="text-foreground">{`${core.percent}%`}</span>
                  </div>
                  <div
                    aria-hidden
                    className="h-1 overflow-hidden rounded-full bg-muted-foreground/15"
                  >
                    <div
                      className={cn("h-full rounded-full", loadBarClassName(core.percent))}
                      style={{ width: `${core.percent}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Memory + GPUs Grid */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Memory & Swap Panel */}
        <div className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MemoryStickIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="text-sm font-medium">
                {gt({ context: "machine load row label" })`Memory`}
              </span>
            </div>
            <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
              {memory.totalBytes > 0 ? `${memory.usedPercent}%` : gt`Unavailable`}
            </span>
          </div>

          <SparklineGraph
            primary={memSeries}
            maxValue={100}
            height={56}
            label={gt`Memory usage history`}
          />

          {memory.totalBytes > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
              <span>
                {gt`Used: ${{ value: formatBytes(memory.usedBytes) }} / ${{ total: formatBytes(memory.totalBytes) }}`}
              </span>
              {memory.cachedBytes !== null ? (
                <span>{gt`Cached: ${{ value: formatBytes(memory.cachedBytes) }}`}</span>
              ) : null}
              <span>{gt`Available: ${{ value: formatBytes(memory.availableBytes) }}`}</span>
            </div>
          ) : null}

          {swap ? (
            <div className="space-y-1 border-t border-border/50 pt-2.5">
              <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
                <span>{gt`Swap`}</span>
                <span className="font-mono">
                  {`${formatBytes(swap.usedBytes)} / ${formatBytes(swap.totalBytes)} (${swap.usedPercent}%)`}
                </span>
              </div>
              <div
                aria-hidden
                className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15"
              >
                <div
                  className={cn("h-full rounded-full", loadBarClassName(swap.usedPercent))}
                  style={{ width: `${swap.usedPercent}%` }}
                />
              </div>
            </div>
          ) : null}
        </div>

        {/* Network & Disk I/O Stack */}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1">
          <NetworkCard resources={resources} history={history} />
          <DiskIoCard resources={resources} history={history} />
        </div>
      </div>

      {/* GPUs Panel */}
      {gpus.length > 0 ? (
        <div className={cn("grid gap-4", gpus.length > 1 && "lg:grid-cols-2")}>
          {gpus.map((gpu, index) => {
            const gpuSeries = history.map((point) => point.gpuPercents[index] ?? 0);
            return (
              <div
                key={gpu.key}
                className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <MicrochipIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span className="wrap-anywhere text-sm font-medium leading-snug">
                      {gt`GPU · ${{ name: gpu.name }}`}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-foreground">
                    {gpu.usedPercent === null ? gt`Unavailable` : `${gpu.usedPercent}%`}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
                  {gpu.temperatureC != null ? (
                    <span className="inline-flex items-center gap-1">
                      <FlameIcon className="size-3" />
                      {`${Math.round(gpu.temperatureC)}°C`}
                    </span>
                  ) : null}
                  {gpu.powerWatts != null ? (
                    <span className="inline-flex items-center gap-1">
                      <ZapIcon className="size-3" />
                      {gpu.powerLimitWatts != null
                        ? `${Math.round(gpu.powerWatts)}W / ${Math.round(gpu.powerLimitWatts)}W`
                        : `${Math.round(gpu.powerWatts)}W`}
                    </span>
                  ) : null}
                  {gpu.fanSpeedPercent != null ? (
                    <span className="inline-flex items-center gap-1">
                      <FanIcon className="size-3" />
                      {`${gpu.fanSpeedPercent}%`}
                    </span>
                  ) : null}
                  {gpu.clockCoreMhz != null ? (
                    <span>
                      {gpu.clockMemoryMhz != null
                        ? gt`${{ core: gpu.clockCoreMhz }} / ${{ memory: gpu.clockMemoryMhz }} MHz`
                        : gt`${{ core: gpu.clockCoreMhz }} MHz`}
                    </span>
                  ) : null}
                </div>

                {gpu.usedPercent !== null ? (
                  <SparklineGraph
                    primary={gpuSeries}
                    maxValue={100}
                    height={48}
                    label={gt`GPU utilization history for ${{ name: gpu.name }}`}
                  />
                ) : null}

                {gpu.usedMemoryBytes !== null && gpu.totalMemoryBytes !== null ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
                      <span>{gt`VRAM`}</span>
                      <span className="font-mono">
                        {`${formatBytes(gpu.usedMemoryBytes)} / ${formatBytes(gpu.totalMemoryBytes)}`}
                        {gpu.vramUsedPercent !== null ? ` (${gpu.vramUsedPercent}%)` : ""}
                      </span>
                    </div>
                    {gpu.vramUsedPercent !== null ? (
                      <div
                        aria-hidden
                        className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15"
                      >
                        <div
                          className={cn(
                            "h-full rounded-full",
                            loadBarClassName(gpu.vramUsedPercent),
                          )}
                          style={{ width: `${gpu.vramUsedPercent}%` }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Processes */}
      {resources.topProcesses.length > 0 ? <ProcessesCard resources={resources} /> : null}
    </div>
  );
}

export function NetworkCard({
  resources,
  history,
}: {
  readonly resources: ReturnType<typeof summarizeHostResources>;
  readonly history: ReadonlyArray<SystemMonitorHistoryPoint>;
}) {
  const gt = useGT();
  const rxSeries = history.map((p) => p.netRxBps);
  const txSeries = history.map((p) => p.netTxBps);
  const peak = Math.max(1024, ...rxSeries, ...txSeries);

  return (
    <div className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <NetworkIcon className="size-4 text-muted-foreground" />
          <span className="text-sm font-medium">{gt`Network`}</span>
        </div>
        <div className="flex items-center gap-2.5 font-mono text-xs tabular-nums">
          <span className="inline-flex items-center gap-0.5 text-primary">
            <ArrowDownIcon className="size-3" />
            {formatBytesPerSecond(resources.networkTotals.rxBytesPerSec)}
          </span>
          <span className="inline-flex items-center gap-0.5 text-muted-foreground">
            <ArrowUpIcon className="size-3" />
            {formatBytesPerSecond(resources.networkTotals.txBytesPerSec)}
          </span>
        </div>
      </div>

      <SparklineGraph
        primary={rxSeries}
        secondary={txSeries}
        maxValue={peak}
        height={44}
        label={gt`Network throughput history`}
      />

      {resources.network.length > 0 ? (
        <div className="space-y-1 text-2xs font-mono tabular-nums text-muted-foreground">
          {resources.network.slice(0, 4).map((iface) => (
            <div key={iface.iface} className="flex items-center justify-between gap-2">
              <span className="truncate text-foreground">{iface.iface}</span>
              <span className="shrink-0">
                {`↓ ${formatBytes(iface.rxTotalBytes)} · ↑ ${formatBytes(iface.txTotalBytes)}`}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{gt`No active network interfaces.`}</p>
      )}
    </div>
  );
}

export function DiskIoCard({
  resources,
  history,
}: {
  readonly resources: ReturnType<typeof summarizeHostResources>;
  readonly history: ReadonlyArray<SystemMonitorHistoryPoint>;
}) {
  const gt = useGT();
  const readSeries = history.map((p) => p.diskReadBps);
  const writeSeries = history.map((p) => p.diskWriteBps);
  const peak = Math.max(1024, ...readSeries, ...writeSeries);

  return (
    <div className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <HardDriveIcon className="size-4 text-muted-foreground" />
          <span className="text-sm font-medium">{gt`Disk I/O`}</span>
        </div>
        <div className="flex items-center gap-2.5 font-mono text-xs tabular-nums">
          <span className="text-primary">
            {gt`R ${{ rate: formatBytesPerSecond(resources.diskIo?.readBytesPerSec ?? 0) }}`}
          </span>
          <span className="text-muted-foreground">
            {gt`W ${{ rate: formatBytesPerSecond(resources.diskIo?.writeBytesPerSec ?? 0) }}`}
          </span>
        </div>
      </div>

      <SparklineGraph
        primary={readSeries}
        secondary={writeSeries}
        maxValue={peak}
        height={44}
        label={gt`Disk read and write throughput history`}
      />

      <p className="text-2xs text-muted-foreground">
        {resources.diskIo
          ? gt`Live block-device read and write throughput across mounted drives.`
          : gt`Disk I/O counters are warming up or unavailable on this host.`}
      </p>
    </div>
  );
}

export function ProcessesCard({
  resources,
}: {
  readonly resources: ReturnType<typeof summarizeHostResources>;
}) {
  const gt = useGT();
  const [sortBy, setSortBy] = useState<"cpu" | "memory">("cpu");
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const rows = [...resources.topProcesses]
    .filter((proc) =>
      needle.length === 0
        ? true
        : proc.name.toLowerCase().includes(needle) ||
          (proc.user?.toLowerCase().includes(needle) ?? false) ||
          String(proc.pid).includes(needle),
    )
    .sort((a, b) =>
      sortBy === "cpu"
        ? b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes
        : b.memoryBytes - a.memoryBytes || b.cpuPercent - a.cpuPercent,
    );

  return (
    <div className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{gt`Processes`}</span>
          {resources.processCount !== null ? (
            <span className="text-xs tabular-nums text-muted-foreground">
              {resources.runningProcessCount !== null
                ? gt`${{ total: resources.processCount }} total · ${{ running: resources.runningProcessCount }} running`
                : gt`${{ total: resources.processCount }} total`}
            </span>
          ) : null}
        </div>
        <ToggleGroup
          size="sm"
          aria-label={gt`Sort processes`}
          value={[sortBy]}
          onValueChange={([selected]) => {
            if (selected === "cpu" || selected === "memory") setSortBy(selected);
          }}
        >
          <Toggle value="cpu">{gt`CPU`}</Toggle>
          <Toggle value="memory">{gt`Memory`}</Toggle>
        </ToggleGroup>
      </div>

      <Input
        size="sm"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder={gt`Filter by process name, user, or PID`}
        aria-label={gt`Filter processes`}
      />

      <div className="overflow-x-auto">
        <table className="w-full border-collapse font-mono text-xs tabular-nums">
          <thead>
            <tr className="border-b border-border/60 text-left text-2xs text-muted-foreground">
              <th className="py-1.5 pr-3 font-medium">{gt`PID`}</th>
              <th className="py-1.5 pr-3 font-medium">{gt`Process`}</th>
              <th className="hidden py-1.5 pr-3 font-medium sm:table-cell">{gt`User`}</th>
              <th className="py-1.5 pr-3 text-right font-medium">{gt`CPU`}</th>
              <th className="py-1.5 text-right font-medium">{gt`Memory`}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/40">
            {rows.map((proc) => (
              <tr key={proc.pid}>
                <td className="py-1.5 pr-3 text-muted-foreground">{proc.pid}</td>
                <td className="max-w-52 truncate py-1.5 pr-3 font-medium text-foreground">
                  {proc.name}
                </td>
                <td className="hidden py-1.5 pr-3 text-muted-foreground sm:table-cell">
                  {proc.user ?? ""}
                </td>
                <td className="py-1.5 pr-3 text-right text-foreground">
                  {`${proc.cpuPercent.toFixed(1)}%`}
                </td>
                <td className="py-1.5 text-right text-foreground">
                  {formatBytes(proc.memoryBytes)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function SparklineGraph({
  primary,
  secondary,
  maxValue,
  height,
  label,
}: {
  readonly primary: ReadonlyArray<number>;
  readonly secondary?: ReadonlyArray<number>;
  readonly maxValue: number;
  readonly height: number;
  readonly label: string;
}) {
  const width = 360;
  const max = Math.max(1, maxValue);
  const slots = 60;

  const toPoints = (values: ReadonlyArray<number>) => {
    if (values.length === 0) return "";
    const offset = Math.max(0, slots - values.length);
    return values
      .map((val, idx) => {
        const x = ((offset + idx) / (slots - 1)) * width;
        const clamped = Math.max(0, Math.min(max, val));
        const y = height - 2 - (clamped / max) * (height - 4);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  };

  const primaryPoints = toPoints(primary);
  const secondaryPoints = secondary ? toPoints(secondary) : "";
  const areaPoints =
    primary.length > 0
      ? `${((Math.max(0, slots - primary.length) / (slots - 1)) * width).toFixed(1)},${height} ${primaryPoints} ${width},${height}`
      : "";

  return (
    <div className="overflow-hidden rounded-md border border-border/50 bg-muted/20">
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="block w-full"
        style={{ height }}
      >
        <line
          x1="0"
          y1={height * 0.25}
          x2={width}
          y2={height * 0.25}
          className="stroke-border/50"
          strokeWidth="1"
          strokeDasharray="2 3"
        />
        <line
          x1="0"
          y1={height * 0.5}
          x2={width}
          y2={height * 0.5}
          className="stroke-border/60"
          strokeWidth="1"
          strokeDasharray="2 3"
        />
        <line
          x1="0"
          y1={height * 0.75}
          x2={width}
          y2={height * 0.75}
          className="stroke-border/50"
          strokeWidth="1"
          strokeDasharray="2 3"
        />
        {areaPoints ? <polygon points={areaPoints} className="fill-primary/15" /> : null}
        {secondaryPoints ? (
          <polyline
            fill="none"
            points={secondaryPoints}
            className="stroke-muted-foreground/70"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
        {primaryPoints ? (
          <polyline
            fill="none"
            points={primaryPoints}
            className="stroke-primary"
            strokeWidth="1.75"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
      </svg>
    </div>
  );
}

export function DiskUsageRow({
  disk,
}: {
  readonly disk: HostStorageSummary["primary"] | HostStorageSummary["disks"][number];
}) {
  const gt = useGT();
  return (
    <UsageMeterRow
      icon={<HardDriveIcon className="size-4" />}
      label={"displayName" in disk ? disk.displayName : gt`Disk`}
      value={disk.usedPercent}
      detail={
        <>
          {"mount" in disk && disk.mount !== disk.displayName ? (
            <span dir="ltr" className="wrap-anywhere font-mono" data-broadcast-private>
              {disk.mount}
            </span>
          ) : null}
          <span>{gt`${{ free: formatBytes(disk.freeBytes) }} free of ${{ total: formatBytes(disk.totalBytes) }}`}</span>
        </>
      }
    />
  );
}

function UsageMeterRow({
  icon,
  label,
  value,
  detail,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly value: number | null;
  readonly detail: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2 px-3 py-3 sm:px-4">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">{icon}</span>
        <span className="wrap-anywhere flex-1 text-sm font-medium">{label}</span>
        <span className="shrink-0 font-mono text-sm tabular-nums">
          {value === null ? gt`Unavailable` : `${value}%`}
        </span>
      </div>
      {value !== null ? (
        <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
          <div
            className={cn("h-full rounded-full", loadBarClassName(value))}
            style={{ width: `${value}%` }}
          />
        </div>
      ) : null}
      {detail ? (
        <div className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
          {detail}
        </div>
      ) : null}
    </div>
  );
}
