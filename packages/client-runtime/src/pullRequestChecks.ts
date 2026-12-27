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

/** A pending check that has not started: queued for a runner or held for approval. */
export function isWaitingCheck(check: Pick<PullRequestCheck, "status" | "waiting">): boolean {
  return check.status === "pending" && check.waiting === true;
}

export function isRunningCheck(check: Pick<PullRequestCheck, "status" | "waiting">): boolean {
  return check.status === "pending" && check.waiting !== true;
}

/**
 * Whether pending checks have all yet to start: none runs and none needs a person. Summaries say so
 * with `checksWaiting`; a client holding the checks themselves computes it here.
 */
export function pullRequestChecksWaiting(
  checks: ReadonlyArray<Pick<PullRequestCheck, "status" | "waiting">>,
): boolean {
  return (
    checks.some(isWaitingCheck) &&
    !checks.some((check) => isRunningCheck(check) || check.status === "action-required")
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
