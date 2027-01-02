import {
  PULL_REQUEST_CHANGE_BATCH_LIMIT,
  type PullRequestLabelCandidate,
} from "@t3tools/contracts/pullRequest";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

/** Picks that differ from the host, keyed by candidate. Nothing is sent until the picker closes. */
export type SelectionDraft<T> = ReadonlyMap<
  string,
  { readonly item: T; readonly selected: boolean }
>;

export function emptySelection<T>(): SelectionDraft<T> {
  return new Map();
}

export function isSelected<T>(draft: SelectionDraft<T>, key: string, hostSelected: boolean) {
  return draft.get(key)?.selected ?? hostSelected;
}

export function toggleSelection<T>(
  draft: SelectionDraft<T>,
  key: string,
  item: T,
  hostSelected: boolean,
): SelectionDraft<T> {
  const next = new Map(draft);
  const selected = !isSelected(draft, key, hostSelected);
  if (selected === hostSelected) next.delete(key);
  else next.set(key, { item, selected });
  return next;
}

/**
 * What to send on close, diffed against the host's latest state rather than the state when the
 * pick was made, so a refresh while the picker was open does not resend anything.
 */
export function selectionChanges<T>(
  draft: SelectionDraft<T>,
  hostSelected: (key: string, item: T) => boolean,
): { readonly add: ReadonlyArray<T>; readonly remove: ReadonlyArray<T> } {
  const add: T[] = [];
  const remove: T[] = [];
  for (const [key, { item, selected }] of draft) {
    if (selected === hostSelected(key, item)) continue;
    (selected ? add : remove).push(item);
  }
  return { add, remove };
}

/** Splits a change into writes the contract accepts. */
export function changeBatches<T>(items: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> {
  const batches: Array<ReadonlyArray<T>> = [];
  for (let start = 0; start < items.length; start += PULL_REQUEST_CHANGE_BATCH_LIMIT) {
    batches.push(items.slice(start, start + PULL_REQUEST_CHANGE_BATCH_LIMIT));
  }
  return batches;
}

/** A label picker's candidates a query matches by name or description, accents ignored, in host order. */
export function matchingPullRequestLabels<
  T extends Pick<PullRequestLabelCandidate, "name" | "description">,
>(labels: ReadonlyArray<T>, query: string): ReadonlyArray<T> {
  const needle = foldPullRequestCompletionSearch(query.trim());
  if (needle.length === 0) return labels;
  return labels.filter((label) =>
    foldPullRequestCompletionSearch(`${label.name} ${label.description ?? ""}`).includes(needle),
  );
}

/** What to ask the host for, or null when the labels it already sent answer the query. */
export function hostLabelQuery(searchable: boolean | undefined, debouncedQuery: string) {
  return searchable === true && debouncedQuery.length > 0 ? debouncedQuery : null;
}

/** A label picker's list while the host searches past what it sent; a stale answer never shows. */
export function labelSearchView<
  T extends Pick<PullRequestLabelCandidate, "name" | "description">,
>(input: {
  readonly loaded: ReadonlyArray<T> | undefined;
  readonly searchable: boolean | undefined;
  readonly query: string;
  readonly debouncedQuery: string;
  readonly searched: ReadonlyArray<T> | undefined;
  readonly search: { readonly isPending: boolean; readonly error: string | null };
}) {
  const query = input.query.trim();
  const loaded = input.loaded ?? [];
  const searching = input.searchable === true && query.length > 0;
  const current = searching && query === input.debouncedQuery;
  const known = new Set(loaded.map((label) => label.name));
  const candidates = [
    ...matchingPullRequestLabels(loaded, query),
    ...(current ? (input.searched ?? []) : []).filter((label) => !known.has(label.name)),
  ];
  return {
    candidates,
    pending: searching && candidates.length === 0 && (!current || input.search.isPending),
    error: current && candidates.length === 0 ? input.search.error : null,
  };
}
