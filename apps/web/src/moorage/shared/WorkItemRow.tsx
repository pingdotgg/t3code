/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { itemKey, KIND_LABEL } from "../panel/workItem";
import type { WorkRowView } from "../products/model";
import { KIND_ICON, STATUS_LOOK, itemStatus } from "./look";
import { workSortDescending, type WorkSort, type WorkSortKey } from "./workSort";

const PRIORITY_LABEL = { p0: "Urgent", p1: "High", p2: "Medium", p3: "Low" } as const;

const shortAge = (hours: number) => (hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`);

/** A status as a word on its colour. */
export function StatusBadge({ row }: { readonly row: WorkRowView }) {
  const status = itemStatus(row);
  return <Badge variant={STATUS_LOOK[status.key].badge}>{status.label}</Badge>;
}

/** A column shows only once the titles keep enough room beside it. */
const COLUMN = {
  number: "w-12 shrink-0",
  state: "w-26 shrink-0",
  project: "hidden w-28 shrink-0 truncate @4xl/row:block",
  area: "hidden w-22 shrink-0 truncate @5xl/row:block",
  priority: "hidden w-16 shrink-0 @5xl/row:block",
  size: "hidden w-8 shrink-0 uppercase @5xl/row:block",
  updated: "hidden w-14 shrink-0 @2xl/row:block",
} as const;

const LINE = "flex w-full min-w-0 items-center gap-3 px-4 text-left";

/** A column's name; with `onSort`, a click sorts by it and the sorted one shows which way. */
function ColumnName({
  column,
  className,
  sort,
  onSort,
  children,
}: {
  readonly column: WorkSortKey;
  readonly className: string;
  readonly sort: WorkSort | undefined;
  readonly onSort: ((key: WorkSortKey) => void) | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  if (!onSort) return <span className={className}>{children}</span>;
  const sorted = sort?.key === column;
  const descending = sorted && workSortDescending(sort);
  const Arrow = descending ? ArrowDownIcon : ArrowUpIcon;
  return (
    <span className={className}>
      <button
        type="button"
        onClick={() => onSort(column)}
        className={cn(
          "relative rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          sorted && "text-foreground",
        )}
      >
        {children}
        {sorted ? (
          <>
            {/* Drawn in the gap beside the name: ID and Size have no width to spare. */}
            <Arrow aria-hidden className="absolute top-1/2 left-full size-3 -translate-y-1/2" />
            <span className="sr-only">
              {descending ? gt`sorted descending` : gt`sorted ascending`}
            </span>
          </>
        ) : null}
      </button>
    </span>
  );
}

/** The names of the columns, above a list of items. */
export function WorkItemHead({
  showProject = false,
  sort,
  onSort,
}: {
  readonly showProject?: boolean;
  /** The list's order, shown on its column. */
  readonly sort?: WorkSort;
  readonly onSort?: (key: WorkSortKey) => void;
}) {
  const name = { sort, onSort };
  return (
    <div className="@container/row sticky top-0 z-[1] bg-background">
      <div className={cn(LINE, "h-9 border-b text-xs text-muted-foreground @max-lg/row:hidden")}>
        <ColumnName column="number" className={COLUMN.number} {...name}>
          ID
        </ColumnName>
        <ColumnName column="title" className="min-w-0 flex-1" {...name}>
          Title
        </ColumnName>
        {showProject ? (
          <ColumnName column="project" className={COLUMN.project} {...name}>
            Project
          </ColumnName>
        ) : null}
        <ColumnName column="state" className={COLUMN.state} {...name}>
          State
        </ColumnName>
        <ColumnName column="area" className={COLUMN.area} {...name}>
          Area
        </ColumnName>
        <ColumnName column="priority" className={COLUMN.priority} {...name}>
          Priority
        </ColumnName>
        <ColumnName column="size" className={cn(COLUMN.size, "normal-case")} {...name}>
          Size
        </ColumnName>
        <ColumnName column="updated" className={COLUMN.updated} {...name}>
          Updated
        </ColumnName>
      </div>
    </div>
  );
}

/**
 * An item in any list, the same everywhere: one line with its columns. Where it is narrow, such as on
 * a phone, the number and state stand above the title.
 */
export function WorkItemRow({
  row,
  selected = false,
  showProject = false,
  aside,
  onOpen,
}: {
  readonly row: WorkRowView;
  readonly selected?: boolean;
  /** Where one list holds items of several Projects. */
  readonly showProject?: boolean;
  /** In place of the age, such as who is building it. */
  readonly aside?: ReactNode;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const Icon = KIND_ICON[row.kind];
  return (
    <div className="@container/row">
      <button
        type="button"
        data-work-item={itemKey(row)}
        aria-current={selected ? "true" : undefined}
        onClick={() => onOpen(row)}
        className={cn(
          LINE,
          "h-10 border-b text-sm text-muted-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @max-lg/row:h-auto @max-lg/row:flex-wrap @max-lg/row:gap-y-1 @max-lg/row:py-2.5",
          selected && "bg-accent text-accent-foreground hover:bg-accent",
        )}
      >
        <span className={cn(COLUMN.number, "tabular-nums @max-lg/row:w-auto @max-lg/row:text-xs")}>
          {row.number}
          <span className="@lg/row:hidden"> · {KIND_LABEL[row.kind]}</span>
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2 text-foreground @max-lg/row:order-last @max-lg/row:basis-full">
          <Icon
            aria-label={KIND_LABEL[row.kind]}
            className={cn("size-4 shrink-0", STATUS_LOOK[itemStatus(row).key].text)}
          />
          <SharedTooltipTrigger
            render={<span className="min-w-0 flex-1 truncate" />}
            label={row.title}
          >
            {row.title}
          </SharedTooltipTrigger>
        </span>
        {showProject ? <span className={COLUMN.project}>{row.project.name}</span> : null}
        <span className={cn(COLUMN.state, "@max-lg/row:ml-auto @max-lg/row:w-auto")}>
          {/* On the selected row's colour a tint of its own would be too faint. */}
          <span className={cn("inline-flex rounded-sm", selected && "bg-background")}>
            <StatusBadge row={row} />
          </span>
        </span>
        <span className={COLUMN.area}>{row.area}</span>
        <span className={COLUMN.priority}>{PRIORITY_LABEL[row.priority]}</span>
        <span className={COLUMN.size}>{row.size}</span>
        {aside ? (
          <span className="shrink-0 text-xs @max-lg/row:order-last @max-lg/row:basis-full">
            {aside}
          </span>
        ) : (
          <span className={cn(COLUMN.updated, "tabular-nums")}>{shortAge(row.hoursAgo)}</span>
        )}
      </button>
    </div>
  );
}
