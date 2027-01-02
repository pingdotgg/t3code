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

/** Checks still running are worth a tighter poll than a settled head. */
export function pullRequestChecksRefreshIntervalMs(
  checks: ReadonlyArray<PullRequestCheck>,
): number {
  return checks.length === 0 ||
    checks.some((check) => check.status === "pending" || check.status === "action-required")
    ? 45_000
    : 60_000;
}

/** Assigns a unique row key to each check even when names and URLs repeat. */
export function keyPullRequestChecks<Check extends PullRequestCheck>(
  checks: ReadonlyArray<Check>,
): ReadonlyArray<{ readonly check: Check; readonly key: string }> {
  const seen = new Map<string, number>();
  return checks.map((check) => {
    const base = JSON.stringify([check.name, check.url ?? ""]);
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { check, key: `${occurrence}:${base}` };
  });
}
