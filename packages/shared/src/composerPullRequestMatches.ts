import type { ThreadPullRequestKey, ThreadPullRequestLink } from "@t3tools/contracts";

import { foldPullRequestCompletionSearch } from "./pullRequestComposerTrigger.ts";
import { visibleThreadPullRequests } from "./threadPullRequests.ts";

function composerPullRequestsFromLinks(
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

/**
 * `#` suggestions from the pull requests threads already link, so typing does not list the forge:
 * the active thread's first, then any the caller `found` itself, then the project's other threads',
 * newest first. An exact number ranks first; any other query matches words of the number, title,
 * repository and branches.
 */
export function matchComposerLinkedPullRequests<
  Found extends ThreadPullRequestKey & {
    readonly title: string;
    readonly headBranch: string;
    readonly baseBranch: string;
  },
>(input: {
  readonly projectId: string;
  readonly threadLinks: ReadonlyArray<ThreadPullRequestLink>;
  readonly found?: ReadonlyArray<Found>;
  readonly projectThreadLinks: ReadonlyArray<ReadonlyArray<ThreadPullRequestLink>>;
  readonly query: string;
  readonly limit: number;
  readonly keyOf: (entry: ThreadPullRequestKey) => string;
}) {
  const own = composerPullRequestsFromLinks(input.threadLinks, input.projectId);
  // Hermes has no ES2023 array methods, so sort a fresh array.
  const others = input.projectThreadLinks
    .flatMap((links) => composerPullRequestsFromLinks(links, input.projectId))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const unique = new Map<string, (typeof own)[number] | Found>();
  for (const entry of [...own, ...(input.found ?? []), ...others]) {
    if (!unique.has(input.keyOf(entry))) unique.set(input.keyOf(entry), entry);
  }
  const candidates = [...unique.values()];
  if (/^\d*$/u.test(input.query)) {
    // Compare numerically so a zero-padded query like "0042" still finds #42.
    const number = input.query.length === 0 ? Number.NaN : Number(input.query);
    return [
      ...candidates.filter((entry) => entry.number === number),
      ...candidates.filter(
        (entry) => entry.number !== number && String(entry.number).includes(input.query),
      ),
    ].slice(0, input.limit);
  }
  const words = foldPullRequestCompletionSearch(input.query).split(/\s+/u).filter(Boolean);
  return candidates
    .filter((entry) => {
      const text = foldPullRequestCompletionSearch(
        `#${entry.number} ${entry.title} ${entry.repository} ${entry.headBranch} ${entry.baseBranch}`,
      );
      return words.every((word) => text.includes(word));
    })
    .slice(0, input.limit);
}
