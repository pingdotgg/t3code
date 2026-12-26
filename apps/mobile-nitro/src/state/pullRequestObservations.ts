import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  comparePullRequestSummaries,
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

const MAX_OBSERVATIONS = 500;
const NO_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];

type Observations = ReadonlyMap<string, ObservedPullRequestStatus>;

// Keyed by the host's own URL, so checkout selectors and linked references meet on one entry.
const pullRequestObservationsAtom = Atom.make<Observations>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pull-request-observations"),
);

// Most list rows link no pull request, so they must not wake on every answer.
const noObservationsAtom = Atom.make<Observations>(new Map());

const observationKey = (
  environmentId: EnvironmentId,
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) => JSON.stringify([environmentId, threadPullRequestKeyOf(link)]);

/** Records a host answer so linked rows and badges show it over an older saved link. */
export function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  summary: PullRequestSummary,
): void {
  const link = sourceControlClients.parseChangeRequestUrl(summary.url)?.link;
  if (link === undefined) return;
  const key = observationKey(environmentId, link);
  const { state, isDraft, title, updatedAt } = summary;
  registry.update(pullRequestObservationsAtom, (current) => {
    const previous = current.get(key);
    // A late answer read before a merge must not reopen it.
    if (previous !== undefined && comparePullRequestSummaries(previous, summary) < 0) {
      return current;
    }
    const next = new Map(current);
    next.delete(key);
    next.set(key, { state, isDraft, title, updatedAt });
    for (const oldest of next.keys()) {
      if (next.size <= MAX_OBSERVATIONS) break;
      next.delete(oldest);
    }
    return next;
  });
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

/** The thread's links with each saved snapshot overlaid by any newer host answer. */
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
  return useAtomValue(held.length === 0 ? noObservationsAtom : pullRequestObservationsAtom, select);
}
