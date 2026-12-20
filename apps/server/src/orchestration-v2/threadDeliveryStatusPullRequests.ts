import type { ThreadLinkedPullRequest, ThreadPullRequestLink } from "@t3tools/contracts";
import type { ThreadDeliveryStatusLinkedPullRequest } from "@t3tools/provider-core/server/textGeneration";

import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

export type PullRequestLifecycleState = "unsynced" | "draft" | "open" | "closed" | "merged";

export function pullRequestLifecycleState(link: ThreadPullRequestLink): PullRequestLifecycleState {
  if (link.snapshot === null) return "unsynced";
  if (link.snapshot.state === "open" && link.snapshot.isDraft) return "draft";
  return link.snapshot.state;
}

export function pullRequestStateMapOf(
  links: ReadonlyArray<ThreadPullRequestLink>,
): Map<string, PullRequestLifecycleState> {
  const states = new Map<string, PullRequestLifecycleState>();
  for (const link of visibleThreadPullRequests(links)) {
    states.set(threadPullRequestKeyOf(link), pullRequestLifecycleState(link));
  }
  return states;
}

/**
 * Canonical signature of visible linked PRs that have a synced snapshot. Unsynced links
 * (`snapshot === null`) are omitted so linking a PR waits for its first snapshot before classifying.
 */
export function resolvedPullRequestStateSignature(
  states: ReadonlyMap<string, PullRequestLifecycleState>,
): string {
  const entries: Array<string> = [];
  for (const [key, state] of states) {
    if (state === "unsynced") continue;
    entries.push(`${key}=${state}`);
  }
  entries.sort();
  return entries.join("\n");
}

export function resolvedPullRequestStateSignatureOfLinks(
  links: ReadonlyArray<ThreadPullRequestLink>,
): string {
  return resolvedPullRequestStateSignature(pullRequestStateMapOf(links));
}

export function linkedPullRequestsForClassification(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): ReadonlyArray<ThreadDeliveryStatusLinkedPullRequest> {
  return visibleThreadPullRequests(threadPullRequestsOf(thread)).map((link) => {
    const snapshot = link.snapshot;
    if (snapshot === null) {
      return {
        repository: link.repository,
        number: link.number,
        state: "unknown" as const,
      };
    }
    return {
      repository: link.repository,
      number: link.number,
      title: snapshot.title,
      state: snapshot.state,
      isDraft: snapshot.isDraft,
      ...(snapshot.reviewDecision === undefined ? {} : { reviewDecision: snapshot.reviewDecision }),
      ...(snapshot.checksState === undefined ? {} : { checksState: snapshot.checksState }),
      ...(snapshot.mergedAt === undefined ? {} : { mergedAt: snapshot.mergedAt }),
      ...(snapshot.closedAt === undefined ? {} : { closedAt: snapshot.closedAt }),
      ...(snapshot.updatedAt === undefined ? {} : { updatedAt: snapshot.updatedAt }),
      syncedAt: snapshot.syncedAt,
    };
  });
}
