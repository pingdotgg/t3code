import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createLinkedPullRequestSummaryAtomFamily,
  pullRequestDetailToVcsStatus,
} from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentId, PullRequestSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { use, useMemo } from "react";

import type { MessageResolver } from "../i18n/messages";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import {
  observePullRequestSummary,
  useReconciledThreadPullRequests,
} from "./pull-request-observations";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";
import { ThreadPrDemandContext } from "./thread-pr-demand";
import {
  knownPullRequestSummary,
  rememberBounded,
  resolveThreadPrSource,
  presentThreadPr,
  type ThreadPrPresentation,
} from "./thread-pr-presentation";

const MAX_PULL_REQUEST_SNAPSHOTS = 500;

// One bounded cache survives row virtualization (the summary query is dropped once idle) without
// retaining one live atom for every pull request ever seen.
const pullRequestSnapshotsAtom = Atom.make<ReadonlyMap<string, PullRequestSummary>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:thread-pr-snapshots"),
);

function snapshotKey(
  environmentId: EnvironmentId,
  reference: { readonly projectId: string; readonly repository: string; readonly number: number },
): string {
  return JSON.stringify([
    environmentId,
    reference.projectId,
    reference.repository,
    reference.number,
  ]);
}

const pullRequestSummaryAtom = createLinkedPullRequestSummaryAtomFamily(
  connectionAtomRuntime,
  undefined,
  ({ environmentId, input }, summary, registry) =>
    Effect.sync(() => {
      observePullRequestSummary(registry, environmentId, summary);
      registry.update(pullRequestSnapshotsAtom, (current) =>
        rememberBounded(
          current,
          snapshotKey(environmentId, input),
          summary,
          MAX_PULL_REQUEST_SNAPSHOTS,
        ),
      );
    }),
);

export { type ThreadPr, type ThreadPrPresentation } from "./thread-pr-presentation";

/** Seeds a pull request page with a summary already in memory, never another pull request's. */
export function withKnownPullRequestSummary<
  Params extends { readonly host?: string; readonly repository: string; readonly number: number },
>(params: Params) {
  const initialSummary =
    params.host === undefined
      ? undefined
      : knownPullRequestSummary(
          { host: params.host, repository: params.repository, number: params.number },
          appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
          appAtomRegistry.get(pullRequestSnapshotsAtom).values(),
        );
  return initialSummary === undefined ? params : { ...params, initialSummary };
}

const EMPTY_PULL_REQUESTS: ReadonlyArray<never> = [];
const NO_SERVER_CONFIG_ATOM = Atom.make<unknown>(null);
const EMPTY_SNAPSHOTS_ATOM = Atom.make<ReadonlyMap<string, PullRequestSummary>>(new Map());
const EMPTY_PR_SUMMARY_ATOM: Atom.Atom<AsyncResult.AsyncResult<PullRequestSummary, unknown>> =
  Atom.make<AsyncResult.AsyncResult<PullRequestSummary, unknown>>(AsyncResult.initial(false));

const selectSupportsLinks = (config: unknown) => config !== null;

export function useThreadPr(
  thread: EnvironmentThreadShell | null,
  providedResolve?: MessageResolver,
): ThreadPrPresentation | null {
  const demand = use(ThreadPrDemandContext);
  const fallbackResolve = useMessages();
  const resolve = providedResolve ?? fallbackResolve;
  const hasCandidate =
    thread !== null &&
    (thread.pullRequests.length > 0 ||
      thread.linkedPullRequest != null ||
      thread.branchPullRequest != null);
  const supportsLinks = useAtomValue(
    hasCandidate ? serverEnvironment.configValueAtom(thread.environmentId) : NO_SERVER_CONFIG_ATOM,
    selectSupportsLinks,
  );
  const pullRequests = useReconciledThreadPullRequests(
    hasCandidate ? thread.environmentId : null,
    hasCandidate ? thread.pullRequests : EMPTY_PULL_REQUESTS,
  );
  const { linkedPresentation, pullRequestRef } = useMemo(
    () =>
      !hasCandidate
        ? { linkedPresentation: null, pullRequestRef: null }
        : resolveThreadPrSource(
            {
              pullRequests,
              linkedPullRequest: thread.linkedPullRequest,
              branchPullRequest: thread.branchPullRequest,
            },
            supportsLinks,
            resolve,
          ),
    [hasCandidate, pullRequests, thread, supportsLinks, resolve],
  );
  const key =
    !hasCandidate || pullRequestRef === null
      ? null
      : snapshotKey(thread.environmentId, pullRequestRef);
  // Select this row's entry so answers for other pull requests do not re-render it.
  const snapshot = useAtomValue(
    key === null ? EMPTY_SNAPSHOTS_ATOM : pullRequestSnapshotsAtom,
    (current) => (key === null ? undefined : current.get(key)),
  );
  const pullRequestSummaryResult = useAtomValue(
    !hasCandidate || pullRequestRef === null || !demand
      ? EMPTY_PR_SUMMARY_ATOM
      : pullRequestSummaryAtom({
          environmentId: thread.environmentId,
          input: {
            projectId: pullRequestRef.projectId,
            repository: pullRequestRef.repository,
            number: pullRequestRef.number,
          },
        }),
  );
  const summaryData = AsyncResult.getOrElse(pullRequestSummaryResult, () => null);
  const summary = !hasCandidate || pullRequestRef === null ? undefined : (summaryData ?? snapshot);
  // Rows pass `pr` into callbacks; a fresh object per render would invalidate them.
  const summaryPresentation =
    summary === undefined
      ? null
      : presentThreadPr(
          pullRequestDetailToVcsStatus(summary),
          {
            kind: summary.provider,
            name: summary.provider,
            baseUrl: "",
          },
          resolve,
        );
  return linkedPresentation ?? summaryPresentation;
}
