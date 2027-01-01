import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ListFilterIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { memo, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { useUiStateStore } from "~/uiStateStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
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
  readonly onSelectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

const MachineRow = memo(function MachineRow(props: {
  readonly machine: MachineActivitySummary;
  readonly isSelected: boolean;
  readonly onSelect: (environmentId: EnvironmentId) => void;
  readonly onRetry: (machine: MachineActivitySummary) => void;
  readonly onSelectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const { machine, isSelected, onSelect, onRetry, onSelectThread } = props;
  const [popoverOpen, setPopoverOpen] = useState(false);

  const isProblem = isMachineProblemState(machine.connectionState);
  const isDisabled = machine.connectionState === "disabled";
  const isReconnecting =
    machine.connectionState === "reconnecting" || machine.connectionState === "connecting";
  const isIdle =
    machine.connectionState === "online" &&
    machine.runningCount === 0 &&
    machine.waitingCount === 0;
  const retriable = isMachineRetriable(machine.connectionState);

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
                ? gt`Disabled`
                : gt`Offline`;

  const extraActiveCount = Math.max(
    0,
    machine.runningCount + machine.waitingCount - machine.activeThreads.length,
  );

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <div
        data-testid="sidebar-machine-row"
        data-machine-id={machine.environmentId}
        data-machine-state={machine.connectionState}
        className={cn(
          "group/machine-row relative flex h-6 items-center rounded-md border border-transparent transition-colors",
          isProblem && !isSelected && "border-destructive/20 bg-destructive/10",
          isSelected && "border-primary/35 bg-sidebar-row-selected",
          !isProblem && !isSelected && "hover:bg-sidebar-row-hover",
          isDisabled && !isSelected && "opacity-60 hover:opacity-90",
        )}
      >
        <PopoverTrigger
          openOnHover
          delay={150}
          closeDelay={200}
          render={
            <button
              type="button"
              aria-pressed={isSelected}
              onClick={() => {
                onSelect(machine.environmentId);
                setPopoverOpen(false);
              }}
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-1.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                : isIdle || isDisabled
                  ? "text-sidebar-muted-foreground/70"
                  : "text-sidebar-muted-foreground",
            )}
          />
          <span
            dir="auto"
            className={cn(
              "min-w-0 flex-1 truncate",
              isIdle || isDisabled
                ? "text-sidebar-muted-foreground"
                : "font-medium text-sidebar-foreground",
            )}
          >
            {machine.label}
          </span>

          <span className="flex shrink-0 items-center gap-1.5 text-2xs tabular-nums">
            {machine.connectionState === "online" ? (
              machine.runningCount > 0 && machine.waitingCount > 0 ? (
                <>
                  <span className="inline-flex items-center gap-1 text-info">
                    <span className="size-1.5 animate-pulse rounded-full bg-info motion-reduce:animate-none" />
                    {machine.runningCount}
                  </span>
                  <span className="inline-flex items-center gap-1 text-warning">
                    <span className="size-1.5 rounded-full bg-warning" />
                    {machine.waitingCount} {gt`wait`}
                  </span>
                </>
              ) : machine.runningCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-info">
                  <span className="size-1.5 animate-pulse rounded-full bg-info motion-reduce:animate-none" />
                  {machine.runningCount} {gt`running`}
                </span>
              ) : machine.waitingCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-warning">
                  <span className="size-1.5 rounded-full bg-warning" />
                  {machine.waitingCount} {gt`wait`}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-sidebar-muted-foreground/80">
                  <span className="size-1.5 rounded-full bg-success/80" />
                  {gt`idle`}
                </span>
              )
            ) : isDisabled ? (
              <span className="inline-flex items-center gap-1 text-sidebar-muted-foreground/80">
                <span className="size-1.5 rounded-full bg-sidebar-muted-foreground/50" />
                {gt`disabled`}
              </span>
            ) : isReconnecting ? (
              <span className="inline-flex items-center gap-1 text-warning">
                <span className="size-1.5 rounded-full bg-warning" />
                {machine.connectionState === "connecting" ? gt`connecting` : gt`reconnecting`}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-destructive">
                <span className="size-1.5 rounded-full bg-destructive" />
                {machine.connectionState === "sign_in_missing"
                  ? gt`sign-in`
                  : machine.connectionState === "awaiting_approval"
                    ? gt`approval`
                    : gt`offline`}
                {machine.queuedCount > 0 ? (
                  <span className="opacity-85">
                    · {machine.queuedCount} {gt`queued`}
                  </span>
                ) : null}
              </span>
            )}
          </span>
        </PopoverTrigger>

        {retriable ? (
          <SharedTooltipTrigger
            label={machine.enabled ? gt`Retry connection` : gt`Enable server`}
            render={
              <button
                type="button"
                aria-label={gt`Retry ${machine.label}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onRetry(machine);
                }}
                className="mr-1 grid size-4 shrink-0 cursor-pointer place-items-center rounded text-sidebar-muted-foreground opacity-0 transition-opacity group-hover/machine-row:opacity-100 hover:bg-sidebar-row-selected hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <RefreshCwIcon aria-hidden className="size-3" />
          </SharedTooltipTrigger>
        ) : null}
      </div>

      <PopoverPopup side="right" align="start" sideOffset={8} padding="compact" width="sm">
        <div className="flex flex-col gap-1.5 text-left">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-medium text-xs text-popover-foreground">
              {machine.label}
            </span>
            {machine.isPrimary ? (
              <span className="shrink-0 text-2xs text-muted-foreground">{gt`This machine`}</span>
            ) : null}
          </div>

          <div className="text-2xs text-muted-foreground">{statusText}</div>

          {machine.connectionError ? (
            <div className="line-clamp-2 rounded bg-destructive/10 px-1.5 py-1 text-2xs text-destructive">
              {machine.connectionError}
            </div>
          ) : null}

          {machine.activeThreads.length > 0 ? (
            <div className="flex flex-col gap-0.5 border-t border-border/60 pt-1.5">
              {machine.activeThreads.map((thread) => (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => {
                    onSelectThread?.(scopeThreadRef(machine.environmentId, thread.id));
                    setPopoverOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-popover-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      thread.state === "running"
                        ? "animate-pulse bg-info motion-reduce:animate-none"
                        : "bg-warning",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                  <span
                    className={cn(
                      "shrink-0 text-2xs",
                      thread.state === "running" ? "text-info" : "text-warning",
                    )}
                  >
                    {thread.reason === "approval"
                      ? gt`approval`
                      : thread.reason === "input"
                        ? gt`input`
                        : thread.reason === "limited"
                          ? gt`limited`
                          : thread.reason === "waiting"
                            ? gt`waiting`
                            : gt`running`}
                  </span>
                </button>
              ))}
              {extraActiveCount > 0 ? (
                <div className="px-1.5 pt-0.5 text-2xs text-muted-foreground">
                  {gt`+${extraActiveCount} more active`}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center gap-1.5 border-t border-border/60 pt-1.5">
            <button
              type="button"
              onClick={() => {
                onSelect(machine.environmentId);
                setPopoverOpen(false);
              }}
              className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <ListFilterIcon aria-hidden className="size-3" />
              <span>{isSelected ? gt`Show all machines` : gt`Filter sidebar`}</span>
            </button>
            {retriable ? (
              <button
                type="button"
                onClick={() => {
                  onRetry(machine);
                  setPopoverOpen(false);
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <RefreshCwIcon aria-hidden className="size-3" />
                <span>{machine.enabled ? gt`Retry` : gt`Enable`}</span>
              </button>
            ) : null}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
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

  const aggregate = buildMachineActivityAggregate({
    environments,
    threads: props.threads,
    primaryEnvironmentId: props.primaryEnvironmentId,
    machineByEnvironmentId: props.machineByEnvironmentId,
  });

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
        className="flex h-6 w-full cursor-pointer items-center gap-1 rounded px-1 text-2xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {collapsed ? (
          <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
        ) : (
          <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
        )}
        <span className="font-medium text-sidebar-foreground/85">{gt`Machines`}</span>
        <span className="opacity-70">
          · {aggregate.onlineCount}/{aggregate.enabledCount} {gt`online`}
        </span>
        <span className="flex-1" />
        <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
          {aggregate.totalRunning > 0 ? (
            <span className="text-info">
              {aggregate.totalRunning} {gt`running`}
            </span>
          ) : null}
          {aggregate.totalOffline > 0 ? (
            <span className="text-destructive">
              {aggregate.totalOffline} {gt`offline`}
            </span>
          ) : aggregate.totalReconnecting > 0 ? (
            <span className="text-warning">
              {aggregate.totalReconnecting} {gt`reconnecting`}
            </span>
          ) : null}
        </span>
      </button>

      {!collapsed ? (
        <div className="mt-0.5 flex max-h-42 flex-col gap-0.5 overflow-y-auto">
          {aggregate.machines.map((machine) => (
            <MachineRow
              key={machine.environmentId}
              machine={machine}
              isSelected={soloSelectedId === machine.environmentId}
              onSelect={handleSelectMachine}
              onRetry={handleRetryMachine}
              onSelectThread={props.onSelectThread}
            />
          ))}
        </div>
      ) : null}

      {soloSelectedMachine !== null ? (
        <div
          data-testid="sidebar-machine-filter-bar"
          className="mt-1 flex items-center justify-between gap-1 rounded bg-sidebar-row-hover px-1.5 py-0.5 text-2xs"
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
