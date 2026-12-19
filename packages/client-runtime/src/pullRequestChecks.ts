import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { sourceControlClients } from "./sourceControlClients.ts";

function isBlockingNeutralCheck(
  check: PullRequestCheck,
  provider: SourceControlProviderKind | undefined,
) {
  return (
    check.status === "neutral" &&
    check.required === true &&
    sourceControlClients.get(provider).requiredNeutralChecksBlockMerge === true
  );
}

export function pullRequestCheckNeedsAction(
  check: PullRequestCheck,
  provider: SourceControlProviderKind | undefined,
) {
  return check.status === "action-required" || isBlockingNeutralCheck(check, provider);
}

export function preferredPullRequestMergeAction(
  pr: Pick<PullRequestDetail, "provider" | "checks" | "autoMergeEnabled">,
  canAutoMerge: boolean,
) {
  return canAutoMerge &&
    pr.autoMergeEnabled === false &&
    pr.checks.some((check) => isBlockingNeutralCheck(check, pr.provider))
    ? "enable-auto-merge"
    : "merge";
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
