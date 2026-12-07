import { issueEventSentence } from "@t3tools/client-runtime/issue-presentation";
import type { IssueComment, IssueDetail, IssueEvent, IssueState } from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages.ts";

import type { Tone } from "../pull-requests/pullRequestPresentation.ts";

// Open and completed wear the pull request colors for open and merged; closed any other way
// than completed is grey, because work that stopped must not look like work that finished.
export function issueStatus(state: IssueState): {
  readonly label: string;
  readonly icon: string;
  readonly tone: Tone;
} {
  if (state.category === "open")
    return { label: state.name, icon: "git.issue", tone: "success" } as const;
  if (state.closeReason !== undefined && state.closeReason !== "completed")
    return { label: state.name, icon: "slash.circle", tone: "muted" } as const;
  return { label: state.name, icon: "checkmark.circle", tone: "merged" } as const;
}

/** Changes whenever the split inspector's issue details would draw something else. */
export function issueInspectorRevision(
  detail: Pick<
    IssueDetail,
    "displayKey" | "title" | "state" | "closedAt" | "labels" | "assignees" | "linkedPullRequests"
  >,
  access: { labels: boolean; assignees: boolean; states: ReadonlyArray<IssueState> } | null,
  busy: boolean,
) {
  return JSON.stringify([
    [detail.displayKey, detail.title, detail.state, detail.closedAt],
    [detail.labels, detail.assignees, detail.linkedPullRequests],
    access && [access.labels, access.assignees, access.states],
    busy,
  ]);
}

export type IssueTimelineEntry =
  | { readonly kind: "comment"; readonly comment: IssueComment }
  | { readonly kind: "event"; readonly event: IssueEvent; readonly sentence: string };

/** Comments and events in the order they happened. */
export function issueTimeline(
  detail: Pick<IssueDetail, "comments" | "events">,
  resolve: MessageResolver,
  olderComments: ReadonlyArray<IssueComment> = [],
): ReadonlyArray<IssueTimelineEntry> {
  const seen = new Set<string>();
  const comments = [...olderComments, ...detail.comments].filter((comment) => {
    if (seen.has(comment.id)) return false;
    seen.add(comment.id);
    return true;
  });
  return [
    ...comments.map((comment) => ({
      at: Date.parse(comment.createdAt),
      entry: { kind: "comment", comment } as const,
    })),
    ...detail.events.map((event) => ({
      at: Date.parse(event.createdAt),
      entry: { kind: "event", event, sentence: issueEventSentence(event, resolve) } as const,
    })),
  ]
    .sort((left, right) => left.at - right.at)
    .map(({ entry }) => entry);
}
