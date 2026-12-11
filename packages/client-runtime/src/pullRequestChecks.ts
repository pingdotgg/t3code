import type {
  ExecutionEnvironmentCapabilities,
  PullRequestCheck,
  PullRequestCheckLog,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";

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

function normalizePullRequestCheckUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves an opened check from live PR checks by exact name and URL first, then unique check name
 * so re-runs that mint a new job URL still track live status without mis-binding duplicate matrix
 * jobs or checks that share a provider URL.
 */
export function resolveLivePullRequestCheck(
  checks: ReadonlyArray<PullRequestCheck> | null,
  identity: PullRequestCheckIdentity,
  fallback: PullRequestCheck,
): ResolvedPullRequestCheck {
  if (checks === null) {
    return { kind: "loading", check: fallback };
  }
  const targetUrl = normalizePullRequestCheckUrl(identity.url);
  if (targetUrl !== null) {
    const exactMatch = checks.find(
      (candidate) =>
        candidate.name === identity.name &&
        normalizePullRequestCheckUrl(candidate.url) === targetUrl,
    );
    if (exactMatch !== undefined) {
      return { kind: "live", check: exactMatch };
    }
  } else {
    const exactUrlLessMatches = checks.filter(
      (candidate) =>
        candidate.name === identity.name && normalizePullRequestCheckUrl(candidate.url) === null,
    );
    if (exactUrlLessMatches.length === 1) {
      return { kind: "live", check: exactUrlLessMatches[0]! };
    }
  }
  const nameMatches = checks.filter((candidate) => candidate.name === identity.name);
  if (nameMatches.length === 1) {
    return { kind: "live", check: nameMatches[0]! };
  }
  return { kind: "superseded", check: fallback };
}

/** Matches the log entry for an opened check by exact name and nullable URL. */
export function selectPullRequestCheckLogEntry(
  entries: ReadonlyArray<PullRequestCheckLog> | null | undefined,
  check: PullRequestCheckIdentity | null,
): PullRequestCheckLog | null {
  if (entries === null || entries === undefined || check === null) return null;
  const targetUrl = normalizePullRequestCheckUrl(check.url);
  return (
    entries.find(
      (item) => item.name === check.name && normalizePullRequestCheckUrl(item.url) === targetUrl,
    ) ?? null
  );
}

// A recorded log keeps every line, so screen clears and cursor homes are not replayed.
const SCREEN_RESET = /(?:\u001b\[|\u009b)(?:[123]J|1?(?:;1?)?H)/gu;

/** Check log text for display: terminal controls applied, earlier output kept. */
export function pullRequestCheckLogText(log: string): string {
  return normalizeTerminalOutput(log.replace(SCREEN_RESET, "")).text;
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
