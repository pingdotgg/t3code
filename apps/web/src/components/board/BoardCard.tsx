import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  BoardCard as BoardCardData,
  BoardColumn,
  BoardColumnId,
  BoardMoveId,
  EnvironmentId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, TimerIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";

import { issueTrackerPresentation } from "~/components/issue/issuePresentation";
import { resolveThreadStatusPill } from "~/components/Sidebar.logic";
import { prStatusIndicator, useLinkedThreadPullRequest } from "~/components/ThreadStatusIndicators";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { useNowSecond } from "~/hooks/useNowSecond";
import { ISSUES_PANEL_REF } from "~/rightPanelStore";
import { useOpenIssueLink } from "~/lib/openIssueLink";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";

export function BoardCard(props: {
  readonly card: BoardCardData;
  readonly columns: ReadonlyArray<BoardColumn>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
  readonly lifted?: boolean;
  readonly onMove: (columnId: BoardColumnId) => void;
  readonly onRemove: () => void;
  readonly onRetry: () => void;
  readonly onUndo: (moveId: BoardMoveId) => void;
}) {
  const gt = useGT();
  const openIssueLink = useOpenIssueLink(undefined, ISSUES_PANEL_REF);
  const { card } = props;
  const TrackerIcon = issueTrackerPresentation(card.tracker).Icon;
  const current = props.columns.find((column) => column.id === card.columnId);
  const pullRequestThread = props.threads.find(
    (thread) =>
      thread.linkedPullRequest != null ||
      thread.branchPullRequest != null ||
      thread.pullRequests.length > 0,
  );
  return (
    <article
      className={cn(
        "grid gap-2 rounded-md border bg-card px-2.5 pt-2 pb-2 hover:border-foreground/20",
        props.lifted && "shadow-lg ring-1 ring-ring",
      )}
    >
      <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <TrackerIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="font-mono">{card.displayKey}</span>
        <span className="ms-auto">
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={!props.canOperate}
                  aria-label={gt`Actions for ${{ key: card.displayKey }}`}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuGroup>
                <MenuGroupLabel>
                  <T context="menu heading, moves a board card to another column">Move to</T>
                </MenuGroupLabel>
                {props.columns
                  .filter((column) => column.id !== card.columnId)
                  .map((column) => (
                    <MenuItem key={column.id} onClick={() => props.onMove(column.id)}>
                      {column.name}
                    </MenuItem>
                  ))}
              </MenuGroup>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={props.onRemove}>
                <Trash2Icon />
                <T>Remove from board</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </span>
      </div>
      <a
        href={card.url}
        target="_blank"
        rel="noreferrer"
        draggable={false}
        onClick={(event) => openIssueLink(event, card.url, props.environmentId)}
        className="line-clamp-2 font-medium text-sm leading-snug hover:underline"
      >
        {card.title}
      </a>
      {card.pendingMove !== null &&
      current !== undefined &&
      (current.instruction !== null || current.trackerState !== null) ? (
        <PendingMoveNotice
          environmentId={props.environmentId}
          effectsAt={card.pendingMove.effectsAt}
          disabled={!props.canOperate}
          onUndo={() => props.onUndo(card.pendingMove!.moveId)}
        />
      ) : null}
      {card.lastError !== null ? (
        <div className="flex items-center gap-1.5 rounded-sm bg-warning-surface px-2 py-1.5 text-warning-foreground text-xs">
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{card.lastError}</span>
          <Button
            size="xs"
            variant="warning-outline"
            disabled={!props.canOperate}
            onClick={props.onRetry}
          >
            <T context="verb, reruns a failed board stage">Retry</T>
          </Button>
        </div>
      ) : null}
      {props.threads.length > 0 ? (
        <div className="-mx-1 grid gap-px">
          {props.threads.map((thread) => (
            <BoardCardSession
              key={thread.id}
              thread={thread}
              stage={
                props.columns.find(
                  (column) =>
                    column.id ===
                    card.sessions.find((session) => session.threadId === thread.id)?.columnId,
                )?.name ?? thread.title
              }
            />
          ))}
        </div>
      ) : null}
      {pullRequestThread !== undefined ? <BoardCardPullRequest thread={pullRequestThread} /> : null}
    </article>
  );
}

function PendingMoveNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly effectsAt: string;
  readonly disabled: boolean;
  readonly onUndo: () => void;
}) {
  const gt = useGT();
  const now = toServerClock(props.environmentId, useNowSecond());
  const seconds = Math.ceil((Date.parse(props.effectsAt) - now) / 1000);
  if (!(seconds > 0)) return null;
  return (
    <div className="flex items-center gap-1.5 rounded-sm bg-primary/10 px-2 py-1 text-xs">
      <TimerIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{gt`Takes effect in ${{ seconds }}s`}</span>
      <Button size="xs" variant="outline" disabled={props.disabled} onClick={props.onUndo}>
        <T context="verb, reverts a board card move">Undo</T>
      </Button>
    </div>
  );
}

function BoardCardSession(props: {
  readonly thread: EnvironmentThreadShell;
  readonly stage: string;
}) {
  const m = useMessages();
  const status = resolveThreadStatusPill({ thread: props.thread });
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(props.thread.environmentId, props.thread.id))}
      draggable={false}
      className="flex items-center gap-2 rounded-sm px-1 py-0.5 text-xs hover:bg-accent"
    >
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", status?.dotClass ?? "bg-muted-foreground")}
      />
      <span className="truncate font-medium">{props.stage}</span>
      {status ? <span className="shrink-0 text-muted-foreground">{m(status.label)}</span> : null}
      <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
        {formatRelativeTimeLabel(props.thread.updatedAt, undefined, m)}
      </span>
    </Link>
  );
}

function BoardCardPullRequest(props: { readonly thread: EnvironmentThreadShell }) {
  const m = useMessages();
  const { thread } = props;
  const linked = useLinkedThreadPullRequest(
    thread.environmentId,
    thread.linkedPullRequest,
    true,
    thread.pullRequests,
    thread.branchPullRequest,
    thread.projectId,
  );
  const status = prStatusIndicator(linked?.pr ?? null, linked?.sourceControlProvider, m);
  if (status === null) return null;
  return (
    <a
      href={status.url}
      target="_blank"
      rel="noreferrer"
      draggable={false}
      aria-label={status.tooltip}
      className={cn(
        "inline-flex h-5 w-fit items-center gap-1 rounded-full border px-2 text-xs",
        status.colorClass,
      )}
    >
      <status.Icon aria-hidden className="size-3" />
      {status.label}
    </a>
  );
}
