import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createLinkedPullRequestSummaryAtomFamily,
  pullRequestDetailToVcsStatus,
} from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { use, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import {
  observePullRequestSummary,
  useReconciledThreadPullRequests,
} from "./pull-request-observations";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";
import { useEnvironmentQuery } from "./query";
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
  Params extends {
    readonly environmentId: string;
    readonly host?: string;
    readonly repository: string;
    readonly number: number;
  },
>(params: Params) {
  // Only the destination environment's readings: the page orders them against that server's
  // detail by read time, and two servers do not share a clock.
  const initialSummary =
    params.host === undefined
      ? undefined
      : knownPullRequestSummary(
          { host: params.host, repository: params.repository, number: params.number },
          appAtomRegistry
            .get(environmentThreadShells.threadShellsAtom)
            .filter((thread) => thread.environmentId === params.environmentId),
          Array.from(appAtomRegistry.get(pullRequestSnapshotsAtom)).flatMap(([key, summary]) =>
            key.startsWith(`[${JSON.stringify(params.environmentId)},`) ? [summary] : [],
          ),
        );
  return initialSummary === undefined ? params : { ...params, initialSummary };
}

const EMPTY_PULL_REQUESTS: ReadonlyArray<never> = [];
const NO_SERVER_CONFIG_ATOM = Atom.make<unknown>(null);

export function useThreadPr(thread: EnvironmentThreadShell | null): ThreadPrPresentation | null {
  const demand = use(ThreadPrDemandContext);
  const resolve = useMessages();
  const supportsLinks = useAtomValue(
    thread === null
      ? NO_SERVER_CONFIG_ATOM
      : serverEnvironment.configValueAtom(thread.environmentId),
    (config) => config !== null,
  );
  const pullRequests = useReconciledThreadPullRequests(
    thread?.environmentId ?? null,
    thread?.pullRequests ?? EMPTY_PULL_REQUESTS,
  );
  const { linkedPresentation, pullRequestRef } = useMemo(
    () =>
      thread === null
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
    [pullRequests, thread, supportsLinks, resolve],
  );
  const key =
    thread === null || pullRequestRef === null
      ? null
      : snapshotKey(thread.environmentId, pullRequestRef);
  // Select this row's entry so answers for other pull requests do not re-render it.
  const snapshot = useAtomValue(pullRequestSnapshotsAtom, (current) =>
    key === null ? undefined : current.get(key),
  );
  const pullRequestSummary = useEnvironmentQuery(
    thread === null || pullRequestRef === null || !demand
      ? null
      : pullRequestSummaryAtom({
          environmentId: thread.environmentId,
          input: {
            projectId: pullRequestRef.projectId,
            repository: pullRequestRef.repository,
            number: pullRequestRef.number,
          },
        }),
  );
  const summary =
    thread === null || pullRequestRef === null ? undefined : (pullRequestSummary.data ?? snapshot);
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
