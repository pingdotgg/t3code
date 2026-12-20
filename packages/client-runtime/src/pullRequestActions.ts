import type { PullRequestAction, PullRequestDetail } from "@t3tools/contracts";

export type PullRequestActionSubject = Pick<
  PullRequestDetail,
  | "state"
  | "isDraft"
  | "mergeability"
  | "autoMergeEnabled"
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

export type PullRequestRowAction = "ready" | "draft" | "close" | "reopen";

export function pullRequestRowActionAllowedByState(
  pr: Pick<PullRequestDetail, "state" | "isDraft">,
  action: PullRequestRowAction,
): boolean {
  if (action === "reopen") return pr.state === "closed";
  if (pr.state !== "open") return false;
  if (action === "ready") return pr.isDraft;
  if (action === "draft") return !pr.isDraft;
  return true;
}

/** Whether the host supports the action, the viewer may run it, and the change request's state allows it. */
export function canPerformPullRequestAction(
  pr: PullRequestActionSubject,
  action: PullRequestAction,
): boolean {
  if (!pr.capabilities.actions.includes(action) || !pr.viewerPermissions.actions.includes(action))
    return false;
  if (action === "ready" || action === "draft" || action === "close" || action === "reopen")
    return pullRequestRowActionAllowedByState(pr, action);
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
  }
}
