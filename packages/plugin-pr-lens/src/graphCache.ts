import type { PullRequestCodeViewProps } from "@t3tools/pr-review-plugin-api";

const graphs = new Map<string, string>();
const maxEntries = 8;
const maxBytes = 1024 * 1024;

export function reviewGraphCacheKey(
  review: Pick<
    PullRequestCodeViewProps,
    "environmentId" | "url" | "headOid" | "commitOid" | "baseOid"
  >,
): string | null {
  const revision = review.commitOid ?? review.headOid;
  if (!revision || !/^[a-f0-9]{40}$/i.test(revision)) return null;
  return JSON.stringify([
    review.environmentId,
    review.url,
    revision.toLowerCase(),
    review.baseOid?.toLowerCase() ?? null,
  ]);
}

export function getCachedGraph(key: string | null): string | null {
  if (key === null) return null;
  const graph = graphs.get(key);
  if (graph === undefined) return null;
  graphs.delete(key);
  graphs.set(key, graph);
  return graph;
}

// Retain imported review artifacts only in this remote's memory, never in a reviewed commit.
export function cacheGraph(key: string | null, text: string): void {
  if (key === null || text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes)
    return;
  graphs.delete(key);
  graphs.set(key, text);
  if (graphs.size > maxEntries) graphs.delete(graphs.keys().next().value!);
}
