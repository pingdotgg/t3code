import {
  PULL_REQUEST_CHANGE_BATCH_LIMIT,
  type PullRequestLabelCandidate,
} from "@t3tools/contracts/pullRequest";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

import { expandGithubEmojiAliases, githubEmojiAliases } from "./pullRequestMarkdown.ts";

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

/** Show the host spelling alongside an emoji only when two distinct choices look alike. */
export function pullRequestLabelTitles(names: readonly string[], compact = false) {
  const titles = new Map<string, string>();
  const seen = new Set<string>();
  const collisions = new Set<string>();
  for (const name of names) {
    if (titles.has(name)) continue;
    const title = expandGithubEmojiAliases(name);
    titles.set(name, title);
    if (seen.has(title)) collisions.add(title);
    seen.add(title);
  }
  return (name: string) => {
    const title = titles.get(name) ?? name;
    if (title === name || !collisions.has(title)) return title;
    if (!compact) return `${title} (${name})`;
    const emoji = githubEmojiAliases(name)
      .map((alias) => alias.emoji)
      .join("");
    return `${emoji} ${name}`;
  };
}

const chipTitle = (name: string) => expandGithubEmojiAliases(name);

/** Narrow chips have room for the original spelling only once. */
export function pullRequestLabelChipTitles(labels: readonly { readonly name: string }[]) {
  if (labels.length < 2 || !labels.some((label) => label.name.includes(":"))) return chipTitle;
  return pullRequestLabelTitles(
    labels.map((label) => label.name),
    true,
  );
}

/** A label picker's candidates a query matches by name or description, accents ignored, in host order. */
export function matchingPullRequestLabels<
  T extends Pick<PullRequestLabelCandidate, "name" | "description">,
>(labels: ReadonlyArray<T>, query: string): ReadonlyArray<T> {
  const needle = foldPullRequestCompletionSearch(query.trim());
  if (needle.length === 0) return labels;
  const matches = (name: string, description: string | null) =>
    foldPullRequestCompletionSearch(`${name} ${description ?? ""}`).includes(needle);
  return labels.filter(
    ({ name, description }) =>
      matches(name, description) ||
      (name.includes(":") && matches(expandGithubEmojiAliases(name), description)),
  );
}
