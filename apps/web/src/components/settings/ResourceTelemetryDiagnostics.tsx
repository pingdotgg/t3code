import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ProcessSignalActions } from "./ProcessSignalActions";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  ActivityIcon,
  BatteryIcon,
  CircleSlashIcon,
  CpuIcon,
  DatabaseIcon,
  GaugeIcon,
  HardDriveIcon,
  MemoryStickIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import type {
  BackgroundBooleanState,
  EnvironmentId,
  ResourceAttributionEntry,
  ResourceTelemetryAggregate,
  ResourceTelemetryHistoryBucket,
  ResourceTelemetryIoSemantics,
  ResourceTelemetryProcess,
  ResourceTelemetryProcessCategory,
  ResourceTelemetryProcessSummary,
  ResourceTelemetrySourceHealth,
  ResourceTelemetrySourceStatus,
  ServerProcessSignal,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { RegistryContext } from "@effect/atom-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  useResourceTelemetry,
  useResourceTelemetryHistory,
} from "../../lib/resourceTelemetryState";
import { cn } from "../../lib/utils";
import { formatBytes } from "../../lib/formatBytes";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { StatusDot, type StatusDotTone } from "../ui/status-dot";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import {
  formatCpuPercent,
  formatCpuTime,
  formatHistoryWindowLabel,
  formatSamplingStatus,
  processIdentityKey,
  resourceHistoryBarHeight,
  resourceHistoryCpuScaleMax,
  shouldShowResourceMonitorRetry,
  visibleResourceTelemetryProcesses,
} from "./ResourceTelemetryDiagnostics.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsNote, SettingsSection } from "./settingsLayout";

const HISTORY_WINDOWS = [
  { windowMs: 5 * 60_000, bucketMs: 15_000 },
  { windowMs: 15 * 60_000, bucketMs: 30_000 },
  { windowMs: 30 * 60_000, bucketMs: 60_000 },
  { windowMs: 60 * 60_000, bucketMs: 2 * 60_000 },
] as const;

function formatRate(value: number): string {
  return `${formatBytes(value)}/s`;
}

function formatDurationMicros(value: number): string {
  if (value < 1_000) return `${Math.round(value)} µs`;
  if (value < 1_000_000) return `${(value / 1_000).toFixed(2).replace(/\.0+$/, "")} ms`;
  return `${(value / 1_000_000).toFixed(2).replace(/\.0+$/, "")} s`;
}

function formatProcessName(process: Pick<ResourceTelemetryProcess, "command" | "name">): string {
  if (process.name.trim()) return process.name;
  const firstToken = process.command.trim().split(/\s+/)[0] ?? process.command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  return normalized.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? normalized;
}

function categoryLabel(
  category: ResourceTelemetryProcessCategory,
  resolve: MessageResolver = m,
): string {
  switch (category) {
    case "server":
      return resolve(msg("Server"));
    case "server-child":
      return resolve(msg("Backend child"));
    case "provider-root":
      return resolve(msg("Provider"));
    case "terminal-root":
      return resolve(msg("Terminal"));
    case "electron-main":
      return resolve(msg("Electron main"));
    case "electron-renderer":
      return resolve(msg("Renderer"));
    case "electron-gpu":
      return "GPU";
    case "electron-utility":
      return resolve(msg("Electron utility"));
    case "resource-monitor":
      return resolve(msg("Monitor"));
    case "unknown-t3":
      return resolve(msg("T3 process"));
  }
}

function categoryDotTone(category: ResourceTelemetryProcessCategory): StatusDotTone {
  if (category === "resource-monitor") return "warning";
  if (category.startsWith("electron-")) return "info";
  if (category === "server") return "merged";
  return "success";
}

function ioSemanticsLabel(
  semantics: ResourceTelemetryIoSemantics,
  resolve: MessageResolver = m,
): string {
  switch (semantics) {
    case "storage":
      return resolve(msg("Storage bytes"));
    case "logical":
      return resolve(msg("Logical bytes"));
    case "all-io":
      return resolve(msg("All I/O bytes"));
    case "unavailable":
      return resolve(msg("Unavailable"));
  }
}

function booleanStateLabel(
  value: BackgroundBooleanState,
  labels: { readonly true: string; readonly false: string },
  resolve: MessageResolver = m,
): string {
  if (value === "true") return labels.true;
  if (value === "false") return labels.false;
  return resolve(msg("Unknown"));
}

function sourceStatusTone(status: ResourceTelemetrySourceStatus): "default" | "warning" | "danger" {
  if (status === "healthy") return "default";
  if (status === "starting" || status === "degraded") return "warning";
  return "danger";
}

function SourceStatusBadge({
  label,
  status,
  presentation,
}: {
  label: string;
  status: ResourceTelemetrySourceStatus;
  presentation?:
    | {
        readonly label: string;
        readonly tone: "neutral";
      }
    | undefined;
}) {
  const tone = presentation?.tone ?? sourceStatusTone(status);
  const badgeVariant =
    tone === "neutral"
      ? "secondary"
      : tone === "default"
        ? "success"
        : tone === "warning"
          ? "warning"
          : "error";
  const dotTone: StatusDotTone =
    tone === "neutral"
      ? "neutral"
      : tone === "default"
        ? "success"
        : tone === "warning"
          ? "warning"
          : "danger";
  const text = label
    ? `${label} ${presentation?.label ?? status}`
    : (presentation?.label ?? status);
  return (
    <Badge variant={badgeVariant} size="sm" className="shrink-0">
      <StatusDot size="sm" tone={dotTone} />
      {text}
    </Badge>
  );
}

function LastSampleLabel({ sampledAt }: { sampledAt: DateTime.Utc | null }) {
  const relative = useRelativeTimeState(sampledAt ? DateTime.formatIso(sampledAt) : null);
  if (relative.status !== "relative") {
    return (
      <span className="text-caption text-dim-foreground">
        <T>Waiting for sample</T>
      </span>
    );
  }
  return (
    <span className="text-caption text-dim-foreground">
      {relative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Updated{" "}
          <span className="font-mono tabular-nums">
            <Var>{relative.value}</Var>
          </span>{" "}
          ago
        </T>
      ) : (
        <T>
          Updated{" "}
          <span className="font-mono tabular-nums">
            <Var>{relative.value}</Var>
          </span>
        </T>
      )}
    </span>
  );
}

function IconStat({
  icon,
  label,
  value,
  detail,
  tone = "default",
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail?: ReactNode;
  tone?: "default" | "warning" | "danger";
}) {
  return (
    <div className="group min-w-0 px-4 py-4 sm:px-5">
      <div className="flex items-center gap-2 text-caption text-dim-foreground">
        <span className="text-dim-foreground transition-colors group-hover:text-foreground/65">
          {icon}
        </span>
        <span className="truncate">{label}</span>
      </div>
      <div
        className={cn(
          "mt-2 truncate font-sans text-title tabular-nums text-foreground",
          tone === "warning" && "text-warning-foreground",
          tone === "danger" && "text-destructive",
        )}
      >
        {value}
      </div>
      {detail ? <div className="mt-1.5 text-meta text-muted-foreground">{detail}</div> : null}
    </div>
  );
}

function AggregateCard({
  label,
  tone,
  aggregate,
}: {
  label: string;
  tone: StatusDotTone;
  aggregate: ResourceTelemetryAggregate;
}) {
  const gt = useGT();
  return (
    <div className="relative overflow-hidden border-t border-divider px-4 py-4 first:border-t-0 md:border-t-0 md:border-l md:first:border-l-0 sm:px-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5 text-caption text-dim-foreground">
          <StatusDot size="sm" tone={tone} />
          <span className="truncate">{label}</span>
        </div>
        <Badge variant="quiet" size="sm" className="shrink-0">
          <span className="font-mono tabular-nums">
            {gt`${plural(
              { count: aggregate.processCount },
              {
                one: part`${{ count: aggregate.processCount }} process`,
                other: part`${{ count: aggregate.processCount }} processes`,
              },
            )}`}
          </span>
        </Badge>
      </div>
      <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-2.5">
        <MetricPair label={gt`CPU`} value={`${formatCpuPercent(aggregate.currentCpuPercent)}%`} />
        <MetricPair label={gt`Memory`} value={formatBytes(aggregate.currentRssBytes)} />
        <MetricPair label={gt`Read`} value={formatRate(aggregate.ioReadBytesPerSecond)} />
        <MetricPair label={gt`Write`} value={formatRate(aggregate.ioWriteBytesPerSecond)} />
      </div>
    </div>
  );
}

function MetricPair({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-caption text-dim-foreground">{label}</div>
      <div className="truncate font-mono text-meta tabular-nums text-foreground">{value}</div>
    </div>
  );
}

function HealthSource({ label, health }: { label: string; health: ResourceTelemetrySourceHealth }) {
  const gt = useGT();
  const expectedInBrowser =
    health.status === "unavailable" &&
    Option.exists(health.lastError, (error) => error.includes("'web' mode"));
  // The page states why the monitor is down once, near the top; here the reason is a tooltip.
  const unavailable = health.status === "unavailable" && !expectedInBrowser;
  const badge = (
    <SourceStatusBadge
      label=""
      status={health.status}
      presentation={
        expectedInBrowser
          ? { label: gt`Desktop only`, tone: "neutral" }
          : unavailable
            ? { label: gt`Unavailable`, tone: "neutral" }
            : undefined
      }
    />
  );
  return (
    <div className="flex items-start justify-between gap-4 border-t border-divider py-3 first:border-t-0">
      <div className="min-w-0">
        <div className="text-label text-strong-foreground">{label}</div>
        {unavailable ? null : (
          <div className="mt-1 text-meta leading-relaxed text-dim-foreground">
            {expectedInBrowser
              ? gt`Available when this page runs inside the desktop app.`
              : Option.match(health.lastError, {
                  onNone: () => gt`No reported errors`,
                  onSome: (error) => error,
                })}
          </div>
        )}
      </div>
      {unavailable && Option.isSome(health.lastError) ? (
        <Tooltip>
          <TooltipTrigger render={<span className="shrink-0" />}>{badge}</TooltipTrigger>
          <TooltipPopup side="top">{health.lastError.value}</TooltipPopup>
        </Tooltip>
      ) : (
        badge
      )}
    </div>
  );
}

function DetailRow({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: ReactNode;
  valueClassName?: string | undefined;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-t border-divider py-2.5 first:border-t-0">
      <span className="text-meta text-muted-foreground">{label}</span>
      <span
        className={cn(
          "min-w-0 text-right font-mono text-meta tabular-nums text-foreground",
          valueClassName,
        )}
      >
        {value}
      </span>
    </div>
  );
}

function HistoryWindowSelector({
  selectedWindowMs,
  onSelect,
}: {
  selectedWindowMs: number;
  onSelect: (windowMs: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <ToggleGroup
      aria-label={gt`Resource history period`}
      variant="segmented"
      value={[String(selectedWindowMs)]}
      onValueChange={(next) => {
        const selected = HISTORY_WINDOWS.find((option) => String(option.windowMs) === next[0]);
        if (selected) onSelect(selected.windowMs);
      }}
    >
      {HISTORY_WINDOWS.map((option) => (
        <Toggle key={option.windowMs} value={String(option.windowMs)}>
          {formatHistoryWindowLabel(option.windowMs, messages)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

function ResourceHistoryChart({
  buckets,
}: {
  buckets: ReadonlyArray<ResourceTelemetryHistoryBucket>;
}) {
  const gt = useGT();
  const maxCpu = resourceHistoryCpuScaleMax(buckets);
  const maxIo = Math.max(1, ...buckets.map((bucket) => bucket.ioReadBytes + bucket.ioWriteBytes));

  return (
    <div className="border-t border-divider px-4 py-4 sm:px-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-caption text-dim-foreground">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-3 rounded-full bg-foreground opacity-70" /> <T>CPU average</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-3 rounded-full bg-muted-foreground opacity-65" />{" "}
            <T>I/O reads</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-3 rounded-full bg-dim-foreground opacity-75" />{" "}
            <T>I/O writes</T>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums">
          <span>{gt`Peak CPU ${{ cpu: maxCpu.toFixed(0) }}%`}</span>
          <span>{gt`Peak I/O ${{ io: formatBytes(maxIo) }}`}</span>
        </div>
      </div>
      <div className="flex h-32 items-end gap-1 overflow-hidden rounded-control surface-well px-2 pt-3 pb-2">
        {buckets.map((bucket) => {
          const cpuHeight = resourceHistoryBarHeight({
            value: bucket.avgCpuPercent,
            max: maxCpu,
            minimumVisiblePercent: 2,
          });
          const readHeight = resourceHistoryBarHeight({
            value: bucket.ioReadBytes,
            max: maxIo,
            minimumVisiblePercent: 1,
          });
          const writeHeight = resourceHistoryBarHeight({
            value: bucket.ioWriteBytes,
            max: maxIo,
            minimumVisiblePercent: 1,
          });
          return (
            <SharedTooltipTrigger
              key={DateTime.formatIso(bucket.startedAt)}
              render={
                <div className="grid h-full min-w-1 flex-1 grid-cols-3 items-end gap-px">
                  <span
                    className="block rounded-t-kbd bg-foreground opacity-70"
                    style={{ height: `${cpuHeight}%` }}
                  />
                  <span
                    className="block rounded-t-kbd bg-muted-foreground opacity-65"
                    style={{ height: `${readHeight}%` }}
                  />
                  <span
                    className="block rounded-t-kbd bg-dim-foreground opacity-75"
                    style={{ height: `${writeHeight}%` }}
                  />
                </div>
              }
              label={
                <>
                  <div className="space-y-0.5">
                    <div>{gt`CPU avg ${{ percent: formatCpuPercent(bucket.avgCpuPercent) }}%`}</div>
                    <div>{gt`CPU peak ${{ percent: formatCpuPercent(bucket.maxCpuPercent) }}%`}</div>
                    <div>{gt`Read ${{ bytes: formatBytes(bucket.ioReadBytes) }}`}</div>
                    <div>{gt`Write ${{ bytes: formatBytes(bucket.ioWriteBytes) }}`}</div>
                  </div>
                </>
              }
              className="text-left"
            />
          );
        })}
      </div>
    </div>
  );
}

function ProcessTreeName({
  process,
  collapsed,
  onToggle,
}: {
  process: ResourceTelemetryProcess;
  collapsed: boolean;
  onToggle: (process: ResourceTelemetryProcess) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const name = formatProcessName(process);
  const hasChildren = process.childPids.length > 0;
  return (
    <div
      className="grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2"
      style={{ paddingLeft: `${Math.min(process.depth, 7) * 10}px` }}
    >
      {hasChildren ? (
        <Button
          size="icon-micro"
          variant="ghost-muted"
          onClick={() => onToggle(process)}
          aria-label={collapsed ? gt`Expand ${{ name }}` : gt`Collapse ${{ name }}`}
        >
          {collapsed ? (
            <ChevronRightIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
        </Button>
      ) : (
        <span className="size-5" aria-hidden />
      )}
      <StatusDot tone={categoryDotTone(process.category)} />
      <div className="min-w-0">
        <SharedTooltipTrigger
          render={<div className="truncate text-label text-strong-foreground">{name}</div>}
          label={process.command || process.name}
          variant="code"
        />
        <ProcessDetail>
          <span>{categoryLabel(process.category, messages)}</span>
          <span>
            <T>
              PID <Var>{process.identity.pid}</Var>
            </T>
          </span>
        </ProcessDetail>
      </div>
    </div>
  );
}

/** One quiet line saying why a measurement is missing, in place of an error banner. */
function UnavailableNote({ children }: { children: ReactNode }) {
  return (
    <SettingsNote icon={<CircleSlashIcon className="text-dim-foreground" />}>
      {children}
    </SettingsNote>
  );
}

/** A section whose data needs the monitor, once the reason has been stated above. */
function UnavailableRows() {
  return (
    <div className="px-4 py-4 text-meta text-muted-foreground sm:px-5">
      <T>Unavailable</T>
    </div>
  );
}

/** The muted second line under a process name. */
function ProcessDetail({ children }: { children: ReactNode }) {
  return (
    <div className="mt-0.5 grid gap-1 font-mono text-meta tabular-nums text-muted-foreground">
      {children}
    </div>
  );
}

/** Read and write stacked in one cell with neutral contrast hierarchy. */
function IoPair({ read, write, tooltip }: { read: string; write: string; tooltip?: ReactNode }) {
  const pair = (
    <div className="font-mono text-meta tabular-nums">
      <div className="truncate whitespace-nowrap text-foreground">{read}</div>
      <div className="truncate whitespace-nowrap text-muted-foreground">{write}</div>
    </div>
  );
  if (!tooltip) return pair;
  return <SharedTooltipTrigger render={pair} label={tooltip} className="text-left" />;
}

function canSignalProcess(process: ResourceTelemetryProcess): boolean {
  return (
    process.category === "server-child" ||
    process.category === "provider-root" ||
    process.category === "terminal-root"
  );
}

function ProcessActions({
  process,
  canMaintainEnvironment,
  signalingKeys,
  onSignal,
}: {
  process: ResourceTelemetryProcess;
  canMaintainEnvironment: boolean;
  signalingKeys: ReadonlySet<string>;
  onSignal: (process: ResourceTelemetryProcess, signal: ServerProcessSignal) => void;
}) {
  if (!canSignalProcess(process)) {
    return <span className="text-caption text-dim-foreground">-</span>;
  }
  const isSignaling = signalingKeys.has(processIdentityKey(process));
  return (
    <ProcessSignalActions
      disabled={!canMaintainEnvironment || isSignaling}
      onSignal={(signal) => onSignal(process, signal)}
    />
  );
}

function ProcessTable({
  processes,
  canMaintainEnvironment,
  signalingKeys,
  onSignal,
}: {
  processes: ReadonlyArray<ResourceTelemetryProcess>;
  canMaintainEnvironment: boolean;
  signalingKeys: ReadonlySet<string>;
  onSignal: (process: ResourceTelemetryProcess, signal: ServerProcessSignal) => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const visible = visibleResourceTelemetryProcesses(processes, collapsed);
  const toggle = (process: ResourceTelemetryProcess) => {
    const identityKey = processIdentityKey(process);
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(identityKey)) {
        next.delete(identityKey);
      } else {
        next.add(identityKey);
      }
      return next;
    });
  };

  return (
    <div className="border-t border-divider">
      <ScrollArea
        chainVerticalScroll
        scrollFade
        hideScrollbars
        className="max-h-[min(68vh,48rem)] w-full max-w-full"
      >
        <table className="w-full table-fixed text-left text-meta">
          <colgroup>
            <col />
            <col className="w-20" />
            <col className="w-22" />
            <col className="w-24" />
            <col className="w-24" />
            <col className="w-28" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-divider surface-card-fill text-caption text-dim-foreground">
            <tr>
              <th className="whitespace-nowrap px-4 py-2 sm:pl-5">
                <T>Process</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>CPU</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>CPU time</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>Memory</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>I/O per sec</T>
              </th>
              <th className="px-2 py-2 sm:pr-4">
                <span className="sr-only">
                  <T>Signal</T>
                </span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-divider">
            {visible.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-5 text-meta text-muted-foreground sm:px-5">
                  <T>Waiting for the native process monitor.</T>
                </td>
              </tr>
            ) : null}
            {visible.map((process) => (
              <tr key={processIdentityKey(process)} className="hover:surface-ghost-hover">
                <td className="px-4 py-2 align-middle sm:pl-5">
                  <ProcessTreeName
                    process={process}
                    collapsed={collapsed.has(processIdentityKey(process))}
                    onToggle={toggle}
                  />
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuPercent(process.cpuPercent)}%
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuTime(process.cpuTimeMs / 1_000, messages)}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatBytes(process.residentBytes)}
                </td>
                <td className="px-3 py-2 text-right align-middle">
                  <IoPair
                    read={formatRate(process.ioReadBytesPerSecond)}
                    write={formatRate(process.ioWriteBytesPerSecond)}
                    tooltip={
                      <div className="space-y-0.5">
                        <div>{gt`Read ${{ bytes: formatRate(process.ioReadBytesPerSecond) }}`}</div>
                        <div>
                          {gt`Write ${{ bytes: formatRate(process.ioWriteBytesPerSecond) }}`}
                        </div>
                        <div>{gt`Read total ${{ bytes: formatBytes(process.ioReadBytes) }}`}</div>
                        <div>{gt`Write total ${{ bytes: formatBytes(process.ioWriteBytes) }}`}</div>
                        <div>{ioSemanticsLabel(process.ioSemantics, messages)}</div>
                      </div>
                    }
                  />
                </td>
                <td className="px-2 py-2 text-right align-middle sm:pr-4">
                  <ProcessActions
                    process={process}
                    canMaintainEnvironment={canMaintainEnvironment}
                    signalingKeys={signalingKeys}
                    onSignal={onSignal}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

function HistoryProcessTable({
  processes,
}: {
  processes: ReadonlyArray<ResourceTelemetryProcessSummary>;
}) {
  const messages = useMessages();
  const gt = useGT();
  return (
    <div className="border-t border-divider">
      <ScrollArea
        chainVerticalScroll
        scrollFade
        hideScrollbars
        className="max-h-[28rem] w-full max-w-full"
      >
        <table className="w-full table-fixed text-left text-meta">
          <colgroup>
            <col />
            <col className="w-22" />
            <col className="w-22" />
            <col className="w-24" />
            <col className="w-24" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-divider surface-card-fill text-caption text-dim-foreground">
            <tr>
              <th className="whitespace-nowrap px-4 py-2 sm:pl-5">
                <T>Process</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>CPU time</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>Peak CPU</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right">
                <T>Peak mem</T>
              </th>
              <th className="whitespace-nowrap px-3 py-2 text-right sm:pr-5">
                <T>I/O</T>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-divider">
            {processes.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-5 text-meta text-muted-foreground sm:px-5">
                  <T>No retained process samples in this window.</T>
                </td>
              </tr>
            ) : null}
            {processes.map((process) => (
              <tr key={processIdentityKey(process)} className="hover:surface-ghost-hover">
                <td className="px-4 py-2 align-middle sm:pl-5">
                  <SharedTooltipTrigger
                    render={
                      <span className="block truncate text-label text-strong-foreground">
                        {process.name || process.command}
                      </span>
                    }
                    label={process.command || process.name}
                    variant="code"
                  />
                  <ProcessDetail>
                    <span>{categoryLabel(process.category, messages)}</span>
                    <span>
                      <T>
                        PID <Var>{process.identity.pid}</Var>
                      </T>
                    </span>
                    <span>
                      {gt`${plural(
                        { count: process.sampleCount },
                        {
                          one: part`${{ count: process.sampleCount }} sample`,
                          other: part`${{ count: process.sampleCount }} samples`,
                        },
                      )}`}
                    </span>
                  </ProcessDetail>
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuTime(process.cpuTimeMs / 1_000, messages)}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuPercent(process.maxCpuPercent)}%
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatBytes(process.peakRssBytes)}
                </td>
                <td className="px-3 py-2 text-right align-middle sm:pr-5">
                  <IoPair
                    read={formatBytes(process.ioReadBytes)}
                    write={formatBytes(process.ioWriteBytes)}
                    tooltip={
                      <div className="space-y-0.5">
                        <div>{gt`Read ${{ bytes: formatBytes(process.ioReadBytes) }}`}</div>
                        <div>{gt`Write ${{ bytes: formatBytes(process.ioWriteBytes) }}`}</div>
                      </div>
                    }
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

function AttributionTable({ entries }: { entries: ReadonlyArray<ResourceAttributionEntry> }) {
  return (
    <div className="border-t border-divider">
      <table className="w-full table-fixed text-left text-meta">
        <colgroup>
          <col />
          <col className="w-24" />
          <col className="w-24" />
          <col className="w-20" />
          <col className="w-20" />
        </colgroup>
        <thead className="border-b border-divider text-caption text-dim-foreground">
          <tr>
            <th className="whitespace-nowrap px-4 py-2 sm:pl-5">
              <T>Operation</T>
            </th>
            <th className="whitespace-nowrap px-3 py-2 text-right">
              <T>Read</T>
            </th>
            <th className="whitespace-nowrap px-3 py-2 text-right">
              <T>Write</T>
            </th>
            <th className="whitespace-nowrap px-3 py-2 text-right">
              <T>Count</T>
            </th>
            <th className="whitespace-nowrap px-3 py-2 text-right sm:pr-5">
              <T>Time</T>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-divider">
          {entries.length === 0 ? (
            <tr>
              <td colSpan={5} className="px-4 py-5 text-meta text-muted-foreground sm:px-5">
                <T>No instrumented application I/O has been recorded yet.</T>
              </td>
            </tr>
          ) : null}
          {entries.map((entry) => (
            <tr key={`${entry.component}:${entry.operation}`} className="hover:surface-ghost-hover">
              <td className="px-4 py-2 align-middle sm:pl-5">
                <div className="truncate text-label text-strong-foreground">{entry.operation}</div>
                <ProcessDetail>{entry.component}</ProcessDetail>
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums text-foreground">
                {formatBytes(entry.logicalReadBytes)}
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums text-foreground">
                {formatBytes(entry.logicalWriteBytes)}
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums">
                {entry.count}
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-right align-middle font-mono tabular-nums text-muted-foreground sm:pr-5">
                {(entry.durationMs / 1_000).toFixed(2).replace(/\.0+$/, "")}s
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ResourceTelemetryDiagnostics({
  environmentId,
}: {
  environmentId: EnvironmentId | null;
}) {
  // Pending signals and retries belong to one environment, so a switch starts fresh.
  return (
    <ResourceTelemetryDiagnosticsBody key={environmentId ?? ""} environmentId={environmentId} />
  );
}

function ResourceTelemetryDiagnosticsBody({
  environmentId,
}: {
  environmentId: EnvironmentId | null;
}) {
  const messages = useMessages();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [windowMs, setWindowMs] = useState(15 * 60_000);
  const selectedWindow =
    HISTORY_WINDOWS.find((option) => option.windowMs === windowMs) ?? HISTORY_WINDOWS[1];
  const canMaintainEnvironment = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const telemetry = useResourceTelemetry(environmentId);
  const retryTelemetry = telemetry.retry;
  const history = useResourceTelemetryHistory(
    {
      windowMs: selectedWindow.windowMs,
      bucketMs: selectedWindow.bucketMs,
    },
    environmentId,
  );
  const signalServerProcess = useAtomCommand(serverEnvironment.signalProcess, {
    reportFailure: false,
  });
  const [signalingKeys, setSignalingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const signalingKeysRef = useRef<ReadonlySet<string>>(new Set());
  const [isRetrying, setIsRetrying] = useState(false);
  const snapshot = telemetry.data;
  // With the native monitor down and nothing sampled, the zeroed totals are unknown, not zero.
  const nativeUnavailableReason =
    snapshot &&
    (snapshot.health.native.status === "unavailable" ||
      snapshot.health.native.status === "stopped") &&
    snapshot.processes.length === 0
      ? Option.getOrElse(
          snapshot.health.native.lastError,
          () => gt`The native process monitor is unavailable.`,
        )
      : null;
  const measured = nativeUnavailableReason === null ? snapshot?.groups.allT3 : undefined;
  const pendingValue = nativeUnavailableReason === null ? "..." : "-";
  const historyProcesses = history.data?.topProcesses ?? [];

  const signalProcess = async (process: ResourceTelemetryProcess, signal: ServerProcessSignal) => {
    const targetEnvironmentId = environmentId;
    if (
      targetEnvironmentId === null ||
      !readEnvironmentScope(targetEnvironmentId, AuthEnvironmentMaintainScope)
    )
      return;
    const identityKey = processIdentityKey(process);
    if (signalingKeysRef.current.has(identityKey)) return;
    const nextSignalingKeys = new Set(signalingKeysRef.current).add(identityKey);
    signalingKeysRef.current = nextSignalingKeys;
    setSignalingKeys(nextSignalingKeys);
    const clearSignaling = () => {
      const next = new Set(signalingKeysRef.current);
      next.delete(identityKey);
      signalingKeysRef.current = next;
      setSignalingKeys(next);
    };

    if (signal === "SIGKILL") {
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          gt`Send SIGKILL to process ${{ pid: process.identity.pid }}? This cannot be handled by the process.`,
          { variant: "destructive" },
        );
      } catch (error) {
        clearSignaling();
        toastManager.add({
          type: "error",
          title: gt`Could not confirm signal`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Failed to send ${{ signal }}.`,
        });
        return;
      }
      if (!confirmed) {
        clearSignaling();
        return;
      }
    }
    if (!readEnvironmentScope(targetEnvironmentId, AuthEnvironmentMaintainScope)) {
      clearSignaling();
      return;
    }
    void signalServerProcess({
      environmentId: targetEnvironmentId,
      input: {
        pid: process.identity.pid,
        startTimeMs: process.identity.startTimeMs,
        signal,
      },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return;
          throw squashAtomCommandFailure(result);
        }
        if (result.value.signaled) return;
        toastManager.add({
          type: "error",
          title: gt`Could not send ${{ signal }}`,
          description: Option.getOrElse(
            result.value.message,
            () => gt`Failed to send ${{ signal }} to process ${{ pid: process.identity.pid }}.`,
          ),
        });
      })
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not send ${{ signal }}`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Failed to send ${{ signal }}.`,
        });
      })
      .finally(() => {
        clearSignaling();
      });
  };

  const retryCollector = () => {
    if (
      environmentId === null ||
      !readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)
    )
      return;
    setIsRetrying(true);
    void retryTelemetry()
      .then(() => {
        // The user can pick another window while the retry runs; refreshing every window
        // re-reads the one on screen and only invalidates the rest.
        for (const option of HISTORY_WINDOWS) {
          registry.refresh(
            serverEnvironment.resourceTelemetryHistory({
              environmentId,
              input: { windowMs: option.windowMs, bucketMs: option.bucketMs },
            }),
          );
        }
      })
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not restart resource monitor`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`The resource monitor retry failed.`,
        });
      })
      .finally(() => {
        setIsRetrying(false);
      });
  };

  const speedLimit = snapshot ? Option.getOrNull(snapshot.speedLimitPercent) : null;
  const collectorNeedsRetry = shouldShowResourceMonitorRetry({
    nativeStatus: snapshot?.health.native.status ?? null,
    error: telemetry.error,
  });
  const hasHostPowerSignal =
    snapshot !== null &&
    (snapshot.power.onBattery !== "unknown" ||
      snapshot.power.lowPowerMode !== "unknown" ||
      snapshot.power.idle !== "unknown" ||
      snapshot.power.locked !== "unknown" ||
      snapshot.power.thermalState !== "unknown");

  return (
    <>
      <SettingsSection
        title={gt`Resource monitor`}
        headerAction={
          <div className="flex items-center gap-2">
            {snapshot && nativeUnavailableReason === null ? (
              <SourceStatusBadge label={gt`Native`} status={snapshot.health.native.status} />
            ) : null}
            <LastSampleLabel sampledAt={snapshot?.readAt ?? null} />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost"
                  disabled={telemetry.isPending}
                  onClick={telemetry.refresh}
                  aria-label={gt`Refresh resource telemetry`}
                >
                  <RefreshIcon size="xs" refreshing={telemetry.isPending} />
                </Button>
              }
              label={
                <>
                  <T>Refresh telemetry snapshot</T>
                </>
              }
            />
          </div>
        }
      >
        <div className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-divider px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div>
              <div className="text-caption text-dim-foreground">
                <T>T3 system footprint</T>
              </div>
              <p className="mt-1 max-w-xl text-meta leading-relaxed text-muted-foreground">
                <T>
                  Live native counters for the server, providers, terminals, desktop processes, and
                  the monitor itself.
                </T>
              </p>
            </div>
            {nativeUnavailableReason ? (
              <div className="flex items-center gap-2 text-caption text-dim-foreground">
                <StatusDot tone="neutral" label={nativeUnavailableReason} />
                <T>Unavailable</T>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-caption text-dim-foreground">
                <StatusDot
                  tone={snapshot && snapshot.sampleIntervalMs > 0 ? "success" : "neutral"}
                />
                {snapshot
                  ? formatSamplingStatus(snapshot.sampleIntervalMs, messages)
                  : gt`Sampling every ...`}
              </div>
            )}
          </div>
          {/* Tiles draw their right and bottom edges; the 1px overhang is clipped by the card so only inner dividers show. */}
          <div className="-mr-px -mb-px grid grid-cols-2 md:grid-cols-3 [&>*]:border-r [&>*]:border-b [&>*]:border-divider">
            <IconStat
              icon={<CpuIcon className="size-3.5" />}
              label={gt`Current CPU`}
              value={measured ? `${formatCpuPercent(measured.currentCpuPercent)}%` : pendingValue}
              detail={
                measured
                  ? gt`${{ time: formatCpuTime(measured.cpuTimeMs / 1_000, messages) }} observed CPU time`
                  : undefined
              }
            />
            <IconStat
              icon={<MemoryStickIcon className="size-3.5" />}
              label={gt`Resident memory`}
              value={measured ? formatBytes(measured.currentRssBytes) : pendingValue}
              detail={
                measured
                  ? gt`${{ bytes: formatBytes(measured.peakRssBytes) }} combined process peaks`
                  : undefined
              }
            />
            <IconStat
              icon={<ActivityIcon className="size-3.5" />}
              label={gt`Process count`}
              value={measured ? String(measured.processCount) : pendingValue}
              detail={
                measured ? (
                  <span className="grid gap-1">
                    <span>
                      {gt`${plural(
                        { count: measured.processStarts },
                        {
                          one: part`${{ count: measured.processStarts }} start`,
                          other: part`${{ count: measured.processStarts }} starts`,
                        },
                      )}`}
                    </span>
                    <span>
                      {gt`${plural(
                        { count: measured.processExits },
                        {
                          one: part`${{ count: measured.processExits }} exit`,
                          other: part`${{ count: measured.processExits }} exits`,
                        },
                      )}`}
                    </span>
                  </span>
                ) : undefined
              }
            />
            <IconStat
              icon={<HardDriveIcon className="size-3.5" />}
              label={gt`Read throughput`}
              value={measured ? formatRate(measured.ioReadBytesPerSecond) : pendingValue}
              detail={
                measured ? gt`${{ bytes: formatBytes(measured.ioReadBytes) }} observed` : undefined
              }
            />
            <IconStat
              icon={<DatabaseIcon className="size-3.5" />}
              label={gt`Write throughput`}
              value={measured ? formatRate(measured.ioWriteBytesPerSecond) : pendingValue}
              detail={
                measured ? gt`${{ bytes: formatBytes(measured.ioWriteBytes) }} observed` : undefined
              }
              tone={
                measured && measured.ioWriteBytesPerSecond >= 10 * 1_024 * 1_024
                  ? "danger"
                  : measured && measured.ioWriteBytesPerSecond >= 1_024 * 1_024
                    ? "warning"
                    : "default"
              }
            />
            <IconStat
              icon={<GaugeIcon className="size-3.5" />}
              label={gt`CPU speed limit`}
              value={snapshot ? (speedLimit === null ? "-" : `${speedLimit.toFixed(0)}%`) : "..."}
              detail={
                snapshot && snapshot.power.thermalState !== "unknown"
                  ? gt`${{ thermalState: snapshot.power.thermalState }} thermal state`
                  : undefined
              }
              tone={speedLimit !== null && speedLimit < 80 ? "warning" : "default"}
            />
          </div>
          {telemetry.error ? (
            <div className="border-t border-divider">
              <UnavailableNote>{telemetry.error}</UnavailableNote>
            </div>
          ) : null}
          {snapshot && nativeUnavailableReason === null ? (
            <div className="grid border-t border-divider md:grid-cols-3">
              <AggregateCard
                label={gt`Backend + agents`}
                tone="success"
                aggregate={snapshot.groups.backend}
              />
              <AggregateCard label={gt`Desktop`} tone="info" aggregate={snapshot.groups.electron} />
              <AggregateCard
                label={gt`Monitor overhead`}
                tone="warning"
                aggregate={snapshot.groups.monitor}
              />
            </div>
          ) : null}
        </div>
      </SettingsSection>

      <SettingsSection
        title={gt`Host & collection`}
        headerAction={
          collectorNeedsRetry ? (
            <Button size="xs" variant="secondary" disabled={isRetrying} onClick={retryCollector}>
              <RefreshIcon size="xs" refreshing={isRetrying} />
              <T>Retry monitor</T>
            </Button>
          ) : null
        }
      >
        {/* Without host signals the host side is one note, so the two sides stack instead of leaving a tall empty column. */}
        <div
          className={cn(
            "grid overflow-hidden",
            hasHostPowerSignal && "md:grid-cols-2 md:divide-x md:divide-divider",
          )}
        >
          <div className="px-4 py-4 sm:px-5">
            <div className="mb-3 flex items-center gap-2 text-caption text-dim-foreground">
              <span className="flex size-6 items-center justify-center rounded-control surface-well">
                <BatteryIcon className="size-3.5" />
              </span>
              <T>Host state</T>
            </div>
            {hasHostPowerSignal && snapshot ? (
              <>
                <DetailRow
                  label={gt`Power source`}
                  value={booleanStateLabel(
                    snapshot.power.onBattery,
                    { true: gt`Battery`, false: gt`External power` },
                    messages,
                  )}
                />
                <DetailRow
                  label={gt`Low power mode`}
                  value={booleanStateLabel(
                    snapshot.power.lowPowerMode,
                    { true: gt`Enabled`, false: gt`Disabled` },
                    messages,
                  )}
                />
                <DetailRow
                  label={gt`Idle`}
                  value={
                    <span className="grid justify-items-end gap-1">
                      <span>
                        {booleanStateLabel(
                          snapshot.power.idle,
                          {
                            true: gt({ context: "host power state" })`Idle`,
                            false: gt({ context: "host power state" })`Active`,
                          },
                          messages,
                        )}
                      </span>
                      {snapshot.power.idleSeconds === null ? null : (
                        <span>{Math.round(snapshot.power.idleSeconds)}s</span>
                      )}
                    </span>
                  }
                />
                <DetailRow
                  label={gt`Session`}
                  value={
                    snapshot.power.suspended
                      ? gt`Suspended`
                      : booleanStateLabel(
                          snapshot.power.locked,
                          { true: gt`Locked`, false: gt`Unlocked` },
                          messages,
                        )
                  }
                />
                <DetailRow
                  label={gt`Thermal`}
                  value={snapshot.power.thermalState}
                  valueClassName={
                    snapshot.power.thermalState === "serious" ||
                    snapshot.power.thermalState === "critical"
                      ? "text-destructive"
                      : undefined
                  }
                />
              </>
            ) : (
              <div>
                <div className="text-label text-strong-foreground">
                  <T>Desktop host signals not connected</T>
                </div>
                <p className="mt-1 text-meta leading-relaxed text-dim-foreground">
                  {snapshot?.health.native.status === "healthy" ||
                  snapshot?.health.native.status === "degraded" ? (
                    <T>
                      Power, idle, lock, and thermal state are supplied by the desktop host. Process
                      telemetry remains fully active in this browser session.
                    </T>
                  ) : (
                    <T>Power, idle, lock, and thermal state are supplied by the desktop host.</T>
                  )}
                </p>
              </div>
            )}
          </div>
          <div
            className={cn(
              "border-t border-divider px-4 py-4 sm:px-5",
              hasHostPowerSignal && "md:border-t-0",
            )}
          >
            <div className="mb-3 flex items-center gap-2 text-caption text-dim-foreground">
              <span className="flex size-6 items-center justify-center rounded-control surface-well">
                <GaugeIcon className="size-3.5" />
              </span>
              <T>Collection health</T>
            </div>
            {snapshot ? (
              <>
                <HealthSource label={gt`Native process monitor`} health={snapshot.health.native} />
                <HealthSource label={gt`Electron main process`} health={snapshot.health.desktop} />
                <DetailRow
                  label={gt`Collection time`}
                  value={
                    nativeUnavailableReason
                      ? "-"
                      : formatDurationMicros(snapshot.health.collectionDurationMicros)
                  }
                />
                <DetailRow
                  label={gt`Process scan`}
                  value={
                    nativeUnavailableReason
                      ? "-"
                      : gt`${{ retained: snapshot.health.retainedProcessCount }}/${{ scanned: snapshot.health.scannedProcessCount }} retained`
                  }
                />
                <DetailRow
                  label={gt`Inaccessible`}
                  value={
                    nativeUnavailableReason ? "-" : String(snapshot.health.inaccessibleProcessCount)
                  }
                  valueClassName={
                    nativeUnavailableReason === null && snapshot.health.inaccessibleProcessCount > 0
                      ? "text-warning-foreground"
                      : undefined
                  }
                />
                <DetailRow
                  label={gt`Sidecar`}
                  value={
                    <span className="grid justify-items-end gap-1">
                      <span>{Option.getOrElse(snapshot.health.sidecarVersion, () => "-")}</span>
                      {Option.isSome(snapshot.health.sidecarPid) ? (
                        <span>
                          <T>
                            PID <Var>{snapshot.health.sidecarPid.value}</Var>
                          </T>
                        </span>
                      ) : null}
                    </span>
                  }
                />
                <DetailRow label={gt`Restarts`} value={String(snapshot.health.restartCount)} />
              </>
            ) : (
              <div className="py-4 text-meta text-muted-foreground">
                <T>Waiting for collector health.</T>
              </div>
            )}
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title={gt`Resource timeline`}
        headerAction={
          <div className="flex items-center gap-2">
            <HistoryWindowSelector selectedWindowMs={windowMs} onSelect={setWindowMs} />
            <Button
              size="icon-micro"
              variant="ghost"
              disabled={history.isPending}
              onClick={history.refresh}
              aria-label={gt`Refresh resource history`}
            >
              <RefreshIcon size="xs" refreshing={history.isPending} />
            </Button>
          </div>
        }
      >
        <div className="overflow-hidden">
          {historyProcesses.length === 0 && nativeUnavailableReason ? (
            <UnavailableRows />
          ) : (
            <>
              {history.error ? <UnavailableNote>{history.error}</UnavailableNote> : null}
              {historyProcesses.length > 0 ? (
                <ResourceHistoryChart buckets={history.data?.buckets ?? []} />
              ) : null}
              <HistoryProcessTable processes={historyProcesses} />
            </>
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        title={gt`Live process tree`}
        headerAction={
          snapshot ? (
            <span className="text-caption text-dim-foreground">
              <T>
                Identity: <span className="font-mono">PID + start time</span>
              </T>
            </span>
          ) : null
        }
      >
        <div className="overflow-hidden">
          {nativeUnavailableReason ? (
            <UnavailableRows />
          ) : (
            <ProcessTable
              processes={snapshot?.processes ?? []}
              canMaintainEnvironment={canMaintainEnvironment}
              signalingKeys={signalingKeys}
              onSignal={signalProcess}
            />
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        title={gt`Instrumented application I/O`}
        headerAction={
          <span className="text-caption text-dim-foreground">
            <T>Logical bytes by operation</T>
          </span>
        }
      >
        <div className="overflow-hidden">
          <div className="px-4 py-3 text-meta leading-relaxed text-muted-foreground sm:px-5">
            <T>
              Native counters identify which process is reading or writing. These application-level
              counters identify known T3 operations so process spikes can be correlated with
              specific persistence and logging paths.
            </T>
          </div>
          <AttributionTable entries={snapshot?.attribution.entries ?? []} />
        </div>
      </SettingsSection>
    </>
  );
}
