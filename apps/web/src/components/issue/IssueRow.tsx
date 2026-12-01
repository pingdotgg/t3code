import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { MessageSquareIcon } from "lucide-react";
import { useGT } from "gt-react";
import { memo } from "react";

import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { cn } from "~/lib/utils";

import { encodeNoteDragPayload } from "../chat/composerMentionDrag";
import { Checkbox } from "../ui/checkbox";

import {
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
import { noteChipRefFromEntry } from "./noteSelection.logic";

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
  noteSelected,
  onToggleNote,
  onSelect,
}: {
  entry: EnvironmentIssueEntry;
  selected: boolean;
  /** Only when the list spans more than one scope, where the key alone is ambiguous. */
  showScope: boolean;
  /** Only when the list spans more than one tracker or host. */
  showTracker: boolean;
  /** Names the server this row was read from, where the list spans more than one. */
  environmentLabel?: string | undefined;
  /** Whether a notes row is ticked for "Start a thread with these"; only notes rows have the box. */
  noteSelected?: boolean;
  onToggleNote?: (entry: EnvironmentIssueEntry) => void;
  onSelect: (entry: IssueRowTarget) => void;
}) {
  const gt = useGT();
  const tracker = issueTrackerPresentation(entry.tracker);
  const note = noteChipRefFromEntry(entry);
  return (
    <div
      draggable={note === null ? undefined : true}
      onDragStart={
        note === null
          ? undefined
          : (event) => {
              event.dataTransfer.effectAllowed = "copy";
              event.dataTransfer.setData(NOTE_DRAG_MIME, encodeNoteDragPayload(note));
            }
      }
      className={cn(
        "flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:56.5px]",
        // The browser anchors scrolling on the selected row; a write that moves it to the top
        // would drag the list there with it.
        selected ? "bg-accent [overflow-anchor:none]" : "hover:bg-accent/60",
      )}
    >
      {note !== null && onToggleNote !== undefined ? (
        <Checkbox
          className="ml-3 shrink-0"
          checked={noteSelected === true}
          onCheckedChange={() => onToggleNote(entry)}
          aria-label={gt("Select {title}", { title: entry.title })}
        />
      ) : null}
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(entry)}
        className={cn(PULL_REQUEST_ROW_CLASS, "@container/issue-row-meta px-3 py-2.5")}
      >
        <IssueStateGlyph state={entry.state} />
        <PullRequestRowLines
          number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{entry.displayKey}</span>}
          title={entry.title}
          status={
            <>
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
              {note === null ? <PullRequestRowAuthor actor={entry.author} /> : null}
              {showTracker ? (
                <span className="inline-flex shrink-0 items-center gap-1">
                  <tracker.Icon aria-hidden className="size-3" />
                  <span className="sr-only">{tracker.providerName}</span>
                </span>
              ) : null}
              {showScope ? <span className="truncate">{entry.scope}</span> : null}
              {entry.repository !== undefined ? (
                <span className="min-w-0 truncate font-mono">{entry.repository}</span>
              ) : null}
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
    </div>
  );
}

export const IssueRow = memo(IssueRowImpl);
