import { IsoDateTime, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { TaskAgentId, TaskAgentRunId, type TaskAgent, type TaskAgentRun } from "./agents.ts";
import {
  CURRENT_TASK_WORKFLOW_VERSION,
  LEGACY_TASK_WORKFLOW_VERSION,
  sameTaskStatus,
  TASK_STATUS_CHANGED_EVENT,
  TASK_VERIFICATION_RECORDED_EVENT,
  TaskActor,
  TaskId,
  TaskStatusChangedPayload,
  type Task,
  type TaskEvent,
  type TaskWorkflowVersion,
} from "./tasks.ts";

/** How verification was performed: self-check, deterministic checks, independent review, or human decision. */
export const TaskVerificationMode = Schema.Literals([
  "self-check",
  "deterministic",
  "independent-review",
  "human-decision",
]);
export type TaskVerificationMode = typeof TaskVerificationMode.Type;

export const TaskVerificationOutcome = Schema.Literals(["passed", "failed", "needs-human"]);
export type TaskVerificationOutcome = typeof TaskVerificationOutcome.Type;

export const TaskVerificationRisk = Schema.Literals(["routine", "risky"]);
export type TaskVerificationRisk = typeof TaskVerificationRisk.Type;

export const TaskVerificationTargetKind = Schema.Literals([
  "git-commit",
  "pull-request",
  "artifact",
  "url",
  "task-output",
]);
export type TaskVerificationTargetKind = typeof TaskVerificationTargetKind.Type;

/** Exact revision or artifact that was verified. */
export const TaskVerificationTarget = Schema.Struct({
  kind: TaskVerificationTargetKind,
  ref: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
});
export type TaskVerificationTarget = typeof TaskVerificationTarget.Type;

export const TaskVerificationCheckStatus = Schema.Literals(["passed", "failed", "skipped"]);
export type TaskVerificationCheckStatus = typeof TaskVerificationCheckStatus.Type;

export const TaskVerificationCheck = Schema.Struct({
  name: TrimmedNonEmptyString,
  status: TaskVerificationCheckStatus,
  command: Schema.optional(TrimmedNonEmptyString),
  detail: Schema.optional(TrimmedNonEmptyString),
});
export type TaskVerificationCheck = typeof TaskVerificationCheck.Type;

/**
 * Stored in `task_events` with `kind = TASK_VERIFICATION_RECORDED_EVENT`.
 * Server callers stamp `actor`, `agentId`, `workFingerprint`, and `taskTriggerChangedAt`
 * authoritatively so self-checks cannot masquerade as independent reviews and edits
 * after verification mark it stale.
 */
export const TaskVerificationPayload = Schema.Struct({
  mode: TaskVerificationMode,
  outcome: TaskVerificationOutcome,
  risk: Schema.optional(TaskVerificationRisk),
  target: TaskVerificationTarget,
  summary: TrimmedNonEmptyString,
  checks: Schema.optional(Schema.Array(TaskVerificationCheck)),
  actor: TaskActor,
  agentId: Schema.optional(Schema.NullOr(TaskAgentId)),
  subjectRunId: Schema.optional(Schema.NullOr(TaskAgentRunId)),
  workFingerprint: Schema.optional(TrimmedNonEmptyString),
  taskTriggerChangedAt: Schema.optional(IsoDateTime),
});
export type TaskVerificationPayload = typeof TaskVerificationPayload.Type;

export const TaskVerifyInput = Schema.Struct({
  taskId: TaskId,
  mode: TaskVerificationMode,
  outcome: TaskVerificationOutcome,
  risk: Schema.optional(TaskVerificationRisk),
  target: TaskVerificationTarget,
  summary: TrimmedNonEmptyString,
  checks: Schema.optional(Schema.Array(TaskVerificationCheck)),
  subjectRunId: Schema.optional(TaskAgentRunId),
});
export type TaskVerifyInput = typeof TaskVerifyInput.Type;

/**
 * Deterministic fingerprint of a task's editable work content (`title`, `description`, `output`).
 * Status-only transitions (such as `In Progress -> To Verify` or `To Verify -> Done`) keep the
 * same fingerprint, while content or output edits change it and mark verification stale.
 */
export function taskWorkFingerprint(input: {
  readonly title: string;
  readonly description: string;
  readonly output: string | null;
}): string {
  const source = `${input.title}\0${input.description}\0${input.output ?? ""}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + index;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `v1:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function formatVerificationTarget(target: TaskVerificationTarget): string {
  const kindLabel =
    target.kind === "git-commit"
      ? "commit"
      : target.kind === "pull-request"
        ? "PR"
        : target.kind === "task-output"
          ? "output"
          : target.kind;
  return target.label
    ? `${target.label} (${kindLabel} ${target.ref})`
    : `${kindLabel} ${target.ref}`;
}

export interface LegacyReviewTriggerMismatch {
  readonly agentId: TaskAgentId;
  readonly agentName: string;
  readonly alreadyRanOnTask: boolean;
}

type LegacyMismatchTask = Pick<
  Task,
  "status" | "tags" | "projectId" | "audience" | "kind" | "archivedAt" | "metadata"
>;

type LegacyMismatchAgent = Pick<
  TaskAgent,
  | "id"
  | "name"
  | "enabled"
  | "archivedAt"
  | "projectId"
  | "startStatuses"
  | "startTags"
  | "startRunStatuses"
>;

/**
 * Enabled workers on Workflow 2 still configured for legacy `"Needs Review"` instead of
 * `"To Verify"` that would otherwise match this task's project and tags. Never triggers runs;
 * surfaced purely as a safe diagnostic so paid reviewers do not run automatically.
 */
export function findLegacyReviewTriggerMismatches(input: {
  readonly task: LegacyMismatchTask;
  readonly agents: ReadonlyArray<LegacyMismatchAgent>;
  readonly runs?: ReadonlyArray<Pick<TaskAgentRun, "agentId">> | undefined;
  readonly workflowVersion?: TaskWorkflowVersion | undefined;
}): LegacyReviewTriggerMismatch[] {
  const workflowVersion = input.workflowVersion ?? CURRENT_TASK_WORKFLOW_VERSION;
  const { task } = input;
  if (
    workflowVersion === LEGACY_TASK_WORKFLOW_VERSION ||
    task.archivedAt !== null ||
    task.kind === "routine" ||
    !sameTaskStatus(task.status, "To Verify")
  ) {
    return [];
  }
  const taskTags = new Set(task.tags);
  const ranAgentIds = new Set((input.runs ?? []).map((run) => run.agentId));
  const mismatches: LegacyReviewTriggerMismatch[] = [];
  for (const agent of input.agents) {
    if (!agent.enabled || agent.archivedAt !== null) continue;
    if (agent.startRunStatuses.length > 0) continue;
    if (agent.projectId !== null && agent.projectId !== task.projectId) continue;
    if (task.audience === "person" && agent.startTags.length === 0) continue;
    if (
      typeof task.metadata === "object" &&
      task.metadata !== null &&
      "botId" in task.metadata &&
      task.metadata.botId !== agent.id
    ) {
      continue;
    }
    const startsOnLegacy = agent.startStatuses.some((status) =>
      sameTaskStatus(status, "Needs Review"),
    );
    const startsOnCurrent = agent.startStatuses.some((status) =>
      sameTaskStatus(status, "To Verify"),
    );
    if (!startsOnLegacy || startsOnCurrent) continue;
    if (!agent.startTags.every((tag) => taskTags.has(tag))) continue;
    mismatches.push({
      agentId: agent.id,
      agentName: agent.name,
      alreadyRanOnTask: ranAgentIds.has(agent.id),
    });
  }
  return mismatches;
}

export function legacyReviewTriggerMismatchMessage(
  mismatches: ReadonlyArray<LegacyReviewTriggerMismatch>,
): string | null {
  if (mismatches.length === 0) return null;
  const unreviewed = mismatches.filter((entry) => !entry.alreadyRanOnTask);
  if (unreviewed.length > 0) {
    const names = unreviewed.map((entry) => entry.agentName).join(", ");
    return `${names} still triggers on legacy "Needs Review" instead of "To Verify", so no automatic review started. Review the evidence here, or update that worker's start status only if you want paid reviews on future tasks.`;
  }
  const names = mismatches.map((entry) => entry.agentName).join(", ");
  return `${names} ran on this task under legacy "Needs Review" and still triggers on "Needs Review" instead of "To Verify". No automatic re-run was started.`;
}

export type TaskVerificationState =
  | "verified-human"
  | "verified-independent"
  | "verified-deterministic"
  | "needs-independent-review"
  | "self-check-only"
  | "needs-human"
  | "failed"
  | "stale"
  | "missing-evidence"
  | "not-applicable";

export type TaskVerificationStaleReason = "work-changed" | "newer-run" | "reopened";

export interface TaskVerificationCheckCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
}

export interface EvaluatedVerificationRecord {
  readonly eventId: string;
  readonly recordedAt: string;
  readonly claimedMode: TaskVerificationMode;
  readonly effectiveMode: TaskVerificationMode;
  readonly downgradedFromIndependent: boolean;
  readonly outcome: TaskVerificationOutcome;
  readonly risk: TaskVerificationRisk;
  readonly target: TaskVerificationTarget;
  readonly summary: string;
  readonly checks: ReadonlyArray<TaskVerificationCheck>;
  readonly checkCounts: TaskVerificationCheckCounts;
  readonly actor: TaskActor;
  readonly agentId: TaskAgentId | null;
  readonly agentName: string | null;
  readonly subjectRunId: TaskAgentRunId | null;
  readonly workFingerprint: string | null;
  readonly taskTriggerChangedAt: string | null;
}

export interface TaskVerificationSummary {
  readonly state: TaskVerificationState;
  readonly isReviewStatus: boolean;
  readonly latest: EvaluatedVerificationRecord | null;
  readonly stale: boolean;
  readonly staleReason: TaskVerificationStaleReason | null;
  readonly staleDetail: string | null;
  readonly hasSupportingDeterministicPass: boolean;
  readonly legacyTriggerMismatches: ReadonlyArray<LegacyReviewTriggerMismatch>;
  readonly hasWorkerRuns: boolean;
  readonly distinctWorkerAgentCount: number;
  readonly hasUnstructuredOutputOnly: boolean;
  readonly reason: string;
  readonly nextAction: string;
}

export interface EvaluateTaskVerificationInput {
  readonly task: Pick<
    Task,
    | "id"
    | "title"
    | "status"
    | "tags"
    | "projectId"
    | "audience"
    | "kind"
    | "archivedAt"
    | "metadata"
    | "updatedAt"
    | "triggerChangedAt"
  > & {
    readonly description?: string | undefined;
    readonly output?: string | null | undefined;
  };
  readonly events: ReadonlyArray<TaskEvent>;
  readonly runs: ReadonlyArray<
    Pick<TaskAgentRun, "id" | "agentId" | "status" | "startedAt" | "completedAt">
  >;
  readonly agents: ReadonlyArray<LegacyMismatchAgent>;
  readonly workflowVersion?: TaskWorkflowVersion | undefined;
}

const decodeVerificationPayload = Schema.decodeUnknownOption(TaskVerificationPayload);
const decodeStatusChangedPayload = Schema.decodeUnknownOption(TaskStatusChangedPayload);

const REVIEW_STATUSES = ["To Verify", "Needs Review", "In Review"] as const;
const HUMAN_DECISION_STATUSES = ["Needs You", "Needs Input"] as const;
const REOPENED_STATUSES = ["To Do", "Queued", "In Progress", "Backlog", "Restored"] as const;

export function isTaskReviewStatus(status: string): boolean {
  return REVIEW_STATUSES.some((candidate) => sameTaskStatus(status, candidate));
}

function isHumanDecisionStatus(status: string): boolean {
  return HUMAN_DECISION_STATUSES.some((candidate) => sameTaskStatus(status, candidate));
}

function isReopenedStatus(status: string): boolean {
  return REOPENED_STATUSES.some((candidate) => sameTaskStatus(status, candidate));
}

function summarizeChecks(
  checks: ReadonlyArray<TaskVerificationCheck>,
): TaskVerificationCheckCounts {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const check of checks) {
    if (check.status === "passed") passed += 1;
    else if (check.status === "failed") failed += 1;
    else skipped += 1;
  }
  return { passed, failed, skipped, total: checks.length };
}

/**
 * Resolves the producing worker agent for a task so self-checks cannot pass as independent review.
 * When `subjectRunId` is given, that run's agent is the producer; otherwise the earliest completed
 * (or started) worker run that is not the reviewer's own run is treated as the producer.
 */
export function resolveProducerAgentId(input: {
  readonly runs: ReadonlyArray<Pick<TaskAgentRun, "id" | "agentId" | "startedAt" | "completedAt">>;
  readonly subjectRunId?: TaskAgentRunId | null | undefined;
  readonly excludeRunId?: string | null | undefined;
}): TaskAgentId | null {
  if (input.subjectRunId) {
    const subject = input.runs.find((run) => run.id === input.subjectRunId);
    if (subject) return subject.agentId;
  }
  const ordered = [...input.runs].sort((left, right) =>
    left.startedAt.localeCompare(right.startedAt),
  );
  const candidate = ordered.find((run) => run.id !== input.excludeRunId) ?? ordered[0];
  return candidate?.agentId ?? null;
}

function checkStaleness(input: {
  readonly record: EvaluatedVerificationRecord;
  readonly task: EvaluateTaskVerificationInput["task"];
  readonly runs: EvaluateTaskVerificationInput["runs"];
  readonly statusChanges: ReadonlyArray<{ readonly to: string; readonly at: string }>;
  readonly reviewOnlyRunIds?: ReadonlySet<string> | undefined;
}): { readonly reason: TaskVerificationStaleReason; readonly detail: string } | null {
  const { record, task, runs, statusChanges, reviewOnlyRunIds } = input;
  const recordedAtMs = Date.parse(record.recordedAt);
  const actorRunId = record.actor.type === "agent-run" ? record.actor.agentRunId : null;

  if (
    record.workFingerprint !== null &&
    task.description !== undefined &&
    task.output !== undefined
  ) {
    const currentFingerprint = taskWorkFingerprint({
      title: task.title,
      description: task.description,
      output: task.output,
    });
    if (currentFingerprint !== record.workFingerprint) {
      return {
        reason: "work-changed",
        detail: "Task content or output changed after this verification was recorded.",
      };
    }
  }

  const newerRun = runs.find((run) => {
    if (run.id === actorRunId || run.id === record.subjectRunId || reviewOnlyRunIds?.has(run.id)) {
      return false;
    }
    const runTimeMs = Date.parse(run.completedAt ?? run.startedAt);
    return Number.isFinite(runTimeMs) && Number.isFinite(recordedAtMs) && runTimeMs > recordedAtMs;
  });
  if (newerRun !== undefined) {
    return {
      reason: "newer-run",
      detail: "A newer worker run executed after this verification was recorded.",
    };
  }

  // Requesting changes returns the task to To Do as part of the decision.
  if (record.effectiveMode === "human-decision" && record.outcome === "failed") return null;

  const reopened = statusChanges.find((change) => {
    const changeMs = Date.parse(change.at);
    return (
      Number.isFinite(changeMs) &&
      Number.isFinite(recordedAtMs) &&
      changeMs > recordedAtMs &&
      isReopenedStatus(change.to)
    );
  });
  if (reopened !== undefined) {
    return {
      reason: "reopened",
      detail: `Task moved back to "${reopened.to}" after this verification was recorded.`,
    };
  }

  return null;
}

/**
 * Single shared source of truth for a task's verification status, freshness, independence,
 * legacy trigger mismatch diagnosis, and concrete next action.
 */
export function evaluateTaskVerification(
  input: EvaluateTaskVerificationInput,
): TaskVerificationSummary {
  const { task, events, runs, agents } = input;
  const workflowVersion = input.workflowVersion ?? CURRENT_TASK_WORKFLOW_VERSION;
  const agentNameById = new Map(agents.map((agent) => [agent.id as string, agent.name]));
  const agentIdByRunId = new Map(runs.map((run) => [run.id as string, run.agentId]));
  const legacyTriggerMismatches = findLegacyReviewTriggerMismatches({
    task,
    agents,
    runs,
    workflowVersion,
  });
  const legacyNotice = legacyReviewTriggerMismatchMessage(legacyTriggerMismatches);
  const distinctWorkerAgentCount = new Set(runs.map((run) => run.agentId)).size;
  const hasWorkerRuns = runs.length > 0;
  const isReviewStatus = isTaskReviewStatus(task.status);
  const hasOutput = Boolean(task.output?.trim());

  const statusChanges = events.flatMap((event) => {
    if (event.kind !== TASK_STATUS_CHANGED_EVENT) return [];
    return Option.match(decodeStatusChangedPayload(event.payload), {
      onNone: () => [],
      onSome: (payload) => [{ to: payload.to, at: event.createdAt }],
    });
  });

  // Repository events arrive newest-first; reversing before sorting ascending breaks same-ms ties cleanly.
  const records: EvaluatedVerificationRecord[] = [...events]
    .toReversed()
    .flatMap((event): EvaluatedVerificationRecord[] => {
      if (event.kind !== TASK_VERIFICATION_RECORDED_EVENT) return [];
      return Option.match(decodeVerificationPayload(event.payload), {
        onNone: () => [],
        onSome: (payload) => {
          const actorRunId = payload.actor.type === "agent-run" ? payload.actor.agentRunId : null;
          const resolvedAgentId =
            payload.agentId ??
            (actorRunId !== null ? (agentIdByRunId.get(actorRunId) ?? null) : null);
          const producerAgentId = resolveProducerAgentId({
            runs,
            subjectRunId: payload.subjectRunId,
            excludeRunId: actorRunId,
          });
          // Enforce independence defensively: an agent run cannot independently review its own work,
          // and only a person actor counts as a human decision.
          let effectiveMode: TaskVerificationMode = payload.mode;
          let downgradedFromIndependent = false;
          if (
            payload.mode === "independent-review" &&
            payload.actor.type === "agent-run" &&
            (resolvedAgentId === null ||
              producerAgentId === null ||
              resolvedAgentId === producerAgentId)
          ) {
            effectiveMode = "self-check";
            downgradedFromIndependent = true;
          } else if (payload.mode === "human-decision" && payload.actor.type !== "person") {
            effectiveMode = "self-check";
          }
          const checks = payload.checks ?? [];
          return [
            {
              eventId: event.id,
              recordedAt: event.createdAt,
              claimedMode: payload.mode,
              effectiveMode,
              downgradedFromIndependent,
              outcome: payload.outcome,
              risk: payload.risk ?? "routine",
              target: payload.target,
              summary: payload.summary,
              checks,
              checkCounts: summarizeChecks(checks),
              actor: payload.actor,
              agentId: resolvedAgentId,
              agentName:
                resolvedAgentId !== null ? (agentNameById.get(resolvedAgentId) ?? null) : null,
              subjectRunId: payload.subjectRunId ?? null,
              workFingerprint: payload.workFingerprint ?? null,
              taskTriggerChangedAt: payload.taskTriggerChangedAt ?? null,
            },
          ];
        },
      });
    })
    .toSorted((left, right) => left.recordedAt.localeCompare(right.recordedAt));

  const latest = records.at(-1) ?? null;

  if (latest === null) {
    if (isHumanDecisionStatus(task.status)) {
      return {
        state: "needs-human",
        isReviewStatus: true,
        latest: null,
        stale: false,
        staleReason: null,
        staleDetail: null,
        hasSupportingDeterministicPass: false,
        legacyTriggerMismatches,
        hasWorkerRuns,
        distinctWorkerAgentCount,
        hasUnstructuredOutputOnly: hasWorkerRuns && hasOutput,
        reason: "Waiting on a human decision or answer before work can continue.",
        nextAction:
          "Review the task output or open the worker chat, then decide and update status.",
      };
    }

    const doneWithWorker = sameTaskStatus(task.status, "Done") && hasWorkerRuns;
    if (!isReviewStatus && !doneWithWorker) {
      return {
        state: "not-applicable",
        isReviewStatus: false,
        latest: null,
        stale: false,
        staleReason: null,
        staleDetail: null,
        hasSupportingDeterministicPass: false,
        legacyTriggerMismatches,
        hasWorkerRuns,
        distinctWorkerAgentCount,
        hasUnstructuredOutputOnly: false,
        reason: "Verification applies once work is ready to review.",
        nextAction: "Wait for work to finish or update the task.",
      };
    }

    const hasUnstructuredOutputOnly = hasWorkerRuns && hasOutput;
    const baseReason = legacyNotice
      ? `${legacyNotice} No verifiable evidence tied to a revision or artifact is recorded.`
      : hasUnstructuredOutputOnly
        ? distinctWorkerAgentCount <= 1
          ? "Self-reported worker output only: no verifiable check tied to an exact revision or artifact was recorded."
          : "Worker output exists, but no verifiable check tied to an exact revision or artifact was recorded."
        : "No verifiable evidence tied to an exact revision or artifact has been recorded yet.";
    const nextAction = legacyTriggerMismatches.some((entry) => !entry.alreadyRanOnTask)
      ? "Inspect the worker output and approve & mark Done here, send it back to To Do, or deliberately update the legacy reviewer trigger for future tasks."
      : sameTaskStatus(task.status, "Done")
        ? "Completed without structured verification; record a human verification note if you want an audit trail."
        : "Review the work before approving it or requesting changes.";

    return {
      state: "missing-evidence",
      isReviewStatus,
      latest: null,
      stale: false,
      staleReason: null,
      staleDetail: null,
      hasSupportingDeterministicPass: false,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly,
      reason: baseReason,
      nextAction,
    };
  }

  const targetText = formatVerificationTarget(latest.target);
  const reviewOnlyRunIds = new Set<string>(
    records.flatMap((record) =>
      record.effectiveMode === "independent-review" &&
      record.actor.type === "agent-run" &&
      record.workFingerprint !== null &&
      record.workFingerprint === latest.workFingerprint
        ? [record.actor.agentRunId]
        : [],
    ),
  );
  const staleness = checkStaleness({
    record: latest,
    task,
    runs,
    statusChanges,
    reviewOnlyRunIds,
  });
  const hasSupportingDeterministicPass = records.some(
    (record) =>
      record.effectiveMode === "deterministic" &&
      record.outcome === "passed" &&
      record.target.kind === latest.target.kind &&
      record.target.ref === latest.target.ref &&
      checkStaleness({ record, task, runs, statusChanges, reviewOnlyRunIds }) === null,
  );

  if (staleness !== null) {
    return {
      state: "stale",
      isReviewStatus,
      latest,
      stale: true,
      staleReason: staleness.reason,
      staleDetail: staleness.detail,
      hasSupportingDeterministicPass,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly: false,
      reason: `Verification of ${targetText} is stale: ${staleness.detail}`,
      nextAction: "Re-verify the updated revision or artifact before marking Done.",
    };
  }

  if (latest.outcome === "failed") {
    const failedChecks = latest.checks
      .filter((check) => check.status === "failed")
      .map((check) => check.name);
    const failedSuffix = failedChecks.length > 0 ? ` (${failedChecks.join(", ")})` : "";
    return {
      state: "failed",
      isReviewStatus,
      latest,
      stale: false,
      staleReason: null,
      staleDetail: null,
      hasSupportingDeterministicPass,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly: false,
      reason:
        latest.effectiveMode === "human-decision"
          ? latest.summary
          : `Verification failed on ${targetText}${failedSuffix}: ${latest.summary}`,
      nextAction:
        latest.effectiveMode === "human-decision"
          ? "Update the work and submit it for review again."
          : "Fix the failed check(s), return the task to To Do or message the worker, then re-verify.",
    };
  }

  if (latest.outcome === "needs-human") {
    return {
      state: "needs-human",
      isReviewStatus: true,
      latest,
      stale: false,
      staleReason: null,
      staleDetail: null,
      hasSupportingDeterministicPass,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly: false,
      reason: `Human decision required on ${targetText}: ${latest.summary}`,
      nextAction: "Review the evidence and either Approve & mark Done or Request changes.",
    };
  }

  // outcome === "passed" and fresh
  if (latest.effectiveMode === "human-decision") {
    return {
      state: "verified-human",
      isReviewStatus,
      latest,
      stale: false,
      staleReason: null,
      staleDetail: null,
      hasSupportingDeterministicPass,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly: false,
      reason: latest.summary,
      nextAction: sameTaskStatus(task.status, "Done")
        ? "Verified and complete."
        : "Ready to mark Done.",
    };
  }

  if (latest.effectiveMode === "independent-review") {
    const reviewer = latest.agentName ?? "an independent reviewer";
    return {
      state: "verified-independent",
      isReviewStatus,
      latest,
      stale: false,
      staleReason: null,
      staleDetail: null,
      hasSupportingDeterministicPass,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly: false,
      reason: `Independently reviewed by ${reviewer} on ${targetText}: ${latest.summary}`,
      nextAction: sameTaskStatus(task.status, "Done")
        ? "Independently verified and complete."
        : "Approve & mark Done.",
    };
  }

  if (latest.effectiveMode === "deterministic") {
    const counts =
      latest.checkCounts.total > 0
        ? ` (${latest.checkCounts.passed}/${latest.checkCounts.total} passed)`
        : "";
    if (latest.risk === "risky") {
      return {
        state: "needs-independent-review",
        isReviewStatus,
        latest,
        stale: false,
        staleReason: null,
        staleDetail: null,
        hasSupportingDeterministicPass: true,
        legacyTriggerMismatches,
        hasWorkerRuns,
        distinctWorkerAgentCount,
        hasUnstructuredOutputOnly: false,
        reason: `Deterministic checks passed${counts} on ${targetText}, but this risky task still needs an independent review or human approval.${legacyNotice ? ` ${legacyNotice}` : ""}`,
        nextAction:
          "Inspect the revision and Approve & mark Done, or deliberately select an independent reviewer (no automatic paid review was started).",
      };
    }
    return {
      state: "verified-deterministic",
      isReviewStatus,
      latest,
      stale: false,
      staleReason: null,
      staleDetail: null,
      hasSupportingDeterministicPass: true,
      legacyTriggerMismatches,
      hasWorkerRuns,
      distinctWorkerAgentCount,
      hasUnstructuredOutputOnly: false,
      reason: `Deterministic checks passed${counts} on ${targetText}: ${latest.summary}`,
      nextAction: sameTaskStatus(task.status, "Done")
        ? "Verified with deterministic checks."
        : "Ready to Approve & mark Done.",
    };
  }

  // effectiveMode === "self-check"
  const workerName = latest.agentName ?? "the worker";
  const downgradedNote = latest.downgradedFromIndependent
    ? " (self-claimed independent review treated as self-check)"
    : "";
  const riskyNote =
    latest.risk === "risky" ? " Risky work requires an independent review or human approval." : "";
  return {
    state: "self-check-only",
    isReviewStatus,
    latest,
    stale: false,
    staleReason: null,
    staleDetail: null,
    hasSupportingDeterministicPass,
    legacyTriggerMismatches,
    hasWorkerRuns,
    distinctWorkerAgentCount,
    hasUnstructuredOutputOnly: false,
    reason: `Self-checked only by ${workerName} on ${targetText}${downgradedNote}.${riskyNote}${legacyNotice ? ` ${legacyNotice}` : ""}`,
    nextAction:
      latest.risk === "risky"
        ? "Inspect the revision and Approve & mark Done, or deliberately select an independent reviewer (no automatic paid review was started)."
        : "Confirm the evidence and Approve & mark Done, or run deterministic checks before closing.",
  };
}
