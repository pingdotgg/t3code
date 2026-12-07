import type { IssueAssigneeCandidate, IssueDetail, IssueLabelCandidate } from "@t3tools/contracts";

import {
  isSelected,
  selectionChanges,
  toggleSelection,
  type SelectionDraft,
} from "./pullRequestSelection.ts";

type Labelled = Pick<IssueDetail, "labels">;
type Assigned = Pick<IssueDetail, "assignees">;

/**
 * The loaded people a query matches by name or by the tracker's own search, which also reads
 * emails, then the people only that search found.
 */
function mergeIssueAssigneeCandidates(
  loaded: ReadonlyArray<IssueAssigneeCandidate>,
  searched: ReadonlyArray<IssueAssigneeCandidate>,
  query: string,
): ReadonlyArray<IssueAssigneeCandidate> {
  const needle = query.trim().toLowerCase();
  const known = new Set(loaded.map((candidate) => candidate.id));
  const matched = new Set(searched.map((candidate) => candidate.id));
  return [
    ...loaded.filter(
      (candidate) =>
        matched.has(candidate.id) ||
        `${candidate.login} ${candidate.name ?? ""}`.toLowerCase().includes(needle),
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

export const issueAssigneeHeld = (detail: Assigned, candidate: IssueAssigneeCandidate) =>
  detail.assignees.some((actor) => actor.login.toLowerCase() === candidate.login.toLowerCase());

const pickedOther = (draft: SelectionDraft<IssueAssigneeCandidate>, id: string) =>
  [...draft].some(([key, entry]) => key !== id && entry.selected);

/** Whether a picker shows `candidate` as assigned; with `single`, a new pick replaces the held. */
export function issueAssigneeSelected(
  detail: Assigned,
  draft: SelectionDraft<IssueAssigneeCandidate>,
  candidate: IssueAssigneeCandidate,
  single: boolean,
): boolean {
  if (single && pickedOther(draft, candidate.id)) return draft.get(candidate.id)?.selected === true;
  return isSelected(draft, candidate.id, issueAssigneeHeld(detail, candidate));
}

/** The picks after toggling `candidate`; with `single`, picking somebody drops every other pick. */
export function issueAssigneeToggled(
  detail: Assigned,
  draft: SelectionDraft<IssueAssigneeCandidate>,
  candidate: IssueAssigneeCandidate,
  single: boolean,
): SelectionDraft<IssueAssigneeCandidate> {
  const held = issueAssigneeHeld(detail, candidate);
  if (!single || issueAssigneeSelected(detail, draft, candidate, single)) {
    return toggleSelection(draft, candidate.id, candidate, held);
  }
  return held ? new Map() : new Map([[candidate.id, { item: candidate, selected: true }]]);
}

/**
 * People already assigned are written by login, the newly picked by the tracker's own id. With
 * `single`, somebody newly picked is written alone, replacing whoever holds the issue.
 */
export function issueAssigneesAfterPicks(
  detail: Assigned,
  draft: SelectionDraft<IssueAssigneeCandidate>,
  single = false,
): ReadonlyArray<string> | null {
  const { add, remove } = selectionChanges(draft, (_, candidate) =>
    issueAssigneeHeld(detail, candidate),
  );
  if (add.length + remove.length === 0) return null;
  const [picked] = add;
  if (single && picked !== undefined) return [picked.id];
  const removed = new Set(remove.map((candidate) => candidate.login.toLowerCase()));
  return [
    ...detail.assignees
      .map((actor) => actor.login)
      .filter((login) => !removed.has(login.toLowerCase())),
    ...add.map((candidate) => candidate.id),
  ];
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
