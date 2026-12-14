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
  readonly repository: string;
  readonly query: string;
  readonly limit: number;
  readonly keyOf: (entry: Entry | Linked) => string;
}): ReadonlyArray<Entry | Linked> {
  const repository = input.repository.trim().toLowerCase();
  const { keyOf } = input;
  // Compare numerically so a zero-padded query like "0042" still finds #42.
  const queryNumber = /^\d+$/u.test(input.query) ? Number(input.query) : Number.NaN;
  const isExactMatch = (entry: ComposerPullRequestMatch) => entry.number === queryNumber;
  const matchesQuery = (entry: ComposerPullRequestMatch) =>
    isExactMatch(entry) || String(entry.number).includes(input.query);
  const linked = (input.linked ?? []).filter(matchesQuery);
  const linkedKeys = new Set(linked.map(keyOf));
  const matchingEntries = input.entries.filter(
    (entry) =>
      entry.projectId === input.projectId &&
      entry.repository.trim().toLowerCase() === repository &&
      matchesQuery(entry),
  );
  const uniqueEntries = new Map<string, Entry | Linked>();
  for (const entry of [...matchingEntries, ...linked]) {
    const key = keyOf(entry);
    if (!uniqueEntries.has(key)) uniqueEntries.set(key, entry);
  }
  return [...uniqueEntries]
    .map(([key, entry]) => ({
      entry,
      exact: Number(isExactMatch(entry)),
      linked: Number(linkedKeys.has(key)),
      updated: Date.parse(entry.updatedAt) || 0,
    }))
    .sort(
      (left, right) =>
        right.exact - left.exact || right.linked - left.linked || right.updated - left.updated,
    )
    .slice(0, input.limit)
    .map(({ entry }) => entry);
}

/** Puts the thread's linked pull requests that match a text query ahead of the searched ones. */
export function withLinkedComposerPullRequestsFirst<
  Entry extends ComposerPullRequestMatch,
  Linked extends ComposerPullRequestMatch & {
    readonly title: string;
    readonly headBranch: string;
    readonly baseBranch: string;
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
      `#${entry.number} ${entry.title} ${entry.repository} ${entry.headBranch} ${entry.baseBranch}`,
    );
    return words.every((word) => text.includes(word)) ? [entry] : [];
  });
  const linkedKeys = new Set(linked.map(keyOf));
  return [...linked, ...input.matches.filter((entry) => !linkedKeys.has(keyOf(entry)))].slice(
    0,
    input.limit,
  );
}
