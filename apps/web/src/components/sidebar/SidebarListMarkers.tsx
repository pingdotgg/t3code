import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import { SIDEBAR_MOTION } from "../Sidebar.fold";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
  "data-shelf-heading"?: string | undefined;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
    transition: SIDEBAR_MOTION,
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
      data-testid={props["data-testid"]}
      data-shelf-heading={props["data-shelf-heading"]}
      className={cn("list-none", props.className)}
      style={{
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
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/20 text-xs text-sidebar-muted-foreground",
            props.isDropTarget &&
              "border-sidebar-foreground/50 bg-sidebar-row-hover text-sidebar-foreground",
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
              props.isDropTarget ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-sidebar-foreground/60" : "bg-sidebar-foreground/15",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

/**
 * Most of the space goes above the title, so it reads as part of the threads under it. Padding, not
 * a margin: a drag sums row heights and ignores margins. Matches SIDEBAR_SECTION_HEADER_HEIGHT.
 */
const SECTION_HEADER_CLASS_NAME = "mx-0.5 h-10 pt-4";

function SectionCount(props: { count: number }) {
  return <span className="font-normal tabular-nums opacity-70">{props.count}</span>;
}

/** Heads the threads of a section above the ones rows can be dropped in. */
export function SidebarSectionLabel(props: { name: string; label: string; count: number }) {
  return (
    <li
      data-thread-selection-safe
      data-testid={`sidebar-${props.name}-label`}
      className={cn("list-none", SECTION_HEADER_CLASS_NAME)}
    >
      <CollapsibleSectionHeader variant="plain" accessory={<SectionCount count={props.count} />}>
        {props.label}
      </CollapsibleSectionHeader>
    </li>
  );
}

export function SidebarSectionHeader(props: {
  marker: "groups-header" | "idle-header" | "working-header" | "snoozed-header" | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  isDropTarget?: boolean;
  /** Left out for a section that always shows its threads. */
  toggle?: { expanded: boolean; onToggle: () => void };
}) {
  const shelf = props.marker.slice(0, -"-header".length);
  const toggle = props.count > 0 ? props.toggle : undefined;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      data-shelf-heading={props.toggle ? shelf : undefined}
      className={cn("relative", SECTION_HEADER_CLASS_NAME, props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={toggle ? `shelf:${shelf}` : undefined}
        onClick={toggle?.onToggle}
        expanded={toggle?.expanded}
        tone={props.isDropTarget ? "accent" : "muted"}
        data-testid={toggle ? `sidebar-${shelf}-shelf-toggle` : undefined}
        aria-label={toggle ? `${props.label} ${props.count}` : undefined}
        variant="plain"
        accessory={<SectionCount count={props.count} />}
      >
        {props.label}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}
