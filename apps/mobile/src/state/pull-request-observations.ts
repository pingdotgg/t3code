import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  newestPullRequestSummary,
  nextObservedPullRequestStatus,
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

/** Records a host answer so linked rows, counts and badges show it over an older saved link. */
export function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  summary: PullRequestSummary,
): void {
  const link = sourceControlClients.parseChangeRequestUrl(summary.url)?.link;
  if (link === undefined) return;
  const key = observationKey(environmentId, link);
  registry.update(pullRequestObservationsAtom, (current) => {
    const held = current.get(key);
    const next = nextObservedPullRequestStatus(held, summary);
    return next === held ? current : rememberBounded(current, key, next, MAX_OBSERVATIONS);
  });
}

/** `summary` with any newer host answer for the same pull request laid over it. */
export function useReconciledPullRequestSummary(
  environmentId: EnvironmentId | null,
  summary: PullRequestSummary | undefined,
): PullRequestSummary | undefined {
  const link =
    summary === undefined
      ? undefined
      : sourceControlClients.parseChangeRequestUrl(summary.url)?.link;
  const key =
    environmentId === null || link === undefined ? null : observationKey(environmentId, link);
  // Selects one entry, so answers for other pull requests do not re-render the row.
  const observed = useAtomValue(pullRequestObservationsAtom, (observations) =>
    key === null ? undefined : observations.get(key),
  );
  return summary === undefined || observed === undefined
    ? summary
    : (newestPullRequestSummary({ ...summary, ...observed }, summary) ?? summary);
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
