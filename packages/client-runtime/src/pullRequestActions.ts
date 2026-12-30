import type {
  PullRequestAction,
  PullRequestChecksState,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";

export type PullRequestActionSubject = Pick<
  PullRequestDetail,
  | "state"
  | "isDraft"
  | "mergeability"
  | "autoMergeEnabled"
  | "unresolvedThreadsBlockMerge"
  | "approvalBlocksMerge"
  | "workflowApprovalsRequired"
  | "baseComparison"
> & {
  readonly capabilities: Pick<
    PullRequestDetail["capabilities"],
    "actions" | "mergeMethods" | "updateMethods" | "deleteBranch"
  >;
  readonly viewerPermissions: Pick<
    PullRequestDetail["viewerPermissions"],
    "actions" | "updateMethods"
  >;
  readonly mergeCapabilities: PullRequestDetail["mergeCapabilities"];
};

/** Whether a merge now would be early or refused, so arming auto-merge leads over it. */
export function pullRequestPrefersAutoMerge(
  pr: Pick<PullRequestDetail, "approvalBlocksMerge" | "checks">,
  checksState: PullRequestChecksState | null,
): boolean {
  if (checksState !== null && checksState !== "passing") return true;
  // With no pipeline there is nothing to arm: glab would merge at once and be refused.
  // `checksState` can report one before the detail's `checks` does.
  return pr.approvalBlocksMerge === true && (checksState !== null || pr.checks.length > 0);
}

export function allowedPullRequestMergeMethods(pr: {
  readonly capabilities: Pick<PullRequestDetail["capabilities"], "mergeMethods">;
  readonly mergeCapabilities: PullRequestDetail["mergeCapabilities"];
}) {
  return pr.capabilities.mergeMethods.filter((method) => pr.mergeCapabilities[method]);
}

export function allowedPullRequestUpdateMethods(pr: {
  readonly capabilities: Pick<PullRequestDetail["capabilities"], "updateMethods">;
  readonly viewerPermissions: Pick<PullRequestDetail["viewerPermissions"], "updateMethods">;
}) {
  return (pr.capabilities.updateMethods ?? []).filter((method) =>
    pr.viewerPermissions.updateMethods?.includes(method),
  );
}

/** Whether the host supports the action, the viewer may run it, and the change request's state allows it. */
export function canPerformPullRequestAction(
  pr: PullRequestActionSubject,
  action: PullRequestAction,
): boolean {
  if (!pr.capabilities.actions.includes(action) || !pr.viewerPermissions.actions.includes(action))
    return false;
  if (action === "reopen") return pr.state === "closed";
  if (action === "revert") return pr.state === "merged";
  if (action === "delete-branch")
    return pr.state !== "open" && pr.capabilities.deleteBranch === true;
  if (pr.state !== "open") return false;
  switch (action) {
    case "update-branch":
      // Updating a current branch is a no-op, and a conflicting one cannot update cleanly.
      return (
        pr.baseComparison === "behind" &&
        pr.mergeability === "mergeable" &&
        allowedPullRequestUpdateMethods(pr).length > 0
      );
    case "approve-workflows":
      return (pr.workflowApprovalsRequired ?? 0) > 0;
    case "ready":
      return pr.isDraft;
    case "draft":
      return !pr.isDraft;
    case "merge":
      return (
        !pr.isDraft &&
        pr.mergeability !== "conflicting" &&
        allowedPullRequestMergeMethods(pr).length > 0
      );
    case "enable-auto-merge":
      return (
        !pr.isDraft &&
        pr.autoMergeEnabled === false &&
        pr.mergeability !== "conflicting" &&
        allowedPullRequestMergeMethods(pr).length > 0
      );
    case "disable-auto-merge":
      return pr.autoMergeEnabled === true;
    case "close":
      return true;
  }
}
