import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadActivity } from "@t3tools/client-runtime/state/thread-inbox";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { type MouseEvent, useState } from "react";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useResizeDrag } from "../../hooks/useResizeDrag";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { resolveSidebarRowAccessibility, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { RelativeTimeLabel, resolveSidebarThreadStatus, TopStatusIcon } from "./SidebarThreadRow";

const DEFAULT_HEIGHT = 40;
const PAGE_SIZE = 60;
const MIN_ACTIVITY_HEIGHT = 48;
const MIN_FOLDER_HEIGHT = 24;

// Folding leaves the header visible. Dragging to an edge hides an entire pane.
const CollapsedPane = Schema.Literals([false, true, "activity", "folders"]);

interface ActivityProps {
  pinned: readonly EnvironmentThreadShell[];
  active: readonly EnvironmentThreadShell[];
  observation: Parameters<typeof threadActivity<EnvironmentThreadShell>>[1];
  currentKey: string | null;
  snoozeNow: string;
  projectNames: ReadonlyMap<string, string>;
  projects: ReadonlyMap<string, ProjectFaviconProject>;
  iconFallbacks: ReadonlyMap<string, readonly ProjectFaviconProject[]>;
  onContextMenu: (
    ref: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onOpen: (event: MouseEvent, ref: ScopedThreadRef) => void;
}

function ActivityRow(props: {
  thread: EnvironmentThreadShell;
  isActive: boolean;
  projectName: string | null;
  project: ProjectFaviconProject | undefined;
  iconFallbacks: readonly ProjectFaviconProject[] | undefined;
  onContextMenu: ActivityProps["onContextMenu"];
  returnedAt: number | undefined;
  wokeAt: string | null;
  onOpen: ActivityProps["onOpen"];
}) {
  const gt = useGT();
  const { thread, isActive, returnedAt } = props;
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const key = scopedThreadKey(ref);
  const visited = useUiStateStore((state) => state.threadLastVisitedAtById[key]);
  const { isUnread, topStatus } = resolveSidebarThreadStatus(
    thread,
    resolveThreadLastVisitedAt(thread.lastVisitedAt, visited),
    props.wokeAt,
    gt,
  );
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: topStatus?.label ?? null,
    projectDisplayName: props.projectName,
    isActive,
  });

  return (
    <SharedTooltipTrigger
      label={accessibility.label}
      side="right"
      render={
        <button
          type="button"
          data-testid={returnedAt === undefined ? "sidebar-working-row" : "sidebar-activity-row"}
          aria-label={accessibility.label}
          aria-current={accessibility.current}
          className={cn(
            "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            isActive && "bg-sidebar-row-active",
            isUnread && "font-medium",
          )}
          onClick={(event) => props.onOpen(event, ref)}
          onKeyDown={openContextMenuFromKeyboard}
          onContextMenu={(event) => {
            event.preventDefault();
            props.onContextMenu(
              ref,
              { x: event.clientX, y: event.clientY },
              contextMenuSourceOf(event),
            );
          }}
        />
      }
    >
      {props.project ? (
        <ProjectFavicon
          project={props.project}
          fallbackProjects={props.iconFallbacks ?? []}
          defer
          className="size-3.5 shrink-0 opacity-60"
        />
      ) : (
        <span aria-hidden className="size-3.5 shrink-0" />
      )}
      <span dir={textDirection(thread.title)} className="min-w-0 flex-1 truncate">
        {thread.title}
      </span>
      {topStatus && (
        <TopStatusIcon icon={topStatus.icon} className={cn("size-3.5", topStatus.className)} />
      )}
      <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
        <RelativeTimeLabel
          timestamp={
            returnedAt === undefined
              ? resolveThreadActivityTimestamp(thread)
              : new Date(returnedAt).toISOString()
          }
        />
      </span>
    </SharedTooltipTrigger>
  );
}

export function SidebarActivityPane(props: ActivityProps) {
  const gt = useGT();
  const [fold, setFold] = useLocalStorage(
    "t3code:sidebar:activity-collapsed",
    false,
    CollapsedPane,
  );
  const [savedHeight, setHeight] = useLocalStorage(
    "t3code:sidebar:activity-height",
    DEFAULT_HEIGHT,
    Schema.Finite,
  );
  const collapsed = fold === true;
  const split = savedHeight > 0 && savedHeight < 100 ? savedHeight : DEFAULT_HEIGHT;
  const height = fold === "activity" ? 0 : fold === "folders" ? 100 : split;
  const atEdge = height === 0 || height === 100;
  const commitHeight = (next: number) => {
    if (next <= 0 || next >= 100) {
      setFold(next <= 0 ? "activity" : "folders");
    } else {
      setHeight(next);
      if (atEdge) setFold(false);
    }
  };
  const restoreHeight = atEdge ? split : DEFAULT_HEIGHT;
  const [showWorking, setShowWorking] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const { ready, working, times } = threadActivity(
    [...props.active, ...props.pinned],
    props.observation,
  );
  const onOpen = useStableCallback(props.onOpen);
  const { ref: handleRef, ...resize } = useResizeDrag<HTMLDivElement>((event) => {
    const pane = event.currentTarget.parentElement;
    const available = pane?.parentElement?.clientHeight;
    if (!pane || !available) return null;
    const unit = available / 100;
    const preview = (percent: number) => {
      pane.style.height = `${percent}%`;
      pane.toggleAttribute("data-maximized", percent === 100);
      pane.toggleAttribute("data-minimized", percent === 0);
    };
    return {
      edge: "bottom",
      size: pane.getBoundingClientRect().height,
      bounds: { min: 0, max: available },
      cancelOnInterrupt: true,
      resize(size) {
        // Snap before the header or the last visible folder row would become a sliver.
        const snapped =
          size < MIN_ACTIVITY_HEIGHT ? 0 : available - size < MIN_FOLDER_HEIGHT ? available : size;
        preview(snapped === available ? 100 : snapped / unit);
        return snapped;
      },
      finish(size, moved) {
        if (moved) commitHeight(Math.round(size / unit));
      },
      cleanup() {
        preview(height);
      },
    };
  });
  if (showWorking && working.length === 0) setShowWorking(false);
  if (ready.length + working.length === 0) return null;

  const row = (thread: EnvironmentThreadShell) => {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const projectKey = `${thread.environmentId}:${thread.projectId}`;
    return (
      <ActivityRow
        key={key}
        thread={thread}
        isActive={props.currentKey === key}
        returnedAt={times.get(thread)}
        wokeAt={threadWokeAt(thread, { now: props.snoozeNow })}
        projectName={props.projectNames.get(projectKey) ?? null}
        project={props.projects.get(projectKey)}
        iconFallbacks={props.iconFallbacks.get(projectKey)}
        onContextMenu={props.onContextMenu}
        onOpen={onOpen}
      />
    );
  };
  const activity = gt`Activity`;
  const workingLabel = gt({ context: "sidebar section" })`Working`;
  const handleLabel = gt`Resize activity`;
  const workingExpanded = !collapsed && showWorking && working.length > 0;
  const control =
    "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return (
    <section
      aria-label={activity}
      className="group/pane peer/pane flex min-h-3 shrink-0 flex-col px-(--sidebar-content-inset)"
      data-maximized={height === 100 ? "" : undefined}
      data-minimized={height === 0 ? "" : undefined}
      style={{ height: collapsed ? undefined : `${height}%` }}
    >
      <div className="flex min-h-0 grow flex-col overflow-clip group-data-[minimized]/pane:hidden">
        <div className="flex shrink-0 items-center justify-between gap-1 pb-1">
          <button
            type="button"
            className={control}
            aria-expanded={!collapsed}
            onClick={() => setFold(!collapsed)}
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0", collapsed && "-rotate-90")}
            />
            <span className="truncate">{activity}</span>
            <span className="tabular-nums">{ready.length}</span>
          </button>
          {working.length > 0 && (
            <button
              type="button"
              className={cn(control, "bg-sidebar-row-hover")}
              aria-expanded={workingExpanded}
              onClick={() => {
                if (collapsed) setFold(false);
                setShowWorking(!workingExpanded);
              }}
            >
              <TopStatusIcon icon="working" className="size-3 text-info-foreground" />
              <span className="truncate">{workingLabel}</span>
              <span className="tabular-nums">{working.length}</span>
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3 shrink-0", !workingExpanded && "-rotate-90")}
              />
            </button>
          )}
        </div>
        {!collapsed && (
          <>
            {workingExpanded && (
              <div
                aria-label={workingLabel}
                role="group"
                className={cn(
                  "min-h-0 overflow-y-auto overscroll-contain border-b border-sidebar-border [overflow-anchor:none]",
                  ready.length > 0 && "max-h-[42%]",
                )}
              >
                {working.map(row)}
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]">
              {ready.length === 0 && !workingExpanded && (
                <p className="px-2 py-3 text-center text-xs text-sidebar-muted-foreground">
                  {gt`All threads are working`}
                </p>
              )}
              {ready.slice(0, limit).map(row)}
              {ready.length > limit && (
                <button
                  type="button"
                  className={control}
                  onClick={() => setLimit(limit + PAGE_SIZE)}
                >{gt`Show more`}</button>
              )}
            </div>
          </>
        )}
      </div>
      {!collapsed && (
        <div
          ref={handleRef}
          onPointerDown={resize.onPointerDown}
          onPointerMove={resize.onPointerMove}
          onPointerUp={resize.onPointerUp}
          onPointerCancel={resize.onPointerCancel}
          onLostPointerCapture={resize.onLostPointerCapture}
          role="separator"
          aria-label={handleLabel}
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={height}
          aria-keyshortcuts="Enter"
          tabIndex={0}
          className="group flex h-3 shrink-0 cursor-row-resize touch-none items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onDoubleClick={() => commitHeight(restoreHeight)}
          onKeyDown={(event) => {
            const available = event.currentTarget.parentElement?.parentElement?.clientHeight || 1;
            const first = Math.ceil((MIN_ACTIVITY_HEIGHT * 100) / available);
            const last = 100 - Math.ceil((MIN_FOLDER_HEIGHT * 100) / available);
            const down = Math.max(first, height + 5);
            const up = Math.min(last, height - 5);
            const next = {
              ArrowDown: down > last ? 100 : down,
              ArrowUp: up < first ? 0 : up,
              Home: 0,
              End: 100,
              Enter: restoreHeight,
            }[event.key];
            if (typeof next !== "number") return;
            event.preventDefault();
            event.stopPropagation();
            commitHeight(next);
          }}
        >
          <span className="h-px flex-1 bg-sidebar-border" />
          {atEdge ? (
            <SharedTooltipTrigger
              render={
                <span className="flex h-full w-8 items-center justify-center text-sidebar-muted-foreground group-hover:text-sidebar-foreground" />
              }
              label={gt`Restore panel size (${{ shortcut: "Enter" }})`}
              side="right"
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5", height === 100 && "rotate-180")}
              />
            </SharedTooltipTrigger>
          ) : (
            <span className="absolute h-1 w-8 rounded-full bg-sidebar-muted-foreground/40 group-hover:bg-sidebar-foreground/70" />
          )}
          <span className="h-px flex-1 bg-sidebar-border" />
        </div>
      )}
    </section>
  );
}
