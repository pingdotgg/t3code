import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";

import { foldPullRequestCompletionSearch } from "./pullRequestComposerTrigger.ts";
import { visibleThreadPullRequests } from "./threadPullRequests.ts";

export interface ComposerPullRequestThreadSource {
  readonly environmentId: string;
  readonly projectId: string;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}

export interface ComposerPullRequestCandidate extends ThreadPullRequestKey {
  readonly projectId: string;
  readonly url: string;
  readonly title: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly updatedAt: string;
}

interface RankedCandidate {
  readonly entry: ComposerPullRequestCandidate;
  readonly isActiveThread: boolean;
  readonly snapshotUpdatedAtMs: number;
  readonly snapshotSyncedAtMs: number;
  readonly linkedAtMs: number;
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function isFresherCandidate(current: RankedCandidate, incoming: RankedCandidate): boolean {
  const merged =
    Number(incoming.entry.state === "merged") - Number(current.entry.state === "merged");
  if (merged !== 0) return merged > 0;
  const updated = incoming.snapshotUpdatedAtMs - current.snapshotUpdatedAtMs;
  if (updated !== 0) return updated > 0;
  const synced = incoming.snapshotSyncedAtMs - current.snapshotSyncedAtMs;
  if (synced !== 0) return synced > 0;
  return incoming.linkedAtMs > current.linkedAtMs;
}

export function matchComposerPullRequests(input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadPullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly projectThreads?: ReadonlyArray<ComposerPullRequestThreadSource> | undefined;
  readonly query: string;
  readonly limit: number;
  readonly keyOf: (entry: ThreadPullRequestKey) => string;
}): ReadonlyArray<ComposerPullRequestCandidate> {
  if (input.limit <= 0) return [];
  const { keyOf } = input;
  const activeLinks = visibleThreadPullRequests(input.threadPullRequests ?? []);
  const activeKeys = new Set(activeLinks.map(keyOf));
  const candidates = new Map<string, RankedCandidate>();

  const addLink = (link: ThreadPullRequestLink) => {
    if (link.snapshot === null) return;
    const key = keyOf(link);
    const next: RankedCandidate = {
      entry: {
        projectId: input.projectId,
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
      isActiveThread: activeKeys.has(key),
      snapshotUpdatedAtMs: timestampMs(link.snapshot.updatedAt),
      snapshotSyncedAtMs: timestampMs(link.snapshot.syncedAt),
      linkedAtMs: timestampMs(link.linkedAt),
    };
    const existing = candidates.get(key);
    if (existing === undefined || isFresherCandidate(existing, next)) {
      candidates.set(key, next);
    }
  };

  for (const link of activeLinks) addLink(link);
  for (const thread of input.projectThreads ?? []) {
    if (
      thread.environmentId !== input.environmentId ||
      thread.projectId !== input.projectId ||
      thread.pullRequests === undefined ||
      thread.pullRequests.length === 0
    ) {
      continue;
    }
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      addLink(link);
    }
  }

  const query = input.query.trim();
  const isNumeric = /^\d*$/u.test(query);
  // Compare numerically so a zero-padded query like "0042" still finds #42.
  const queryNumber = isNumeric && query.length > 0 ? Number(query) : Number.NaN;
  const isExactMatch = (candidate: RankedCandidate) => candidate.entry.number === queryNumber;
  const words = isNumeric
    ? []
    : foldPullRequestCompletionSearch(query).split(/\s+/u).filter(Boolean);

  const matching: RankedCandidate[] = [];
  for (const candidate of candidates.values()) {
    if (isNumeric) {
      if (isExactMatch(candidate) || String(candidate.entry.number).includes(query)) {
        matching.push(candidate);
      }
      continue;
    }
    const { entry } = candidate;
    const text = foldPullRequestCompletionSearch(
      `#${entry.number} ${entry.title} ${entry.repository} ${entry.headBranch} ${entry.baseBranch}`,
    );
    if (words.every((word) => text.includes(word))) {
      matching.push(candidate);
    }
  }

  // Hermes has no ES2023 array methods, so sort a fresh array.
  return matching
    .sort(
      (left, right) =>
        (isNumeric ? Number(isExactMatch(right)) - Number(isExactMatch(left)) : 0) ||
        Number(right.isActiveThread) - Number(left.isActiveThread) ||
        timestampMs(right.entry.updatedAt) - timestampMs(left.entry.updatedAt),
    )
    .slice(0, input.limit)
    .map((candidate) => candidate.entry);
}
