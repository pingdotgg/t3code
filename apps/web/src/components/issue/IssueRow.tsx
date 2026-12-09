import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type { IssueChildren } from "@t3tools/contracts";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";

import {
  PULL_REQUEST_PAGE_ROW_CLASS,
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowAuthor,
  PullRequestRowLines,
} from "../pullRequest/PullRequestListRow";
import {
  PullRequestLabelChip,
  PullRequestActorAvatar,
} from "../pullRequest/pullRequestPresentation";
import { readablePerson } from "./issueBoard.logic";
import { doneCount } from "./IssueChildTasks";
import { IssueStateGlyph, issueTrackerPresentation } from "./issuePresentation";

export type IssueRowTarget = Pick<
  EnvironmentIssueEntry,
  "environmentId" | "projectId" | "tracker" | "host" | "scope" | "key" | "url"
>;

/** The page row in the pull-request list's shape: state glyph, then key and title over meta. */
function IssueRowImpl({
  entry,
  selected,
  showScope,
  showTracker,
  environmentLabel,
  childTasks,
  expanded,
  onToggleExpand,
  onOpenInPanel,
  onSelect,
  onIntent,
  onStartThread,
  startingThread = false,
}: {
  entry: EnvironmentIssueEntry;
  selected: boolean;
  /** Only when the list spans more than one scope, where the key alone is ambiguous. */
  showScope: boolean;
  /** Only when the list spans more than one tracker or host. */
  showTracker: boolean;
  /** Names the server this row was read from, where the list spans more than one. */
  environmentLabel?: string | undefined;
  /** The sub-tasks read for this row; absent or empty, the row has no chevron. */
  childTasks?: IssueChildren | undefined;
  expanded: boolean;
  onToggleExpand: (entry: EnvironmentIssueEntry) => void;
  onOpenInPanel: (entry: IssueRowTarget) => void;
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: (entry: IssueRowTarget | null) => void;
  /** Starts a thread from this item; absent where the tracker has no such recipe. */
  onStartThread?: ((entry: EnvironmentIssueEntry) => void) | undefined;
  startingThread?: boolean;
}) {
  const gt = useGT();
  const hasChildren =
    childTasks !== undefined && (childTasks.tasks.length > 0 || childTasks.hiddenCount > 0);
  const counts = childTasks === undefined ? null : doneCount(childTasks);
  const tracker = issueTrackerPresentation(entry.tracker);
  return (
    <div
      className={cn(
        "group/issue-row flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:56.5px]",
        // The browser anchors scrolling on the selected row; a write that moves it to the top
        // would drag the list there with it.
        selected ? "bg-accent [overflow-anchor:none]" : "hover:bg-accent/60",
      )}
    >
      {hasChildren ? (
        <button
          type="button"
          aria-label={expanded ? gt`Collapse tasks` : gt`Expand tasks`}
          aria-expanded={expanded}
          onClick={() => onToggleExpand(entry)}
          className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
          />
        </button>
      ) : null}
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(entry)}
        onPointerEnter={() => onIntent?.(entry)}
        onPointerLeave={(event) => {
          if (event.currentTarget !== document.activeElement) onIntent?.(null);
        }}
        onFocus={() => onIntent?.(entry)}
        onBlur={(event) => {
          if (!event.currentTarget.matches(":hover")) onIntent?.(null);
        }}
        className={cn(
          PULL_REQUEST_ROW_CLASS,
          PULL_REQUEST_PAGE_ROW_CLASS,
          "@container/issue-row-meta",
        )}
      >
        <IssueStateGlyph state={entry.state} />
        <PullRequestRowLines
          number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{entry.displayKey}</span>}
          title={entry.title}
          status={
            <>
              {counts !== null && counts.total > 0 ? (
                <span className="tabular-nums">
                  {counts.done}/{counts.total}
                </span>
              ) : null}
              {entry.assignees.length > 0 ? (
                <span className="flex items-center -space-x-1">
                  {entry.assignees.slice(0, 3).map((assignee) => (
                    <PullRequestActorAvatar
                      key={assignee.login}
                      actor={assignee}
                      initials={readablePerson(assignee)?.initials}
                      className="ring-1 ring-background"
                    />
                  ))}
                </span>
              ) : null}
              {entry.commentCount > 0 ? (
                <span className="inline-flex items-center gap-0.5 tabular-nums">
                  <MessageSquareIcon aria-hidden className="size-3" />
                  {entry.commentCount}
                </span>
              ) : null}
            </>
          }
          meta={
            <>
              <PullRequestRowAuthor actor={entry.author} />
              {showTracker ? (
                <span className="inline-flex shrink-0 items-center gap-1">
                  <tracker.Icon aria-hidden className="size-3" />
                  <span className="sr-only">{tracker.providerName}</span>
                </span>
              ) : null}
              {showScope ? <span className="truncate">{entry.scope}</span> : null}
              {environmentLabel ? <span className="truncate">{environmentLabel}</span> : null}
              {entry.labels.length > 0 ? (
                <span className="hidden min-w-0 items-center gap-1 @xl/issue-row-meta:flex">
                  {entry.labels.slice(0, 3).map((label, index) => (
                    <PullRequestLabelChip key={label.name} label={label}>
                      {index === 2 && entry.labels.length > 3 ? (
                        <span className="shrink-0">+{entry.labels.length - 3}</span>
                      ) : null}
                    </PullRequestLabelChip>
                  ))}
                </span>
              ) : null}
            </>
          }
          updatedAt={entry.updatedAt}
        />
      </button>
      {onStartThread ? (
        <button
          type="button"
          aria-label={gt`Start a thread from ${{ item: entry.displayKey }}`}
          aria-busy={startingThread || undefined}
          disabled={startingThread}
          onClick={() => onStartThread(entry)}
          className={cn(
            "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-accent focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring group-hover/issue-row:opacity-100 group-focus-within/issue-row:opacity-100 disabled:opacity-50",
            hasChildren ? "mr-0.5" : "mr-2",
          )}
        >
          <MessageSquarePlusIcon aria-hidden className="size-3.5" />
        </button>
      ) : null}
      {hasChildren ? (
        <button
          type="button"
          aria-label={gt`Open in right panel`}
          onClick={() => onOpenInPanel(entry)}
          className="mr-2 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
        >
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

export const IssueRow = memo(IssueRowImpl);
