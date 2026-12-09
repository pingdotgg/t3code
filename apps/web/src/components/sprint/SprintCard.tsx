import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { useGT } from "gt-react";
import { CircleDotIcon, type LucideIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { priorityEdgeClass, typeIconClass } from "../issue/issueBoardColors";
import { IdleBadge, TYPE_ICONS } from "../issue/IssuesBoard";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** About what two lines of a sidebar card hold; a longer title shows in full on hover. */
const CLAMPED_TITLE_LENGTH = 45;

/**
 * One sprint item as a card that opens it. "compact" fits the sidebar, two lines of title and
 * the rest on hover; "page" is the My sprint page's, at reading size with the whole title.
 */
export function SprintCard({
  entry,
  byState,
  idle,
  onOpen,
  size = "compact",
}: {
  entry: EnvironmentIssueEntry;
  byState: boolean;
  /** Days since an in-progress item last changed, when it has sat a while. */
  idle: number | null;
  onOpen: (entry: EnvironmentIssueEntry) => void;
  size?: "compact" | "page";
}) {
  const gt = useGT();
  const page = size === "page";
  const TypeIcon: LucideIcon =
    (entry.workItemType && TYPE_ICONS[entry.workItemType.toLowerCase()]) || CircleDotIcon;
  return (
    <button
      type="button"
      data-sprint-item=""
      onClick={() => onOpen(entry)}
      className={cn(
        "flex w-full min-w-0 flex-col rounded-md border border-border bg-background text-left hover:border-ring/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        page ? "gap-1.5 px-3 py-2.5" : "gap-0.5 px-2 py-1",
        priorityEdgeClass(entry.priority),
      )}
    >
      <span
        className={cn(
          "flex min-w-0 items-center gap-1 text-muted-foreground",
          page ? "text-xs" : "text-2xs",
        )}
      >
        <TypeIcon
          aria-hidden
          className={cn(
            "shrink-0",
            page ? "size-3.5" : "size-3",
            typeIconClass(entry.workItemType),
          )}
        />
        <span className="sr-only">{entry.workItemType ?? gt`Work item`}</span>
        <span className="font-mono tabular-nums">{entry.displayKey}</span>
        {byState ? <span className="truncate">· {entry.state.name}</span> : null}
        {idle === null ? null : <IdleBadge days={idle} />}
        <span
          className={cn(
            "shrink-0 rounded border border-border px-1 font-medium",
            page ? "text-2xs" : "text-3xs",
            idle === null && "ml-auto",
            entry.priority === undefined ? "border-dashed" : "text-foreground",
          )}
        >
          <span aria-hidden>{entry.priority === undefined ? "P–" : `P${entry.priority}`}</span>
          <span className="sr-only">
            {entry.priority === undefined
              ? gt`No priority`
              : gt`Priority ${{ priority: entry.priority }}`}
          </span>
        </span>
      </span>
      {page ? (
        <span className="text-sm leading-snug text-foreground">{entry.title}</span>
      ) : (
        <SharedTooltipTrigger
          label={entry.title}
          side="right"
          disabled={entry.title.length < CLAMPED_TITLE_LENGTH}
          render={<span className="line-clamp-2 text-xs leading-snug text-foreground" />}
        >
          {entry.title}
        </SharedTooltipTrigger>
      )}
    </button>
  );
}
