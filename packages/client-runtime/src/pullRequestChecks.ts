import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";

export function failedChecksClipboardText({
  url,
  checks,
}: Pick<PullRequestDetail, "url" | "checks">) {
  const failures = checks.filter(
    (check) => check.status === "failure" && !check.placeholder && !check.unreported,
  );
  if (failures.length === 0) return null;
  const lines = failures.map((check) => {
    const name = check.name.replace(/[\r\n\u2028\u2029]+/gu, " ");
    const link = check.url?.trim();
    return link ? `❌ ${name} · ${link}` : `❌ ${name}`;
  });
  return `${url}\n\n${lines.join("\n")}`;
}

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
