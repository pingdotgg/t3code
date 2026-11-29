import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runSpendView, type RunStatus } from "@t3tools/client-runtime/runs/presentation";
import type {
  EnvironmentId,
  PluginLiveState,
  PluginRun,
  PluginRunRole,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleStopIcon,
  EllipsisIcon,
  HandIcon,
  HourglassIcon,
  LogOutIcon,
  MessagesSquareIcon,
  SquareTerminalIcon,
  TriangleAlertIcon,
  WifiOffIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";

import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { useRunBudgetText, useRunRoleLabel, useRunStatusLabel } from "./runCopy";
import { currentRoleThread, runBudget, type RunMenuAction } from "./runView.logic";
import type { useRunActions } from "./useRunActions";

export function RunStatusIcon({
  kind,
  className,
}: {
  readonly kind: RunStatus["kind"];
  readonly className?: string;
}) {
  switch (kind) {
    case "running":
    case "reconnecting":
      return <CircleDashedIcon aria-hidden className={className} />;
    case "needs-you":
      return <HandIcon aria-hidden className={className} />;
    case "rate-limited":
      return <HourglassIcon aria-hidden className={className} />;
    case "offline":
      return <WifiOffIcon aria-hidden className={className} />;
    case "done":
      return <CircleCheckIcon aria-hidden className={className} />;
    case "closed":
      return <CircleStopIcon aria-hidden className={className} />;
    case "degraded":
      return <TriangleAlertIcon aria-hidden className={className} />;
    case "maintenance":
      return <WrenchIcon aria-hidden className={className} />;
  }
}

const STATUS_BADGE_VARIANTS = {
  running: "info",
  "needs-you": "warning",
  "rate-limited": "warning",
  offline: "secondary",
  reconnecting: "secondary",
  done: "success",
  closed: "secondary",
  degraded: "error",
  maintenance: "secondary",
} as const satisfies Record<RunStatus["kind"], string>;

export function runStatusBadgeVariant(status: RunStatus) {
  return status.stale ? "secondary" : STATUS_BADGE_VARIANTS[status.kind];
}

const MENU_ICONS = {
  "open-driver-terminal": <SquareTerminalIcon aria-hidden />,
  "open-supervisor-terminal": <SquareTerminalIcon aria-hidden />,
  "close-pair": <XIcon aria-hidden />,
  "take-over-driver": <LogOutIcon aria-hidden />,
  "take-over-supervisor": <LogOutIcon aria-hidden />,
} satisfies Record<RunMenuAction, ReactNode>;

// Terminal access, then the pair, then detaching a role, as separate groups.
const MENU_GROUP_STARTS: ReadonlySet<RunMenuAction> = new Set(["close-pair", "take-over-driver"]);

/** @public */
export function RunHeaderBar(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly role: PluginRunRole;
  readonly threadId: ThreadId;
  readonly live: PluginLiveState;
  readonly status: RunStatus;
  readonly environmentLabel: string;
  readonly actions: ReturnType<typeof useRunActions>;
  readonly onMessageSupervisor: () => void;
  readonly onOpenStatus?: () => void;
}) {
  const {
    environmentId,
    run,
    role,
    threadId,
    status,
    environmentLabel,
    actions,
    onMessageSupervisor,
    onOpenStatus,
  } = props;
  const gt = useGT();
  const roleLabel = useRunRoleLabel(role);
  const statusLabel = useRunStatusLabel(status, environmentLabel);
  const budget = runBudget(runSpendView(run));
  const budgetText = useRunBudgetText(budget);
  const currentThread = currentRoleThread(run, role, threadId);
  const statusVariant = runStatusBadgeVariant(status);
  const nearCeiling = budget.kind === "spent" && budget.nearCeiling && !status.stale;
  const closed = run.state === "closed";

  const badgeContent = (
    <>
      <RunStatusIcon kind={status.kind} />
      <span className="truncate">{statusLabel}</span>
    </>
  );

  return (
    <div
      className="flex h-10 min-w-0 items-center gap-2 border-b border-border/65 px-3 sm:px-5"
      data-run-header-bar
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Badge variant="secondary" size="sm">
          {roleLabel}
        </Badge>
        {currentThread !== null ? (
          <>
            <Badge variant="outline" size="sm">
              {gt("Earlier session")}
            </Badge>
            <Button
              size="xs"
              variant="link"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(scopeThreadRef(environmentId, currentThread))}
                />
              }
            >
              {role === "driver"
                ? gt("Open the current driver")
                : gt("Open the current supervisor")}
            </Button>
          </>
        ) : null}
      </div>
      <span className="hidden min-w-0 lg:contents">
        <Badge variant={statusVariant}>{badgeContent}</Badge>
      </span>
      <span className="contents lg:hidden">
        <Badge
          variant={statusVariant}
          render={
            <button
              type="button"
              aria-label={gt("Show pair status: {status}", { status: statusLabel })}
              onClick={onOpenStatus}
            />
          }
        >
          {badgeContent}
        </Badge>
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className={cn(
                "shrink-0 cursor-default rounded-sm text-xs tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:hidden",
                nearCeiling ? "text-warning-foreground" : "text-muted-foreground",
              )}
            />
          }
        >
          {budgetText.text}
        </TooltipTrigger>
        <TooltipPopup side="bottom">{budgetText.tooltip}</TooltipPopup>
      </Tooltip>
      <Button size="sm" variant="ghost" disabled={closed} onClick={onMessageSupervisor}>
        <MessagesSquareIcon aria-hidden />
        <span className="max-sm:sr-only">{gt("Message supervisor")}</span>
      </Button>
      <Menu>
        <MenuTrigger
          render={<Button size="icon-sm" variant="ghost" aria-label={gt("More pair actions")} />}
        >
          <EllipsisIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          {actions.entries.map((entry) => (
            <Fragment key={entry.id}>
              {MENU_GROUP_STARTS.has(entry.id) ? <MenuSeparator /> : null}
              <MenuItem disabled={entry.disabled} onClick={() => actions.perform(entry.id)}>
                {MENU_ICONS[entry.id]}
                {entry.label}
              </MenuItem>
            </Fragment>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}
