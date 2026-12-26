import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  comparePullRequestSummaries,
  newestThreadPullRequestStatus,
  type ObservedPullRequestStatus,
  pullRequestPendingEditsFor,
  reconcileThreadPullRequestSnapshots,
  withNewerPullRequestDraft,
} from "@t3tools/client-runtime/state/pull-requests";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestDetail,
  PullRequestRef,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useCallback, useMemo, useState } from "react";

import { environmentShell } from "./environments.ts";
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

/** Records a host answer so linked rows and badges show it over an older saved link. */
export function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  summary: PullRequestSummary,
): void {
  const link = sourceControlClients.parseChangeRequestUrl(summary.url)?.link;
  if (link === undefined) return;
  const key = observationKey(environmentId, link);
  const { state, isDraft, title, updatedAt, observedAt } = summary;
  registry.update(pullRequestObservationsAtom, (current) => {
    const previous = current.get(key);
    // A late answer read before a merge must not reopen it.
    if (previous !== undefined && comparePullRequestSummaries(previous, summary) < 0) {
      return current;
    }
    const next = new Map(current);
    next.delete(key);
    next.set(key, { state, isDraft, title, updatedAt, observedAt });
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

/** The newest status held for the pull request at `url`: a thread's saved link or a host answer. */
export function newestKnownPullRequestStatus(
  environmentId: EnvironmentId,
  url: string,
): ObservedPullRequestStatus | undefined {
  const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
  if (link === undefined) return undefined;
  const shell = Option.getOrUndefined(
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot,
  );
  return newestThreadPullRequestStatus(
    link,
    shell?.threads ?? [],
    appAtomRegistry.get(pullRequestObservationsAtom).get(observationKey(environmentId, link)),
  );
}

/** The detail with a newer draft flag, until the user changes that flag here. */
export function useDetailWithNewerDraft(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  detail: PullRequestDetail | null,
): PullRequestDetail | null {
  const edits = useAtomValue(pullRequestPendingEditsFor(environmentId, reference));
  const [changedUrl, setChangedUrl] = useState<string | null>(null);
  // From the click on, the detail carries the user's change, which a link saved before it must
  // not undo.
  if (
    detail !== null &&
    changedUrl !== detail.url &&
    edits.some((edit) => edit.isDraft !== undefined)
  ) {
    setChangedUrl(detail.url);
  }
  // Looked up per detail answer: subscribing would walk every thread on every shell update.
  return useMemo(
    () =>
      detail === null || changedUrl === detail.url
        ? detail
        : withNewerPullRequestDraft(
            detail,
            newestKnownPullRequestStatus(environmentId, detail.url),
          ),
    [changedUrl, detail, environmentId],
  );
}
