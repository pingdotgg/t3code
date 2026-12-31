import type {
  IssueActor,
  IssueAssigneeCandidate,
  IssueDetail,
  IssueLabelCandidate,
} from "@t3tools/contracts/issue";
import { foldSearchText } from "@t3tools/shared/path";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

import {
  isSelected,
  selectionChanges,
  toggleSelection,
  type SelectionDraft,
} from "./pullRequestSelection.ts";

type Labelled = Pick<IssueDetail, "labels">;
type Assigned = Pick<IssueDetail, "tracker" | "assignees">;

function singleAssignee({ tracker }: Assigned) {
  return tracker === "linear" || tracker === "jira" || tracker === "azure-devops";
}

const sameLogin = (a: IssueActor, b: IssueActor) => a.login.toLowerCase() === b.login.toLowerCase();

const asCandidate = (actor: IssueActor): IssueAssigneeCandidate => ({ ...actor, id: actor.login });

/**
 * The loaded people a query matches by name or by the tracker's own search, which also reads
 * emails, then the people only that search found.
 */
export function matchingIssueAssignees(
  detail: Assigned | null,
  loaded: ReadonlyArray<IssueAssigneeCandidate> | null,
  searched: ReadonlyArray<IssueAssigneeCandidate>,
  query: string,
): ReadonlyArray<IssueAssigneeCandidate> {
  const needle = foldSearchText(query.trim());
  const known = new Set(loaded?.map((candidate) => candidate.id));
  const matched = new Set(searched.map((candidate) => candidate.id));
  const candidates = [
    ...(loaded ?? []).filter(
      (candidate) =>
        matched.has(candidate.id) ||
        foldSearchText(`${candidate.login} ${candidate.name ?? ""}`).includes(needle),
    ),
    ...searched.filter((candidate) => !known.has(candidate.id)),
  ];
  // The current assignee can be outside the team or the page the tracker returned. Until that
  // page is read the list stays empty, so a picker still shows its loading or error state.
  const current =
    loaded && detail && singleAssignee(detail)
      ? detail.assignees.find((actor) => !candidates.some((person) => sameLogin(person, actor)))
      : undefined;
  return current && foldSearchText(`${current.login} ${current.name ?? ""}`).includes(needle)
    ? [asCandidate(current), ...candidates]
    : candidates;
}

/** An assignee picker's list while the tracker searches past what it loaded; a stale answer never shows. */
export function issueAssigneeSearchView(input: {
  readonly detail: Assigned | null;
  /** Null until the tracker's list is read. */
  readonly loaded: ReadonlyArray<IssueAssigneeCandidate> | null;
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
  const candidates = matchingIssueAssignees(
    input.detail,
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
 * An issue write names the whole set, so a picker's picks become one write when it closes.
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

const issueAssigneeHeld = (detail: Assigned, candidate: IssueAssigneeCandidate) =>
  detail.assignees.some((actor) => sameLogin(actor, candidate));

/** A single-assignee draft holds just the last choice, including an explicit uncheck. */
export function issueAssigneeSelection(
  detail: Assigned | null,
  draft: SelectionDraft<IssueAssigneeCandidate>,
) {
  const single = detail !== null && singleAssignee(detail);
  // A refresh can make a pending removal obsolete. Show the same choice that closing would write.
  const target = single ? issueAssigneesAfterPicks(detail, draft) : null;
  const held = (candidate: IssueAssigneeCandidate) =>
    detail !== null && issueAssigneeHeld(detail, candidate);
  const selected = (candidate: IssueAssigneeCandidate) =>
    single
      ? (target?.includes(candidate.id) ?? held(candidate))
      : isSelected(draft, candidate.id, held(candidate));
  return {
    selected,
    toggle(candidate: IssueAssigneeCandidate): SelectionDraft<IssueAssigneeCandidate> {
      if (!single) return toggleSelection(draft, candidate.id, candidate, held(candidate));
      if (selected(candidate)) {
        // Clear only the person we saw, even if the issue refreshes before the picker closes.
        const current = detail.assignees[0];
        return current
          ? new Map([[current.login, { item: asCandidate(current), selected: false }]])
          : new Map();
      }
      if (held(candidate)) return new Map();
      return new Map([[candidate.id, { item: candidate, selected: true }]]);
    },
  };
}

/** People already assigned are written by login, the newly picked by the tracker's own id. */
export function issueAssigneesAfterPicks(
  detail: Assigned,
  draft: SelectionDraft<IssueAssigneeCandidate>,
): ReadonlyArray<string> | null {
  const { add, remove } = selectionChanges(draft, (_, candidate) =>
    issueAssigneeHeld(detail, candidate),
  );
  if (add.length + remove.length === 0) return null;
  if (singleAssignee(detail)) return add.map((candidate) => candidate.id);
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
 * The picks that count against `detail`. A write names the whole set and the detail only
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

/**
 * The set a closing picker writes, and the base the server diffs it against so that only the user's
 * own picks reach the tracker. Null when the tracker has the set or was already sent it.
 */
export function issueWriteAfterPicks(
  after: ReadonlyArray<string> | null,
  held: ReadonlyArray<string>,
  written: ReadonlyArray<string> | null,
): { readonly values: ReadonlyArray<string>; readonly base: ReadonlyArray<string> } | null {
  const target = after ?? held;
  const sent = written ?? held;
  const same = target.length === sent.length && target.every((value) => sent.includes(value));
  if (same) return null;
  // The last write may still be in flight or fail, so a value counts as unchanged only when both
  // sets have it, and as removed when either does.
  const base = [...new Set([...held, ...sent])].filter(
    (value) => !target.includes(value) || (held.includes(value) && sent.includes(value)),
  );
  return { values: target, base };
}
