import { useGT } from "gt-react";
import { ChevronDownIcon, LayoutDashboardIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SortableSidebarMarker } from "./SidebarListMarkers";

/** @public */
export function foldedGroupRowId(groupKey: string): string {
  return `folded:${groupKey}`;
}

/** @public */
export function foldedGroupSortableId(groupKey: string): string {
  return `sidebar-folded:${groupKey}`;
}

/**
 * A group whose every thread is settled, folded into one row on the Settled shelf. It draws only
 * the row; the caller draws the group's members beneath it while it is expanded.
 */
export function SidebarFoldedGroupRow(props: {
  readonly groupKey: string;
  readonly label: string;
  readonly threadCount: number;
  readonly expanded: boolean;
  readonly onToggle: (groupKey: string) => void;
}) {
  const gt = useGT();
  return (
    <SortableSidebarMarker sortableId={foldedGroupSortableId(props.groupKey)} className="mx-0.5">
      <button
        type="button"
        data-sidebar-row={foldedGroupRowId(props.groupKey)}
        data-sidebar-parent="shelf:settled"
        data-testid="sidebar-folded-group"
        aria-expanded={props.expanded}
        onClick={() => props.onToggle(props.groupKey)}
        className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <LayoutDashboardIcon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        <span className="shrink-0 text-xs tabular-nums text-secondary-label">
          {gt("{count, plural, one {# thread} other {# threads}}", { count: props.threadCount })}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !props.expanded && "-rotate-90")}
        />
      </button>
    </SortableSidebarMarker>
  );
}
