import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { CheckIcon, CircleDashedIcon, ClockIcon, InboxIcon, PinIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
  type SidebarSection,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  /** Starts this section's rail; rows after it take its color until the next section. */
  section?: SidebarSection;
  className?: string;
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
      data-testid={props["data-testid"]}
      data-sidebar-section-start={props.section}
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
            "absolute start-1.5 end-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

const SECTION_ICONS = {
  pinned: PinIcon,
  active: InboxIcon,
  working: CircleDashedIcon,
  snoozed: ClockIcon,
  settled: CheckIcon,
} as const;

// Pinned and Settled keep the header's own tone, which drag emphasis changes.
const SECTION_TONES = {
  pinned: undefined,
  active: "text-success-foreground",
  working: "text-info-foreground",
  snoozed: "text-warning-foreground",
  settled: undefined,
} as const;

function SidebarSectionTitle(props: {
  section: SidebarSection;
  label: string;
  isDropTarget: boolean;
}) {
  const Icon = SECTION_ICONS[props.section];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5",
        props.isDropTarget ? "text-primary" : SECTION_TONES[props.section],
      )}
    >
      <Icon aria-hidden className="size-3 shrink-0" />
      {props.label}
    </span>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  /** Threads in the section this marker starts. */
  count: number;
  dragging: boolean;
  isDropTarget: boolean;
}) {
  const section = props.marker === "pinned-header" ? "pinned" : "active";
  const visible = props.dragging || props.count > 0;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      section={section}
      data-testid={`sidebar-${props.marker}`}
      // A label that only a drag reveals takes the drag label height the scroll compensation expects.
      className={cn(
        "pointer-events-none relative mx-0.5 -mb-px",
        !visible ? "h-0" : props.count > 0 ? "h-8" : "h-6",
      )}
    >
      {visible ? (
        <div
          // An empty section's label appears only while dragging, after rows open room for it.
          data-drag-reveal={props.count === 0 || undefined}
          className={cn(
            "sidebar-drag-boundary-label absolute start-3.5 end-2 flex h-4 items-center gap-2 text-xs font-medium text-sidebar-muted-foreground",
            props.count > 0 ? "top-2" : "top-1",
          )}
        >
          <SidebarSectionTitle
            section={section}
            label={props.label}
            isDropTarget={props.isDropTarget}
          />
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              !props.dragging
                ? "invisible"
                : props.isDropTarget
                  ? "bg-primary/50"
                  : "bg-sidebar-foreground/25",
            )}
          />
          {props.count > 0 ? (
            <>
              <span className="font-normal tabular-nums">{props.count}</span>
              <span aria-hidden className="size-3 shrink-0" />
            </>
          ) : null}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarSectionHeader(props: {
  marker: "working-header" | "snoozed-header" | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf =
    props.marker === "working-header"
      ? "working"
      : props.marker === "snoozed-header"
        ? "snoozed"
        : "settled";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      section={shelf}
      data-testid={`sidebar-${props.marker}`}
      className={cn("relative mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={`shelf:${shelf}`}
        onClick={props.toggle.onToggle}
        expanded={props.toggle.expanded}
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
        data-testid={`sidebar-${shelf}-shelf-toggle`}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        <SidebarSectionTitle
          section={shelf}
          label={props.label}
          isDropTarget={props.isDropTarget ?? false}
        />
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}
