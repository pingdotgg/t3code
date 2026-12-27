import type {
  HostStorageSummary,
  SystemMonitorHistoryPoint,
} from "@t3tools/client-runtime/host-storage";
import {
  changeProcessSort,
  defaultProcessSort,
  monitorGrid,
  monitorMetrics,
  monitorProcesses,
  processColumns,
  processorGraphs,
  type MonitorGraph,
} from "@t3tools/client-runtime/system-monitor";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, ArrowRightIcon, HardDriveIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

function Chart({
  chart,
  color,
  mini = false,
}: {
  chart: MonitorGraph;
  color: string;
  mini?: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 600 200"
      preserveAspectRatio="none"
      className={cn("block size-full", mini ? "bg-foreground/[0.045]" : "bg-foreground/[0.015]")}
    >
      {!mini && (
        <path
          d={monitorGrid}
          className="stroke-foreground/10"
          shapeRendering="crispEdges"
          fill="none"
          vectorEffect="non-scaling-stroke"
        />
      )}
      <path
        d={chart.area}
        fill={color}
        className={mini ? "opacity-65" : "opacity-45 dark:opacity-50"}
      />
      <path
        d={chart.line}
        stroke={color}
        fill="none"
        strokeWidth={mini ? 1.25 : 1.8}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export function Performance({
  snapshot,
  history,
  arch,
  selected,
  onSelect,
  onStorage,
}: {
  snapshot: HostResourcesSnapshot;
  history: readonly SystemMonitorHistoryPoint[];
  arch: string | undefined;
  selected: string;
  onSelect: (id: string) => void;
  onStorage: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [perCore, setPerCore] = useState(false);
  const { metrics, active, cpu } = monitorMetrics(snapshot, history, selected, arch, m);
  return (
    <div className="flex min-h-0 flex-1 flex-col tabular-nums md:flex-row">
      <div className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 md:w-60 md:flex-col md:overflow-x-hidden md:overflow-y-auto md:border-e md:border-b-0 md:py-3">
        {metrics.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={active.id === item.id}
            onClick={() => onSelect(item.id)}
            className="flex w-44 shrink-0 items-center gap-3 rounded-md p-2 text-start hover:bg-muted/35 aria-pressed:bg-foreground/[0.09] md:w-full md:py-3"
          >
            <span className="h-8 w-10 shrink-0 md:h-11 md:w-15">
              <Chart chart={item.chart} color={item.color} mini />
            </span>
            <span className="min-w-0 space-y-1">
              <span className="block truncate text-sm font-semibold">{item.label}</span>
              <span className="block text-xs leading-4 text-muted-foreground">{item.readout}</span>
            </span>
          </button>
        ))}
      </div>
      <div key={active.id} className="min-w-0 flex-1 overflow-y-auto p-4 sm:p-6 lg:px-8 lg:py-7">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="wrap-anywhere text-3xl font-medium tracking-tight">{active.label}</h3>
          <span className="max-w-full wrap-anywhere text-base">{active.model}</span>
        </div>
        <div className="mt-4 mb-2 flex min-h-7 flex-wrap items-end justify-between gap-1 text-xs text-muted-foreground">
          {cpu ? (
            <div className="max-w-full overflow-x-auto">
              <ToggleGroup
                value={[perCore ? "core" : "overall"]}
                aria-label={gt`CPU chart`}
                onValueChange={([value]) => {
                  if (value) setPerCore(value === "core");
                }}
              >
                <Toggle value="overall">{gt`Overall utilization`}</Toggle>
                <Toggle value="core">{gt`Logical processors`}</Toggle>
              </ToggleGroup>
            </div>
          ) : (
            <span>{active.caption}</span>
          )}
          <span>{active.chart.maximum}</span>
        </div>
        {cpu && perCore ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {processorGraphs(snapshot, history, m).map((core) => (
              <div key={core.id}>
                <div className="mb-1 text-xs text-muted-foreground">{core.label}</div>
                <div className="h-16">
                  <Chart chart={core.chart} color={active.color} />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="h-48 sm:h-[clamp(12rem,40dvh,24rem)]">
            <Chart chart={active.chart} color={active.color} />
          </div>
        )}
        <div className="mt-1.5 flex justify-between text-xs text-muted-foreground">
          <span>{gt`60 seconds`}</span>
          <span>0</span>
        </div>
        <div className="mt-6 grid gap-6 lg:grid-cols-[1.1fr_1fr] xl:gap-10">
          <dl className="grid grid-cols-2 content-start gap-x-4 gap-y-4">
            {active.stats.map(({ label, value }) => (
              <div key={label}>
                <dt className="text-sm text-muted-foreground">{label}</dt>
                <dd className="mt-0.5 wrap-anywhere text-xl tracking-tight lg:text-2xl">{value}</dd>
              </div>
            ))}
          </dl>
          <div>
            {active.id === "disk" && (
              <h4 className="mb-2 text-sm font-medium">{gt`Mounted drives`}</h4>
            )}
            <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] items-baseline gap-x-5 gap-y-2 text-sm">
              {active.specs.map(({ label, value }) => (
                <div key={label} className="contents">
                  <dt className="wrap-anywhere text-muted-foreground">{label}</dt>
                  <dd className="wrap-anywhere">{value}</dd>
                </div>
              ))}
            </dl>
            {active.id === "disk" && (
              <div className="mt-3">
                <Button variant="ghost" size="sm" onClick={onStorage}>
                  {gt`Analyze storage`}
                  <ArrowRightIcon />
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Processes({ snapshot }: { snapshot: HostResourcesSnapshot }) {
  const gt = useGT();
  const m = useMessages();
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState(defaultProcessSort);
  const rows = monitorProcesses(snapshot, filter, sort);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <div className="w-full sm:max-w-80">
          <Input
            size="sm"
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={gt`Filter by process name, user, or PID`}
            aria-label={gt`Filter processes`}
          />
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {snapshot.processCount != null
            ? gt`Top processes · ${{ total: snapshot.processCount }} total`
            : gt`Top processes`}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto border-t">
        <table className="w-full min-w-[40rem] border-collapse text-start text-sm tabular-nums">
          <thead className="sticky top-0 bg-background">
            <tr>
              {processColumns.map(({ key, label }) => (
                <th
                  key={key}
                  aria-sort={
                    sort.key === key ? (sort.descending ? "descending" : "ascending") : "none"
                  }
                  className="border-e border-b p-0 last:border-e-0"
                >
                  <button
                    type="button"
                    onClick={() => setSort(changeProcessSort(sort, key))}
                    className={cn(
                      "flex w-full items-center gap-2 px-5 py-3 text-xs font-medium hover:bg-muted/60",
                      sort.key === key ? "bg-muted/60" : "bg-muted/20 text-muted-foreground",
                      (key === "cpuPercent" || key === "memoryBytes") && "justify-end",
                    )}
                  >
                    {m(label)}
                    {key === sort.key &&
                      (sort.descending ? (
                        <ArrowDownIcon className="size-3.5" />
                      ) : (
                        <ArrowUpIcon className="size-3.5" />
                      ))}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {rows.map((proc) => (
              <tr key={proc.pid} className="hover:bg-muted/40">
                {processColumns.map(({ key }) => (
                  <td
                    key={key}
                    className={cn(
                      "max-w-64 truncate border-e border-border/50 px-5 py-2.5 last:border-e-0",
                      key === "name"
                        ? "font-medium"
                        : key === "cpuPercent"
                          ? "bg-info/[0.07] text-end"
                          : key === "memoryBytes"
                            ? "bg-primary/[0.07] text-end"
                            : "text-muted-foreground",
                    )}
                  >
                    {proc[key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <p className="p-6 text-center text-sm text-muted-foreground">
            {filter ? gt`No matching processes` : gt`No processes reported by this host.`}
          </p>
        )}
      </div>
    </div>
  );
}

function loadBarClassName(percent: number): string {
  if (percent >= 90) return "bg-destructive";
  if (percent >= 75) return "bg-warning";
  return "bg-primary";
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
