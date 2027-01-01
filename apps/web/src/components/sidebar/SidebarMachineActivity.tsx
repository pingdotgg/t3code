import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { memo, useMemo } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironments } from "~/state/environments";
import { useUiStateStore } from "~/uiStateStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  buildMachineActivityAggregate,
  isMachineProblemState,
  isMachineRetriable,
  type MachineActivityEnvironmentInput,
  type MachineActivitySummary,
  resolveSoloFilteredMachineId,
  toggleSoloMachineFilter,
} from "./SidebarMachineActivity.logic";

export interface SidebarMachineActivityProps {
  readonly environments?: readonly MachineActivityEnvironmentInput[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly onChangeEnvironmentFilter: (next: ReadonlySet<EnvironmentId>) => void;
}

function MachineTooltipContent(props: { readonly machine: MachineActivitySummary }) {
  const gt = useGT();
  const { machine } = props;
  const statusText =
    machine.connectionState === "online"
      ? machine.runningCount > 0 || machine.waitingCount > 0
        ? gt`Online`
        : gt`Online · Idle`
      : machine.connectionState === "connecting"
        ? gt`Connecting…`
        : machine.connectionState === "reconnecting"
          ? gt`Reconnecting…`
          : machine.connectionState === "sign_in_missing"
            ? gt`T3 Connect sign-in required`
            : machine.connectionState === "awaiting_approval"
              ? gt`Waiting for device approval`
              : machine.connectionState === "disabled"
                ? gt`Disconnected`
                : gt`Offline`;

  const extraActiveCount = Math.max(
    0,
    machine.runningCount + machine.waitingCount - machine.activeThreads.length,
  );

  return (
    <div className="flex max-w-[240px] flex-col gap-1 text-left">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-medium">{machine.label}</span>
        {machine.isPrimary ? (
          <span className="shrink-0 text-[10px] opacity-70">{gt`This machine`}</span>
        ) : null}
      </div>
      <div className="text-[11px] opacity-80">{statusText}</div>
      {machine.connectionError ? (
        <div className="line-clamp-2 text-[11px] text-destructive-foreground/90">
          {machine.connectionError}
        </div>
      ) : null}
      {machine.activeThreads.length > 0 ? (
        <div className="mt-0.5 flex flex-col gap-0.5 border-t border-current/15 pt-1">
          {machine.activeThreads.map((thread) => (
            <div key={thread.id} className="flex items-center gap-1.5 text-[11px]">
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  thread.state === "running" ? "bg-sky-400" : "bg-amber-400",
                )}
              />
              <span className="truncate">{thread.title}</span>
            </div>
          ))}
          {extraActiveCount > 0 ? (
            <div className="text-[10px] opacity-70">{gt`+${extraActiveCount} more`}</div>
          ) : null}
        </div>
      ) : null}
      <div className="text-[10px] opacity-60">{gt`Click to filter sidebar`}</div>
    </div>
  );
}

const MachineRow = memo(function MachineRow(props: {
  readonly machine: MachineActivitySummary;
  readonly isSelected: boolean;
  readonly onSelect: (environmentId: EnvironmentId) => void;
  readonly onRetry: (machine: MachineActivitySummary) => void;
}) {
  const gt = useGT();
  const { machine, isSelected, onSelect, onRetry } = props;
  const isProblem = isMachineProblemState(machine.connectionState);
  const isReconnecting =
    machine.connectionState === "reconnecting" || machine.connectionState === "connecting";
  const isIdle =
    machine.connectionState === "online" &&
    machine.runningCount === 0 &&
    machine.waitingCount === 0;
  const retriable = isMachineRetriable(machine.connectionState);

  return (
    <div
      data-testid="sidebar-machine-row"
      data-machine-id={machine.environmentId}
      data-machine-state={machine.connectionState}
      className={cn(
        "group/machine-row relative flex h-6 items-center rounded-md border border-transparent transition-colors",
        isProblem && !isSelected && "border-destructive/20 bg-destructive/10",
        isSelected && "border-primary/35 bg-sidebar-accent",
        !isProblem && !isSelected && "hover:bg-sidebar-accent/70",
      )}
    >
      <SharedTooltipTrigger
        label={<MachineTooltipContent machine={machine} />}
        side="right"
        render={
          <button
            type="button"
            aria-pressed={isSelected}
            onClick={() => onSelect(machine.environmentId)}
            className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-1.5 text-left text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <EnvironmentMachineIcon
          aria-hidden
          kind={machine.machineKind}
          className={cn(
            "size-3.5 shrink-0",
            isProblem
              ? "text-destructive"
              : isIdle
                ? "text-sidebar-muted-foreground/70"
                : "text-sidebar-muted-foreground",
          )}
        />
        <span
          dir="auto"
          className={cn(
            "min-w-0 flex-1 truncate",
            isIdle ? "text-sidebar-muted-foreground" : "font-medium text-sidebar-foreground",
          )}
        >
          {machine.label}
        </span>

        <span className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
          {machine.connectionState === "online" ? (
            machine.runningCount > 0 && machine.waitingCount > 0 ? (
              <>
                <span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">
                  <span className="size-1.5 animate-pulse rounded-full bg-sky-500 dark:bg-sky-400 motion-reduce:animate-none" />
                  {machine.runningCount}
                </span>
                <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                  <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
                  {machine.waitingCount} {gt`wait`}
                </span>
              </>
            ) : machine.runningCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">
                <span className="size-1.5 animate-pulse rounded-full bg-sky-500 dark:bg-sky-400 motion-reduce:animate-none" />
                {machine.runningCount} {gt`running`}
              </span>
            ) : machine.waitingCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
                {machine.waitingCount} {gt`wait`}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-sidebar-muted-foreground/80">
                <span className="size-1.5 rounded-full bg-emerald-500/80 dark:bg-emerald-400/80" />
                {gt`idle`}
              </span>
            )
          ) : isReconnecting ? (
            <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
              <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
              {machine.connectionState === "connecting" ? gt`connecting` : gt`reconnecting`}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-destructive">
              <span className="size-1.5 rounded-full bg-destructive" />
              {machine.connectionState === "sign_in_missing"
                ? gt`sign-in`
                : machine.connectionState === "awaiting_approval"
                  ? gt`approval`
                  : machine.connectionState === "disabled"
                    ? gt`disabled`
                    : gt`offline`}
              {machine.queuedCount > 0 ? (
                <span className="opacity-85">
                  · {machine.queuedCount} {gt`queued`}
                </span>
              ) : null}
            </span>
          )}
        </span>
      </SharedTooltipTrigger>

      {retriable ? (
        <SharedTooltipTrigger
          label={machine.enabled ? gt`Retry connection` : gt`Reconnect server`}
          render={
            <button
              type="button"
              aria-label={gt`Retry ${machine.label}`}
              onClick={(event) => {
                event.stopPropagation();
                onRetry(machine);
              }}
              className="mr-1 grid size-4 shrink-0 cursor-pointer place-items-center rounded text-sidebar-muted-foreground opacity-0 transition-opacity group-hover/machine-row:opacity-100 hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring"
            />
          }
        >
          <RefreshCwIcon aria-hidden className="size-3" />
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
});

export const SidebarMachineActivity = memo(function SidebarMachineActivity(
  props: SidebarMachineActivityProps,
) {
  const gt = useGT();
  const collapsed = useUiStateStore((state) => state.sidebarMachinesCollapsed);
  const toggleCollapsed = useUiStateStore((state) => state.toggleSidebarMachinesCollapsed);
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });

  const liveEnvironments = useEnvironments().environments;
  const environments = props.environments ?? liveEnvironments;

  const aggregate = useMemo(
    () =>
      buildMachineActivityAggregate({
        environments,
        threads: props.threads,
        primaryEnvironmentId: props.primaryEnvironmentId,
        machineByEnvironmentId: props.machineByEnvironmentId,
      }),
    [environments, props.threads, props.primaryEnvironmentId, props.machineByEnvironmentId],
  );

  // Auto-hide when only 1 machine is configured.
  if (aggregate.totalCount <= 1) return null;

  const allEnvironmentIds = aggregate.machines.map((machine) => machine.environmentId);
  const soloSelectedId = resolveSoloFilteredMachineId(
    allEnvironmentIds,
    props.excludedEnvironmentIds,
  );
  const soloSelectedMachine =
    soloSelectedId === null
      ? null
      : (aggregate.machines.find((machine) => machine.environmentId === soloSelectedId) ?? null);

  const handleSelectMachine = (environmentId: EnvironmentId) => {
    props.onChangeEnvironmentFilter(
      toggleSoloMachineFilter(allEnvironmentIds, props.excludedEnvironmentIds, environmentId),
    );
  };

  const handleRetryMachine = (machine: MachineActivitySummary) => {
    if (!machine.enabled) {
      void setEnvironmentEnabled({ environmentId: machine.environmentId, enabled: true });
      return;
    }
    void retryEnvironment(machine.environmentId);
  };

  return (
    <div
      data-testid="sidebar-machine-activity"
      className="mt-1 border-b border-sidebar-border/60 px-2 pb-1.5"
    >
      <button
        type="button"
        data-testid="sidebar-machine-activity-toggle"
        aria-expanded={!collapsed}
        onClick={toggleCollapsed}
        className="flex h-6 w-full cursor-pointer items-center gap-1 rounded px-1 text-[11px] text-sidebar-muted-foreground outline-none hover:bg-sidebar-accent/50 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {collapsed ? (
          <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
        ) : (
          <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
        )}
        <span className="font-medium text-sidebar-foreground/85">{gt`Machines`}</span>
        <span className="opacity-70">
          · {aggregate.onlineCount}/{aggregate.totalCount} {gt`online`}
        </span>
        <span className="flex-1" />
        <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
          {aggregate.totalRunning > 0 ? (
            <span className="text-sky-600 dark:text-sky-400">
              {aggregate.totalRunning} {gt`running`}
            </span>
          ) : null}
          {aggregate.totalOffline > 0 ? (
            <span className="text-destructive">
              {aggregate.totalOffline} {gt`offline`}
            </span>
          ) : aggregate.totalReconnecting > 0 ? (
            <span className="text-amber-600 dark:text-amber-400">
              {aggregate.totalReconnecting} {gt`reconnecting`}
            </span>
          ) : null}
        </span>
      </button>

      {!collapsed ? (
        <div className="mt-0.5 flex max-h-[168px] flex-col gap-0.5 overflow-y-auto">
          {aggregate.machines.map((machine) => (
            <MachineRow
              key={machine.environmentId}
              machine={machine}
              isSelected={soloSelectedId === machine.environmentId}
              onSelect={handleSelectMachine}
              onRetry={handleRetryMachine}
            />
          ))}
        </div>
      ) : null}

      {soloSelectedMachine !== null ? (
        <div
          data-testid="sidebar-machine-filter-bar"
          className="mt-1 flex items-center justify-between gap-1 rounded bg-sidebar-accent/70 px-1.5 py-0.5 text-[11px]"
        >
          <span className="truncate text-sidebar-foreground/90">
            {gt`Filtered: ${soloSelectedMachine.label}`}
          </span>
          <button
            type="button"
            onClick={() => props.onChangeEnvironmentFilter(new Set())}
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-sidebar-muted-foreground hover:text-sidebar-foreground"
          >
            <span>{gt`Show all`}</span>
            <XIcon aria-hidden className="size-3" />
          </button>
        </div>
      ) : null}
    </div>
  );
});
