import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  observePullRequestMergeByChecks,
  observePullRequestStatus,
  type ObservedPullRequestStatus,
  reconcileThreadPullRequestSnapshots,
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

function record(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  summary: PullRequestSummary,
  observe: (previous: ObservedPullRequestStatus | undefined) => ObservedPullRequestStatus,
): void {
  const link = sourceControlClients.parseChangeRequestUrl(summary.url)?.link;
  if (link === undefined) return;
  const key = observationKey(environmentId, link);
  registry.update(pullRequestObservationsAtom, (current) => {
    const previous = current.get(key);
    const observed = observe(previous);
    if (observed === previous) return current;
    const next = new Map(current);
    next.delete(key);
    next.set(key, observed);
    for (const oldest of next.keys()) {
      if (next.size <= MAX_OBSERVATIONS) break;
      next.delete(oldest);
    }
    return next;
  });
}

/** Records a host answer so linked rows and badges show it over an older saved link. */
export function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  summary: PullRequestSummary,
): void {
  record(registry, environmentId, summary, (previous) =>
    observePullRequestStatus(previous, summary),
  );
}

/** Records a merge that checks reported while the loaded `detail` still shows another state. */
export function observePullRequestMerge(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  detail: PullRequestSummary,
): void {
  record(registry, environmentId, detail, (previous) =>
    observePullRequestMergeByChecks(previous, detail),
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

/** The links with each saved snapshot overlaid by any newer host answer, as held right now. */
export function reconciledThreadPullRequests(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  return reconcile(
    appAtomRegistry.get(pullRequestObservationsAtom),
    environmentId,
    links ?? NO_LINKS,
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
