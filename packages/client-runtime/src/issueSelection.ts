import type { IssueAssigneeCandidate, IssueDetail, IssueLabelCandidate } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

import {
  isSelected,
  selectionChanges,
  toggleSelection,
  type SelectionDraft,
} from "./pullRequestSelection.ts";

type Labelled = Pick<IssueDetail, "labels">;
type Assigned = Pick<IssueDetail, "assignees"> & {
  readonly capabilities?: Pick<IssueDetail["capabilities"], "singleAssignee">;
};
type AssigneeDraft = SelectionDraft<IssueAssigneeCandidate>;

/**
 * The loaded people a query matches by name or by the tracker's own search, which also reads
 * emails, then the people only that search found.
 */
function mergeIssueAssigneeCandidates(
  loaded: ReadonlyArray<IssueAssigneeCandidate>,
  searched: ReadonlyArray<IssueAssigneeCandidate>,
  query: string,
): ReadonlyArray<IssueAssigneeCandidate> {
  const needle = foldSearchText(query.trim());
  const known = new Set(loaded.map((candidate) => candidate.id));
  const matched = new Set(searched.map((candidate) => candidate.id));
  return [
    ...loaded.filter(
      (candidate) =>
        matched.has(candidate.id) ||
        foldSearchText(`${candidate.login} ${candidate.name ?? ""} ${candidate.id}`).includes(
          needle,
        ),
    ),
    ...searched.filter((candidate) => !known.has(candidate.id)),
  ];
}

/** An assignee picker's list while the tracker searches past what it loaded; a stale answer never shows. */
export function issueAssigneeSearchView(input: {
  readonly loaded: ReadonlyArray<IssueAssigneeCandidate>;
  readonly searchable: boolean;
  readonly query: string;
  readonly debouncedQuery: string;
  readonly search: {
    readonly data: { readonly assignees: ReadonlyArray<IssueAssigneeCandidate> } | null;
    readonly isPending: boolean;
    readonly error: string | null;
  };
}) {
  const searching = input.searchable && input.query.trim().length > 0;
  const current = searching && input.query.trim() === input.debouncedQuery;
  const candidates = mergeIssueAssigneeCandidates(
    input.loaded,
    current ? (input.search.data?.assignees ?? []) : [],
    input.query,
  );
  return {
    candidates,
    pending: searching && (!current || input.search.isPending) && candidates.length === 0,
    error: current && candidates.length === 0 ? input.search.error : null,
  };
}

/** A label picker's candidates a query matches by name or description, accents ignored, in host order. */
export function matchingIssueLabels<T extends Pick<IssueLabelCandidate, "name" | "description">>(
  labels: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> {
  const needle = foldPullRequestCompletionSearch(query.trim());
  if (needle.length === 0) return labels;
  return labels.filter((label) =>
    foldPullRequestCompletionSearch(`${label.name} ${label.description ?? ""}`).includes(needle),
  );
}

/**
 * An issue write replaces the whole set, so a picker's picks become one write when it closes.
 * Both return null when the picks leave the issue as the tracker already has it.
 */
export function issueLabelsAfterPicks(
  detail: Labelled,
  draft: SelectionDraft<IssueLabelCandidate>,
): ReadonlyArray<string> | null {
  const names = detail.labels.map((label) => label.name);
  const { add, remove } = selectionChanges(draft, (name) => names.includes(name));
  if (add.length + remove.length === 0) return null;
  const removed = new Set(remove.map((label) => label.name));
  return [...names.filter((name) => !removed.has(name)), ...add.map((label) => label.name)];
}

export const issueAssigneeIds = (detail: Assigned) =>
  detail.assignees.map((actor) => actor.id ?? actor.login);

function matchesAssignee(actor: Assigned["assignees"][number], candidate: IssueAssigneeCandidate) {
  return actor.id === undefined
    ? actor.login.toLowerCase() === candidate.login.toLowerCase()
    : actor.id === candidate.id;
}

const issueAssigneeHeld = (detail: Assigned, candidate: IssueAssigneeCandidate) =>
  detail.assignees.some((actor) => matchesAssignee(actor, candidate));

export function issueAssigneeSelected(
  detail: Assigned,
  draft: AssigneeDraft,
  candidate: IssueAssigneeCandidate,
) {
  if (detail.capabilities?.singleAssignee) {
    const [pick] = draft.values();
    if (pick?.selected) return pick.item.id === candidate.id;
  }
  return isSelected(draft, candidate.id, issueAssigneeHeld(detail, candidate));
}

export function toggleIssueAssignee(
  detail: Assigned,
  draft: AssigneeDraft,
  candidate: IssueAssigneeCandidate,
): AssigneeDraft {
  const held = issueAssigneeHeld(detail, candidate);
  if (!detail.capabilities?.singleAssignee) {
    return toggleSelection(draft, candidate.id, candidate, held);
  }
  if (!issueAssigneeSelected(detail, draft, candidate)) {
    if (held) return new Map();
    return new Map([[candidate.id, { item: candidate, selected: true }]]);
  }
  const [assigneeAtClear] = detail.assignees;
  if (!assigneeAtClear) return new Map();
  const id = assigneeAtClear.id ?? assigneeAtClear.login;
  return new Map([[id, { item: { ...assigneeAtClear, id }, selected: false }]]);
}

export function issueAssigneesAfterPicks(
  detail: Assigned,
  draft: AssigneeDraft,
): ReadonlyArray<string> | null {
  const { add, remove } = selectionChanges(draft, (_, candidate) =>
    issueAssigneeHeld(detail, candidate),
  );
  if (add.length + remove.length === 0) return null;
  const added = add.map((candidate) => candidate.id);
  if (detail.capabilities?.singleAssignee) return added;
  const kept = detail.assignees.filter(
    (actor) => !remove.some((candidate) => matchesAssignee(actor, candidate)),
  );
  return [...kept.map((actor) => actor.id ?? actor.login), ...added];
}

/** A picker's picks, the read of the issue they were made against, and the set they last wrote. */
export interface IssuePicks<T> {
  readonly basis: object | null;
  readonly draft: SelectionDraft<T>;
  readonly written: ReadonlyArray<string> | null;
}

export function noIssuePicks<T>(): IssuePicks<T> {
  return { basis: null, draft: new Map(), written: null };
}

/**
 * The picks that count against `detail`. A write replaces the whole set and the detail only
 * catches up once it is re-read, so picks outlive their write until then: a picker reopened in
 * between builds on them instead of on the stale set. A newer read forgets them, except in an
 * open picker, whose picks are diffed against that read when it closes.
 */
export function issuePicksFor<T>(
  picks: IssuePicks<T>,
  detail: object,
  open: boolean,
): IssuePicks<T> {
  if (picks.basis === detail) return picks;
  return { basis: detail, draft: open ? picks.draft : new Map(), written: null };
}

/**
 * A write that failed is forgotten along with the picks it carried, unless the picker was picked
 * in again since: those picks stay, and the next close writes them with the ones that failed.
 */
export function issuePicksAfterFailedWrite<T>(
  latest: IssuePicks<T>,
  sent: IssuePicks<T>,
): IssuePicks<T> {
  if (latest.written !== sent.written) return latest;
  return latest.draft === sent.draft ? noIssuePicks() : { ...latest, written: null };
}

/** The set a closing picker writes: null when the tracker has it or was already sent it. */
export function issueWriteAfterPicks(
  after: ReadonlyArray<string> | null,
  held: ReadonlyArray<string>,
  written: ReadonlyArray<string> | null,
): ReadonlyArray<string> | null {
  const target = after ?? held;
  const sent = written ?? held;
  const same = target.length === sent.length && target.every((value) => sent.includes(value));
  return same ? null : target;
}
