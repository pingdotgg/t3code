import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarGroupHeaderMarker,
  sidebarMarkerId,
  type SidebarGroupId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  "data-testid"?: string;
}) {
  const { setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarDragBoundary(props: {
  label: string;
  visible: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker="pinned-header"
      data-testid="sidebar-pinned-header"
      className="pointer-events-none relative mx-0.5 -mb-px h-0"
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

/** The tree row id of a group header; its thread rows name it as their parent. */
export function sidebarGroupRowId(group: SidebarGroupId) {
  return `section:${group}`;
}

/** The heading over ordinary threads, with a count and collapse. */
export function SidebarGroupHeader(props: {
  group: SidebarGroupId;
  label: string;
  count: number;
  expanded: boolean;
  dragging: boolean;
  isDropTarget: boolean;
  onToggle: (group: SidebarGroupId) => void;
}) {
  const rowId = sidebarGroupRowId(props.group);
  return (
    <SortableSidebarMarker
      marker={sidebarGroupHeaderMarker(props.group)}
      data-testid="sidebar-group-header"
      className="relative mx-0.5 h-8"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        aria-expanded={props.expanded}
        onClick={() => props.onToggle(props.group)}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          props.isDropTarget
            ? "text-primary"
            : props.dragging
              ? "text-sidebar-foreground/80"
              : "text-sidebar-muted-foreground",
        )}
      >
        <span className="min-w-0 flex-1 truncate font-medium">{props.label}</span>
        <span className="shrink-0 font-normal tabular-nums">{props.count}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !props.expanded && "-rotate-90")}
        />
      </button>
    </SortableSidebarMarker>
  );
}
