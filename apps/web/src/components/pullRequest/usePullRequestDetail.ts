import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolvePullRequestDetailChecks } from "@t3tools/client-runtime/pull-request-checks";
import { pullRequestPendingEditsFor } from "@t3tools/client-runtime/state/pull-requests";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActivity,
  PullRequestListEntry,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { use, useEffect, useState } from "react";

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
  options?: { readonly loadActivity?: boolean },
) {
  const loadActivity = options?.loadActivity ?? true;
  const scopeKey = `${environmentId}:${pullRequestRefKey(reference)}`;
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const detailQuery = useEnvironmentQuery(
    pullRequestEnvironment.detail({ environmentId, input: { ...reference, allowStale: false } }),
  );
  const activityQuery = useEnvironmentQuery(
    loadActivity ? pullRequestEnvironment.activity({ environmentId, input: reference }) : null,
  );
  const serverConfigs = useServerConfigs();
  const supportsChecks =
    serverConfigs.get(environmentId)?.environment.capabilities.pullRequestChecks === true;
  const checksQuery = useEnvironmentQuery(
    supportsChecks && detailQuery.data !== null
      ? pullRequestEnvironment.checks({ environmentId, input: reference })
      : null,
  );
  const liveDetail = resolvePullRequestDetailChecks(
    detailQuery.data,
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
  });
  const registry = use(RegistryContext);
  // What this panel was opened from, a list row or the summary a thread shows: an open panel's
  // own poll follows the host from there.
  const openedWith = listEntry ?? observedSummary;
  const [opened, setOpened] = useState({ key: scopeKey, summary: openedWith });
  if (opened.key !== scopeKey) setOpened({ key: scopeKey, summary: openedWith });
  const openedFrom = opened.key === scopeKey ? opened.summary : openedWith;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the query runtime, outside React, what this panel was opened from, so a detail older than that is read again
  useEffect(() => {
    if (openedFrom !== null) {
      pullRequestEnvironment.openedFromRow(
        registry,
        { environmentId, input: reference },
        openedFrom,
      );
    }
  }, [environmentId, openedFrom, reference, registry]);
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
    cached: cachedDetail,
    reference,
  });
  // Every hook runs above this line: a hook between the merge and the panel's plain readers of
  // `detail` would cost it its cache scope.
  const listSummary = listEntry === null ? null : pullRequestListEntryToSummary(listEntry);
  // The row can come from the page's stored snapshot, which no answer has published yet.
  const sharedSummary = newestDisplayedPullRequestSummary(
    resolvedCoreDetail,
    liveDetail === null,
    newestPullRequestSummary(listSummary, observedSummary),
    reference,
    pendingEdits,
  );
  // `reviewDecision` stays the detail's: list and summary reads infer one from latest reviews,
  // which counts approvals GitHub ignores, while detail reads carry only GitHub's own verdict.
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
          currentApprovers: activity?.currentApprovers,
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
    observedAt: detail?.observedAt,
  };
}
