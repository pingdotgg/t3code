import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type CSSProperties, type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      // Electron's fallback edit menu would offer a document-wide Select All here.
      onContextMenu={(event) => event.preventDefault()}
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        ...props.style,
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("pointer-events-none relative mx-0.5 -mb-px", props.visible ? "h-6" : "h-0")}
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

export function SidebarSectionHeader(props: {
  marker:
    | "pinned-header"
    | "pinned-divider"
    | "working-header"
    | "snoozed-header"
    | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf =
    props.marker === "pinned-header"
      ? "pinned"
      : props.marker === "pinned-divider"
        ? "threads"
        : props.marker === "working-header"
          ? "working"
          : props.marker === "snoozed-header"
            ? "snoozed"
            : "settled";
  // The pinned panels sit where the drag boundaries do, and each boundary cancels the list's gap.
  const isBoundary = props.marker === "pinned-header" || props.marker === "pinned-divider";
  // The cap's glass reaches down over the first rows of an open section.
  const extendCap =
    props.toggle.expanded && props.count > 0 && !props.dragging
      ? shelf === "working"
        ? "-2.75rem"
        : "-1.5rem"
      : "0px";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("sidebar-section-cap mt-1.5 h-9", isBoundary && "-mb-px", props.className)}
      style={{ "--sidebar-section-cap-extend": extendCap } as CSSProperties}
    >
      {/* Drag collision finds the boundary between Pinned threads and Threads by this attribute. */}
      <div data-sidebar-drag-boundary={isBoundary ? "true" : undefined}>
        <CollapsibleSectionHeader
          data-sidebar-row={props.count > 0 ? `shelf:${shelf}` : undefined}
          onClick={props.count > 0 ? props.toggle.onToggle : undefined}
          expanded={props.count > 0 ? props.toggle.expanded : undefined}
          tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
          data-testid={props.count > 0 ? `sidebar-${shelf}-shelf-toggle` : undefined}
          accessory={<span className="font-normal tabular-nums">{props.count}</span>}
        >
          {props.label}
        </CollapsibleSectionHeader>
      </div>
    </SortableSidebarMarker>
  );
}
