import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ChevronDownIcon, PinIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useState, type MouseEvent } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarFolderWorkingBadge } from "./SidebarProjectWorking";

const PROJECT_DRAG_TYPE = "application/x-t3-project-folder";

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
 * threads need you. Closed, it also counts the threads it has in Working.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** The project's threads waiting in the Working shelf, outside the folder. */
  workingThreads: readonly EnvironmentThreadShell[];
  onRevealWorking: (group: SidebarProjectSnapshot, event: MouseEvent<HTMLElement>) => void;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
  onDragProject: ((key: string | null) => void) | undefined;
  draggedProject: SidebarProjectSnapshot | undefined;
  onDropProject: (group: SidebarProjectSnapshot) => void;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads, workingThreads } = props;
  const [dragOver, setDragOver] = useState(false);
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const canDrop =
    props.onDragProject &&
    props.draggedProject &&
    props.draggedProject !== group &&
    folderSection(props.draggedProject) === folderSection(group);
  if (dragOver && !canDrop) setDragOver(false);
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot =
    hiddenThreads.length > 0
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
  const hasCount = collapsed && hiddenThreads.length > 0;
  const hasWorkingCount = collapsed && workingThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 grid list-none grid-cols-[minmax(0,1fr)_auto_auto] items-center first:mt-0"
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
      onContextMenu={(event) => {
        // The badge's hover card is a portal, so its events bubble here too.
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        props.onContextMenu(
          group,
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        );
      }}
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        draggable={!!props.onDragProject}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_DRAG_TYPE, "");
          event.dataTransfer.effectAllowed = "move";
          props.onDragProject?.(group.projectKey);
        }}
        onDragEnd={() => props.onDragProject?.(null)}
        data-thread-move-over={dragOver ? "" : undefined}
        onClick={() => props.onToggle(group)}
        className="col-span-full row-start-1 grid h-8 cursor-pointer grid-cols-subgrid [&[draggable=true]]:cursor-grab items-center rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none group-hover/project-folder:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
      >
        <span className="flex min-w-0 items-center gap-2.5">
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
            <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
              <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
            </span>
          ) : null}
        </span>
        {/* The middle column is the Working count's, which is a button of its own. */}
        <span className="col-start-3 ml-2.5 flex items-center gap-2.5">
          {/* Widens to the new-thread button while it shows; empty, it also gives back its flex gap. */}
          <span
            className={cn(
              "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-4 group-has-[[data-folder-new-thread]:focus]/project-folder:min-w-4 pointer-coarse:min-w-4",
              // Kept free, or the button would push the Working count from under the pointer.
              hasWorkingCount && "min-w-4",
              !hasCount &&
                !hasWorkingCount &&
                "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-folder-new-thread]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
            )}
          >
            {hasCount ? (
              <span className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-folder-new-thread]:focus]/project-folder:invisible pointer-coarse:invisible">
                {hiddenThreads.length}
              </span>
            ) : null}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        </span>
      </button>
      {hasWorkingCount ? (
        <SidebarFolderWorkingBadge
          folderRow={rowId}
          group={group}
          threads={workingThreads}
          onReveal={props.onRevealWorking}
          onOpenThread={props.onOpenThread}
        />
      ) : null}
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              data-folder-new-thread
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
