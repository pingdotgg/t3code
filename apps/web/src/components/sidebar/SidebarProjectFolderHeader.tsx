import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts";
import { ChevronDownIcon, PinIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import {
  canDropProjectOnProjectFolder,
  mergeSidebarSectionStatusDot,
} from "../../sidebarProjectSections";
import { resolveCoordinatorThreadsStatusDot } from "../coordinator/coordinatorHub.logic";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const PROJECT_DRAG_TYPE = "application/x-t3-project-folder";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

function folderSection(group: SidebarProjectSnapshot) {
  return group.archived ? "archived" : group.pinned ? "pinned" : "open";
}

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count only while closed and a status dot whenever hidden
 * threads need you.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  depth?: number;
  navigationParent?: string | undefined;
  hasSections?: boolean;
  manualProjectOrder?: boolean;
  draggedProjectSectionId?: string | null;
  sectionId?: string | null;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  isCoordinatorHubActive?: boolean;
  isSelected?: boolean;
  coordinatorThreads?: readonly EnvironmentThreadShell[];
  activeCoordinatorThreadKey?: string | null;
  onDragProject: ((key: string | null) => void) | undefined;
  draggedProject: SidebarProjectSnapshot | undefined;
  onDropProject: (group: SidebarProjectSnapshot) => void;
  onToggle?: (group: SidebarProjectSnapshot) => void;
  onSelect?: (group: SidebarProjectSnapshot) => void;
  onOpenCoordinatorHub?: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    group,
    depth = 0,
    navigationParent,
    hasSections = false,
    manualProjectOrder = false,
    draggedProjectSectionId = null,
    sectionId = null,
    collapsed,
    hiddenThreads,
    isCoordinatorHubActive = false,
    isSelected = false,
    onOpenCoordinatorHub,
  } = props;
  const [dragOver, setDragOver] = useState(false);
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const canDrop =
    Boolean(props.onDragProject && props.draggedProject) &&
    canDropProjectOnProjectFolder({
      hasSections,
      manualProjectOrder,
      draggedProjectKey: props.draggedProject?.projectKey ?? null,
      targetProjectKey: group.projectKey,
      draggedSectionId: draggedProjectSectionId,
      targetSectionId: sectionId,
      draggedBucket: props.draggedProject ? folderSection(props.draggedProject) : "open",
      targetBucket: folderSection(group),
    });
  if (dragOver && !canDrop) setDragOver(false);
  const indentPx = Math.min(depth, 6) * 12;
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const folderDot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const coordinatorDot =
    props.coordinatorThreads && props.coordinatorThreads.length > 0
      ? resolveCoordinatorThreadsStatusDot(props.coordinatorThreads, {
          localLastVisitedAtById,
          activeCoordinatorThreadKey: props.activeCoordinatorThreadKey ?? null,
        })
      : null;
  const dot = mergeSidebarSectionStatusDot(folderDot, coordinatorDot);
  const hasCount = collapsed && hiddenThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      data-project-depth={depth}
      className={cn(
        "group/project-folder relative list-none",
        depth > 0 ? "mt-0.5" : "mt-2 first:mt-0",
      )}
      style={indentPx > 0 ? { paddingInlineStart: `${indentPx}px` } : undefined}
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent={navigationParent}
        data-project-folder={group.projectKey}
        aria-expanded={onOpenCoordinatorHub || !props.onToggle ? undefined : !collapsed}
        aria-current={isCoordinatorHubActive ? "page" : undefined}
        aria-pressed={
          !onOpenCoordinatorHub && !props.onToggle && props.onSelect ? isSelected : undefined
        }
        draggable={!!props.onDragProject}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_DRAG_TYPE, "");
          event.dataTransfer.effectAllowed = "move";
          props.onDragProject?.(group.projectKey);
        }}
        onDragEnd={() => props.onDragProject?.(null)}
        onDragOver={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
          setDragOver(false);
        }}
        onDrop={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          setDragOver(false);
          props.onDropProject(group);
        }}
        data-thread-move-over={dragOver ? "" : undefined}
        onClick={() => {
          if (onOpenCoordinatorHub) onOpenCoordinatorHub(group);
          else if (props.onToggle) props.onToggle(group);
          else props.onSelect?.(group);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "flex h-8 w-full cursor-pointer [&[draggable=true]]:cursor-grab items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70",
          onOpenCoordinatorHub && props.onToggle && "pr-8",
          !props.onToggle && "pr-8",
          (isCoordinatorHubActive || isSelected) &&
            "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
        )}
      >
        <ProjectFavicon
          project={group}
          fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
          className="pointer-events-none size-4 shrink-0"
        />
        <SharedTooltipTrigger
          render={
            <span
              ref={(name) => {
                if (name === null) return;
                return observeResize(name, () =>
                  setCutOffName(name.scrollWidth > name.clientWidth ? group.displayName : null),
                );
              }}
              className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90"
              dir={textDirection(group.displayName)}
            />
          }
          label={group.displayName}
          align="start"
          disabled={cutOffName !== group.displayName}
        >
          {group.displayName}
        </SharedTooltipTrigger>
        {group.pinned ? (
          <PinIcon
            aria-label={gt`Pinned`}
            role="img"
            className="size-3 shrink-0 text-sidebar-muted-foreground"
          />
        ) : null}
        {dot ? (
          <span
            data-testid="sidebar-project-folder-status-dot"
            data-status-dot={dot}
            className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}
          >
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {/* Widens to the new-thread button while it shows; empty, it also gives back its flex gap. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-6 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-6 pointer-coarse:min-w-6",
            !hasCount &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
              {hiddenThreads.length}
            </span>
          ) : null}
        </span>
        {onOpenCoordinatorHub || !props.onToggle ? null : (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        )}
      </button>
      {onOpenCoordinatorHub && props.onToggle ? (
        <span className="absolute inset-y-0 right-1 flex items-center">
          <Button
            data-sidebar-action-for={rowId}
            size="icon-micro"
            variant="ghost-muted"
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? gt`Expand ${{ project: group.displayName }}`
                : gt`Collapse ${{ project: group.displayName }}`
            }
            onClick={() => props.onToggle?.(group)}
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 transition-transform", collapsed && "-rotate-90")}
            />
          </Button>
        </span>
      ) : null}
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span
        className={cn(
          "absolute inset-y-0 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100",
          props.onToggle ? "right-6" : "right-1",
        )}
      >
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`New thread in ${{ project: group.displayName }}`}
              onClick={() => props.onNewThread(group)}
            />
          }
          label={
            <>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </>
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});
