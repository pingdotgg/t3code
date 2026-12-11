import { useAtomValue } from "@effect/atom-react";
import { mayAnswerAt } from "@t3tools/client-runtime/thread-pull-requests";
import { resolvePullRequestDetailChecks } from "@t3tools/client-runtime/pull-request-checks";
import { pullRequestPendingEditsFor } from "@t3tools/client-runtime/state/pull-requests";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type PullRequestActivity,
  type PullRequestListEntry,
  type PullRequestRef,
  type ProjectId,
} from "@t3tools/contracts";
import { useState } from "react";

import { usePullRequestChecksRefresh } from "~/hooks/usePullRequestChecksRefresh";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import {
  newestDisplayedPullRequestSummary,
  newestPullRequestSummary,
  pullRequestEnvironment,
  pullRequestListEntryToSummary,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import {
  readPullRequestDetailSnapshot,
  resolveDisplayedPullRequestDetail,
  samePullRequestReadExceptStamps,
} from "./pullRequestDetail.logic";

// Query atoms key on JSON order, so the panel and the row prefetch must build the ref here.
export function pullRequestPanelReference(target: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly host?: string | undefined;
}): PullRequestRef {
  return {
    projectId: target.projectId,
    repository: target.repository,
    number: target.number,
    ...(target.host ? { host: target.host } : {}),
  };
}

const internedReferences = new Map<string, PullRequestRef>();

/**
 * One object per pull request reference. Parents rebuild the reference on unrelated updates, and
 * every comment's reaction bar, form and resolve button closes over it.
 */
export function internPullRequestReference(reference: PullRequestRef): PullRequestRef {
  const key = JSON.stringify([
    reference.projectId,
    reference.host ?? null,
    reference.repository,
    reference.number,
    reference.expectedAccountId ?? null,
    reference.allowStale ?? null,
  ]);
  const interned = internedReferences.get(key);
  if (interned !== undefined) return interned;
  // Losing old entries only costs those pull requests one extra render.
  if (internedReferences.size >= 500) internedReferences.clear();
  internedReferences.set(key, reference);
  return reference;
}

export function pullRequestRefKey(reference: PullRequestRef) {
  return `${reference.projectId}:${reference.host ?? ""}:${reference.repository}#${reference.number}`;
}

/**
 * Loads a pull request's detail and activity and merges them, with the snapshot cache, the shared
 * summary and the list row, into the detail the panel shows.
 */
export function usePullRequestDetail(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  listEntry: PullRequestListEntry | null,
  options?: {
    readonly loadActivity?: boolean;
    /** The address opened. Answers from another web port of its host are not shown. */
    readonly url?: string | undefined;
  },
) {
  const loadActivity = options?.loadActivity ?? true;
  const address = options?.url;
  const scopeKey = `${environmentId}:${pullRequestRefKey(reference)}`;
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const detailQuery = useEnvironmentQuery(
    pullRequestEnvironment.detail({ environmentId, input: { ...reference, allowStale: false } }),
  );
  const answeredElsewhere =
    detailQuery.data !== null && !mayAnswerAt(address, detailQuery.data.url);
  const answered = answeredElsewhere ? null : detailQuery.data;
  const activityQuery = useEnvironmentQuery(
    loadActivity ? pullRequestEnvironment.activity({ environmentId, input: reference }) : null,
  );
  const serverConfigs = useServerConfigs();
  const supportsChecks =
    serverConfigs.get(environmentId)?.environment.capabilities.pullRequestChecks === true;
  const checksQuery = useEnvironmentQuery(
    supportsChecks && answered !== null
      ? pullRequestEnvironment.checks({ environmentId, input: reference })
      : null,
  );
  const liveDetail = resolvePullRequestDetailChecks(
    answered,
    checksQuery.data,
    checksQuery.dataUpdatedAt >= detailQuery.dataUpdatedAt,
  );
  usePullRequestChecksRefresh({
    refresh: () => {
      if (!checksQuery.isPending && !detailQuery.isPending) checksQuery.refresh();
    },
    enabled:
      liveDetail?.state === "open" &&
      supportsChecks &&
      !(checksQuery.isSuccess && checksQuery.data === null),
    key: `workspace-pr-checks:${environmentId}:${reference.projectId}:${reference.host}:${reference.repository}:${reference.number}`,
    checks: liveDetail?.checks ?? [],
  });
  const [cachedDetail, setCachedDetail] = useState(() =>
    readPullRequestDetailSnapshot(
      typeof window === "undefined" ? undefined : window.localStorage,
      environmentId,
      reference,
    ),
  );
  const [cachedDetailKey, setCachedDetailKey] = useState(scopeKey);
  if (cachedDetailKey !== scopeKey) {
    setCachedDetailKey(scopeKey);
    setCachedDetail(
      detailQuery.data ??
        readPullRequestDetailSnapshot(
          typeof window === "undefined" ? undefined : window.localStorage,
          environmentId,
          reference,
        ),
    );
  } else if (detailQuery.data !== null && detailQuery.data !== cachedDetail) {
    setCachedDetail(detailQuery.data);
  }
  const observedSummary = useSharedPullRequestSummary(environmentId, reference, {
    restoreDetail: true,
    url: address,
  });
  const pendingEdits = useAtomValue(pullRequestPendingEditsFor(environmentId, reference));
  // Retain loaded activity for the same PR when reads defer (e.g. backgrounded thread) so open editors stay mounted.
  const [retainedActivity, setRetainedActivity] = useState<{
    readonly key: string;
    readonly data: PullRequestActivity | null;
  }>(() => ({ key: scopeKey, data: activityQuery.data }));
  const currentRetainedActivity = retainedActivity.key === scopeKey ? retainedActivity.data : null;
  if (retainedActivity.key !== scopeKey) {
    setRetainedActivity({ key: scopeKey, data: activityQuery.data });
  } else if (activityQuery.data !== null && activityQuery.data !== retainedActivity.data) {
    setRetainedActivity({ key: scopeKey, data: activityQuery.data });
  }
  const activity = activityQuery.data ?? currentRetainedActivity;
  const resolvedCoreDetail = resolveDisplayedPullRequestDetail({
    live: liveDetail,
    cached: cachedDetail !== null && mayAnswerAt(address, cachedDetail.url) ? cachedDetail : null,
    reference,
  });
  // Every hook runs above this line: a hook between the merge and the panel's plain readers of
  // `detail` would cost it its cache scope.
  const listSummary =
    listEntry === null || !mayAnswerAt(address, listEntry.url)
      ? null
      : pullRequestListEntryToSummary(listEntry);
  // The row can come from the page's stored snapshot, which no answer has published yet.
  const sharedSummary = newestDisplayedPullRequestSummary(
    resolvedCoreDetail,
    liveDetail === null,
    newestPullRequestSummary(listSummary, observedSummary),
    reference,
    pendingEdits,
  );
  const coreDetail =
    resolvedCoreDetail === null || sharedSummary === null || sharedSummary === resolvedCoreDetail
      ? resolvedCoreDetail
      : {
          ...resolvedCoreDetail,
          title: sharedSummary.title,
          state: sharedSummary.state,
          headBranch: sharedSummary.headBranch,
          baseBranch: sharedSummary.baseBranch,
          updatedAt: sharedSummary.updatedAt,
          author: sharedSummary.author ?? resolvedCoreDetail.author,
          additions: sharedSummary.additions ?? resolvedCoreDetail.additions,
          deletions: sharedSummary.deletions ?? resolvedCoreDetail.deletions,
          changedFiles: sharedSummary.changedFiles ?? resolvedCoreDetail.changedFiles,
          mergeability: sharedSummary.mergeability ?? resolvedCoreDetail.mergeability,
          closedAt:
            sharedSummary.closedAt === undefined
              ? resolvedCoreDetail.closedAt
              : sharedSummary.closedAt,
          mergedAt:
            sharedSummary.mergedAt === undefined
              ? resolvedCoreDetail.mergedAt
              : sharedSummary.mergedAt,
          isDraft: sharedSummary.isDraft ?? resolvedCoreDetail.isDraft,
        };
  const detail =
    coreDetail === null
      ? null
      : {
          ...coreDetail,
          capabilities: canWriteSourceControl
            ? coreDetail.capabilities
            : {
                ...coreDetail.capabilities,
                reactions: false,
                edit: { changeRequest: false, comment: false },
              },
          viewerPermissions: canWriteSourceControl
            ? coreDetail.viewerPermissions
            : {
                ...coreDetail.viewerPermissions,
                actions: [],
                comment: false,
                resolve: false,
                verdicts: [],
                requestReviewers: false,
                updateMethods: [],
                labels: false,
              },
          author: activity?.author ?? coreDetail.author,
          reviewers: activity?.reviewers ?? coreDetail.reviewers,
          comments: activity?.comments ?? [],
          commentCount: Math.max(
            activity?.commentCount ?? 0,
            new Set([
              ...(activity?.comments.map((comment) => comment.id) ?? []),
              ...(activity?.reviewThreads.flatMap((thread) =>
                thread.comments.map((comment) => comment.id),
              ) ?? []),
            ]).size,
          ),
          commentsTruncated: activity?.commentsTruncated ?? false,
          reviewThreads: activity?.reviewThreads ?? [],
          ...(activity?.reviewThreadsTruncated === undefined
            ? {}
            : { reviewThreadsTruncated: activity.reviewThreadsTruncated }),
          ...(activity?.overviewThreads === undefined
            ? {}
            : { overviewThreads: activity.overviewThreads }),
          commits: activity?.commits ?? [],
          reactions: activity?.reactions ?? [],
        };
  // Keep the shown detail through refreshes that only restamp it, so the panel's tree can skip
  // re-rendering. Code that orders local edits against observations reads `observedAt` instead.
  const [shownDetail, setShownDetail] = useState(detail);
  const stableDetail =
    detail !== shownDetail && samePullRequestReadExceptStamps(shownDetail, detail)
      ? shownDetail
      : detail;
  if (stableDetail !== shownDetail) setShownDetail(stableDetail);
  return {
    canWriteSourceControl,
    detailQuery,
    activityQuery,
    activity,
    sharedSummary,
    coreDetail,
    detail: stableDetail,
    answeredElsewhere,
    observedAt: detail?.observedAt,
  };
}
