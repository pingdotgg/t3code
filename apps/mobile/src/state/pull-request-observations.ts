import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  indexSavedPullRequestStatuses,
  pullRequestListEntryKey,
  reconcileThreadPullRequestSnapshots,
  recordPullRequestObservation,
  type ObservedPullRequestStatus,
  type SavedPullRequestStatuses,
} from "@t3tools/client-runtime/state/pull-requests";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentThreadShells } from "./threads";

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
  registry.update(pullRequestObservationsAtom, (current) =>
    recordPullRequestObservation(current, key, summary, MAX_OBSERVATIONS),
  );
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

/** Every thread's saved links by pull request, for list rows that no host read has refreshed. */
export const savedPullRequestStatusesAtom = Atom.make((get) =>
  indexSavedPullRequestStatuses(
    get(environmentThreadShells.threadShellsAtom),
    (thread, link) => observationKey(thread.environmentId, link),
    Option.getOrNull(get.self<SavedPullRequestStatuses>()),
  ),
);

export const savedPullRequestStatusOf = (
  statuses: SavedPullRequestStatuses,
  environmentId: EnvironmentId,
  entry: PullRequestListEntry,
) => statuses.byKey.get(JSON.stringify([environmentId, pullRequestListEntryKey(entry)]));
