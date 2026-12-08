import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  resolveIssueWorkflowStage,
  unresolvedOpenQuestions,
  visibleIssueLabels,
} from "@t3tools/shared/issuePlanning";
import { CircleHelpIcon, ListChecksIcon, MessageSquareIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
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
import { IssueStateGlyph, issueTrackerPresentation } from "./issuePresentation";
import { issueStagePresentation } from "./issueWorkflowPresentation";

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
  onSelect,
  onIntent,
}: {
  entry: EnvironmentIssueEntry;
  selected: boolean;
  /** Only when the list spans more than one scope, where the key alone is ambiguous. */
  showScope: boolean;
  /** Only when the list spans more than one tracker or host. */
  showTracker: boolean;
  /** Names the server this row was read from, where the list spans more than one. */
  environmentLabel?: string | undefined;
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: (entry: IssueRowTarget | null) => void;
}) {
  const tracker = issueTrackerPresentation(entry.tracker);
  const resolve = useMessages();
  const stage = resolveIssueWorkflowStage(entry);
  const stageMeta = issueStagePresentation(stage, resolve);
  const openQuestions = unresolvedOpenQuestions(entry.plan);
  const tasksTotal = entry.plan?.tasksTotal ?? 0;
  const tasksDone = entry.plan?.tasksDone ?? 0;
  const displayLabels = visibleIssueLabels(entry.labels);
  const hasExplicitStage = entry.labels.some((label) =>
    label.name.trim().toLowerCase().startsWith("status::"),
  );
  return (
    <div
      className={cn(
        "flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:56.5px]",
        // The browser anchors scrolling on the selected row; a write that moves it to the top
        // would drag the list there with it.
        selected ? "bg-accent [overflow-anchor:none]" : "hover:bg-accent/60",
      )}
    >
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
              {openQuestions > 0 ? (
                <Badge variant="warning" size="sm">
                  <CircleHelpIcon aria-hidden className="size-3" />
                  <span className="tabular-nums">{openQuestions}</span>
                </Badge>
              ) : null}
              {tasksTotal > 0 ? (
                <Badge variant={tasksDone === tasksTotal ? "success" : "secondary"} size="sm">
                  <ListChecksIcon aria-hidden className="size-3" />
                  <span className="tabular-nums">
                    {tasksDone}/{tasksTotal}
                  </span>
                </Badge>
              ) : null}
              {hasExplicitStage && stage !== "done" ? (
                <Badge variant="outline" size="sm">
                  <stageMeta.Icon aria-hidden className={cn("size-3", stageMeta.toneClassName)} />
                  <span>{stageMeta.label}</span>
                </Badge>
              ) : null}
              {entry.assignees.length > 0 ? (
                <span className="flex items-center -space-x-1">
                  {entry.assignees.slice(0, 3).map((assignee) => (
                    <PullRequestActorAvatar
                      key={assignee.login}
                      actor={assignee}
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
              {displayLabels.length > 0 ? (
                <span className="hidden min-w-0 items-center gap-1 @xl/issue-row-meta:flex">
                  {displayLabels.slice(0, 3).map((label, index) => (
                    <PullRequestLabelChip key={label.name} label={label}>
                      {index === 2 && displayLabels.length > 3 ? (
                        <span className="shrink-0">+{displayLabels.length - 3}</span>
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
    </div>
  );
}

export const IssueRow = memo(IssueRowImpl);
