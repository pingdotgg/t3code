/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import {
  KIND_LABEL,
  isFinished,
  itemKey,
  itemsUnder,
  notStarted,
  progressUnder,
  provedLines,
} from "../panel/workItem";
import type { WorkRowView } from "../products/model";
import { KIND_ICON, STATUS_LOOK, itemStatus } from "./look";

const shortAge = (hours: number) => (hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`);

function progressOf(row: WorkRowView) {
  if (row.kind === "feature") return progressUnder(itemsUnder(row));
  const { proved, of } = provedLines(row);
  return of === 0 || notStarted(row) ? null : `${proved} of ${of} proved`;
}

/** A status as a word on its colour. */
export function StatusBadge({ row }: { readonly row: WorkRowView }) {
  const status = itemStatus(row);
  return <Badge variant={STATUS_LOOK[status.key].badge}>{status.label}</Badge>;
}

/**
 * An item in any list: its kind in the colour of its status, number and title on one line, then the
 * status, kind, Project and progress. Less shows as the row gets narrower.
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
  const progress = progressOf(row);
  return (
    <button
      type="button"
      data-work-item={itemKey(row)}
      aria-current={selected ? "true" : undefined}
      onClick={() => onOpen(row)}
      className={cn(
        "@container/item-row flex w-full min-w-0 items-start gap-2.5 rounded-lg px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
        selected && "bg-accent text-accent-foreground hover:bg-accent",
      )}
    >
      <Icon
        aria-hidden
        className={cn("mt-0.5 size-4 shrink-0", STATUS_LOOK[itemStatus(row).key].text)}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span
            className={cn(
              "shrink-0 font-mono text-xs tabular-nums",
              selected ? "text-accent-foreground" : "text-muted-foreground",
            )}
          >
            {row.number}
          </span>
          <SharedTooltipTrigger
            render={<span className="min-w-0 flex-1 truncate text-sm" />}
            label={row.title}
          >
            {row.title}
          </SharedTooltipTrigger>
        </span>
        <span
          className={cn(
            "mt-1 flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-sm sm:text-xs",
            selected ? "text-accent-foreground" : "text-muted-foreground",
          )}
        >
          {/* On the selected row's colour a tint of its own would be too faint. */}
          <span className={cn("shrink-0 rounded-sm", selected && "bg-background")}>
            <StatusBadge row={row} />
          </span>
          <span className="shrink-0">{KIND_LABEL[row.kind]}</span>
          {row.priority === "p0" && !isFinished(row) ? (
            <span className="shrink-0 font-medium text-foreground @max-[18rem]/item-row:hidden">
              Urgent
            </span>
          ) : null}
          {showProject ? (
            <span className="min-w-0 truncate @max-[18rem]/item-row:hidden">
              {row.project.name}
            </span>
          ) : null}
          {/* Without room for all of it, it wraps out of sight instead of being cut. */}
          {progress ? (
            <span className="flex h-lh min-w-0 flex-1 flex-wrap overflow-hidden before:h-lh">
              <span>{progress}</span>
            </span>
          ) : null}
          <span
            className={cn(
              "ml-auto pl-1 tabular-nums @max-[15rem]/item-row:hidden",
              aside ? "min-w-0 truncate" : "shrink-0",
            )}
          >
            {aside ?? shortAge(row.hoursAgo)}
          </span>
        </span>
      </span>
    </button>
  );
}
