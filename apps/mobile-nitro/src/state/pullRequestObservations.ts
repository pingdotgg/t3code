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
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useMemo } from "react";

import { environmentShell } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";

const NO_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];

const observations = createPullRequestObservations(environmentShell.stateValueAtom);
const { newestKnownPullRequestStatus, pullRequestObservationsAtom, reconcileObservedPullRequests } =
  observations;
export const { observeAcceptedDraft, observePullRequestSummary, withKnownPullRequestDrafts } =
  observations;

/** The links with each saved snapshot overlaid by any newer host answer, as held right now. */
export function reconciledThreadPullRequests(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  return reconcileObservedPullRequests(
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
    (current: Parameters<typeof reconcileObservedPullRequests>[0]) =>
      reconcileObservedPullRequests(current, environmentId, held),
    [environmentId, held],
  );
  return useAtomValue(pullRequestObservationsAtom, select);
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
  const known = useAtomValue(
    useMemo(
      () =>
        Atom.make(
          (get) =>
            url === undefined ? undefined : newestKnownPullRequestStatus(get, environmentId, url),
          // Every changed link rebuilds the saved statuses, and most are for other pull requests.
        ).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b))),
      [environmentId, url],
    ),
  );
  const edits = useAtomValue(pullRequestPendingEditsFor(environmentId, reference));
  // What is shown carries a change in flight. Once the host accepts it, `known` holds it too.
  const newest = edits.some((edit) => edit.isDraft !== undefined) ? undefined : known;
  return {
    seed: useMemo(() => seed && withNewerPullRequestDraft(seed, newest), [seed, newest]),
    detail: useMemo(() => detail && withNewerPullRequestDraft(detail, newest), [detail, newest]),
  };
}
