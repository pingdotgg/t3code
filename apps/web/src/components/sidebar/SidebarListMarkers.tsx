import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useGT } from "gt-react";
import { CircleDashedIcon, CircleDotDashedIcon } from "lucide-react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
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
  persistent: boolean;
  isDropTarget: boolean;
  toggle: {
    expanded: boolean;
    onToggle: () => void;
  };
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn(
        "relative mx-0.5 -mb-px",
        props.persistent
          ? "h-8"
          : props.visible
            ? "pointer-events-none h-6"
            : "pointer-events-none h-0",
      )}
    >
      {props.persistent ? (
        <CollapsibleSectionHeader
          expanded={props.toggle.expanded}
          onClick={props.toggle.onToggle}
          tone={props.isDropTarget ? "accent" : "emphasized"}
        >
          {props.label}
        </CollapsibleSectionHeader>
      ) : props.visible ? (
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
  marker: "working-header" | "watching-header" | "snoozed-header" | "settled-header";
  label: string;
  /** A muted trailing count, or the Working shelf's split by row status. */
  count: number | { readonly working: number; readonly waiting: number };
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: {
    expanded: boolean;
    onToggle: () => void;
  };
  onContextMenu?: (position: { x: number; y: number }) => void;
}) {
  const shelf =
    props.marker === "watching-header"
      ? "watching"
      : props.marker === "working-header"
        ? "working"
        : props.marker === "snoozed-header"
          ? "snoozed"
          : "settled";
  const empty =
    typeof props.count === "number"
      ? props.count === 0
      : props.count.working + props.count.waiting === 0;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={empty ? undefined : `shelf:${shelf}`}
        onClick={empty ? undefined : props.toggle.onToggle}
        onContextMenu={
          props.onContextMenu
            ? (event) => {
                event.preventDefault();
                props.onContextMenu?.({
                  x: event.clientX,
                  y: event.clientY,
                });
              }
            : undefined
        }
        onKeyDown={
          props.onContextMenu
            ? (event) => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  props.onContextMenu?.({
                    x: rect.left,
                    y: rect.bottom,
                  });
                }
              }
            : undefined
        }
        expanded={empty ? undefined : props.toggle.expanded}
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
        data-testid={empty ? undefined : `sidebar-${shelf}-shelf-toggle`}
        accessory={
          typeof props.count === "number" ? (
            <span className="font-normal tabular-nums">{props.count}</span>
          ) : (
            <WorkingShelfCounts {...props.count} />
          )
        }
      >
        {props.label}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}

function WorkingShelfCounts(props: { working: number; waiting: number }) {
  const gt = useGT();
  return (
    <span className="flex items-center gap-2 font-normal tabular-nums">
      <span className="sr-only">{gt`${{ working: props.working }} working, ${{ waiting: props.waiting }} waiting`}</span>
      <span aria-hidden className="flex items-center gap-0.5 text-info-foreground">
        <CircleDashedIcon className="size-3 shrink-0" />
        {props.working}
      </span>
      <span aria-hidden className="flex items-center gap-0.5">
        <CircleDotDashedIcon className="size-3 shrink-0" />
        {props.waiting}
      </span>
    </span>
  );
}
