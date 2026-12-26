import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  comparePullRequestSummaries,
  newestThreadPullRequestStatus,
  pullRequestPendingEditsFor,
  reconcileThreadPullRequestSnapshots,
  withNewerPullRequestDraft,
  type ObservedPullRequestStatus,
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
import { useMemo, useState } from "react";

import { appAtomRegistry } from "./atom-registry";
import { environmentShell } from "./shell";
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
  const { state, isDraft, title, updatedAt, observedAt } = summary;
  registry.update(pullRequestObservationsAtom, (current) => {
    const previous = current.get(key);
    // A late answer read before a merge must not reopen it.
    return previous !== undefined && comparePullRequestSummaries(previous, summary) < 0
      ? current
      : rememberBounded(
          current,
          key,
          { state, isDraft, title, updatedAt, observedAt },
          MAX_OBSERVATIONS,
        );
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

/** The newest status held for the pull request at `url`: a thread's saved link or a host answer. */
function newestKnownPullRequestStatus(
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
