import type {
  ExecutionEnvironmentCapabilities,
  PullRequestCheck,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts";

export function isFailingPullRequestCheck(
  check: Pick<PullRequestCheck, "status" | "placeholder">,
): boolean {
  return check.placeholder !== true && (check.status === "failure" || check.status === "cancelled");
}

export interface PullRequestCheckCapabilitiesInput {
  readonly detail: Pick<PullRequestDetail, "capabilities" | "state" | "viewerPermissions"> | null;
  readonly serverCapabilities:
    | Pick<ExecutionEnvironmentCapabilities, "pullRequestCheckLogs" | "pullRequestRerunChecks">
    | undefined;
  readonly canRerunScope: boolean;
  readonly connected?: boolean;
}

export function pullRequestCheckCapabilities({
  detail,
  serverCapabilities,
  canRerunScope,
  connected = true,
}: PullRequestCheckCapabilitiesInput): {
  readonly canReadCheckLogs: boolean;
  readonly canRerunChecks: boolean;
} {
  const canReadCheckLogs =
    serverCapabilities?.pullRequestCheckLogs === true && detail?.capabilities.checkLogs === true;
  const canRerunChecks =
    connected &&
    canRerunScope &&
    serverCapabilities?.pullRequestRerunChecks === true &&
    detail?.state === "open" &&
    detail.capabilities.rerunChecks === true &&
    detail.viewerPermissions.rerunChecks !== false;
  return { canReadCheckLogs, canRerunChecks };
}

export interface PullRequestCheckIdentity {
  readonly name: string;
  readonly url: string | null;
}

export type ResolvedPullRequestCheck =
  | { readonly kind: "live"; readonly check: PullRequestCheck }
  | { readonly kind: "loading"; readonly check: PullRequestCheck }
  | { readonly kind: "superseded"; readonly check: PullRequestCheck };

/**
 * Resolves an opened check from live PR checks by exact URL first, then unique check name so
 * re-runs that mint a new job URL still track live status without mis-binding duplicate matrix jobs.
 */
export function resolveLivePullRequestCheck(
  checks: ReadonlyArray<PullRequestCheck> | null,
  identity: PullRequestCheckIdentity,
  fallback: PullRequestCheck,
): ResolvedPullRequestCheck {
  if (checks === null) {
    return { kind: "loading", check: fallback };
  }
  const targetUrl = identity.url?.trim() ?? null;
  if (targetUrl !== null && targetUrl.length > 0) {
    const exactMatch =
      checks.find(
        (candidate) => candidate.url?.trim() === targetUrl && candidate.name === identity.name,
      ) ?? checks.find((candidate) => candidate.url?.trim() === targetUrl);
    if (exactMatch !== undefined) {
      return { kind: "live", check: exactMatch };
    }
  }
  const nameMatches = checks.filter((candidate) => candidate.name === identity.name);
  if (nameMatches.length === 1) {
    return { kind: "live", check: nameMatches[0]! };
  }
  return { kind: "superseded", check: fallback };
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
