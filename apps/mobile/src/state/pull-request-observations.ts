import { useAtomValue } from "@effect/atom-react";
import { createPullRequestObservations } from "@t3tools/client-runtime/state/pull-request-observations";
import {
  pullRequestPendingEditsFor,
  withNewerPullRequestDraft,
} from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestRef,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { useMemo } from "react";

import { environmentShell } from "./shell";

const observations = createPullRequestObservations(environmentShell.stateValueAtom);
const { newestPullRequestDraftAtom, pullRequestObservationsAtom, reconcileObservedPullRequests } =
  observations;
export const { observeAcceptedDraft, observePullRequestSummary, withKnownPullRequestDrafts } =
  observations;

/** The thread's links with each saved snapshot overlaid by any newer host answer. */
export function useReconciledThreadPullRequests(
  environmentId: EnvironmentId | null,
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  return useAtomValue(
    pullRequestObservationsAtom,
    reconcileObservedPullRequests(environmentId, links),
  );
}

/**
 * What a pull request screen shows, the `seed` it opened with and then its `detail`, with the
 * draft flag of a newer saved link or host answer, except while the user is changing that flag.
 */
export function useNewerPullRequestDraft<
  Seed extends PullRequestListEntry | PullRequestSummary | null | undefined,
>(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  seed: Seed,
  detail: PullRequestDetail | null,
) {
  const url = (detail ?? seed)?.url;
  const pendingEdits = pullRequestPendingEditsFor(environmentId, reference);
  const newest = useAtomValue(
    useMemo(
      () => newestPullRequestDraftAtom(environmentId, url, pendingEdits),
      [environmentId, url, pendingEdits],
    ),
  );
  return {
    seed: useMemo(() => seed && withNewerPullRequestDraft(seed, newest), [seed, newest]),
    detail: useMemo(() => detail && withNewerPullRequestDraft(detail, newest), [detail, newest]),
  };
}
