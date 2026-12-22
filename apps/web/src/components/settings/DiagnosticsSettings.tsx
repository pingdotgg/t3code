import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { ProcessSignalActions } from "./ProcessSignalActions";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import { environmentSession } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  AlertTriangleIcon,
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
import type {
  ServerProcessDiagnosticsEntry,
  ServerProcessResourceHistorySummary,
  ServerProcessSignal,
} from "@t3tools/contracts";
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
import { ScrollArea } from "../ui/scroll-area";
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
import { SettingsLoadingNotice, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "./SettingsScopeContext";
import { TelemetryExportSettings } from "./TelemetryExportSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function RelativeTimeNoWrap(props: { value: DateTime.Utc }) {
  const t = useUiTranslation();
  const relative = useRelativeTimeState(DateTime.formatIso(props.value), t);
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
}: {
  label: string;
  value: string;
  tooltip?: ReactNode;
  tone?: "default" | "warning" | "danger";
}) {
  const t = useUiTranslation();
  return (
    <div className="min-w-0 border-border/60 px-4 py-3 sm:px-5">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
        <span className="min-w-0 truncate">{label}</span>
        {tooltip ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                className="cursor-pointer inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/60 hover:text-foreground"
                aria-label={t("{label} details", { label })}
              >
                <InfoIcon className="size-3" />
              </button>
            }
            label={tooltip}
            side="top"
          />
        ) : null}
      </div>
      <div
        className={cn(
          "mt-1 truncate font-mono text-lg font-semibold tabular-nums text-foreground",
          tone === "warning" && "text-warning-foreground",
          tone === "danger" && "text-destructive",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function StatsGrid({ children }: { children: ReactNode }) {
  return (
    <div className="relative grid grid-cols-2 sm:grid-cols-4">
      <span
        className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-border/60"
        aria-hidden
      />
      <span
        className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-border/60 sm:hidden"
        aria-hidden
      />
      <span
        className="pointer-events-none absolute inset-y-0 left-1/4 hidden w-px bg-border/60 sm:block"
        aria-hidden
      />
      <span
        className="pointer-events-none absolute inset-y-0 left-3/4 hidden w-px bg-border/60 sm:block"
        aria-hidden
      />
      {children}
    </div>
  );
}

function EmptyRows({ label }: { label: string }) {
  return <div className="px-4 py-4 text-xs text-muted-foreground sm:px-5">{label}</div>;
}

function DiagnosticsTable({
  headers,
  children,
  minTableWidth = "min-w-[640px]",
  columnWidths,
}: {
  headers: ReadonlyArray<string>;
  children: ReactNode;
  minTableWidth?: string;
  columnWidths?: ReadonlyArray<string>;
}) {
  const t = useUiTranslation();
  return (
    <ScrollArea
      radius="none"
      chainVerticalScroll
      scrollFade
      hideScrollbars
      className="w-full max-w-full"
    >
      <table
        className={cn("w-full text-left text-xs", minTableWidth, columnWidths && "table-fixed")}
      >
        {columnWidths ? (
          <colgroup>
            {headers.map((header, index) => (
              <col key={header} className={columnWidths[index]} />
            ))}
          </colgroup>
        ) : null}
        <thead className="border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70">
          <tr>
            {headers.map((header, index) => (
              <th
                key={header}
                className={cn(
                  "whitespace-nowrap px-4 py-2.5 font-semibold first:sm:pl-5 last:sm:pr-5",
                  !columnWidths && index === headers.length - 1 && "w-px",
                )}
              >
                {t(header).replaceAll(" ", "\u00a0")}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">{children}</tbody>
      </table>
    </ScrollArea>
  );
}

function TraceIdCell({ traceId }: { traceId: string }) {
  const t = useUiTranslation();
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
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="min-w-0 flex-1 truncate font-mono text-2xs">
              {shortenTraceId(traceId)}
            </span>
          }
        />
        <TooltipPopup side="top" variant="code">
          {traceId}
        </TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={t(copied ? "Copied trace ID" : "Copy trace ID")}
              onClick={() => copyToClipboard(traceId)}
            >
              <CopyIcon className="size-3" />
            </Button>
          }
        />
        <TooltipPopup side="top">{t(copied ? "Copied" : "Copy full trace ID")}</TooltipPopup>
      </Tooltip>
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
  t,
}: {
  process: ServerProcessDiagnosticsEntry;
  isExpanded: boolean;
  onToggle: (pid: number) => void;
  t: UiTranslator;
}) {
  const name = formatProcessName(process.command);
  const hasChildren = process.childPids.length > 0;

  return (
    <div
      className="grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2"
      style={{ paddingLeft: `${Math.min(process.depth, 6) * 10}px` }}
    >
      {hasChildren ? (
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={t(isExpanded ? "Collapse {name}" : "Expand {name}", { name })}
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
      <span className="size-1.5 shrink-0 rounded-full bg-success/80" />
      <SharedTooltipTrigger
        render={<span className="min-w-0 truncate font-medium text-foreground">{name}</span>}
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
}: {
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>;
  canMaintainEnvironment: boolean;
  signalingPid: number | null;
  onSignal: (pid: number, signal: ServerProcessSignal) => void;
  emptyLabel?: string;
}) {
  const t = useUiTranslation();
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

  return (
    <div className="border-t border-border/60">
      <ScrollArea
        radius="none"
        chainVerticalScroll
        scrollFade
        hideScrollbars
        className="max-h-[min(64vh,44rem)] w-full max-w-full"
      >
        <table className="w-full min-w-[1040px] table-fixed text-left text-xs">
          <colgroup>
            <col className="w-[24%]" />
            <col className="w-[8%]" />
            <col className="w-[10%]" />
            <col className="w-[33%]" />
            <col className="w-[8%]" />
            <col className="w-[11%]" />
            <col className="w-[6%]" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-border/60 bg-card text-2xs uppercase tracking-widest text-muted-foreground/70">
            <tr>
              <th className="px-4 py-2 font-semibold sm:pl-5">
                <T>Name</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>CPU</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>Memory</T>
              </th>
              <th className="px-3 py-2 font-semibold">
                <T>Command</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>PID</T>
              </th>
              <th className="px-3 py-2 font-semibold">
                <T>Type</T>
              </th>
              <th className="p-2 text-right font-semibold sm:pr-4">
                <T>Kill</T>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {visibleProcesses.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-4 text-xs text-muted-foreground sm:px-5">
                  {emptyLabel ?? t("No live descendant processes found.")}
                </td>
              </tr>
            ) : null}
            {visibleProcesses.map((process) => (
              <tr key={process.pid} className="hover:bg-muted/20">
                <td className="px-4 py-2 align-middle sm:pl-5">
                  <ProcessNameCell
                    process={process}
                    isExpanded={!collapsedPids.has(process.pid)}
                    onToggle={toggleProcess}
                    t={t}
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuPercent(process.cpuPercent)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatBytes(process.rssBytes)}
                </td>
                <td className="px-3 py-2 align-middle text-muted-foreground">
                  <SharedTooltipTrigger
                    render={<span className="block truncate">{process.command}</span>}
                    label={process.command}
                    variant="code"
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums text-muted-foreground">
                  {process.pid}
                </td>
                <td className="truncate px-3 py-2 align-middle text-muted-foreground">
                  {formatProcessType(process, m)}
                </td>
                <td className="p-2 align-middle sm:pr-4">
                  <ProcessSignalActions
                    disabled={!canMaintainEnvironment || signalingPid === process.pid}
                    onSignal={(signal) => onSignal(process.pid, signal)}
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

const RESOURCE_HISTORY_WINDOWS = [
  { windowMs: 5 * 60_000, bucketMs: 30_000 },
  { windowMs: 15 * 60_000, bucketMs: 60_000 },
  { windowMs: 30 * 60_000, bucketMs: 2 * 60_000 },
  { windowMs: 60 * 60_000, bucketMs: 5 * 60_000 },
] as const;

function ResourceHistoryProcessNameCell({
  process,
  visualDepth,
  t,
}: {
  process: ServerProcessResourceHistorySummary;
  visualDepth: number;
  t: UiTranslator;
}) {
  const name = formatShortProcessName(process.command);

  return (
    <div
      className="grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2"
      style={{ paddingLeft: `${Math.min(visualDepth, 6) * 10}px` }}
      aria-label={t(process.isServerRoot ? "Root process {name}" : "Child process {name}", {
        name,
      })}
    >
      <span className="size-5 shrink-0" aria-hidden="true" />
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          process.isServerRoot ? "bg-warning/90" : "bg-success/80",
        )}
      />
      <SharedTooltipTrigger
        render={<span className="min-w-0 truncate font-medium text-foreground">{name}</span>}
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
  const t = useUiTranslation();
  const maxCpuPercent = Math.max(1, ...buckets.map((bucket) => bucket.maxCpuPercent));

  return (
    <div className="border-t border-border/60 px-4 py-3 sm:px-5">
      <div className="flex h-28 items-end gap-1 overflow-hidden rounded-sm bg-muted/10 p-2">
        {buckets.map((bucket) => {
          const peakHeight = Math.max(2, (bucket.maxCpuPercent / maxCpuPercent) * 100);
          const averageHeight = Math.max(2, (bucket.avgCpuPercent / maxCpuPercent) * 100);
          return (
            <Tooltip key={DateTime.formatIso(bucket.startedAt)}>
              <TooltipTrigger
                render={
                  <div className="flex h-full min-w-1 flex-1 items-end">
                    <div className="relative h-full w-full">
                      <span className="sr-only">
                        {t("Average CPU {average}%, peak CPU {peak}%", {
                          average: formatCpuPercent(bucket.avgCpuPercent),
                          peak: formatCpuPercent(bucket.maxCpuPercent),
                        })}
                      </span>
                      <div
                        className="absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/15 transition-colors"
                        style={{ height: `${peakHeight}%` }}
                      />
                      <div
                        className="absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/60 transition-colors"
                        style={{ height: `${averageHeight}%` }}
                      />
                    </div>
                  </div>
                }
              />
              <TooltipPopup side="top">
                {t("Avg {average}%, peak {peak}%", {
                  average: formatCpuPercent(bucket.avgCpuPercent),
                  peak: formatCpuPercent(bucket.maxCpuPercent),
                })}
              </TooltipPopup>
            </Tooltip>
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
}: {
  processes: ReadonlyArray<ServerProcessResourceHistorySummary>;
  emptyLabel: string;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const shallowestChildDepth = processes.reduce<number | null>((minDepth, process) => {
    if (process.isServerRoot) return minDepth;
    return minDepth === null ? process.depth : Math.min(minDepth, process.depth);
  }, null);

  return (
    <div className="border-t border-border/60">
      <ScrollArea
        chainVerticalScroll
        scrollFade
        hideScrollbars
        className="max-h-[min(64vh,44rem)] w-full max-w-full"
      >
        <table className="w-full min-w-[980px] table-fixed text-left text-xs">
          <colgroup>
            <col className="w-[24%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[16%]" />
            <col className="w-[10%]" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-border/60 bg-card text-2xs uppercase tracking-widest text-muted-foreground/70">
            <tr>
              <th className="px-4 py-2 font-semibold sm:pl-5">
                <T>Process</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>CPU Time</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>Current</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>Average</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>Peak</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold">
                <T>Max Mem</T>
              </th>
              <th className="px-3 py-2 font-semibold">
                <T>Command</T>
              </th>
              <th className="px-3 py-2 text-right font-semibold sm:pr-5">
                <T>PID</T>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {processes.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-4 text-xs text-muted-foreground sm:px-5">
                  {emptyLabel}
                </td>
              </tr>
            ) : null}
            {processes.map((process) => (
              <tr key={process.processKey} className="hover:bg-muted/20">
                <td className="px-4 py-2 align-middle sm:pl-5">
                  <ResourceHistoryProcessNameCell
                    process={process}
                    t={t}
                    visualDepth={
                      process.isServerRoot || shallowestChildDepth === null
                        ? 0
                        : Math.max(1, process.depth - shallowestChildDepth + 1)
                    }
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuTime(process.cpuSecondsApprox, m)}
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuPercent(process.currentCpuPercent)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuPercent(process.avgCpuPercent)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuPercent(process.maxCpuPercent)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatBytes(process.maxRssBytes)}
                </td>
                <td className="px-3 py-2 align-middle text-muted-foreground">
                  <SharedTooltipTrigger
                    render={<span className="block truncate">{process.command}</span>}
                    label={process.command}
                    variant="code"
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums text-muted-foreground sm:pr-5">
                  {process.pid}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

function DiagnosticsLastChecked({ checkedAt }: { checkedAt: DateTime.Utc | null }) {
  const gt = useGT();
  const relative = useRelativeTimeState(checkedAt ? DateTime.formatIso(checkedAt) : null);

  if (relative.status === "missing") {
    return (
      <span className="text-2xs text-muted-foreground/50">
        <T>Checking</T>
      </span>
    );
  }

  if (relative.status === "invalid") {
    return (
      <span className="text-2xs text-muted-foreground/50">
        <T>Checked unavailable</T>
      </span>
    );
  }

  return (
    <span className="text-2xs text-muted-foreground/60">
      {relative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Checked{" "}
          <span className="font-mono tabular-nums">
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
          size="icon-xs"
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

export function DiagnosticsSettingsPanel() {
  const { environment } = useSettingsScope();
  // Signals and pending UI state belong to one environment, so a scope switch starts fresh.
  return <DiagnosticsSettingsBody key={environment?.environmentId ?? ""} />;
}

function DiagnosticsSettingsBody() {
  const t = useUiTranslation();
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
  // Wait for initial tables to stabilize search targets; later loads must preserve export drafts.
  const [exportFormEnvironmentId, setExportFormEnvironmentId] =
    useState<typeof environmentId>(null);
  if (
    exportFormEnvironmentId !== environmentId &&
    canReadDiagnostics &&
    !isInitialLoading &&
    !isProcessInitialLoading &&
    !isResourceInitialLoading
  ) {
    setExportFormEnvironmentId(environmentId);
  }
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
          t("Send SIGKILL to process {pid}? This cannot be handled by the process.", { pid }),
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
          title: t("Process already exited"),
          description: t(
            "The process is not a child of the T3 Server. It might already have exited.",
          ),
        });
        return;
      }

      toastManager.add({
        type: "error",
        title: t("Could not send {signal}", { signal }),
        description: message ? t(message) : t("Failed to send {signal}.", { signal }),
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
        <p className="text-sm text-muted-foreground">
          {environmentId === null
            ? gt`Connect an environment to see diagnostics.`
            : diagnosticsAccess.isPending
              ? gt`Checking diagnostics access…`
              : diagnosticsAccess.error}
        </p>
      </SettingsPageContainer>
    );
  }

  const diagnosticsAnchors = [
    { id: "diagnostics-telemetry", label: t("Resource monitor") },
    { id: "diagnostics-processes", label: t("Live Processes") },
    { id: "diagnostics-resources", label: t("Resource History") },
    { id: "diagnostics-traces", label: t("Trace Diagnostics") },
    { id: "diagnostics-failures", label: t("Latest Failures") },
    { id: "diagnostics-slow-spans", label: t("Slowest Spans") },
    { id: "diagnostics-logs", label: t("Span Logs") },
    { id: "diagnostics-top-spans", label: t("Top Span Names") },
    ...(exportFormEnvironmentId === environmentId
      ? [{ id: "telemetry-export", label: t("OpenTelemetry export") }]
      : []),
  ];
  const jumpToDiagnosticsSection = (sectionId: string) => {
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById(sectionId)?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
  };

  return (
    <SettingsPageContainer width="expanded" className="gap-10">
      <nav
        aria-label={gt`Jump to diagnostics section`}
        className="flex flex-wrap items-center gap-1.5"
      >
        {diagnosticsAnchors.map((anchor) => (
          <Button
            key={anchor.id}
            type="button"
            size="xs-pill"
            variant="outline"
            onClick={() => jumpToDiagnosticsSection(anchor.id)}
          >
            {anchor.label}
          </Button>
        ))}
      </nav>
      <div id="diagnostics-telemetry" className="scroll-mt-4 space-y-10">
        <ResourceTelemetryDiagnostics environmentId={environmentId} />
      </div>

      <SettingsSection
        id="diagnostics-processes"
        className="scroll-mt-4"
        title={t("Live Processes")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <DiagnosticsLastChecked checkedAt={processData?.readAt ?? null} />
            <DiagnosticsRefreshButton
              isPending={isProcessPending}
              label={t("Refresh process diagnostics")}
              onClick={refreshProcesses}
            />
          </div>
        }
      >
        <StatsGrid>
          <StatBlock
            label={t("Child Processes")}
            value={processData ? countFormat.format(processData.processCount) : "..."}
          />
          <StatBlock
            label={gt`CPU`}
            value={processData ? `${formatCpuPercent(processData.totalCpuPercent)}%` : "..."}
            tooltip={t(
              "Total CPU across live child processes of the current server process. The desktop shell and other parent processes are not included.",
            )}
          />
          <StatBlock
            label={t("Memory")}
            value={processData ? formatBytes(processData.totalRssBytes) : "..."}
            tooltip={t(
              "Total resident memory across live child processes of the current server process. The desktop shell and other parent processes are not included.",
            )}
          />
          <StatBlock
            label={t("Server PID")}
            value={processData ? String(processData.serverPid) : "..."}
          />
        </StatsGrid>
        {processDiagnosticsError || processError ? (
          <div className="space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            {processDiagnosticsError ? (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{t(processDiagnosticsError.message)}</span>
              </div>
            ) : null}
            {processError ? (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{t(processError)}</span>
              </div>
            ) : null}
          </div>
        ) : null}
        <ProcessDiagnosticsTable
          processes={processData?.processes ?? []}
          canMaintainEnvironment={canMaintainEnvironment}
          signalingPid={signalingPid}
          onSignal={signalProcess}
          emptyLabel={
            isProcessInitialLoading
              ? t("Loading live processes...")
              : t("No live descendant processes found.")
          }
        />
      </SettingsSection>

      <SettingsSection
        id="diagnostics-resources"
        className="scroll-mt-4"
        title={t("Resource History")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <ResourceHistoryWindowSelector
              selectedWindowMs={resourceWindowMs}
              onSelect={setResourceWindowMs}
            />
            <DiagnosticsLastChecked checkedAt={resourceData?.readAt ?? null} />
            <DiagnosticsRefreshButton
              isPending={isResourcePending}
              label={t("Refresh resource history")}
              onClick={refreshResources}
            />
          </div>
        }
      >
        <StatsGrid>
          <StatBlock
            label={gt`CPU Time`}
            value={resourceData ? formatCpuTime(resourceData.totalCpuSecondsApprox, m) : "..."}
            tooltip={gt`Approximate active CPU time for the T3 server root process and its descendants during the selected window. It grows only while sampled processes use CPU and older samples leave as the window moves.`}
          />
          <StatBlock
            label={t("Samples")}
            value={resourceData ? countFormat.format(resourceData.retainedSampleCount) : "..."}
            tooltip={t(
              "In-memory process samples retained by the server. The server samples only while diagnostics is open, and this resets when the server restarts.",
            )}
          />
          <StatBlock
            label={t("Interval")}
            value={
              resourceData
                ? resourceData.sampleIntervalMs === 0
                  ? t("On demand")
                  : formatDiagnosticsDuration(resourceData.sampleIntervalMs)
                : "..."
            }
          />
          <StatBlock
            label={t("Processes")}
            value={resourceData ? countFormat.format(resourceData.topProcesses.length) : "..."}
          />
        </StatsGrid>
        {processResourceError || resourceError ? (
          <div className="space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            {processResourceError ? (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{t(processResourceError.message)}</span>
              </div>
            ) : null}
            {resourceError ? (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{t(resourceError)}</span>
              </div>
            ) : null}
          </div>
        ) : null}
        <ProcessResourceHistoryChart buckets={resourceData?.buckets ?? []} />
        <ProcessResourceHistoryTable
          processes={resourceData?.topProcesses ?? []}
          emptyLabel={
            isResourceInitialLoading
              ? t("Collecting process resource samples...")
              : t("No process resource samples found for this window.")
          }
        />
      </SettingsSection>

      <SettingsSection
        id="diagnostics-traces"
        className="scroll-mt-4"
        title={t("Trace Diagnostics")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <DiagnosticsLastChecked checkedAt={data?.readAt ?? null} />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={
                    !canOpenHostEditor ||
                    !observability?.logsDirectoryPath ||
                    isOpeningLogsDirectory
                  }
                  onClick={openLogsDirectory}
                  aria-label={t("Open logs folder")}
                >
                  <FolderOpenIcon />
                </Button>
              }
              label={t("Open logs folder")}
              side="top"
            />
            <DiagnosticsRefreshButton
              isPending={isPending}
              label={t("Refresh trace diagnostics")}
              onClick={refresh}
            />
          </div>
        }
      >
        <StatsGrid>
          <StatBlock
            label={t("Spans")}
            value={data ? countFormat.format(data.recordCount) : "..."}
          />
          <StatBlock
            label={t("Failures")}
            value={data ? countFormat.format(data.failureCount) : "..."}
            tone={data && data.failureCount > 0 ? "danger" : "default"}
          />
          <StatBlock
            label={t("Slow Spans")}
            value={data ? countFormat.format(data.slowSpanCount) : "..."}
            tooltip={
              data
                ? t("Spans with a duration of {duration} or longer.", {
                    duration: formatDiagnosticsDuration(data.slowSpanThresholdMs),
                  })
                : t("Spans at or above the configured slow-span threshold.")
            }
            tone={data && data.slowSpanCount > 0 ? "warning" : "default"}
          />
          <StatBlock
            label={t("Parse Errors")}
            value={data ? countFormat.format(data.parseErrorCount) : "..."}
            tone={data && data.parseErrorCount > 0 ? "warning" : "default"}
          />
        </StatsGrid>
        {openLogsDirectoryError || traceDiagnosticsError || error ? (
          <div className="space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            {openLogsDirectoryError ? (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{openLogsDirectoryError}</span>
              </div>
            ) : null}
            {traceDiagnosticsError ? (
              <div
                className={cn(
                  "flex items-start gap-2",
                  traceDiagnosticsPartialFailure ? "text-warning-foreground" : "text-destructive",
                )}
              >
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>
                  {traceDiagnosticsPartialFailure
                    ? gt`Some trace files could not be read, so diagnostics may be incomplete. ${{ message: traceDiagnosticsError.message }}`
                    : traceDiagnosticsError.message}
                </span>
              </div>
            ) : null}
            {error ? (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{t(error)}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>

      <SettingsSection
        id="diagnostics-failures"
        className="scroll-mt-4"
        title={t("Latest Failures")}
      >
        {data && data.latestFailures.length > 0 ? (
          <DiagnosticsTable headers={[t("Span"), t("Cause"), t("Duration"), t("Ended")]}>
            {data.latestFailures.map((failure) => (
              <tr key={`${failure.traceId}:${failure.spanId}`}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {failure.name}
                </td>
                <td className="max-w-[360px] px-4 py-3 align-top text-muted-foreground">
                  <ExpandableText text={failure.cause} />
                </td>
                <td className="px-4 py-3 align-top font-mono tabular-nums">
                  {formatDiagnosticsDuration(failure.durationMs)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground last:sm:pr-5">
                  <RelativeTimeNoWrap value={failure.endedAt} />
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows
            label={isInitialLoading ? t("Loading failures...") : t("No failed spans found.")}
          />
        )}
      </SettingsSection>

      <SettingsSection title={t("Most Common Failures")}>
        {data && data.commonFailures.length > 0 ? (
          <DiagnosticsTable
            headers={[t("Span"), t("Count"), t("Cause"), t("Last Seen")]}
            minTableWidth="min-w-[760px]"
          >
            {data.commonFailures.map((failure) => (
              <tr key={`${failure.name}:${failure.cause}`}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {failure.name}
                </td>
                <td className="px-4 py-3 align-top font-mono tabular-nums">
                  {countFormat.format(failure.count)}
                </td>
                <td className="max-w-[360px] px-4 py-3 align-top text-muted-foreground">
                  <ExpandableText text={failure.cause} />
                </td>
                <td className="w-px whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground last:sm:pr-5">
                  <RelativeTimeNoWrap value={failure.lastSeenAt} />
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows
            label={
              isInitialLoading ? t("Loading failure groups...") : t("No repeated failures found.")
            }
          />
        )}
      </SettingsSection>

      <SettingsSection
        id="diagnostics-slow-spans"
        className="scroll-mt-4"
        title={t("Slowest Spans")}
      >
        {data && data.slowestSpans.length > 0 ? (
          <DiagnosticsTable
            headers={[t("Span"), t("Duration"), t("Ended"), t("Trace")]}
            minTableWidth="min-w-[900px]"
            columnWidths={["w-[44%]", "w-[14%]", "w-[12%]", "w-[30%]"]}
          >
            {data.slowestSpans.map((span) => (
              <tr key={`${span.traceId}:${span.spanId}`}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {span.name}
                </td>
                <td className="px-4 py-3 align-top font-mono tabular-nums">
                  {formatDiagnosticsDuration(span.durationMs)}
                </td>
                <td className="w-px whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground">
                  <RelativeTimeNoWrap value={span.endedAt} />
                </td>
                <td className="min-w-0 whitespace-nowrap px-4 py-3 align-top text-muted-foreground last:sm:pr-5">
                  <TraceIdCell traceId={span.traceId} />
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows label={isInitialLoading ? t("Loading slow spans...") : t("No spans found.")} />
        )}
      </SettingsSection>

      <SettingsSection id="diagnostics-logs" className="scroll-mt-4" title={t("Span Logs")}>
        {data && data.latestWarningAndErrorLogs.length > 0 ? (
          <ScrollArea
            radius="none"
            chainVerticalScroll
            scrollFade
            hideScrollbars
            className="w-full max-w-full"
          >
            <table className="w-full min-w-[920px] table-fixed text-left text-xs">
              <colgroup>
                <col className="w-[11%]" />
                <col className="w-[9%]" />
                <col className="w-[24%]" />
                <col className="w-[26%]" />
                <col className="w-[30%]" />
              </colgroup>
              <thead className="border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70">
                <tr>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold sm:pl-5">
                    {t("Time")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold">{t("Level")}</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold">{t("Span")}</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold">{t("Message")}</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold sm:pr-5">
                    {t("Trace")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.latestWarningAndErrorLogs.map((event) => (
                  <tr
                    key={`${event.traceId}:${event.spanId}:${DateTime.formatIso(event.seenAt)}:${event.message}`}
                    className="hover:bg-muted/15"
                  >
                    <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground sm:pl-5">
                      <RelativeTimeNoWrap value={event.seenAt} />
                    </td>
                    <td className="px-4 py-3 align-top">
                      <span className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-medium uppercase text-foreground/80">
                        {event.level}
                      </span>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="truncate font-medium text-foreground">{event.spanName}</div>
                    </td>
                    <td className="px-4 py-3 align-top text-muted-foreground">
                      <ExpandableText
                        collapsedClassName="line-clamp-2"
                        expandLabel={t("Show full message")}
                        text={event.message}
                      />
                    </td>
                    <td className="min-w-0 whitespace-nowrap px-4 py-3 align-top text-muted-foreground sm:pr-5">
                      <TraceIdCell traceId={event.traceId} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        ) : (
          <EmptyRows
            label={
              isInitialLoading ? t("Loading recent logs...") : t("No warnings or errors found.")
            }
          />
        )}
      </SettingsSection>

      <SettingsSection
        id="diagnostics-top-spans"
        className="scroll-mt-4"
        title={t("Top Span Names")}
      >
        {data && data.topSpansByCount.length > 0 ? (
          <DiagnosticsTable
            headers={[t("Span"), t("Count"), t("Failures"), t("Average"), t("Max")]}
            minTableWidth="min-w-[760px]"
            columnWidths={["w-[48%]", "w-[13%]", "w-[13%]", "w-[13%]", "w-[13%]"]}
          >
            {data.topSpansByCount.map((span) => (
              <tr key={span.name}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {span.name}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums">
                  {countFormat.format(span.count)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums">
                  {countFormat.format(span.failureCount)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums">
                  {formatDiagnosticsDuration(span.averageDurationMs)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums last:sm:pr-5">
                  {formatDiagnosticsDuration(span.maxDurationMs)}
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows label={isInitialLoading ? t("Loading span names...") : t("No spans found.")} />
        )}
      </SettingsSection>
      {exportFormEnvironmentId === environmentId && <TelemetryExportSettings />}
    </SettingsPageContainer>
  );
}
