import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestChecksState,
  PullRequestDetail,
  PullRequestState,
} from "@t3tools/contracts";

export function resolvePullRequestDetailChecks(
  detail: PullRequestDetail | null,
  checks: PullRequestChecks | null,
  checksAreNewer: boolean,
): PullRequestDetail | null {
  if (detail === null || checks === null) return detail;
  const newer =
    detail.observedAt !== undefined && checks.observedAt !== undefined
      ? checks.observedAt >= detail.observedAt
      : checksAreNewer;
  if (!newer) return detail;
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
    ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
  };
}

/**
 * Whether what is stored for a linked pull request is final, so a list need not read the host.
 * Syncing stops once a pull request has ended, so a stored "pending" may be out of date, and an
 * undefined result was never reported; null means it has no checks.
 */
export function isLinkedPullRequestSettled(
  state: PullRequestState | undefined,
  checksState: PullRequestChecksState | null | undefined,
): boolean {
  return (
    (state === "merged" || state === "closed") &&
    checksState !== undefined &&
    checksState !== "pending"
  );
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
