import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextMenuSource, SidebarProjectSection } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
} from "lucide-react";
import { memo, useState } from "react";

import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "~/projectIconColors";
import {
  mergeSidebarSectionStatusDot,
  type SidebarSectionAggregateStatus,
} from "~/sidebarProjectSections";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useUiStateStore } from "../../uiStateStore";
import { resolveCoordinatorThreadsStatusDot } from "../coordinator/coordinatorHub.logic";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { PROJECT_DRAG_TYPE } from "./SidebarProjectFolderHeader";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SECTION_DRAG_TYPE = "application/x-t3-project-section";

const SECTION_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const SECTION_DOT_LABEL = {
  attention: msg({ context: "project section status, read after its name" })`, needs you`,
  failed: msg({ context: "project section status, read after its name" })`, failed`,
  unread: msg({ context: "project section status, read after its name" })`, done`,
  working: msg({ context: "project section status, read after its name" })`, working`,
} as const;

/** The section's sidebar tree row; nested sections and folders name it as their parent. */
export function sidebarSectionRowId(sectionId: string) {
  return `section:${sectionId}`;
}

export function sidebarSectionIndentPx(depth: number): number {
  return Math.min(depth, 6) * 12;
}

export const SidebarProjectSectionHeader = memo(function SidebarProjectSectionHeader(props: {
  section: SidebarProjectSection;
  depth: number;
  expanded: boolean;
  aggregate: SidebarSectionAggregateStatus;
  /** When collapsed, threads across descendant project folders used to derive live status dots. */
  subtreeThreads?: readonly EnvironmentThreadShell[];
  /** When collapsed, Coordinator root threads across descendant project folders. */
  subtreeCoordinatorThreads?: readonly EnvironmentThreadShell[];
  /** Scoped key of the Coordinator thread currently open in the active Coordinator Hub, if any. */
  activeCoordinatorThreadKey?: string | null;
  navigationParent?: string | undefined;
  draggedProjectKey: string | null;
  draggedSectionId: string | null;
  canAcceptSectionDrop: boolean;
  onToggle: (sectionId: string) => void;
  onCreateSubSection: (section: SidebarProjectSection) => void;
  onContextMenu: (
    section: SidebarProjectSection,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onDragSectionStart: (sectionId: string) => void;
  onDragSectionEnd: () => void;
  onDropProjectOnSection: (sectionId: string) => void;
  onDropSectionOnSection: (targetSectionId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { section, depth, expanded, aggregate } = props;
  const [dragOver, setDragOver] = useState(false);

  const canDropProject = props.draggedProjectKey !== null;
  const canDropSection = props.draggedSectionId !== null && props.canAcceptSectionDrop;
  const canDrop = canDropProject || canDropSection;
  if (dragOver && !canDrop) setDragOver(false);

  const rowId = sidebarSectionRowId(section.id);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const showCollapsedStatus = !expanded;
  const derivedThreadDot =
    showCollapsedStatus && props.subtreeThreads && props.subtreeThreads.length > 0
      ? resolveSidebarFolderDot(
          props.subtreeThreads.map((thread) => ({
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
  const derivedCoordinatorDot =
    showCollapsedStatus &&
    props.subtreeCoordinatorThreads &&
    props.subtreeCoordinatorThreads.length > 0
      ? resolveCoordinatorThreadsStatusDot(props.subtreeCoordinatorThreads, {
          localLastVisitedAtById,
          activeCoordinatorThreadKey: props.activeCoordinatorThreadKey ?? null,
        })
      : null;
  const dot = showCollapsedStatus
    ? mergeSidebarSectionStatusDot(
        mergeSidebarSectionStatusDot(aggregate.dot, derivedThreadDot),
        derivedCoordinatorDot,
      )
    : null;
  const hasCount = showCollapsedStatus && aggregate.projectCount > 0;
  const indentPx = sidebarSectionIndentPx(depth);
  const iconColorClass = section.color
    ? projectIconColorClassName(section.color)
    : "text-sidebar-muted-foreground";

  return (
    <li
      data-testid="sidebar-project-section"
      data-section-id={section.id}
      data-section-depth={depth}
      className={cn(
        "group/project-section relative list-none",
        depth === 0 ? "mt-1.5 first:mt-0" : "mt-0.5",
      )}
      style={indentPx > 0 ? { paddingInlineStart: `${indentPx}px` } : undefined}
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent={props.navigationParent}
        aria-expanded={expanded}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData(SECTION_DRAG_TYPE, section.id);
          event.dataTransfer.effectAllowed = "move";
          props.onDragSectionStart(section.id);
        }}
        onDragEnd={() => props.onDragSectionEnd()}
        onDragOver={(event) => {
          const isProjectDrag =
            canDropProject && event.dataTransfer.types.includes(PROJECT_DRAG_TYPE);
          const isSectionDrag =
            canDropSection && event.dataTransfer.types.includes(SECTION_DRAG_TYPE);
          if (!isProjectDrag && !isSectionDrag) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          ) {
            return;
          }
          setDragOver(false);
        }}
        onDrop={(event) => {
          const isProjectDrag =
            canDropProject && event.dataTransfer.types.includes(PROJECT_DRAG_TYPE);
          const isSectionDrag =
            canDropSection && event.dataTransfer.types.includes(SECTION_DRAG_TYPE);
          if (!isProjectDrag && !isSectionDrag) return;
          event.preventDefault();
          setDragOver(false);
          if (isProjectDrag) {
            props.onDropProjectOnSection(section.id);
          } else if (isSectionDrag) {
            props.onDropSectionOnSection(section.id);
          }
        }}
        data-section-drop-over={dragOver ? "" : undefined}
        onClick={() => props.onToggle(section.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            section,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) pr-13 text-left text-xs font-medium text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-section-drop-over:bg-primary/10 data-section-drop-over:text-sidebar-foreground data-section-drop-over:ring-1 data-section-drop-over:ring-inset data-section-drop-over:ring-primary/70",
        )}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            !expanded && "-rotate-90",
          )}
        />
        {expanded ? (
          <FolderOpenIcon aria-hidden className={cn("size-3.5 shrink-0", iconColorClass)} />
        ) : (
          <FolderIcon aria-hidden className={cn("size-3.5 shrink-0", iconColorClass)} />
        )}
        <span className="min-w-0 flex-1 truncate" dir={textDirection(section.name)}>
          {section.name}
        </span>
        {dot ? (
          <span
            data-testid="sidebar-section-status-dot"
            data-status-dot={dot}
            className={cn("size-1.5 shrink-0 rounded-full", SECTION_DOT_CLASS_NAME[dot])}
          >
            <span className="sr-only">{m(SECTION_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {hasCount ? (
          <span
            data-testid="sidebar-section-count"
            className="shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground group-hover/project-section:invisible group-has-[[data-sidebar-action-for]:focus]/project-section:invisible pointer-coarse:invisible"
          >
            {aggregate.projectCount}
          </span>
        ) : null}
      </button>
      <span className="absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/project-section:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`New sub-section in ${{ section: section.name }}`}
              onClick={(event) => {
                event.stopPropagation();
                props.onCreateSubSection(section);
              }}
            />
          }
          label={gt`New sub-section`}
        >
          <FolderPlusIcon aria-hidden />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Section actions for ${{ section: section.name }}`}
              onClick={(event) => {
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                props.onContextMenu(
                  section,
                  { x: rect.left, y: rect.bottom + 4 },
                  contextMenuSourceOf(event),
                );
              }}
            />
          }
          label={gt`Section actions`}
        >
          <MoreHorizontalIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});

/**
 * Compact header above the project folders / sections list.
 * Offers the "New section" action and acts as a drop target to lift a nested
 * project or section back to the top level during drag-and-drop.
 */
export const SidebarProjectListHeader = memo(function SidebarProjectListHeader(props: {
  isDraggingNestedItem: boolean;
  draggedProjectKey: string | null;
  draggedSectionId: string | null;
  onCreateSection: () => void;
  onDropProjectToRoot: () => void;
  onDropSectionToRoot: () => void;
}) {
  const gt = useGT();
  const [dragOver, setDragOver] = useState(false);
  const canDrop = props.isDraggingNestedItem;
  if (dragOver && !canDrop) setDragOver(false);

  return (
    <li
      data-testid="sidebar-project-list-header"
      onDragOver={(event) => {
        if (!canDrop) return;
        const isProjectDrag =
          props.draggedProjectKey !== null && event.dataTransfer.types.includes(PROJECT_DRAG_TYPE);
        const isSectionDrag =
          props.draggedSectionId !== null && event.dataTransfer.types.includes(SECTION_DRAG_TYPE);
        if (!isProjectDrag && !isSectionDrag) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        setDragOver(false);
      }}
      onDrop={(event) => {
        if (!canDrop) return;
        const isProjectDrag =
          props.draggedProjectKey !== null && event.dataTransfer.types.includes(PROJECT_DRAG_TYPE);
        const isSectionDrag =
          props.draggedSectionId !== null && event.dataTransfer.types.includes(SECTION_DRAG_TYPE);
        if (!isProjectDrag && !isSectionDrag) return;
        event.preventDefault();
        setDragOver(false);
        if (isProjectDrag) {
          props.onDropProjectToRoot();
        } else if (isSectionDrag) {
          props.onDropSectionToRoot();
        }
      }}
      data-section-root-drop-over={dragOver ? "" : undefined}
      className={cn(
        "mb-1 flex h-6 list-none items-center justify-between gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-2xs font-medium tracking-wide text-sidebar-muted-foreground",
        canDrop &&
          "border border-dashed border-sidebar-border/80 bg-sidebar-row-hover/40 text-sidebar-foreground",
        dragOver && "border-primary bg-primary/10 text-primary",
      )}
    >
      <span className="min-w-0 truncate">
        {canDrop ? gt`Drop here for top level` : gt`Projects`}
      </span>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`New section`}
            onClick={props.onCreateSection}
          />
        }
        label={gt`New section`}
      >
        <FolderPlusIcon aria-hidden />
      </SharedTooltipTrigger>
    </li>
  );
});
