import type { ThreadPullRequestKey, ThreadPullRequestLink } from "@t3tools/contracts";

import { foldPullRequestCompletionSearch } from "./pullRequestComposerTrigger.ts";
import { visibleThreadPullRequests } from "./threadPullRequests.ts";

export interface ComposerPullRequestMatch extends ThreadPullRequestKey {
  readonly projectId: string;
  readonly updatedAt: string;
}

export function composerPullRequestsFromLinks(
  links: ReadonlyArray<ThreadPullRequestLink>,
  projectId: string,
) {
  return visibleThreadPullRequests(links).flatMap((link) =>
    link.snapshot === null
      ? []
      : [
          {
            projectId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            url: link.url,
            title: link.snapshot.title,
            headBranch: link.snapshot.headBranch,
            baseBranch: link.snapshot.baseBranch,
            state: link.snapshot.state,
            isDraft: link.snapshot.isDraft,
            updatedAt: link.snapshot.updatedAt ?? link.linkedAt,
          },
        ],
  );
}

export function filterComposerPullRequestMatches<
  Entry extends ComposerPullRequestMatch,
  Linked extends ComposerPullRequestMatch = never,
>(input: {
  readonly entries: ReadonlyArray<Entry>;
  readonly linked?: ReadonlyArray<Linked>;
  readonly projectId: string;
  readonly query: string;
  readonly limit: number;
  readonly keyOf: (entry: Entry | Linked) => string;
}): ReadonlyArray<Entry | Linked> {
  const { keyOf } = input;
  // Compare numerically so a zero-padded query like "0042" still finds #42.
  const queryNumber = /^\d+$/u.test(input.query) ? Number(input.query) : Number.NaN;
  const isExactMatch = (entry: ComposerPullRequestMatch) => entry.number === queryNumber;
  const matchesQuery = (entry: ComposerPullRequestMatch) =>
    isExactMatch(entry) || String(entry.number).includes(input.query);
  const linked = (input.linked ?? []).filter(matchesQuery);
  const linkedKeys = new Set(linked.map(keyOf));
  const matchingEntries = input.entries.filter(
    (entry) => entry.projectId === input.projectId && matchesQuery(entry),
  );
  const uniqueEntries = new Map<string, Entry | Linked>();
  for (const entry of [...matchingEntries, ...linked]) {
    if (!uniqueEntries.has(keyOf(entry))) {
      uniqueEntries.set(keyOf(entry), entry);
    }
  }
  const isLinked = (entry: Entry | Linked) => linkedKeys.has(keyOf(entry));
  const updatedAtMs = (entry: ComposerPullRequestMatch) => Date.parse(entry.updatedAt) || 0;
  // Hermes has no ES2023 array methods, so sort a fresh array.
  return [...uniqueEntries.values()]
    .sort(
      (left, right) =>
        Number(isExactMatch(right)) - Number(isExactMatch(left)) ||
        Number(isLinked(right)) - Number(isLinked(left)) ||
        updatedAtMs(right) - updatedAtMs(left),
    )
    .slice(0, input.limit);
}

/** Puts the thread's linked pull requests that match a text query ahead of the searched ones. */
export function withLinkedComposerPullRequestsFirst<
  Entry extends ComposerPullRequestMatch,
  Linked extends ComposerPullRequestMatch & {
    readonly title: string;
    readonly headBranch: string;
  },
>(input: {
  readonly matches: ReadonlyArray<Entry>;
  readonly linked: ReadonlyArray<Linked>;
  readonly query: string;
  readonly limit: number;
  readonly keyOf: (entry: Entry | Linked) => string;
}): ReadonlyArray<Entry | Linked> {
  const { keyOf } = input;
  const matchesByKey = new Map(input.matches.map((entry) => [keyOf(entry), entry]));
  const words = foldPullRequestCompletionSearch(input.query).split(/\s+/u).filter(Boolean);
  const linked = input.linked.flatMap((entry): Array<Entry | Linked> => {
    const match = matchesByKey.get(keyOf(entry));
    if (match !== undefined) return [match];
    const text = foldPullRequestCompletionSearch(
      `#${entry.number} ${entry.title} ${entry.repository} ${entry.headBranch}`,
    );
    return words.every((word) => text.includes(word)) ? [entry] : [];
  });
  const linkedKeys = new Set(linked.map(keyOf));
  return [...linked, ...input.matches.filter((entry) => !linkedKeys.has(keyOf(entry)))].slice(
    0,
    input.limit,
  );
}

/**
 * `#` suggestions from the links the client already holds, so typing never reads the host: the
 * thread's own pull requests first, then those linked to the project's other threads.
 */
export function composerPullRequestSuggestions(input: {
  readonly threadLinks: ReadonlyArray<ThreadPullRequestLink>;
  readonly projectLinks: ReadonlyArray<ThreadPullRequestLink>;
  readonly projectId: string;
  readonly query: string;
  readonly limit: number;
  readonly keyOf: (entry: ThreadPullRequestKey) => string;
}) {
  const { keyOf, projectId, query, limit } = input;
  const own = composerPullRequestsFromLinks(input.threadLinks, projectId);
  const others = composerPullRequestsFromLinks(input.projectLinks, projectId);
  if (/^\d*$/u.test(query)) {
    return filterComposerPullRequestMatches({
      keyOf,
      entries: others,
      linked: own,
      projectId,
      query,
      limit,
    });
  }
  const updatedAtMs = (entry: ComposerPullRequestMatch) => Date.parse(entry.updatedAt) || 0;
  const unique = new Map<string, (typeof own)[number]>();
  // Hermes has no ES2023 array methods, so sort a fresh array.
  for (const entry of [
    ...own,
    ...[...others].sort((left, right) => updatedAtMs(right) - updatedAtMs(left)),
  ]) {
    if (!unique.has(keyOf(entry))) unique.set(keyOf(entry), entry);
  }
  return withLinkedComposerPullRequestsFirst({
    keyOf,
    matches: [],
    linked: [...unique.values()],
    query,
    limit,
  });
}
