import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";

import { animateSidebarLayoutChanges } from "../Sidebar.logic";
import { SIDEBAR_GROUP_DRAG_OFFSET, SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";
import { cn } from "~/lib/utils";

/**
 * A heading inside a thread group for members that are busy but need nothing. It keeps the
 * group's rail going and folds its rows away until asked, so what matters stays on top.
 */
export function SidebarThreadSubgroupHeading(props: {
  readonly id: string;
  /** The enclosing group's heading row, which Left returns focus to. */
  readonly parentId: string;
  readonly count: number;
  readonly collapsed: boolean;
  /** Rows list after this heading, so its rail bridges to them even while folded. */
  readonly rowsFollow: boolean;
  readonly activeGroup: boolean;
  /** Its parent group is being dragged, so it rides the group's offset like the member rows. */
  readonly followsGroupDrag: boolean;
  /** The last row its group draws, so the rail turns into the heading and ends there. */
  readonly lastInGroup: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  // The list's sorting strategy projects every sortable slot, so the heading takes its own
  // rect and transform like a row, even though it is never dragged itself.
  const { setNodeRef, transform, transition } = useSortable({
    id: props.id,
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      data-sidebar-subgroup={props.id}
      className="relative list-none"
      style={
        props.followsGroupDrag
          ? {
              transform: `translate3d(0, var(${SIDEBAR_GROUP_DRAG_OFFSET}, 0px), 0)`,
              transition: "none",
            }
          : { transform: CSS.Translate.toString(transform), transition }
      }
    >
      {/* It bridges the group's trunk to the rows below it, or ends it when nothing follows. */}
      {!props.rowsFollow && !props.lastInGroup ? null : (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute start-3 -top-px bottom-0 w-2 text-sidebar-foreground",
            props.activeGroup ? "opacity-40" : "opacity-20",
          )}
        >
          {props.rowsFollow ? (
            <span className="absolute inset-y-0 start-0 w-px bg-current" />
          ) : (
            // The branch a row draws, so the rail turns into the heading and stops there.
            <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current" />
          )}
        </span>
      )}
      <button
        type="button"
        data-sidebar-row={props.id}
        data-sidebar-parent={props.parentId}
        aria-expanded={!props.collapsed}
        onClick={props.onToggle}
        className="flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md ps-5 pe-2.5 text-left text-xs font-medium text-sidebar-foreground/60 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 text-icon-muted", props.collapsed && "-rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate">{gt`Working`}</span>
        <span className="tabular-nums">{props.count}</span>
      </button>
    </li>
  );
}
