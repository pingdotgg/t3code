import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { ProcessSignalActions } from "./ProcessSignalActions";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import { environmentSession } from "../../state/session";
import {
  AuthOrchestrationOperateScope,
  AuthEnvironmentMaintainScope,
} from "@t3tools/contracts/auth";
import type {
  ServerProcessDiagnosticsEntry,
  ServerProcessResourceHistorySummary,
  ServerProcessSignal,
  ServerTraceDiagnosticsResult,
} from "@t3tools/contracts/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  CopyIcon,
  FolderOpenIcon,
  InfoIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
import { ScrollArea } from "../ui/scroll-area";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import {
  formatDiagnosticsDuration,
  formatProcessName,
  formatShortProcessName,
} from "./DiagnosticsSettings.logic";
import { ExpandableText } from "./ExpandableText";
import { ResourceTelemetryDiagnostics } from "./ResourceTelemetryDiagnostics";
import {
  formatCpuPercent,
  formatCpuTime,
  formatHistoryWindowLabel,
} from "./ResourceTelemetryDiagnostics.logic";
import { EachMachine } from "./EachMachine";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsNote } from "./SettingsNote";
import { SettingsStatusDot } from "./SettingsStatusDot";
import { SettingsLoadingNotice, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "./SettingsScopeContext";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function RelativeTimeNoWrap(props: { value: DateTime.Utc }) {
  const relative = useRelativeTimeState(DateTime.formatIso(props.value));
  if (relative.status !== "relative") return null;
  return relative.label.replaceAll(" ", "\u00a0");
}

function shortenTraceId(traceId: string): string {
  if (traceId.length <= 32) return traceId;
  return `${traceId.slice(0, 18)}...${traceId.slice(-10)}`;
}

function isStaleProcessSignalMessage(message: string | undefined): boolean {
  return message?.includes("not a live descendant") ?? false;
}

export function StatBlock({
  label,
  value,
  tooltip,
  tone = "default",
  loading = false,
}: {
  label: string;
  value: string | null;
  tooltip?: ReactNode;
  tone?: "default" | "warning" | "danger";
  loading?: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-h-5 min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">{label}</span>
        {tooltip ? (
          <SharedTooltipTrigger
            render={
              <Button size="icon-micro" variant="ghost-muted" aria-label={gt`${{ label }} details`}>
                <InfoIcon />
              </Button>
            }
            label={tooltip}
          />
        ) : null}
      </div>
      <div className="flex h-5 min-w-0 items-center gap-1.5 text-sm font-medium tabular-nums text-foreground">
        {tone === "default" ? null : <SettingsStatusDot tone={tone} />}
        {value === null && loading ? (
          <Skeleton className="h-3.5 w-14" />
        ) : (
          <span className="truncate">{value ?? "–"}</span>
        )}
      </div>
    </div>
  );
}

function StatsGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-4 sm:auto-cols-fr sm:grid-flow-col sm:grid-cols-none">
      {children}
    </div>
  );
}

interface DiagnosticsNotice {
  readonly id: string;
  readonly message: string | null | undefined;
  readonly tone?: "warning" | "danger";
}

function DiagnosticsNotices({ notices }: { notices: ReadonlyArray<DiagnosticsNotice> }) {
  const shown = notices.filter((notice) => notice.message);
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 py-3">
      {shown.map((notice) => (
        <SettingsNote key={notice.id} tone={notice.tone ?? "danger"}>
          <p>{notice.message}</p>
        </SettingsNote>
      ))}
    </div>
  );
}

/** Stands in for a table with no rows: still loading, or nothing to list. */
function EmptyRows({ label, loading }: { label: string; loading: boolean }) {
  if (!loading) return <SettingsEmpty>{label}</SettingsEmpty>;
  return (
    <div role="status" className="divide-y divide-border/50">
      <span className="sr-only">{label}</span>
      {["w-2/5", "w-1/2", "w-1/3"].map((width) => (
        <div key={width} className="flex h-10 items-center justify-between gap-6">
          <div className={width}>
            <Skeleton className="h-3 w-full" />
          </div>
          <Skeleton className="h-3 w-16" />
        </div>
      ))}
    </div>
  );
}

interface DiagnosticsColumn {
  readonly id: string;
  readonly label: ReactNode;
  readonly width: string;
  readonly numeric?: boolean;
}

function DiagnosticsTable({
  label,
  columns,
  children,
  minTableWidth,
  capHeight = false,
}: {
  label: string;
  columns: ReadonlyArray<DiagnosticsColumn>;
  children: ReactNode;
  minTableWidth: string;
  /** For process lists, which can run to hundreds of rows. The header stays in view. */
  capHeight?: boolean;
}) {
  return (
    <ScrollArea
      radius="none"
      chainVerticalScroll
      scrollFade="horizontal"
      className={cn("w-full max-w-full", capHeight && "max-h-[min(64vh,44rem)]")}
    >
      <table
        aria-label={label}
        className={cn("w-full table-fixed text-left text-xs", minTableWidth)}
      >
        <colgroup>
          {columns.map((column) => (
            <col key={column.id} className={column.width} />
          ))}
        </colgroup>
        <thead
          className={cn("text-muted-foreground", capHeight && "sticky top-0 z-10 bg-background")}
        >
          <tr className="border-b border-border/60">
            {columns.map((column) => (
              <th
                key={column.id}
                scope="col"
                className={cn(
                  "truncate px-3 py-2 font-normal first:ps-0 last:pe-0",
                  column.numeric && "text-right",
                )}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">{children}</tbody>
      </table>
    </ScrollArea>
  );
}

function DiagnosticsCell({
  variant = "text",
  align = "middle",
  children,
}: {
  variant?: "name" | "text" | "number" | "muted-number";
  /** `top` for rows whose text can wrap or expand. */
  align?: "middle" | "top";
  children: ReactNode;
}) {
  return (
    <td
      className={cn(
        "px-3 py-2.5 first:ps-0 last:pe-0",
        align === "top" ? "align-top" : "align-middle",
        variant === "name" && "font-medium text-foreground [overflow-wrap:anywhere]",
        variant === "text" && "text-muted-foreground",
        variant === "number" && "text-right tabular-nums text-foreground",
        variant === "muted-number" && "text-right tabular-nums text-muted-foreground",
      )}
    >
      {children}
    </td>
  );
}

function CommandText({ command }: { command: string }) {
  return (
    <SharedTooltipTrigger
      render={
        <span dir="ltr" className="block truncate">
          {command}
        </span>
      }
      label={command}
      variant="code"
    />
  );
}

function TraceIdCell({ traceId }: { traceId: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied: copied } = useCopyToClipboard({
    target: {
      target: "trace ID",
      unavailableMessage: msg("Clipboard API is unavailable while copying trace ID."),
      failureMessage: msg("Failed to copy trace ID to the clipboard."),
    },
    timeout: 1_200,
  });

  return (
    <div className="flex w-full min-w-0 max-w-full items-center gap-2">
      <SharedTooltipTrigger
        render={
          <span className="min-w-0 flex-1 truncate font-mono text-xs">
            {shortenTraceId(traceId)}
          </span>
        }
        label={traceId}
        variant="code"
      />
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={copied ? gt`Copied trace ID` : gt`Copy trace ID`}
            onClick={() => copyToClipboard(traceId)}
          >
            <CopyIcon />
          </Button>
        }
        label={copied ? gt`Copied` : gt`Copy full trace ID`}
      />
    </div>
  );
}

function formatProcessType(
  process: ServerProcessDiagnosticsEntry,
  resolve: MessageResolver,
): string {
  if (process.depth > 0) return resolve(msg("Subprocess"));
  if (/\b(codex|claude|opencode|cursor)\b/i.test(process.command))
    return resolve(msg({ context: "process type" })`Agent`);
  return resolve(msg({ context: "process type" })`Process`);
}

function ProcessNameCell({
  process,
  isExpanded,
  onToggle,
}: {
  process: ServerProcessDiagnosticsEntry;
  isExpanded: boolean;
  onToggle: (pid: number) => void;
}) {
  const gt = useGT();
  const name = formatProcessName(process);
  const hasChildren = process.childPids.length > 0;

  return (
    <div
      className="grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)] items-center gap-1.5"
      style={{ paddingLeft: `${Math.min(process.depth, 6) * 10}px` }}
    >
      {hasChildren ? (
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-expanded={isExpanded}
          aria-label={isExpanded ? gt`Collapse ${{ name }}` : gt`Expand ${{ name }}`}
          onClick={() => onToggle(process.pid)}
        >
          {isExpanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </Button>
      ) : (
        <span className="size-5 shrink-0" aria-hidden="true" />
      )}
      <SharedTooltipTrigger
        render={
          <span dir="ltr" className="min-w-0 truncate font-medium text-foreground">
            {name}
          </span>
        }
        label={process.command}
        variant="code"
      />
    </div>
  );
}

function visibleProcessTree(
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>,
  collapsedPids: ReadonlySet<number>,
) {
  const visible: ServerProcessDiagnosticsEntry[] = [];
  let hiddenChildDepth: number | null = null;

  for (const process of processes) {
    if (hiddenChildDepth !== null) {
      if (process.depth > hiddenChildDepth) continue;
      hiddenChildDepth = null;
    }

    visible.push(process);
    if (collapsedPids.has(process.pid)) {
      hiddenChildDepth = process.depth;
    }
  }

  return visible;
}

function ProcessDiagnosticsTable({
  processes,
  canMaintainEnvironment,
  signalingPid,
  onSignal,
  emptyLabel,
  loading,
}: {
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>;
  canMaintainEnvironment: boolean;
  signalingPid: number | null;
  onSignal: (pid: number, signal: ServerProcessSignal) => void;
  emptyLabel: string;
  loading: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [collapsedPids, setCollapsedPids] = useState<ReadonlySet<number>>(() => new Set());
  const visibleProcesses = visibleProcessTree(processes, collapsedPids);

  const toggleProcess = (pid: number) => {
    setCollapsedPids((previous) => {
      const next = new Set(previous);
      if (next.has(pid)) {
        next.delete(pid);
      } else {
        next.add(pid);
      }
      return next;
    });
  };

  if (processes.length === 0) return <EmptyRows label={emptyLabel} loading={loading} />;

  return (
    <DiagnosticsTable
      label={gt`Live Processes`}
      capHeight
      minTableWidth="min-w-[860px]"
      columns={[
        { id: "name", label: <T>Name</T>, width: "w-[26%]" },
        { id: "cpu", label: <T>CPU</T>, width: "w-[8%]", numeric: true },
        { id: "memory", label: <T>Memory</T>, width: "w-[10%]", numeric: true },
        { id: "command", label: <T>Command</T>, width: "w-[27%]" },
        { id: "pid", label: <T>PID</T>, width: "w-[8%]", numeric: true },
        { id: "type", label: <T>Type</T>, width: "w-[11%]" },
        { id: "kill", label: <T>Kill</T>, width: "w-[10%]", numeric: true },
      ]}
    >
      {visibleProcesses.map((process) => (
        <tr key={process.pid}>
          <DiagnosticsCell variant="name">
            <ProcessNameCell
              process={process}
              isExpanded={!collapsedPids.has(process.pid)}
              onToggle={toggleProcess}
            />
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">
            {formatCpuPercent(process.cpuPercent)}%
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">{formatBytes(process.rssBytes)}</DiagnosticsCell>
          <DiagnosticsCell>
            <CommandText command={process.command} />
          </DiagnosticsCell>
          <DiagnosticsCell variant="muted-number">{process.pid}</DiagnosticsCell>
          <DiagnosticsCell>{formatProcessType(process, m)}</DiagnosticsCell>
          <DiagnosticsCell>
            <ProcessSignalActions
              disabled={!canMaintainEnvironment || signalingPid === process.pid}
              onSignal={(signal) => onSignal(process.pid, signal)}
            />
          </DiagnosticsCell>
        </tr>
      ))}
    </DiagnosticsTable>
  );
}

const RESOURCE_HISTORY_WINDOWS = [
  { windowMs: 5 * 60_000, bucketMs: 30_000 },
  { windowMs: 15 * 60_000, bucketMs: 60_000 },
  { windowMs: 30 * 60_000, bucketMs: 2 * 60_000 },
  { windowMs: 60 * 60_000, bucketMs: 5 * 60_000 },
] as const;

function ResourceHistoryProcessNameCell({
  process,
  visualDepth,
}: {
  process: ServerProcessResourceHistorySummary;
  visualDepth: number;
}) {
  const gt = useGT();
  const name = formatShortProcessName(process);

  return (
    <div
      className="flex min-w-0 items-center"
      style={{ paddingLeft: `${Math.min(visualDepth, 6) * 12}px` }}
      aria-label={
        process.isServerRoot ? gt`Root process ${{ name }}` : gt`Child process ${{ name }}`
      }
    >
      <SharedTooltipTrigger
        render={
          <span dir="ltr" className="min-w-0 truncate font-medium text-foreground">
            {name}
          </span>
        }
        label={process.command}
        variant="code"
      />
    </div>
  );
}

function ProcessResourceHistoryChart({
  buckets,
}: {
  buckets: ReadonlyArray<{
    readonly startedAt: DateTime.Utc;
    readonly avgCpuPercent: number;
    readonly maxCpuPercent: number;
  }>;
}) {
  const gt = useGT();
  const maxCpuPercent = Math.max(1, ...buckets.map((bucket) => bucket.maxCpuPercent));

  return (
    <div className="py-4">
      <div className="mb-3 flex items-center justify-between gap-4 text-xs text-muted-foreground">
        <span>
          <T>CPU</T>
        </span>
        <span className="flex items-center gap-4" aria-hidden>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-xs bg-foreground/60" />
            <T>Average</T>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-xs bg-foreground/15" />
            <T>Peak</T>
          </span>
        </span>
      </div>
      <div className="flex h-28 items-end gap-1 overflow-hidden">
        {buckets.map((bucket) => {
          const peakHeight = Math.max(2, (bucket.maxCpuPercent / maxCpuPercent) * 100);
          const averageHeight = Math.max(2, (bucket.avgCpuPercent / maxCpuPercent) * 100);
          return (
            <SharedTooltipTrigger
              key={DateTime.formatIso(bucket.startedAt)}
              render={
                <div className="flex h-full min-w-1 flex-1 items-end">
                  <div className="relative h-full w-full">
                    <span className="sr-only">
                      {gt`Average CPU ${{ average: formatCpuPercent(bucket.avgCpuPercent) }}%, peak CPU ${{ peak: formatCpuPercent(bucket.maxCpuPercent) }}%`}
                    </span>
                    <div
                      className="absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/15"
                      style={{ height: `${peakHeight}%` }}
                    />
                    <div
                      className="absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/60"
                      style={{ height: `${averageHeight}%` }}
                    />
                  </div>
                </div>
              }
              label={gt`Avg ${{ average: formatCpuPercent(bucket.avgCpuPercent) }}%, peak ${{ peak: formatCpuPercent(bucket.maxCpuPercent) }}%`}
            />
          );
        })}
      </div>
    </div>
  );
}

function ResourceHistoryWindowSelector({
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
      aria-label={gt`Process history period`}
      variant="segmented"
      value={[String(selectedWindowMs)]}
      onValueChange={(next) => {
        const selected = RESOURCE_HISTORY_WINDOWS.find(
          (option) => String(option.windowMs) === next[0],
        );
        if (selected) onSelect(selected.windowMs);
      }}
    >
      {RESOURCE_HISTORY_WINDOWS.map((option) => (
        <Toggle key={option.windowMs} value={String(option.windowMs)}>
          {formatHistoryWindowLabel(option.windowMs, messages)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

function ProcessResourceHistoryTable({
  processes,
  emptyLabel,
  loading,
}: {
  processes: ReadonlyArray<ServerProcessResourceHistorySummary>;
  emptyLabel: string;
  loading: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const shallowestChildDepth = processes.reduce<number | null>((minDepth, process) => {
    if (process.isServerRoot) return minDepth;
    return minDepth === null ? process.depth : Math.min(minDepth, process.depth);
  }, null);

  if (processes.length === 0) return <EmptyRows label={emptyLabel} loading={loading} />;

  return (
    <DiagnosticsTable
      label={gt`Resource History`}
      capHeight
      minTableWidth="min-w-[900px]"
      columns={[
        { id: "process", label: <T>Process</T>, width: "w-[24%]" },
        { id: "cpu-time", label: <T>CPU Time</T>, width: "w-[10%]", numeric: true },
        { id: "current", label: <T>Current</T>, width: "w-[9%]", numeric: true },
        { id: "average", label: <T>Average</T>, width: "w-[9%]", numeric: true },
        { id: "peak", label: <T>Peak</T>, width: "w-[9%]", numeric: true },
        { id: "max-mem", label: <T>Max Mem</T>, width: "w-[11%]", numeric: true },
        { id: "command", label: <T>Command</T>, width: "w-[20%]" },
        { id: "pid", label: <T>PID</T>, width: "w-[8%]", numeric: true },
      ]}
    >
      {processes.map((process) => (
        <tr key={process.processKey}>
          <DiagnosticsCell variant="name">
            <ResourceHistoryProcessNameCell
              process={process}
              visualDepth={
                process.isServerRoot || shallowestChildDepth === null
                  ? 0
                  : Math.max(1, process.depth - shallowestChildDepth + 1)
              }
            />
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">
            {formatCpuTime(process.cpuSecondsApprox, m)}
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">
            {formatCpuPercent(process.currentCpuPercent)}%
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">
            {formatCpuPercent(process.avgCpuPercent)}%
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">
            {formatCpuPercent(process.maxCpuPercent)}%
          </DiagnosticsCell>
          <DiagnosticsCell variant="number">{formatBytes(process.maxRssBytes)}</DiagnosticsCell>
          <DiagnosticsCell>
            <CommandText command={process.command} />
          </DiagnosticsCell>
          <DiagnosticsCell variant="muted-number">{process.pid}</DiagnosticsCell>
        </tr>
      ))}
    </DiagnosticsTable>
  );
}

function DiagnosticsLastChecked({ checkedAt }: { checkedAt: DateTime.Utc | null }) {
  const gt = useGT();
  const relative = useRelativeTimeState(checkedAt ? DateTime.formatIso(checkedAt) : null);

  if (relative.status === "missing") {
    return (
      <span className="text-xs text-muted-foreground">
        <T>Checking</T>
      </span>
    );
  }

  if (relative.status === "invalid") {
    return (
      <span className="text-xs text-muted-foreground">
        <T>Checked unavailable</T>
      </span>
    );
  }

  return (
    <span className="text-xs text-muted-foreground">
      {relative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Checked{" "}
          <span className="tabular-nums">
            <Var>{relative.value}</Var>
          </span>{" "}
          ago
        </T>
      ) : (
        gt`Checked ${{ time: relative.value }}`
      )}
    </span>
  );
}

function DiagnosticsRefreshButton({
  isPending,
  label,
  onClick,
}: {
  isPending: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-sm"
          variant="ghost-muted"
          disabled={isPending}
          onClick={onClick}
          aria-label={label}
        >
          <RefreshIcon refreshing={isPending} />
        </Button>
      }
      label={label}
    />
  );
}

type DiagnosticsView = "processes" | "history" | "traces" | "monitor";

function DiagnosticsViewSelector({
  view,
  onSelect,
}: {
  view: DiagnosticsView;
  onSelect: (view: DiagnosticsView) => void;
}) {
  const gt = useGT();
  const views: ReadonlyArray<{ readonly value: DiagnosticsView; readonly label: string }> = [
    { value: "processes", label: gt`Live Processes` },
    { value: "history", label: gt`Resource History` },
    { value: "traces", label: gt`Trace Diagnostics` },
    { value: "monitor", label: gt`Resource monitor` },
  ];
  return (
    <div>
      <div className="@min-[44rem]/settings-page:hidden">
        <Select
          value={view}
          onValueChange={(value) => {
            const selected = views.find((option) => option.value === value);
            if (selected) onSelect(selected.value);
          }}
        >
          <SelectTrigger aria-label={gt`Diagnostics view`} size="sm">
            <SelectValue>{views.find((option) => option.value === view)?.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start">
            {views.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="hidden overflow-x-auto @min-[44rem]/settings-page:block">
        <ToggleGroup
          aria-label={gt`Diagnostics view`}
          variant="segmented"
          value={[view]}
          onValueChange={(next) => {
            const selected = views.find((option) => option.value === next[0]);
            if (selected) onSelect(selected.value);
          }}
        >
          {views.map((option) => (
            <Toggle key={option.value} value={option.value}>
              {option.label}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
    </div>
  );
}

type TraceView = "latest" | "common" | "slowest" | "logs" | "names";

function TraceDetails({
  data,
  loading,
}: {
  data: ServerTraceDiagnosticsResult | null;
  loading: boolean;
}) {
  const gt = useGT();
  const countFormat = new Intl.NumberFormat(useFormattingLocale());
  const [view, setView] = useState<TraceView>("latest");
  const views: ReadonlyArray<{ readonly value: TraceView; readonly label: string }> = [
    { value: "latest", label: gt`Latest Failures` },
    { value: "common", label: gt`Most Common Failures` },
    { value: "slowest", label: gt`Slowest Spans` },
    { value: "logs", label: gt`Span Logs` },
    { value: "names", label: gt`Top Span Names` },
  ];
  const viewLabel = views.find((option) => option.value === view)?.label ?? "";

  let content: ReactNode;
  if (view === "latest") {
    content = data?.latestFailures.length ? (
      <DiagnosticsTable
        label={viewLabel}
        minTableWidth="min-w-[640px]"
        columns={[
          { id: "span", label: gt`Span`, width: "w-[30%]" },
          { id: "cause", label: gt`Cause`, width: "w-[46%]" },
          { id: "duration", label: gt`Duration`, width: "w-[12%]", numeric: true },
          { id: "ended", label: gt`Ended`, width: "w-[12%]", numeric: true },
        ]}
      >
        {data.latestFailures.map((failure) => (
          <tr key={`${failure.traceId}:${failure.spanId}`}>
            <DiagnosticsCell variant="name" align="top">
              {failure.name}
            </DiagnosticsCell>
            <DiagnosticsCell align="top">
              <ExpandableText text={failure.cause} />
            </DiagnosticsCell>
            <DiagnosticsCell variant="number" align="top">
              {formatDiagnosticsDuration(failure.durationMs)}
            </DiagnosticsCell>
            <DiagnosticsCell variant="muted-number" align="top">
              <RelativeTimeNoWrap value={failure.endedAt} />
            </DiagnosticsCell>
          </tr>
        ))}
      </DiagnosticsTable>
    ) : (
      <EmptyRows
        loading={loading}
        label={loading ? gt`Loading failures...` : gt`No failed spans found.`}
      />
    );
  } else if (view === "common") {
    content = data?.commonFailures.length ? (
      <DiagnosticsTable
        label={viewLabel}
        minTableWidth="min-w-[640px]"
        columns={[
          { id: "span", label: gt`Span`, width: "w-[30%]" },
          { id: "cause", label: gt`Cause`, width: "w-[46%]" },
          { id: "count", label: gt`Count`, width: "w-[12%]", numeric: true },
          { id: "last-seen", label: gt`Last Seen`, width: "w-[12%]", numeric: true },
        ]}
      >
        {data.commonFailures.map((failure) => (
          <tr key={`${failure.name}:${failure.cause}`}>
            <DiagnosticsCell variant="name" align="top">
              {failure.name}
            </DiagnosticsCell>
            <DiagnosticsCell align="top">
              <ExpandableText text={failure.cause} />
            </DiagnosticsCell>
            <DiagnosticsCell variant="number" align="top">
              {countFormat.format(failure.count)}
            </DiagnosticsCell>
            <DiagnosticsCell variant="muted-number" align="top">
              <RelativeTimeNoWrap value={failure.lastSeenAt} />
            </DiagnosticsCell>
          </tr>
        ))}
      </DiagnosticsTable>
    ) : (
      <EmptyRows
        loading={loading}
        label={loading ? gt`Loading failure groups...` : gt`No repeated failures found.`}
      />
    );
  } else if (view === "slowest") {
    content = data?.slowestSpans.length ? (
      <DiagnosticsTable
        label={viewLabel}
        minTableWidth="min-w-[760px]"
        columns={[
          { id: "span", label: gt`Span`, width: "w-[42%]" },
          { id: "duration", label: gt`Duration`, width: "w-[13%]", numeric: true },
          { id: "ended", label: gt`Ended`, width: "w-[13%]", numeric: true },
          { id: "trace", label: gt`Trace`, width: "w-[32%]" },
        ]}
      >
        {data.slowestSpans.map((span) => (
          <tr key={`${span.traceId}:${span.spanId}`}>
            <DiagnosticsCell variant="name" align="top">
              {span.name}
            </DiagnosticsCell>
            <DiagnosticsCell variant="number" align="top">
              {formatDiagnosticsDuration(span.durationMs)}
            </DiagnosticsCell>
            <DiagnosticsCell variant="muted-number" align="top">
              <RelativeTimeNoWrap value={span.endedAt} />
            </DiagnosticsCell>
            <DiagnosticsCell align="top">
              <TraceIdCell traceId={span.traceId} />
            </DiagnosticsCell>
          </tr>
        ))}
      </DiagnosticsTable>
    ) : (
      <EmptyRows
        loading={loading}
        label={loading ? gt`Loading slow spans...` : gt`No spans found.`}
      />
    );
  } else if (view === "logs") {
    content = data?.latestWarningAndErrorLogs.length ? (
      <DiagnosticsTable
        label={viewLabel}
        minTableWidth="min-w-[900px]"
        columns={[
          { id: "time", label: <T>Time</T>, width: "w-[10%]" },
          { id: "level", label: <T>Level</T>, width: "w-[10%]" },
          { id: "span", label: <T>Span</T>, width: "w-[22%]" },
          { id: "message", label: <T>Message</T>, width: "w-[32%]" },
          { id: "trace", label: <T>Trace</T>, width: "w-[26%]" },
        ]}
      >
        {data.latestWarningAndErrorLogs.map((event) => (
          <tr
            key={`${event.traceId}:${event.spanId}:${DateTime.formatIso(event.seenAt)}:${event.message}`}
          >
            <DiagnosticsCell align="top">
              <span className="tabular-nums">
                <RelativeTimeNoWrap value={event.seenAt} />
              </span>
            </DiagnosticsCell>
            <DiagnosticsCell align="top">
              <span className="flex min-w-0 items-center gap-1.5 text-foreground">
                <SettingsStatusDot tone={/^warn/i.test(event.level) ? "warning" : "danger"} />
                <span className="truncate">{event.level}</span>
              </span>
            </DiagnosticsCell>
            <DiagnosticsCell variant="name" align="top">
              {event.spanName}
            </DiagnosticsCell>
            <DiagnosticsCell align="top">
              <ExpandableText
                collapsedClassName="line-clamp-2"
                expandLabel={gt`Show full message`}
                text={event.message}
              />
            </DiagnosticsCell>
            <DiagnosticsCell align="top">
              <TraceIdCell traceId={event.traceId} />
            </DiagnosticsCell>
          </tr>
        ))}
      </DiagnosticsTable>
    ) : (
      <EmptyRows
        loading={loading}
        label={loading ? gt`Loading recent logs...` : gt`No warnings or errors found.`}
      />
    );
  } else {
    content = data?.topSpansByCount.length ? (
      <DiagnosticsTable
        label={viewLabel}
        minTableWidth="min-w-[640px]"
        columns={[
          { id: "span", label: gt`Span`, width: "w-[48%]" },
          { id: "count", label: gt`Count`, width: "w-[13%]", numeric: true },
          { id: "failures", label: gt`Failures`, width: "w-[13%]", numeric: true },
          { id: "average", label: gt`Average`, width: "w-[13%]", numeric: true },
          { id: "max", label: gt`Max`, width: "w-[13%]", numeric: true },
        ]}
      >
        {data.topSpansByCount.map((span) => (
          <tr key={span.name}>
            <DiagnosticsCell variant="name">{span.name}</DiagnosticsCell>
            <DiagnosticsCell variant="number">{countFormat.format(span.count)}</DiagnosticsCell>
            <DiagnosticsCell variant="number">
              {countFormat.format(span.failureCount)}
            </DiagnosticsCell>
            <DiagnosticsCell variant="number">
              {formatDiagnosticsDuration(span.averageDurationMs)}
            </DiagnosticsCell>
            <DiagnosticsCell variant="number">
              {formatDiagnosticsDuration(span.maxDurationMs)}
            </DiagnosticsCell>
          </tr>
        ))}
      </DiagnosticsTable>
    ) : (
      <EmptyRows
        loading={loading}
        label={loading ? gt`Loading span names...` : gt`No spans found.`}
      />
    );
  }

  return (
    <div className="min-h-64">
      <div className="overflow-x-auto py-3">
        <ToggleGroup
          aria-label={gt`Trace Diagnostics`}
          variant="segmented"
          value={[view]}
          onValueChange={(next) => {
            const selected = views.find((option) => option.value === next[0]);
            if (selected) setView(selected.value);
          }}
        >
          {views.map((option) => (
            <Toggle key={option.value} value={option.value}>
              {option.label}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {/* Keyed so an expanded message or scroll offset never carries over to another list. */}
      <div key={view}>{content}</div>
    </div>
  );
}

export function DiagnosticsSettingsPanel() {
  return (
    <EachMachine>
      <MachineDiagnostics />
    </EachMachine>
  );
}

function MachineDiagnostics() {
  const { environment } = useSettingsScope();
  // Signals and pending UI state belong to one environment, so a scope switch starts fresh.
  return <DiagnosticsSettingsBody key={environment?.environmentId ?? ""} />;
}

function DiagnosticsSettingsBody() {
  const gt = useGT();
  const m = useMessages();
  const countFormat = new Intl.NumberFormat(useFormattingLocale());
  const { environment, configPending } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const canMaintainEnvironment = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const observability = environment?.serverConfig?.observability;
  const availableEditors = environment?.serverConfig?.availableEditors;
  const canOpenHostEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const session = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
    m,
  );
  const diagnosticsAccess = resolveUsageAccess(
    {
      connectionPhase: environment?.connection.phase ?? "available",
      session: session.data,
      hasSessionError: session.error !== null,
    },
    m,
  );
  const canReadDiagnostics = diagnosticsAccess.canReadDiagnostics;
  const signalServerProcess = useAtomCommand(serverEnvironment.signalProcess, {
    reportFailure: false,
  });
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors ?? []);
  const [view, setView] = useState<DiagnosticsView>("processes");
  const [resourceWindowMs, setResourceWindowMs] = useState(15 * 60_000);
  const selectedResourceWindow =
    RESOURCE_HISTORY_WINDOWS.find((option) => option.windowMs === resourceWindowMs) ??
    RESOURCE_HISTORY_WINDOWS[1];
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.traceDiagnostics({ environmentId, input: {} }),
    m,
  );
  const {
    data: processData,
    error: processError,
    isPending: isProcessPending,
    refresh: refreshProcesses,
  } = useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.processDiagnostics({ environmentId, input: {} }),
    m,
  );
  const {
    data: resourceData,
    error: resourceError,
    isPending: isResourcePending,
    refresh: refreshResources,
  } = useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.processResourceHistory({
          environmentId,
          input: {
            windowMs: selectedResourceWindow.windowMs,
            bucketMs: selectedResourceWindow.bucketMs,
          },
        }),
    m,
  );
  const [isOpeningLogsDirectory, setIsOpeningLogsDirectory] = useState(false);
  const [openLogsDirectoryError, setOpenLogsDirectoryError] = useState<string | null>(null);
  const [signalingPid, setSignalingPid] = useState<number | null>(null);
  const signalingPidRef = useRef<number | null>(null);

  const openLogsDirectory = () => {
    const logsDirectoryPath = observability?.logsDirectoryPath ?? null;
    if (!logsDirectoryPath) return;

    if (
      environmentId === null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    setIsOpeningLogsDirectory(true);
    setOpenLogsDirectoryError(null);
    void (async () => {
      const result = await openInEditor(logsDirectoryPath);
      setIsOpeningLogsDirectory(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setOpenLogsDirectoryError(
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Unable to open logs folder.`,
        );
      }
    })();
  };

  const isInitialLoading = isPending && data === null;
  const isProcessInitialLoading = isProcessPending && processData === null;
  const isResourceInitialLoading = isResourcePending && resourceData === null;
  const signalProcess = async (pid: number, signal: ServerProcessSignal) => {
    const targetEnvironmentId = environmentId;
    const process = processData?.processes.find((entry) => entry.pid === pid);
    if (
      targetEnvironmentId === null ||
      process === undefined ||
      !readEnvironmentScope(targetEnvironmentId, AuthEnvironmentMaintainScope)
    )
      return;
    if (signalingPidRef.current !== null) return;
    signalingPidRef.current = pid;
    setSignalingPid(pid);
    const clearSignaling = () => {
      signalingPidRef.current = null;
      setSignalingPid(null);
    };
    if (signal === "SIGKILL") {
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          gt`Send SIGKILL to process ${{ pid }}? This cannot be handled by the process.`,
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
    // The server rejects a pid whose start time no longer matches, so a process that exited
    // during confirmation is never signaled by mistake.
    if (!readEnvironmentScope(targetEnvironmentId, AuthEnvironmentMaintainScope)) {
      clearSignaling();
      return;
    }

    const result = await signalServerProcess({
      environmentId: targetEnvironmentId,
      input: { pid, startTimeMs: process.startTimeMs, signal },
    });
    clearSignaling();
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not send ${{ signal }}`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Failed to send ${{ signal }}.`,
        });
      }
      return;
    }
    if (!result.value.signaled) {
      const message = Option.getOrUndefined(result.value.message);
      refreshProcesses();
      if (isStaleProcessSignalMessage(message)) {
        toastManager.add({
          type: "info",
          title: gt`Process already exited`,
          description: gt`The process is not a child of the T3 Server. It might already have exited.`,
        });
        return;
      }

      toastManager.add({
        type: "error",
        title: gt`Could not send ${{ signal }}`,
        description: message ?? gt`Failed to send ${{ signal }}.`,
      });
      return;
    }
    refreshProcesses();
  };

  const processDiagnosticsError = processData ? Option.getOrNull(processData.error) : null;
  const processResourceError = resourceData ? Option.getOrNull(resourceData.error) : null;
  const traceDiagnosticsError = data ? Option.getOrNull(data.error) : null;
  const traceDiagnosticsPartialFailure = data
    ? Option.getOrElse(data.partialFailure, () => false)
    : false;

  if (environmentId === null && configPending) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }

  if (!canReadDiagnostics) {
    return (
      <SettingsPageContainer>
        {environmentId !== null && !diagnosticsAccess.isPending && diagnosticsAccess.error ? (
          <SettingsNote>
            <p>{diagnosticsAccess.error}</p>
          </SettingsNote>
        ) : (
          <SettingsEmpty>
            {environmentId === null
              ? gt`Connect an environment to see diagnostics.`
              : diagnosticsAccess.isPending
                ? gt`Checking diagnostics access…`
                : diagnosticsAccess.error}
          </SettingsEmpty>
        )}
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer width="expanded">
      <SettingsSection title={gt`Overview`} hideTitle>
        <StatsGrid>
          <StatBlock
            loading={isProcessInitialLoading}
            label={gt`CPU`}
            value={processData ? `${formatCpuPercent(processData.totalCpuPercent)}%` : null}
            tooltip={gt`Total CPU across live child processes of the current server process. The desktop shell and other parent processes are not included.`}
          />
          <StatBlock
            loading={isProcessInitialLoading}
            label={gt`Memory`}
            value={processData ? formatBytes(processData.totalRssBytes) : null}
            tooltip={gt`Total resident memory across live child processes of the current server process. The desktop shell and other parent processes are not included.`}
          />
          <StatBlock
            loading={isProcessInitialLoading}
            label={gt`Child Processes`}
            value={processData ? countFormat.format(processData.processCount) : null}
          />
          <StatBlock
            loading={isInitialLoading}
            label={gt`Failures`}
            value={data ? countFormat.format(data.failureCount) : null}
            tooltip={gt`Failed operations in the server's trace files. Trace Diagnostics lists them.`}
            tone={data && data.failureCount > 0 ? "danger" : "default"}
          />
        </StatsGrid>
        <DiagnosticsNotices
          notices={[
            { id: "process-result", message: processDiagnosticsError?.message },
            { id: "process-query", message: processError },
            {
              id: "trace-result",
              tone: traceDiagnosticsPartialFailure ? "warning" : "danger",
              message:
                traceDiagnosticsError && traceDiagnosticsPartialFailure
                  ? gt`Some trace files could not be read, so diagnostics may be incomplete. ${{ message: traceDiagnosticsError.message }}`
                  : traceDiagnosticsError?.message,
            },
            { id: "trace-query", message: error },
          ]}
        />
      </SettingsSection>

      <DiagnosticsViewSelector view={view} onSelect={setView} />

      {view === "processes" ? (
        <SettingsSection
          title={gt`Live Processes`}
          description={
            processData
              ? gt`What the server is running now. The server itself is PID ${{ pid: String(processData.serverPid) }}.`
              : gt`What the server is running now.`
          }
          headerAction={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <DiagnosticsLastChecked checkedAt={processData?.readAt ?? null} />
              <DiagnosticsRefreshButton
                isPending={isProcessPending}
                label={gt`Refresh process diagnostics`}
                onClick={refreshProcesses}
              />
            </div>
          }
        >
          {processData || !processError ? (
            <ProcessDiagnosticsTable
              processes={processData?.processes ?? []}
              canMaintainEnvironment={canMaintainEnvironment}
              signalingPid={signalingPid}
              onSignal={signalProcess}
              loading={isProcessInitialLoading}
              emptyLabel={
                isProcessInitialLoading
                  ? gt`Loading live processes...`
                  : gt`No live descendant processes found.`
              }
            />
          ) : null}
        </SettingsSection>
      ) : null}

      {view === "history" ? (
        <SettingsSection
          title={gt`Resource History`}
          description={gt`CPU and memory over time, and the processes that used the most.`}
          headerAction={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <ResourceHistoryWindowSelector
                selectedWindowMs={resourceWindowMs}
                onSelect={setResourceWindowMs}
              />
              <DiagnosticsLastChecked checkedAt={resourceData?.readAt ?? null} />
              <DiagnosticsRefreshButton
                isPending={isResourcePending}
                label={gt`Refresh resource history`}
                onClick={refreshResources}
              />
            </div>
          }
        >
          <StatsGrid>
            <StatBlock
              loading={isResourceInitialLoading}
              label={gt`CPU Time`}
              value={resourceData ? formatCpuTime(resourceData.totalCpuSecondsApprox, m) : null}
              tooltip={gt`Approximate active CPU time for the T3 server root process and its descendants during the selected window. It grows only while sampled processes use CPU and older samples leave as the window moves.`}
            />
            <StatBlock
              loading={isResourceInitialLoading}
              label={gt`Samples`}
              value={resourceData ? countFormat.format(resourceData.retainedSampleCount) : null}
              tooltip={gt`In-memory process samples retained by the server. The server samples only while diagnostics is open, and this resets when the server restarts.`}
            />
            <StatBlock
              loading={isResourceInitialLoading}
              label={gt`Interval`}
              value={
                resourceData
                  ? resourceData.sampleIntervalMs === 0
                    ? gt`On demand`
                    : formatDiagnosticsDuration(resourceData.sampleIntervalMs)
                  : null
              }
            />
            <StatBlock
              loading={isResourceInitialLoading}
              label={gt`Processes`}
              value={resourceData ? countFormat.format(resourceData.topProcesses.length) : null}
            />
          </StatsGrid>
          <DiagnosticsNotices
            notices={[
              { id: "result", message: processResourceError?.message },
              { id: "query", message: resourceError },
            ]}
          />
          {isResourceInitialLoading ? (
            <div className="py-4">
              <Skeleton className="h-35" />
            </div>
          ) : null}
          {resourceData && resourceData.buckets.length > 0 ? (
            <ProcessResourceHistoryChart buckets={resourceData.buckets} />
          ) : null}
          {resourceData || !resourceError ? (
            <ProcessResourceHistoryTable
              processes={resourceData?.topProcesses ?? []}
              loading={isResourceInitialLoading}
              emptyLabel={
                isResourceInitialLoading
                  ? gt`Collecting process resource samples...`
                  : gt`No process resource samples found for this window.`
              }
            />
          ) : null}
        </SettingsSection>
      ) : null}

      {view === "traces" ? (
        <SettingsSection
          title={gt`Trace Diagnostics`}
          description={gt`What the server recorded about its own work: failures, slow steps and warnings.`}
          headerAction={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <DiagnosticsLastChecked checkedAt={data?.readAt ?? null} />
              <Button
                size="sm"
                variant="outline"
                disabled={
                  !canOpenHostEditor || !observability?.logsDirectoryPath || isOpeningLogsDirectory
                }
                onClick={openLogsDirectory}
              >
                <FolderOpenIcon />
                <T>Open logs folder</T>
              </Button>
              <DiagnosticsRefreshButton
                isPending={isPending}
                label={gt`Refresh trace diagnostics`}
                onClick={refresh}
              />
            </div>
          }
        >
          <StatsGrid>
            <StatBlock
              loading={isInitialLoading}
              label={gt`Spans`}
              value={data ? countFormat.format(data.recordCount) : null}
            />
            <StatBlock
              loading={isInitialLoading}
              label={gt`Slow Spans`}
              value={data ? countFormat.format(data.slowSpanCount) : null}
              tooltip={
                data
                  ? gt`Spans with a duration of ${{ duration: formatDiagnosticsDuration(data.slowSpanThresholdMs) }} or longer.`
                  : gt`Spans at or above the configured slow-span threshold.`
              }
              tone={data && data.slowSpanCount > 0 ? "warning" : "default"}
            />
            <StatBlock
              loading={isInitialLoading}
              label={gt`Parse Errors`}
              value={data ? countFormat.format(data.parseErrorCount) : null}
              tone={data && data.parseErrorCount > 0 ? "warning" : "default"}
            />
          </StatsGrid>
          <DiagnosticsNotices notices={[{ id: "logs-folder", message: openLogsDirectoryError }]} />
          {data || !error ? <TraceDetails data={data} loading={isInitialLoading} /> : null}
        </SettingsSection>
      ) : null}

      {view === "monitor" ? <ResourceTelemetryDiagnostics environmentId={environmentId} /> : null}
    </SettingsPageContainer>
  );
}
