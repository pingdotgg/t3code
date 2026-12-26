import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  observePullRequestMergeByChecks,
  observePullRequestStatus,
  type ObservedPullRequestStatus,
  reconcileThreadPullRequestSnapshots,
  withThreadPullRequestsMergedByChecks,
} from "@t3tools/client-runtime/state/pull-requests";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useCallback } from "react";

import { appAtomRegistry } from "./registry.ts";

const MAX_OBSERVATIONS = 500;
const NO_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];

type Observations = ReadonlyMap<string, ObservedPullRequestStatus>;

// Keyed by the host's own URL, so checkout selectors and linked references meet on one entry.
const pullRequestObservationsAtom = Atom.make<Observations>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pull-request-observations"),
);

const observationKey = (
  environmentId: EnvironmentId,
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) => JSON.stringify([environmentId, threadPullRequestKeyOf(link)]);

// Only the merges that checks reported: a mounted thread row wakes for those and no other answer.
const pullRequestsMergedByChecksAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pull-requests-merged-by-checks"),
);

function remember<V>(
  current: ReadonlyMap<string, V>,
  key: string,
  value: V,
): ReadonlyMap<string, V> {
  const next = new Map(current);
  next.delete(key);
  next.set(key, value);
  for (const oldest of next.keys()) {
    if (next.size <= MAX_OBSERVATIONS) break;
    next.delete(oldest);
  }
  return next;
}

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
    const observed = observe(previous);
    return observed === previous ? current : remember(current, key, observed);
  });
}

/** Records a host answer so linked rows and badges show it over an older saved link. */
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

/**
 * Whether checks saw one of these links merged, for a mounted thread row: it re-renders the row
 * only when that answer changes, and for no other host answer.
 */
export function useSomePullRequestMergedByChecks(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): boolean {
  return useAtomValue(
    pullRequestsMergedByChecksAtom,
    (merged) =>
      merged.size !== 0 &&
      links !== undefined &&
      links.some((link) => merged.has(observationKey(environmentId, link))),
  );
}

// Returns `links` itself when nothing applies, so callers keep their identity checks.
function reconcile(
  observations: Observations,
  environmentId: EnvironmentId | null,
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  return environmentId === null || observations.size === 0 || links.length === 0
    ? links
    : reconcileThreadPullRequestSnapshots(links, (link) =>
        observations.get(observationKey(environmentId, link)),
      );
}

/**
 * The links with each saved snapshot overlaid by any newer host answer, as held right now. With
 * `mergedByChecks`, a merge that checks saw is applied after that: applied to the saved snapshot
 * first, merged would outrank a newer answer's title.
 */
export function reconciledThreadPullRequests(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
  mergedByChecks = false,
): ReadonlyArray<ThreadPullRequestLink> {
  const reconciled = reconcile(
    appAtomRegistry.get(pullRequestObservationsAtom),
    environmentId,
    links ?? NO_LINKS,
  );
  if (!mergedByChecks) return reconciled;
  const merged = appAtomRegistry.get(pullRequestsMergedByChecksAtom);
  return withThreadPullRequestsMergedByChecks(reconciled, (link) =>
    merged.has(observationKey(environmentId, link)),
  );
}

/** Like `reconciledThreadPullRequests`, re-rendering when an answer changes one of these links. */
export function useReconciledThreadPullRequests(
  environmentId: EnvironmentId | null,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  const held = links ?? NO_LINKS;
  // A stable selector: useAtomValue re-runs a new one on every snapshot read, and an overlay
  // would then be a new array each time.
  const select = useCallback(
    (observations: Observations) => reconcile(observations, environmentId, held),
    [environmentId, held],
  );
  return useAtomValue(pullRequestObservationsAtom, select);
}
