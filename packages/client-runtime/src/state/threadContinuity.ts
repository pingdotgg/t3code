import type {
  ContinuityCauseMetric,
  ContinuityContractStatus,
  ContinuityDecisionOutcome,
  ContinuityDestination,
  ContinuityMode,
  ContinuityOwnerKind,
  ContinuityPrimaryCause,
  ContinuityReasonCode,
  ContinuitySnapshotResult,
  ContinuityThreadItem,
  ContinuityUnboundAlert,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed, hasQueuedTurnStart } from "./threadSettled.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";

export interface ScopedContinuityThreadItem extends ContinuityThreadItem {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly fromFallback: boolean;
}

export interface ScopedContinuityUnboundAlert extends ContinuityUnboundAlert {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

export interface ContinuityCounts {
  readonly all: number;
  readonly can_resume: number;
  readonly needs_you: number;
  readonly waiting: number;
  readonly running: number;
  readonly closed: number;
}

export interface MergedContinuityView {
  readonly items: ReadonlyArray<ScopedContinuityThreadItem>;
  readonly counts: ContinuityCounts;
  readonly unboundAlerts: ReadonlyArray<ScopedContinuityUnboundAlert>;
  readonly causeMetrics: ReadonlyArray<ContinuityCauseMetric>;
  readonly openEpisodes: number;
  readonly indeterminateEpisodes: number;
  readonly activePilotCount: number;
  readonly partialCoverage: boolean;
  readonly partialCoverageEnvironments: ReadonlyArray<string>;
  readonly reconciledAt: string | null;
}

const ALL_CAUSES: ReadonlyArray<ContinuityPrimaryCause> = [
  "legitimate_wait",
  "technical_failure",
  "premature_return",
  "human_decision",
  "repetition_or_collision",
  "intentional_stop_or_complete",
  "indeterminate",
];

function destinationRank(destination: ContinuityDestination): number {
  switch (destination) {
    case "needs_you":
      return 0;
    case "can_resume":
      return 1;
    case "waiting":
      return 2;
    case "running":
      return 3;
    case "closed":
      return 4;
  }
}

export function continuityDestinationLabel(destination: ContinuityDestination): string | Msg {
  switch (destination) {
    case "can_resume":
      return msg({ context: "continuity board tab, eligible to resume" })`Can resume`;
    case "needs_you":
      return msg({ context: "continuity board tab, requires human decision" })`Needs you`;
    case "waiting":
      return msg({ context: "continuity board tab, waiting on owner or stop" })`Waiting`;
    case "running":
      return msg({ context: "continuity board tab, actively running" })`Running`;
    case "closed":
      return msg({ context: "continuity board tab, completed or settled" })`Closed`;
  }
}

export function continuityReasonLabel(reason: ContinuityReasonCode): string | Msg {
  switch (reason) {
    case "incomplete_state":
      return msg("Incomplete state");
    case "offline_environment":
      return msg("Environment offline");
    case "manual_stop":
      return msg("Manual stop preserved");
    case "contract_revoked":
      return msg("Contract revoked");
    case "contract_paused":
      return msg("Contract paused");
    case "snoozed":
      return msg("Snoozed");
    case "archived_or_settled":
      return msg("Archived or settled");
    case "completed_verified":
      return msg("Completed");
    case "pending_approval":
      return msg("Approval pending");
    case "pending_user_input":
      return msg("Question pending");
    case "pending_secret":
      return msg("Secret requested");
    case "pending_mcp_approval":
      return msg("MCP approval pending");
    case "pending_plan_review":
      return msg("Plan awaiting review");
    case "free_text_question_or_external":
      return msg("Free-text question or external action");
    case "base_changed":
      return msg("Base checkout changed");
    case "scope_changed":
      return msg("Scope changed");
    case "budget_or_time_exhausted":
      return msg("Budget or time limit reached");
    case "write_not_authorized":
      return msg("Isolated edits disabled");
    case "already_running":
      return msg("Already running");
    case "newer_run_started":
      return msg("Newer run started");
    case "native_owner_active":
      return msg("Native owner active");
    case "queued_turn_present":
      return msg("Turn queued");
    case "shared_or_unisolated_checkout":
      return msg("Shared or unisolated checkout");
    case "repeat_loop_detected":
      return msg("Repeated tool loop");
    case "attempt_limit_reached":
      return msg("Attempt limit reached");
    case "missing_contract":
      return msg("No completion contract");
    case "provider_unsupported_for_pilot":
      return msg("Provider stays shadow-only");
    case "cost_cap_required":
      return msg("Cost cap required for pilot");
    case "environment_slot_busy":
      return msg("Environment slot busy");
    case "pilot_paused":
      return msg("Shadow or paused");
    case "eligible_for_resume":
      return msg("Eligible for resume");
  }
}

export function continuityOwnerLabel(owner: ContinuityOwnerKind): string | Msg {
  switch (owner) {
    case "none":
      return msg({ context: "continuity owner, no active owner" })`None`;
    case "provider_goal":
      return msg("Provider /goal");
    case "usage_limit_recovery":
      return msg("Usage-limit recovery");
    case "restart_recovery":
      return msg("Restart recovery");
    case "pull_request_watch":
      return msg("PR watch");
    case "workflow":
      return msg("Workflow");
    case "subagent_delegation":
      return msg("Subagent delegation");
    case "background_task":
      return msg("Background task");
    case "remote_wait":
      return msg("Remote wait");
    case "continuity_pilot":
      return msg("Continuity");
    case "human":
      return msg("You");
  }
}

export function continuityCauseLabel(cause: ContinuityPrimaryCause): string | Msg {
  switch (cause) {
    case "legitimate_wait":
      return msg("Legitimate wait");
    case "technical_failure":
      return msg("Technical failure");
    case "premature_return":
      return msg("Premature return");
    case "human_decision":
      return msg("Human decision");
    case "repetition_or_collision":
      return msg("Loop or collision");
    case "intentional_stop_or_complete":
      return msg("Intentional stop or complete");
    case "indeterminate":
      return msg("Indeterminate");
  }
}

export function continuityReasonDescription(reason: ContinuityReasonCode): string | Msg {
  switch (reason) {
    case "incomplete_state":
      return msg("Required state could not be verified or no prior run exists to continue.");
    case "offline_environment":
      return msg("Environment is offline. Reconnect before evaluating continuity.");
    case "manual_stop":
      return msg("Manual stop or paused state is preserved. Only human action may reopen it.");
    case "contract_revoked":
      return msg("Continuity contract was revoked or expired. Save a new revision to re-enable.");
    case "contract_paused":
      return msg("Continuity contract is paused.");
    case "snoozed":
      return msg("Thread is snoozed until its wake time.");
    case "archived_or_settled":
      return msg("Thread is archived or settled.");
    case "completed_verified":
      return msg("Objective is marked complete.");
    case "pending_approval":
      return msg("A formal runtime approval is pending at the source thread.");
    case "pending_user_input":
      return msg("A structured question or guest message awaits your response.");
    case "pending_secret":
      return msg("A secret request is waiting for direct user entry.");
    case "pending_mcp_approval":
      return msg("An MCP governance approval card requires a decision.");
    case "pending_plan_review":
      return msg("A proposed plan awaits your review before execution.");
    case "free_text_question_or_external":
      return msg(
        "The latest assistant message asks a question or mentions an external or high-risk action.",
      );
    case "base_changed":
      return msg("Checkout HEAD or working-tree state changed since the contract was saved.");
    case "scope_changed":
      return msg("Authorized scope changed since this decision was evaluated.");
    case "budget_or_time_exhausted":
      return msg("Budget, cost, or time limit was reached. No automatic run will start.");
    case "write_not_authorized":
      return msg("Isolated worktree edits are disabled in continuity settings.");
    case "already_running":
      return msg("A run is already executing. No additional turn will be created.");
    case "newer_run_started":
      return msg("A newer run or contract change happened before admission completed.");
    case "native_owner_active":
      return msg("A native owner (goal, recovery, workflow, subagent, or PR watch) is active.");
    case "queued_turn_present":
      return msg("A queued turn already exists. Existing intent is preserved.");
    case "shared_or_unisolated_checkout":
      return msg(
        "Another thread shares this checkout, holds its lease, or edit contracts lack an isolated worktree.",
      );
    case "repeat_loop_detected":
      return msg("Repeated identical tool-call loop detected. Pause retries and diagnose.");
    case "attempt_limit_reached":
      return msg("Automatic resume limit reached for this objective.");
    case "missing_contract":
      return msg(
        "No completion contract is defined. Conversation text never authorizes resumption.",
      );
    case "provider_unsupported_for_pilot":
      return msg("This provider adapter lacks verified confinement for pilot auto-resumes.");
    case "cost_cap_required":
      return msg("Set a positive cost cap before enabling pilot admission.");
    case "environment_slot_busy":
      return msg("Another continuity resume already occupies this environment slot.");
    case "pilot_paused":
      return msg("Shadow mode or pause prevents automatic dispatch.");
    case "eligible_for_resume":
      return msg("Authorized step is eligible under the active completion contract.");
  }
}

export function continuityOutcomeLabel(outcome: ContinuityDecisionOutcome): string | Msg {
  switch (outcome) {
    case "shadow_eligible":
      return msg("Shadow eligible");
    case "shadow_vetoed":
      return msg("Shadow vetoed");
    case "shadow_waiting":
      return msg("Shadow waiting");
    case "shadow_needs_you":
      return msg("Shadow needs you");
    case "shadow_closed":
      return msg("Shadow closed");
    case "pilot_admitted":
      return msg("Pilot admitted");
    case "pilot_completed":
      return msg("Pilot completed");
    case "pilot_failed":
      return msg("Pilot failed");
    case "pilot_refused_at_admission":
      return msg("Refused at admission");
    case "pilot_stopped_by_user":
      return msg("Stopped by user");
    case "pilot_budget_exceeded":
      return msg("Budget exceeded");
    case "pilot_uncertain":
      return msg("Outcome uncertain");
    case "manual_admitted":
      return msg("Manually admitted");
  }
}

export function continuityContractStatusLabel(status: ContinuityContractStatus): string | Msg {
  switch (status) {
    case "active":
      return msg({ context: "continuity contract status" })`Active`;
    case "paused":
      return msg({ context: "continuity contract status" })`Paused`;
    case "revoked":
      return msg({ context: "continuity contract status" })`Revoked`;
    case "completed":
      return msg({ context: "continuity contract status" })`Completed`;
  }
}

export function continuityModeLabel(mode: ContinuityMode): string | Msg {
  switch (mode) {
    case "shadow":
      return msg({ context: "continuity mode badge" })`Shadow`;
    case "pilot":
      return msg({ context: "continuity mode badge" })`Pilot`;
  }
}

export function continuityAlertSeverityLabel(severity: "info" | "warn" | "danger"): string | Msg {
  switch (severity) {
    case "danger":
      return msg({ context: "alert severity" })`Critical`;
    case "warn":
      return msg({ context: "alert severity" })`Warning`;
    case "info":
      return msg({ context: "alert severity" })`Info`;
  }
}

/**
 * Conservative client fallback used ONLY when an environment is offline or runs an older server
 * without continuity RPCs. Never classifies a thread as `can_resume`.
 */
function fallbackContinuityFromShell(input: {
  readonly shell: EnvironmentThreadShell;
  readonly environmentLabel: string;
  readonly projectName: string | null;
  readonly connected: boolean;
  readonly nowIso: string;
}): ScopedContinuityThreadItem | null {
  const { shell, connected, nowIso } = input;
  if (
    shell.deletedAt !== null ||
    shell.lineage.relationshipToParent === "subagent" ||
    shell.delegatedFrom !== null
  ) {
    return null;
  }

  const status = resolveThreadListStatus(shell);
  let destination: ContinuityDestination = "waiting";
  let primaryCause: ContinuityPrimaryCause = "indeterminate";
  let primaryReason: ContinuityReasonCode = "incomplete_state";
  let ownerKind: ContinuityOwnerKind = "none";
  let explanation = "Server continuity snapshot unavailable; inspect source before acting.";

  if (shell.archivedAt !== null || shell.settledOverride === "settled") {
    destination = "closed";
    primaryCause = "intentional_stop_or_complete";
    primaryReason = "archived_or_settled";
    explanation = "Thread is archived or settled.";
  } else if (status === "approval") {
    destination = "needs_you";
    primaryCause = "human_decision";
    primaryReason = "pending_approval";
    ownerKind = "human";
    explanation = "Approval pending at source thread.";
  } else if (status === "input" || status === "action" || status === "request") {
    destination = "needs_you";
    primaryCause = "human_decision";
    primaryReason = "pending_user_input";
    ownerKind = "human";
    explanation = "Structured question or request pending.";
  } else if (
    !connected ||
    status === "offline" ||
    status === "connecting" ||
    status === "reconnecting"
  ) {
    destination = "waiting";
    primaryCause = "technical_failure";
    primaryReason = "offline_environment";
    explanation = "Environment is offline. Reconnect before evaluating continuity.";
  } else if (effectiveSnoozed(shell, { now: nowIso })) {
    destination = "waiting";
    primaryCause = "legitimate_wait";
    primaryReason = "snoozed";
    explanation = "Thread is snoozed.";
  } else if (shell.hasActionableProposedPlan && shell.interactionMode === "plan") {
    destination = "needs_you";
    primaryCause = "human_decision";
    primaryReason = "pending_plan_review";
    ownerKind = "human";
    explanation = "Proposed plan awaiting review.";
  } else if (
    status === "preparing" ||
    status === "working" ||
    hasQueuedTurnStart(shell, { now: nowIso })
  ) {
    destination = "running";
    primaryCause = "legitimate_wait";
    primaryReason = "already_running";
    explanation = "Execution is active.";
  } else if (
    shell.latestRun?.status === "interrupted" ||
    shell.latestRun?.status === "cancelled" ||
    shell.latestRun?.status === "rolled_back" ||
    shell.goal?.status === "paused"
  ) {
    destination = "waiting";
    primaryCause = "intentional_stop_or_complete";
    primaryReason = "manual_stop";
    ownerKind = "human";
    explanation = "Manual stop preserved.";
  } else if (shell.goal?.status === "active") {
    destination = "waiting";
    primaryCause = "legitimate_wait";
    primaryReason = "native_owner_active";
    ownerKind = "provider_goal";
    explanation = "Provider /goal owns continuity.";
  } else if (shell.goal?.status === "complete") {
    destination = "closed";
    primaryCause = "intentional_stop_or_complete";
    primaryReason = "completed_verified";
    explanation = "Objective marked complete.";
  }

  return {
    environmentId: shell.environmentId,
    environmentLabel: input.environmentLabel,
    fromFallback: true,
    threadId: shell.id,
    rootThreadId: shell.lineage.rootThreadId,
    projectId: shell.projectId,
    projectName: input.projectName,
    title: shell.title,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    providerInstanceId: shell.providerInstanceId,
    providerDriver: null,
    latestRunId: shell.latestRun?.runId ?? null,
    latestRunStatus: shell.latestRun?.status ?? null,
    lastActivityAt: shell.latestRun?.completedAt ?? shell.latestRun?.requestedAt ?? shell.updatedAt,
    destination,
    primaryCause,
    primaryReason,
    secondaryReasons: [],
    ownerKind,
    explanation,
    nextStepLabel: null,
    canAutoAdmitInPilot: false,
    pilotBlockReason: connected ? "incomplete_state" : "offline_environment",
    providerPilotSupported: false,
    contract: null,
    workspace: null,
    lastDecisionId: null,
    lastDecisionOutcome: null,
    lastFeedbackVerdict: null,
    childCount: 0,
    pullRequestCount: shell.pullRequests.length,
  };
}

export interface ContinuityEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connected: boolean;
  readonly snapshot: ContinuitySnapshotResult | null;
  readonly fallbackShells?: ReadonlyArray<EnvironmentThreadShell>;
  readonly projectNamesById?: ReadonlyMap<ProjectId, string>;
}

/**
 * Merges server continuity snapshots across environments, counting each `(environmentId, rootThreadId)`
 * strictly once and keeping unbound alerts separate from root-thread counts.
 */
export function mergeMultiEnvironmentContinuity(
  environments: ReadonlyArray<ContinuityEnvironmentInput>,
  nowIso: string,
): MergedContinuityView {
  const seenRoots = new Set<string>();
  const items: Array<ScopedContinuityThreadItem> = [];
  const unboundAlerts: Array<ScopedContinuityUnboundAlert> = [];
  const partialCoverageEnvironments: Array<string> = [];
  let activePilotCount = 0;
  let openEpisodes = 0;
  let indeterminateEpisodes = 0;
  let reconciledAt: string | null = null;
  let partialCoverage = false;

  const metricBuckets = new Map<
    ContinuityPrimaryCause,
    {
      episodes: number;
      mechanicalInterventions: number;
      stalledMinutes: number;
      predictedResumes: number;
      admittedResumes: number;
    }
  >();
  for (const cause of ALL_CAUSES) {
    metricBuckets.set(cause, {
      episodes: 0,
      mechanicalInterventions: 0,
      stalledMinutes: 0,
      predictedResumes: 0,
      admittedResumes: 0,
    });
  }

  for (const env of environments) {
    if (env.snapshot !== null && env.connected) {
      activePilotCount += env.snapshot.activePilotCount;
      openEpisodes += env.snapshot.openEpisodes;
      indeterminateEpisodes += env.snapshot.indeterminateEpisodes;
      if (env.snapshot.partialCoverage) {
        partialCoverage = true;
        partialCoverageEnvironments.push(env.environmentLabel);
      }
      if (reconciledAt === null || env.snapshot.reconciledAt > reconciledAt) {
        reconciledAt = env.snapshot.reconciledAt;
      }
      for (const metric of env.snapshot.causeMetrics) {
        const bucket = metricBuckets.get(metric.cause);
        if (bucket === undefined) continue;
        bucket.episodes += metric.episodes;
        bucket.mechanicalInterventions += metric.mechanicalInterventions;
        bucket.stalledMinutes =
          Math.round((bucket.stalledMinutes + metric.stalledMinutes) * 10) / 10;
        bucket.predictedResumes += metric.predictedResumes;
        bucket.admittedResumes += metric.admittedResumes;
      }
      for (const item of env.snapshot.items) {
        const key = `${env.environmentId}:${item.rootThreadId}`;
        if (seenRoots.has(key)) continue;
        seenRoots.add(key);
        items.push({
          ...item,
          environmentId: env.environmentId,
          environmentLabel: env.environmentLabel,
          fromFallback: false,
        });
      }
      for (const alert of env.snapshot.unboundAlerts) {
        unboundAlerts.push({
          ...alert,
          environmentId: env.environmentId,
          environmentLabel: env.environmentLabel,
        });
      }
      continue;
    }

    partialCoverage = true;
    partialCoverageEnvironments.push(env.environmentLabel);
    for (const shell of env.fallbackShells ?? []) {
      const rootKey = `${env.environmentId}:${shell.lineage.rootThreadId}`;
      if (seenRoots.has(rootKey)) continue;
      const item = fallbackContinuityFromShell({
        shell,
        environmentLabel: env.environmentLabel,
        projectName: env.projectNamesById?.get(shell.projectId) ?? null,
        connected: env.connected,
        nowIso,
      });
      if (item === null) continue;
      seenRoots.add(rootKey);
      items.push(item);
    }
  }

  items.sort((left, right) => {
    const rankDiff = destinationRank(left.destination) - destinationRank(right.destination);
    if (rankDiff !== 0) return rankDiff;
    const leftMs = Date.parse(left.lastActivityAt);
    const rightMs = Date.parse(right.lastActivityAt);
    if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
      return left.destination === "needs_you" ? leftMs - rightMs : rightMs - leftMs;
    }
    return (
      left.environmentId.localeCompare(right.environmentId) ||
      left.threadId.localeCompare(right.threadId)
    );
  });

  const counts = {
    all: items.length,
    can_resume: 0,
    needs_you: 0,
    waiting: 0,
    running: 0,
    closed: 0,
  };
  for (const item of items) {
    counts[item.destination] += 1;
  }

  return {
    items,
    counts,
    unboundAlerts,
    causeMetrics: ALL_CAUSES.map((cause) => ({ cause, ...metricBuckets.get(cause)! })),
    openEpisodes,
    indeterminateEpisodes,
    activePilotCount,
    partialCoverage,
    partialCoverageEnvironments,
    reconciledAt,
  };
}

export function filterContinuityItems(
  items: ReadonlyArray<ScopedContinuityThreadItem>,
  filters: {
    readonly destination: "all" | ContinuityDestination;
    readonly environmentId: EnvironmentId | null;
    readonly projectId: ProjectId | null;
    readonly query: string;
  },
): ReadonlyArray<ScopedContinuityThreadItem> {
  const normalizedQuery = filters.query.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (filters.destination !== "all" && item.destination !== filters.destination) return false;
    if (filters.environmentId !== null && item.environmentId !== filters.environmentId)
      return false;
    if (filters.projectId !== null && item.projectId !== filters.projectId) return false;
    if (normalizedQuery.length === 0) return true;
    return [
      item.title,
      item.projectName ?? "",
      item.environmentLabel,
      item.branch ?? "",
      item.explanation,
      item.nextStepLabel ?? "",
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(normalizedQuery);
  });
}

export function findContinuityItemByThread(
  items: ReadonlyArray<ScopedContinuityThreadItem>,
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ScopedContinuityThreadItem | null {
  if (threadId === null) return null;
  return (
    items.find(
      (item) =>
        item.threadId === threadId &&
        (environmentId === null || item.environmentId === environmentId),
    ) ?? null
  );
}
