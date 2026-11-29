import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  runRoleRows,
  runSpendView,
  type RunRoleRow,
  type RunStatus,
} from "@t3tools/client-runtime/runs/presentation";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type {
  ContextMenuItem,
  ContextMenuSource,
  EnvironmentId,
  PluginRunRole,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { FlagIcon, RadioTowerIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import { readLocalApi } from "../../localApi";
import type { DropInitiativeRequest } from "../../pluginCards/live/DropInitiativeDialog";
import { useLiveInitiative } from "../../pluginCards/live/liveAtoms";
import { initiativeProgress } from "../../pluginCards/live/liveStateIndex";
import type { RunSidebarGroup } from "../../pluginCards/live/runsIndex";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { RunStatusIcon } from "../chat/runs/RunHeaderBar";
import {
  useRunActivityText,
  useRunBudgetText,
  useRunRoleLabel,
  useRunStatusLabel,
} from "../chat/runs/runCopy";
import { runBudget, type RunMenuAction } from "../chat/runs/runView.logic";
import { useRunActions } from "../chat/runs/useRunActions";
import { useRunStatus } from "../chat/runs/useRunStatus";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  readInitiativeDropAvailability,
  useInitiativeDropReasonText,
} from "./initiativeDropAvailability";
import { SortableSidebarMarker } from "./SidebarListMarkers";

/** @public */
export function runGroupRowId(groupKey: string): string {
  return `run:${groupKey}`;
}

/** @public */
export function runGroupSortableId(groupKey: string): string {
  return `sidebar-run:${groupKey}`;
}

function runRoleRowId(groupKey: string, role: PluginRunRole): string {
  return `run:${groupKey}:${role}`;
}

const DROP_INITIATIVE = "drop-initiative";

const MENU_GROUP_STARTS: ReadonlySet<RunMenuAction> = new Set(["close-pair", "take-over-driver"]);

const ROW_CLASS_NAME =
  "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const SELECTED_ROW_CLASS_NAME =
  "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70";

function statusToneClassName(status: RunStatus): string {
  if (status.stale) return "text-muted-foreground";
  switch (status.kind) {
    case "running":
      return "text-info-foreground";
    case "needs-you":
    case "rate-limited":
      return "text-warning-foreground";
    case "done":
      return "text-success-foreground";
    case "degraded":
      return "text-error-foreground";
    case "offline":
    case "reconnecting":
    case "closed":
    case "maintenance":
      return "text-muted-foreground";
  }
}

/**
 * A dispatch driver/supervisor pair: the Run row, then exactly one Driver and one Supervisor row,
 * each linking to that role's current session.
 */
export function SidebarRunGroup(props: {
  readonly group: RunSidebarGroup;
  readonly folded: boolean;
  readonly routeRole: PluginRunRole | null;
  readonly folderRow?: string | undefined;
  readonly onDropInitiative: (request: DropInitiativeRequest) => void;
}) {
  const { group, folded, routeRole, folderRow, onDropInitiative } = props;
  const { environmentId, run, live, slug, label } = group;
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebar();
  const status = useRunStatus({ environmentId, run, live });
  const actions = useRunActions({ environmentId, run, status });
  const environmentLabel = useEnvironment(environmentId)?.label ?? environmentId;
  const runStatusLabel = useRunStatusLabel(status, environmentLabel);
  const statusLabel = status.kind === "needs-you" ? gt("Needs you") : runStatusLabel;
  const dropReasonText = useInitiativeDropReasonText();
  const ago = formatRelativeTimeLabel(run.updatedAt, Date.parse(`${useNowMinute()}:00Z`));
  const initiative = useLiveInitiative(environmentId, slug);
  const wave = initiative === null ? null : initiativeProgress(initiative).wave;
  const budget = useRunBudgetText(runBudget(runSpendView(run))).text;
  const progressLine =
    wave === null || wave.total === 0
      ? budget
      : gt("Wave {current} of {total} · {budget}", {
          current: wave.current,
          total: wave.total,
          budget,
        });
  const [driverRow, supervisorRow] = runRoleRows(run, live);
  const rowId = runGroupRowId(group.key);
  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const position = { x: event.clientX, y: event.clientY };
    const source: ContextMenuSource = contextMenuSourceOf(event);
    // Read at open time so a menu never offers Drop from a snapshot older than the click.
    const drop = readInitiativeDropAvailability(environmentId);
    const items: ContextMenuItem[] = actions.entries.map((entry) => ({
      id: entry.id,
      label: entry.label,
      disabled: entry.disabled,
      separatorBefore: MENU_GROUP_STARTS.has(entry.id),
    }));
    if (drop.kind !== "hidden") {
      items.push({
        id: DROP_INITIATIVE,
        label: gt("Drop initiative…"),
        destructive: true,
        separatorBefore: true,
        ...(drop.kind === "disabled"
          ? { disabled: true, detail: dropReasonText(drop.reason, environmentLabel) }
          : {}),
      });
    }
    const { perform, entries } = actions;
    void (async () => {
      const clicked = await settlePromise(() => api.contextMenu.show(items, position, source));
      if (clicked._tag === "Failure" || clicked.value === null) return;
      if (clicked.value === DROP_INITIATIVE) {
        onDropInitiative({ environmentId, slug, title: label });
        return;
      }
      const entry = entries.find(({ id }) => id === clicked.value);
      if (entry !== undefined) perform(entry.id);
    })();
  };

  const runRowContent = (
    <div className="h-[4.875rem] px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)">
      <div className="flex h-5 min-w-0 items-center gap-1.5">
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-(--sidebar-icon-color)">
          <RadioTowerIcon aria-hidden className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-secondary-label">
          {ago === "" ? gt("Pair") : gt("Pair · {ago}", { ago })}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
            statusToneClassName(status),
          )}
        >
          <RunStatusIcon kind={status.kind} className="size-3.5" />
          {statusLabel}
        </span>
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-sm text-foreground/75 group-hover/sidebar-row:text-foreground">
          {label}
        </span>
        {status.flagCount > 0 ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 text-xs font-medium",
              status.stale ? "text-muted-foreground" : "text-warning-foreground",
            )}
          >
            <FlagIcon aria-hidden className="size-3" />
            {status.flagCount}
          </span>
        ) : null}
      </div>
      <div className="mt-0.5 min-w-0 truncate text-xs tabular-nums text-secondary-label">
        {progressLine}
      </div>
    </div>
  );
  // A running pair's status label already carries the flag count.
  const runRowLabel =
    status.flagCount > 0 && status.kind !== "running"
      ? gt("{title} pair, {status}, {count, plural, one {# flag} other {# flags}}", {
          title: label,
          status: statusLabel,
          count: status.flagCount,
        })
      : gt("{title} pair, {status}", { title: label, status: statusLabel });
  const runRowProps = {
    "data-sidebar-row": rowId,
    "data-sidebar-parent": folderRow,
    "data-testid": "sidebar-run-row",
    "aria-label": runRowLabel,
    onContextMenu: handleContextMenu,
    className: cn(ROW_CLASS_NAME, "block hover:bg-sidebar-row-hover"),
  };

  return (
    <SortableSidebarMarker
      sortableId={runGroupSortableId(group.key)}
      data-testid="sidebar-run-group"
      className={cn(
        folded ? "mx-0.5" : "py-0.5",
        folderRow === undefined && !folded && "mt-2 first:mt-0",
      )}
    >
      <ul className="flex flex-col gap-px rounded-(--control-radius) border border-sidebar-border bg-foreground/3 p-0.5">
        <li className="list-none">
          {group.driverThreadId === null ? (
            <div tabIndex={0} {...runRowProps}>
              {runRowContent}
            </div>
          ) : (
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(scopeThreadRef(environmentId, group.driverThreadId))}
              onClick={closeMobileSidebar}
              {...runRowProps}
            >
              {runRowContent}
            </Link>
          )}
        </li>
        <RunRoleRowItem
          groupKey={group.key}
          environmentId={environmentId}
          row={driverRow}
          checkedInAt={run.lastCheckIn?.at ?? null}
          selected={routeRole === "driver"}
          last={false}
          onNavigate={closeMobileSidebar}
          onOpenTerminal={() => actions.perform("open-driver-terminal")}
        />
        <RunRoleRowItem
          groupKey={group.key}
          environmentId={environmentId}
          row={supervisorRow}
          checkedInAt={run.lastCheckIn?.at ?? null}
          selected={routeRole === "supervisor"}
          last
          onNavigate={closeMobileSidebar}
          onOpenTerminal={() => actions.perform("open-supervisor-terminal")}
        />
      </ul>
      {actions.dialogs}
    </SortableSidebarMarker>
  );
}

function RunRoleRowItem(props: {
  readonly groupKey: string;
  readonly environmentId: EnvironmentId;
  readonly row: RunRoleRow;
  readonly checkedInAt: string | null;
  readonly selected: boolean;
  readonly last: boolean;
  readonly onNavigate: () => void;
  readonly onOpenTerminal: () => void;
}) {
  const { row, selected } = props;
  const gt = useGT();
  const roleLabel = useRunRoleLabel(row.role);
  const openTerminalLabel =
    row.role === "driver" ? gt("Open driver in terminal") : gt("Open supervisor in terminal");
  const activity = useRunActivityText(row.activity, props.checkedInAt);
  const text: ReactNode = (
    <span className="min-w-0 flex-1 truncate text-sm">
      <span className={cn("font-medium", selected ? "text-foreground" : "text-foreground/90")}>
        {roleLabel}
      </span>
      {activity === null ? null : (
        <span className="text-xs text-secondary-label">{` · ${activity}`}</span>
      )}
    </span>
  );
  const shared = {
    "data-sidebar-row": runRoleRowId(props.groupKey, row.role),
    "data-sidebar-parent": runGroupRowId(props.groupKey),
    "data-testid": `sidebar-run-${row.role}-row`,
    className: cn(
      ROW_CLASS_NAME,
      "flex h-9 items-center gap-2 ps-8 pe-2.5",
      selected ? SELECTED_ROW_CLASS_NAME : "text-sidebar-foreground",
      row.threadId === null && row.attachCommand === null
        ? "cursor-default"
        : !selected && "hover:bg-sidebar-row-hover",
    ),
  };
  return (
    <li
      className={cn(
        "relative list-none",
        "before:absolute before:top-0 before:left-4.5 before:w-px before:bg-sidebar-border",
        props.last ? "before:bottom-1/2" : "before:bottom-0",
        "after:absolute after:top-1/2 after:left-4.5 after:h-px after:w-2 after:bg-sidebar-border",
      )}
    >
      {row.threadId === null && row.attachCommand !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                {...shared}
                type="button"
                aria-label={
                  activity === null
                    ? openTerminalLabel
                    : gt("{role}, {activity}", { role: openTerminalLabel, activity })
                }
                onClick={props.onOpenTerminal}
              />
            }
          >
            {text}
          </TooltipTrigger>
          <TooltipPopup>{openTerminalLabel}</TooltipPopup>
        </Tooltip>
      ) : row.threadId === null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                {...shared}
                tabIndex={0}
                aria-disabled
                aria-label={
                  activity === null
                    ? gt("{role}, no session yet", { role: roleLabel })
                    : gt("{role}, {activity}, no session yet", { role: roleLabel, activity })
                }
              />
            }
          >
            {text}
          </TooltipTrigger>
          <TooltipPopup>{gt("No session yet")}</TooltipPopup>
        </Tooltip>
      ) : (
        <Link
          {...shared}
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(props.environmentId, row.threadId))}
          aria-current={selected ? "page" : undefined}
          aria-label={
            activity === null ? roleLabel : gt("{role}, {activity}", { role: roleLabel, activity })
          }
          onClick={props.onNavigate}
        >
          {text}
        </Link>
      )}
    </li>
  );
}
