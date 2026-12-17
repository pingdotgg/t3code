import type { EnvironmentId } from "@t3tools/contracts";

import { normalizeSearchText } from "~/lib/utils";

export function threadLinkMatcher(query: string, locale?: string) {
  const localQuery = query.trim().toLocaleLowerCase(locale);
  if (localQuery === "") return () => true;
  const foldedQuery = normalizeSearchText(query);
  return (text: string) =>
    text.toLocaleLowerCase(locale).includes(localQuery) ||
    normalizeSearchText(text).includes(foldedQuery);
}

/** The link is stored on `environmentId`, so a thread on another environment is never a candidate. */
export function threadLinkCandidates<
  Thread extends {
    readonly environmentId: EnvironmentId;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
  },
>(threads: readonly Thread[], environmentId: EnvironmentId, matches: (thread: Thread) => boolean) {
  const isActiveMatch = (thread: Thread) => thread.archivedAt === null && matches(thread);
  const candidates = threads
    .filter((thread) => thread.environmentId === environmentId && isActiveMatch(thread))
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    candidates,
    matchesElsewhere:
      candidates.length === 0 &&
      threads.some((thread) => thread.environmentId !== environmentId && isActiveMatch(thread)),
  };
}
