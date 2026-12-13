import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { MessageSquareIcon } from "lucide-react";
import { memo } from "react";

import { compactAge } from "~/capy/compactAge";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { CAPY_LIST_ROW_CLASS, CAPY_ROW_ID_CLASS, CapyLabelPill } from "../capy/CapyListKit";
import { RelativeTime } from "../RelativeTime";
import { pullRequestLabelColor } from "../pullRequest/pullRequestList.logic";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { IssueStatusGlyph, issueTrackerPresentation } from "./issuePresentation";

export type IssueRowTarget = Pick<
  EnvironmentIssueEntry,
  "environmentId" | "projectId" | "tracker" | "host" | "scope" | "key" | "url"
>;

/** Capy's issue row: status circle, key and title, then labels, comments, assignees and age. */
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
  const labels = entry.labels.slice(0, 3);
  const assignees = entry.assignees.slice(0, 3);
  return (
    <div
      className={cn(
        "@container/issue-row flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:44px]",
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
        className={cn("min-w-0 flex-1", CAPY_LIST_ROW_CLASS)}
      >
        <IssueStatusGlyph state={entry.state} />
        <span className={CAPY_ROW_ID_CLASS}>{entry.displayKey}</span>
        <span className="min-w-0 truncate text-foreground" dir={textDirection(entry.title)}>
          {entry.title}
        </span>
        {showScope ? (
          <span className="hidden max-w-40 shrink-0 truncate text-xs text-muted-foreground @xl/issue-row:block">
            {entry.scope}
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
          {labels.length > 0 ? (
            <span className="hidden min-w-0 items-center gap-1 @3xl/issue-row:flex">
              {labels.map((label) => (
                <CapyLabelPill
                  key={label.name}
                  name={label.name}
                  color={pullRequestLabelColor(label.color)}
                />
              ))}
              {entry.labels.length > labels.length ? (
                <span className="tabular-nums">+{entry.labels.length - labels.length}</span>
              ) : null}
            </span>
          ) : null}
          {environmentLabel ? (
            <span className="hidden max-w-32 truncate @2xl/issue-row:block">
              {environmentLabel}
            </span>
          ) : null}
          {showTracker ? (
            <SharedTooltipTrigger
              render={<span className="inline-flex shrink-0" />}
              label={tracker.providerName}
            >
              <tracker.Icon aria-label={tracker.providerName} className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {entry.commentCount > 0 ? (
            <span className="inline-flex items-center gap-1 tabular-nums">
              <MessageSquareIcon aria-hidden className="size-3" />
              {entry.commentCount}
            </span>
          ) : null}
          {assignees.length > 0 ? (
            <span className="flex items-center -space-x-1">
              {assignees.map((assignee) => (
                <PullRequestActorAvatar
                  key={assignee.login}
                  actor={assignee}
                  className="ring-1 ring-background"
                />
              ))}
            </span>
          ) : null}
          <SharedTooltipTrigger
            render={<span className="w-7 text-right text-ui tabular-nums" />}
            label={<RelativeTime timestamp={entry.updatedAt} />}
          >
            {compactAge(entry.updatedAt)}
          </SharedTooltipTrigger>
        </span>
      </button>
    </div>
  );
}

export const IssueRow = memo(IssueRowImpl);
