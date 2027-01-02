import { useAtomValue } from "@effect/atom-react";
import { pullRequestCheckCapabilities } from "@t3tools/client-runtime/pull-request-checks";
import {
  canEditPullRequestChangeRequest,
  canEditPullRequestComment,
  canEditPullRequestMaintainerEdits,
  canResolvePullRequestThread,
} from "@t3tools/client-runtime/pull-request-editing";
import {
  canReactPullRequestComment,
  canReactPullRequestDescription,
} from "@t3tools/client-runtime/pull-request-reactions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";

import { useMemo } from "react";

import { forgeEnvironmentsAtom, pullRequests } from "../../state/forge.ts";

export function usePullRequestConnected(environmentId: EnvironmentId) {
  return useAtomValue(
    forgeEnvironmentsAtom,
    (environments) =>
      environments.find((environment) => environment.environmentId === environmentId)?.connected ===
      true,
  );
}

/** apps/mobile's usePullRequestPermissions: what this device and account may change here. */
export function usePullRequestPermissions(
  environmentId: EnvironmentId,
  pr: PullRequestDetail | null,
) {
  const environment = useAtomValue(
    forgeEnvironmentsAtom,
    (environments) => environments.find((entry) => entry.environmentId === environmentId) ?? null,
  );
  const connected = environment?.connected === true;
  const serverCapabilities =
    environment === null
      ? undefined
      : {
          pullRequestCheckLogs: environment.pullRequestCheckLogs,
          pullRequestRerunChecks: environment.pullRequestRerunChecks,
        };
  const canWrite = useAtomValue(pullRequests.runAction.permissionAtom(environmentId));
  const canRerunChecksScope = useAtomValue(pullRequests.rerunChecks.permissionAtom(environmentId));
  const { canReadCheckLogs, canRerunChecks } = pullRequestCheckCapabilities({
    detail: pr,
    serverCapabilities,
    canRerunScope: canRerunChecksScope,
    connected,
  });
  const canComment = useAtomValue(pullRequests.comment.permissionAtom(environmentId));
  const canReview = useAtomValue(pullRequests.submitReview.permissionAtom(environmentId));
  const canReply = useAtomValue(pullRequests.replyToThread.permissionAtom(environmentId));
  const canResolve = useAtomValue(pullRequests.setThreadResolution.permissionAtom(environmentId));
  const canUpdate = useAtomValue(pullRequests.update.permissionAtom(environmentId));
  const canUpdateComment = useAtomValue(pullRequests.updateComment.permissionAtom(environmentId));
  const canSetLabels = useAtomValue(pullRequests.setLabels.permissionAtom(environmentId));
  const canSetReaction = useAtomValue(pullRequests.setReaction.permissionAtom(environmentId));
  const canRequestReviewers = useAtomValue(
    pullRequests.requestReviewers.permissionAtom(environmentId),
  );
  return useMemo(
    () => ({
      connected,
      canInlineComment:
        connected &&
        canReview &&
        pr?.state === "open" &&
        pr.capabilities.review.inlineComment &&
        pr.viewerPermissions.comment &&
        pr.capabilities.review.verdicts.some((verdict) =>
          pr.viewerPermissions.verdicts.includes(verdict),
        ),
      canReply:
        connected &&
        canReply &&
        pr?.capabilities.review.reply === true &&
        pr.viewerPermissions.comment,
      canResolve:
        connected &&
        canResolve &&
        pr?.capabilities.review.resolve === true &&
        pr.viewerPermissions.resolve,
      canResolveThread: (thread: Pick<PullRequestReviewThread, "canResolve">) =>
        connected &&
        canResolve &&
        pr?.capabilities.review.resolve === true &&
        canResolvePullRequestThread(pr, thread),
      canWrite: connected && canWrite,
      canEditChangeRequest:
        connected && canUpdate && pr !== null && canEditPullRequestChangeRequest(pr),
      canEditMaintainerEdits:
        connected && canUpdate && pr !== null && canEditPullRequestMaintainerEdits(pr),
      canEditComment: (comment: Pick<PullRequestComment, "author" | "canEdit" | "kind">) =>
        connected && canUpdateComment && pr !== null && canEditPullRequestComment(pr, comment),
      canComment:
        connected &&
        canComment &&
        pr?.capabilities.comment === true &&
        pr.viewerPermissions.comment,
      canEditLabels:
        connected &&
        canSetLabels &&
        pr?.capabilities.labels === true &&
        pr.viewerPermissions.labels !== false,
      canSetLabels,
      canReact: connected && canSetReaction && pr !== null && canReactPullRequestDescription(pr),
      canReactComment: (comment: Pick<PullRequestComment, "kind">) =>
        connected && canSetReaction && pr !== null && canReactPullRequestComment(pr, comment),
      canRequestReviewers:
        connected &&
        canRequestReviewers &&
        pr?.state === "open" &&
        pr.capabilities.reviewers.request &&
        pr.viewerPermissions.requestReviewers,
      canReadCheckLogs,
      canRerunChecks,
      canUpdate,
      verdicts:
        connected && canReview && pr?.state === "open"
          ? pr.capabilities.review.verdicts.filter((verdict) =>
              pr.viewerPermissions.verdicts.includes(verdict),
            )
          : [],
    }),
    [
      canComment,
      canReadCheckLogs,
      canReply,
      canRequestReviewers,
      canRerunChecks,
      canResolve,
      canReview,
      canSetLabels,
      canSetReaction,
      canUpdate,
      canUpdateComment,
      canWrite,
      connected,
      pr,
    ],
  );
}

export type PullRequestPermissions = ReturnType<typeof usePullRequestPermissions>;
