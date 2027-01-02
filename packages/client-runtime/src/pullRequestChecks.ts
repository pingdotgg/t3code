import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type {
  PullRequestCheck,
  PullRequestCheckLog,
  PullRequestCheckRerun,
  PullRequestChecks,
  PullRequestDetail,
  PullRequestRef,
  PullRequestRerunChecksInput,
  PullRequestRerunChecksResult,
} from "@t3tools/contracts/pullRequest";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./state/runtime.ts";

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

export interface PullRequestRerunTarget {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestRef;
}

const ALL_FAILING_CHECKS = "";
const checkKey = (check: PullRequestCheckIdentity | null) =>
  check === null ? ALL_FAILING_CHECKS : JSON.stringify([check.name, check.url]);
const rerunTargetKey = ({ environmentId, input }: PullRequestRerunTarget) =>
  JSON.stringify([environmentId, input.host ?? null, input.repository, input.number]);

/** The open re-run of each pull request. Kept alive so it outlasts the view that started it. */
const openRerunsAtom = Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive);

const openRerun = Atom.family((targetKey: string) =>
  Atom.make((get) => get(openRerunsAtom).get(targetKey) ?? null),
);

/** What a pull request is re-running, for `isRerunningCheck`. Null when nothing is. */
export const pullRequestRerunAtom = (target: PullRequestRerunTarget) =>
  openRerun(rerunTargetKey(target));

/** Whether an open re-run covers this check, or with null every failing check. */
export const isRerunningCheck = (open: string | null, check: PullRequestCheckIdentity | null) =>
  open !== null && (open === ALL_FAILING_CHECKS || open === checkKey(check));

export type PullRequestRerunOutcome<E> =
  | {
      readonly kind: "failed";
      readonly result: Extract<AtomCommandResult<never, E>, { readonly _tag: "Failure" }>;
    }
  | {
      readonly kind: "answered";
      readonly rerunCount: number;
      readonly refused: ReadonlyArray<PullRequestCheckRerun>;
      /** One line per refused check. */
      readonly refusals: string;
    };

/** Re-runs one check, or with null every failing one. Null while the pull request has one open. */
export async function rerunPullRequestChecks<E>(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: PullRequestRerunChecksInput },
    PullRequestRerunChecksResult,
    E
  >,
  target: PullRequestRerunTarget,
  check: PullRequestCheckIdentity | null,
): Promise<PullRequestRerunOutcome<E> | null> {
  const key = rerunTargetKey(target);
  if (registry.get(openRerunsAtom).has(key)) return null;
  registry.update(openRerunsAtom, (open) => new Map(open).set(key, checkKey(check)));
  const result = await runAtomCommand(
    registry,
    command,
    {
      environmentId: target.environmentId,
      input: {
        ...target.input,
        ...(check === null ? {} : { check: check.name, ...(check.url ? { url: check.url } : {}) }),
      },
    },
    { reportFailure: false },
  ).finally(() =>
    registry.update(
      openRerunsAtom,
      (open) => new Map([...open].filter(([openKey]) => openKey !== key)),
    ),
  );
  if (result._tag !== "Success") return { kind: "failed", result: result as never };
  const refused = result.value.checks.filter((entry) => !entry.rerun);
  return {
    kind: "answered",
    rerunCount: result.value.checks.length - refused.length,
    refused,
    refusals: refused.map(({ name, detail }) => (detail ? `${name}: ${detail}` : name)).join("\n"),
  };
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
