import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";

export function resolvePullRequestDetailChecks(
  detail: PullRequestDetail | null,
  checks: PullRequestChecks | null,
  checksAreNewer: boolean,
): PullRequestDetail | null {
  if (detail === null || checks === null) return detail;
  // A fallback overview may already describe a different revision than a checks poll.
  if (
    detail.checksUnavailable &&
    (detail.headSha === undefined ||
      checks.headSha !== detail.headSha ||
      checks.baseBranch !== detail.baseBranch)
  ) {
    return detail;
  }
  const newer =
    detail.observedAt !== undefined && checks.observedAt !== undefined
      ? checks.observedAt >= detail.observedAt
      : checksAreNewer;
  if (detail.checksUnavailable) {
    const retainedAt = detail.checksObservedAt;
    const replacesRetained =
      retainedAt === undefined
        ? newer || detail.checks.length === 0
        : checks.observedAt !== undefined && checks.observedAt >= retainedAt;
    if (!replacesRetained) return detail;
  }
  if (!newer) {
    // An earlier checks read can update retained rows without confirming current checks or PR state.
    return detail.checksUnavailable && checks.state === detail.state
      ? { ...detail, checks: checks.checks, checksObservedAt: checks.observedAt }
      : detail;
  }
  // Older servers omit the count. Their check rows can still confirm that nothing needs approval.
  const workflowApprovalsRequired =
    checks.workflowApprovalsRequired ??
    (detail.workflowApprovalsRequired !== undefined &&
    !checks.checks.some((check) => check.status === "action-required")
      ? 0
      : detail.workflowApprovalsRequired);
  return {
    ...detail,
    state: detail.state === "merged" ? "merged" : checks.state,
    checks: checks.checks,
    ...(detail.checksUnavailable ? { checksUnavailable: false, checksObservedAt: undefined } : {}),
    ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
  };
}

/** Checks still running are worth a tighter poll than a settled head. */
export function pullRequestChecksRefreshIntervalMs(
  checks: ReadonlyArray<PullRequestCheck>,
): number {
  return checks.length === 0 ||
    checks.some((check) => check.status === "pending" || check.status === "action-required")
    ? 45_000
    : 60_000;
}
