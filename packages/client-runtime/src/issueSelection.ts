import type {
  IssueActor,
  IssueAssigneeCandidate,
  IssueDetail,
  IssueLabelCandidate,
} from "@t3tools/contracts/issue";
import { foldSearchText } from "@t3tools/shared/path";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

import { isSelected, toggleSelection, type SelectionDraft } from "./pullRequestSelection.ts";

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

/** What a picker's picks come to against one read of the issue. */
export interface IssuePickedSet<T> {
  /** The whole set, which is all a server that only replaces a set reads. */
  readonly values: ReadonlyArray<string>;
  /** The picks that differ from the read, keyed as the draft keys them. */
  readonly picks: SelectionDraft<T>;
}

/** One write of a picker: the set it leaves, and what it changes on the tracker to get there. */
export interface IssueWrite<T> extends IssuePickedSet<T> {
  readonly add: ReadonlyArray<T>;
  readonly remove: ReadonlyArray<T>;
}

function differingPicks<T>(
  draft: SelectionDraft<T>,
  hostSelected: (key: string, item: T) => boolean,
): SelectionDraft<T> {
  return new Map(
    [...draft].filter(([key, pick]) => pick.selected !== hostSelected(key, pick.item)),
  );
}

const pickedItems = <T>(picks: SelectionDraft<T>, selected: boolean) =>
  [...picks.values()].filter((pick) => pick.selected === selected).map((pick) => pick.item);

/**
 * A picker's picks become one write when it closes. Both return null when the picks leave the
 * issue as the tracker already has it.
 */
export function issueLabelsAfterPicks(
  detail: Labelled,
  draft: SelectionDraft<IssueLabelCandidate>,
): IssuePickedSet<IssueLabelCandidate> | null {
  const names = detail.labels.map((label) => label.name);
  const picks = differingPicks(draft, (name) => names.includes(name));
  if (picks.size === 0) return null;
  const removed = new Set(pickedItems(picks, false).map((label) => label.name));
  return {
    values: [
      ...names.filter((name) => !removed.has(name)),
      ...pickedItems(picks, true).map((label) => label.name),
    ],
    picks,
  };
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
  const target = single ? (issueAssigneesAfterPicks(detail, draft)?.values ?? null) : null;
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
): IssuePickedSet<IssueAssigneeCandidate> | null {
  const picks = differingPicks(draft, (_, candidate) => issueAssigneeHeld(detail, candidate));
  if (picks.size === 0) return null;
  const add = pickedItems(picks, true).map((candidate) => candidate.id);
  if (singleAssignee(detail)) return { values: add, picks };
  const removed = new Set(
    pickedItems(picks, false).map((candidate) => candidate.login.toLowerCase()),
  );
  return {
    values: [
      ...detail.assignees
        .map((actor) => actor.login)
        .filter((login) => !removed.has(login.toLowerCase())),
      ...add,
    ],
    picks,
  };
}

/** What a picker last sent: the set, or null once that write failed, and every pick so far. */
export interface IssueSentPicks<T> {
  readonly values: ReadonlyArray<string> | null;
  readonly picks: SelectionDraft<T>;
}

/** A picker's picks, the read of the issue they were made against, and what they last wrote. */
export interface IssuePicks<T> {
  readonly basis: object | null;
  readonly draft: SelectionDraft<T>;
  readonly written: IssueSentPicks<T> | null;
}

export function noIssuePicks<T>(): IssuePicks<T> {
  return { basis: null, draft: new Map(), written: null };
}

/**
 * The picks that count against `detail`. The detail only catches up with a write once it is
 * re-read, so picks outlive their write until then: a picker reopened in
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
 * in again since: those picks stay, and the next close writes them with the ones that failed,
 * which are remembered so one since taken back is still undone on the tracker.
 */
export function issuePicksAfterFailedWrite<T>(
  latest: IssuePicks<T>,
  sent: IssuePicks<T>,
): IssuePicks<T> {
  if (latest.written !== sent.written) return latest;
  if (latest.draft === sent.draft) return noIssuePicks();
  return { ...latest, written: sent.written && { values: null, picks: sent.written.picks } };
}

/**
 * What a closing picker writes: null when the tracker has the set or was already sent it. The
 * changes are every pick against the read plus the undo of a written pick since taken back, so
 * they hold whether or not an earlier write landed, and touch nothing else on the tracker. An
 * undone pick stays in `picks`, so every later write against this read undoes it again.
 */
export function issueWriteAfterPicks<T>(
  after: IssuePickedSet<T> | null,
  held: ReadonlyArray<string>,
  written: IssueSentPicks<T> | null,
): IssueWrite<T> | null {
  const values = after?.values ?? held;
  const sent = written?.values ?? held;
  if (values.length === sent.length && values.every((value) => sent.includes(value))) return null;
  const picks: SelectionDraft<T> = after?.picks ?? new Map();
  const undone = new Map([...(written?.picks ?? [])].filter(([key]) => !picks.has(key)));
  return {
    values,
    picks: new Map([...picks, ...undone]),
    add: [...pickedItems(picks, true), ...pickedItems(undone, false)],
    remove: [...pickedItems(picks, false), ...pickedItems(undone, true)],
  };
}

/**
 * The update a label or assignee write sends. The whole set goes along for a server that only
 * replaces it; a single-assignee tracker has no set to merge into, so the choice replaces.
 */
export const issueLabelUpdate = (write: IssueWrite<IssueLabelCandidate>) => ({
  labels: write.values,
  labelChanges: {
    add: write.add.map((label) => label.name),
    remove: write.remove.map((label) => label.name),
  },
});

export const issueAssigneeUpdate = (
  detail: Assigned,
  write: IssueWrite<IssueAssigneeCandidate>,
) => ({
  assignees: write.values,
  ...(singleAssignee(detail)
    ? {}
    : {
        assigneeChanges: {
          add: write.add.map(({ id, login }) => ({ id, login })),
          remove: write.remove.map((candidate) => candidate.login),
        },
      }),
});
