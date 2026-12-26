import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  observePullRequestMergeByChecks,
  observePullRequestStatus,
  reconcileThreadPullRequestSnapshots,
  type ObservedPullRequestStatus,
} from "@t3tools/client-runtime/state/pull-requests";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { rememberBounded } from "./thread-pr-presentation";

const MAX_OBSERVATIONS = 500;

// Keyed by the host's own URL, so checkout selectors and linked references meet on one entry.
const pullRequestObservationsAtom = Atom.make<ReadonlyMap<string, ObservedPullRequestStatus>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:pull-request-observations"));

const observationKey = (
  environmentId: EnvironmentId,
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) => JSON.stringify([environmentId, threadPullRequestKeyOf(link)]);

// Only the merges that checks reported: a badge drawn from a summary read wakes for those alone.
const pullRequestsMergedByChecksAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:pull-requests-merged-by-checks"),
);

function observationKeyOfUrl(environmentId: EnvironmentId, url: string): string | undefined {
  const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
  return link === undefined ? undefined : observationKey(environmentId, link);
}

function record(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  observe: (previous: ObservedPullRequestStatus | undefined) => ObservedPullRequestStatus,
): void {
  registry.update(pullRequestObservationsAtom, (current) => {
    const previous = current.get(key);
    const next = observe(previous);
    return next === previous ? current : rememberBounded(current, key, next, MAX_OBSERVATIONS);
  });
}

/** Records a host answer so linked rows, counts and badges show it over an older saved link. */
export function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  summary: PullRequestSummary,
): void {
  const key = observationKeyOfUrl(environmentId, summary.url);
  if (key !== undefined) {
    record(registry, key, (previous) => observePullRequestStatus(previous, summary));
  }
}

/** Records a merge that checks reported while the loaded `detail` still shows another state. */
export function observePullRequestMerge(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  detail: PullRequestSummary,
): void {
  const key = observationKeyOfUrl(environmentId, detail.url);
  if (key === undefined) return;
  record(registry, key, (previous) => observePullRequestMergeByChecks(previous, detail));
  registry.update(pullRequestsMergedByChecksAtom, (current) => {
    if (current.has(key)) return current;
    const next = new Set(current).add(key);
    for (const oldest of next) {
      if (next.size <= MAX_OBSERVATIONS) break;
      next.delete(oldest);
    }
    return next;
  });
}

/** Whether checks saw this pull request merged, for a badge whose summary read is older. */
export function usePullRequestMergedByChecks(
  environmentId: EnvironmentId | null,
  url: string | undefined,
): boolean {
  // The key is built only once a merge is held, so rows pay nothing for it before then.
  return useAtomValue(pullRequestsMergedByChecksAtom, (merged) => {
    if (merged.size === 0 || environmentId === null || url === undefined) return false;
    const key = observationKeyOfUrl(environmentId, url);
    return key !== undefined && merged.has(key);
  });
}

/** The thread's links with each saved snapshot overlaid by any newer host answer. */
export function useReconciledThreadPullRequests(
  environmentId: EnvironmentId | null,
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  // Returns `links` itself when nothing applies, so unrelated answers do not re-render rows.
  return useAtomValue(pullRequestObservationsAtom, (observations) =>
    environmentId === null || observations.size === 0
      ? links
      : reconcileThreadPullRequestSnapshots(links, (link) =>
          observations.get(observationKey(environmentId, link)),
        ),
  );
}
