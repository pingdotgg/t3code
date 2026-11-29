import {
  workflowQuestionKey,
  type WorkflowCounts,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunStatus,
  type WorkflowRunsSnapshot,
  type WorkflowRunsUpdate,
} from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

export type WorkflowPoolPlaceState = "queued" | "held" | "away" | "returning";

export type WorkflowRunLifecycleState =
  | { readonly status: "running" }
  | { readonly status: "waiting"; readonly detail: string | null }
  | { readonly status: "paused"; readonly held: boolean; readonly pauses: number }
  | {
      readonly status: "completed" | "stopped" | "skipped" | "cancelled";
      readonly endedAt: string;
    };

const TERMINAL_WORKFLOW_RUN_STATUSES: ReadonlySet<WorkflowRunStatus> = new Set([
  "completed",
  "stopped",
  "skipped",
  "cancelled",
]);

const ALLOWED_WORKFLOW_RUN_TRANSITIONS: Readonly<
  Record<WorkflowRunStatus, ReadonlySet<WorkflowRunStatus>>
> = {
  running: new Set(["waiting", "paused", "completed", "stopped", "skipped", "cancelled"]),
  waiting: new Set(["running", "paused", "completed", "stopped", "skipped", "cancelled"]),
  paused: new Set(["running", "waiting", "cancelled", "stopped"]),
  completed: new Set(),
  stopped: new Set(),
  skipped: new Set(),
  cancelled: new Set(),
};

const ALLOWED_WORKFLOW_POOL_PLACE_TRANSITIONS: Readonly<
  Record<WorkflowPoolPlaceState, ReadonlySet<WorkflowPoolPlaceState>>
> = {
  queued: new Set(["held"]),
  held: new Set(["away"]),
  away: new Set(["returning"]),
  returning: new Set(["held", "away"]),
};

export function isTerminalWorkflowRunStatus(status: WorkflowRunStatus): boolean {
  return TERMINAL_WORKFLOW_RUN_STATUSES.has(status);
}

export function canTransitionWorkflowRunStatus(
  from: WorkflowRunStatus,
  to: WorkflowRunStatus,
): boolean {
  return ALLOWED_WORKFLOW_RUN_TRANSITIONS[from].has(to);
}

export function canTransitionWorkflowPoolPlaceState(
  from: WorkflowPoolPlaceState,
  to: WorkflowPoolPlaceState,
): boolean {
  return ALLOWED_WORKFLOW_POOL_PLACE_TRANSITIONS[from].has(to);
}

function sameJsonValue(left: Schema.Json | null, right: Schema.Json | null): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index]!, right[index]!)) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  const leftObj = left as Schema.JsonObject;
  const rightObj = right as Schema.JsonObject;
  const leftKeys = Object.keys(leftObj);
  const rightKeys = Object.keys(rightObj);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightObj, key)) return false;
    if (!sameJsonValue(leftObj[key] ?? null, rightObj[key] ?? null)) return false;
  }
  return true;
}

function sameStringArray(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameWorkflowRun(left: WorkflowRun, right: WorkflowRun): boolean {
  if (left === right) return true;
  if (
    left.runId !== right.runId ||
    left.updatedAt !== right.updatedAt ||
    left.status !== right.status ||
    left.endedAt !== right.endedAt ||
    left.title !== right.title ||
    left.detail !== right.detail ||
    left.pauses !== right.pauses ||
    left.retired !== right.retired ||
    left.resumesAt !== right.resumesAt ||
    left.version !== right.version ||
    left.workflow !== right.workflow ||
    left.startedAt !== right.startedAt ||
    left.parentRunId !== right.parentRunId ||
    left.parentStep !== right.parentStep
  ) {
    return false;
  }
  if (!sameStringArray(left.tags, right.tags)) return false;
  if (left.subject !== right.subject) {
    if (left.subject === undefined || right.subject === undefined) return false;
    if (
      left.subject.kind !== right.subject.kind ||
      left.subject.key !== right.subject.key ||
      left.subject.title !== right.subject.title ||
      left.subject.url !== right.subject.url ||
      !sameJsonValue(left.subject.address, right.subject.address)
    ) {
      return false;
    }
  }
  return sameJsonValue(left.result, right.result);
}

function sameWorkflowQuestion(left: WorkflowQuestion, right: WorkflowQuestion): boolean {
  if (left === right) return true;
  if (
    left.runId !== right.runId ||
    left.name !== right.name ||
    left.kind !== right.kind ||
    left.askedAt !== right.askedAt
  ) {
    return false;
  }
  if (left.thread !== right.thread) {
    if (left.thread === null || right.thread === null) return false;
    if (
      left.thread.threadId !== right.thread.threadId ||
      left.thread.environmentId !== right.thread.environmentId
    ) {
      return false;
    }
  }
  return sameJsonValue(left.request, right.request);
}

export function sameWorkflowCounts(left: WorkflowCounts, right: WorkflowCounts): boolean {
  return (
    left.needsYou === right.needsYou && left.active === right.active && left.total === right.total
  );
}

export interface IndexedWorkflowSnapshot {
  readonly runs: ReadonlyMap<string, WorkflowRun>;
  readonly questions: ReadonlyMap<string, WorkflowQuestion>;
}

export function indexWorkflowSnapshot(snapshot: WorkflowRunsSnapshot): IndexedWorkflowSnapshot {
  const runs = new Map<string, WorkflowRun>();
  for (const run of snapshot.runs) runs.set(run.runId, run);
  const questions = new Map<string, WorkflowQuestion>();
  for (const question of snapshot.questions) {
    questions.set(workflowQuestionKey(question), question);
  }
  return { runs, questions };
}

export function diffWorkflowSnapshots(
  previous: IndexedWorkflowSnapshot | undefined,
  nextSnapshot: WorkflowRunsSnapshot,
  nextIndexed: IndexedWorkflowSnapshot = indexWorkflowSnapshot(nextSnapshot),
): { readonly indexed: IndexedWorkflowSnapshot; readonly update: WorkflowRunsUpdate } {
  if (previous === undefined) {
    return { indexed: nextIndexed, update: nextSnapshot };
  }
  const changedRuns: Array<WorkflowRun> = [];
  for (const run of nextSnapshot.runs) {
    const prior = previous.runs.get(run.runId);
    if (prior === undefined || !sameWorkflowRun(prior, run)) {
      changedRuns.push(run);
    }
  }
  const removed: Array<string> = [];
  for (const runId of previous.runs.keys()) {
    if (!nextIndexed.runs.has(runId)) removed.push(runId);
  }
  const changedQuestions: Array<WorkflowQuestion> = [];
  for (const question of nextSnapshot.questions) {
    const prior = previous.questions.get(workflowQuestionKey(question));
    if (prior === undefined || !sameWorkflowQuestion(prior, question)) {
      changedQuestions.push(question);
    }
  }
  const closed: Array<{ readonly runId: string; readonly name: string }> = [];
  for (const [key, prior] of previous.questions) {
    if (!nextIndexed.questions.has(key)) {
      closed.push({ runId: prior.runId, name: prior.name });
    }
  }
  return {
    indexed: nextIndexed,
    update: {
      _tag: "changed",
      runs: changedRuns,
      removed,
      questions: changedQuestions,
      closed,
    },
  };
}

export interface BroadcastWorkflowFrame {
  readonly rev: number;
  readonly prevRev: number | null;
  readonly snapshot: WorkflowRunsSnapshot;
  readonly indexed: IndexedWorkflowSnapshot;
  /** Precomputed delta from `prevRev -> rev` so caught-up subscribers skip O(N) diffing. */
  readonly delta: WorkflowRunsUpdate | null;
}

export interface SubscriberWorkflowCursor {
  readonly rev: number | null;
  readonly indexed: IndexedWorkflowSnapshot;
}

export function buildBroadcastWorkflowFrame(
  previous: BroadcastWorkflowFrame | undefined,
  nextSnapshot: WorkflowRunsSnapshot,
): BroadcastWorkflowFrame {
  const nextIndexed = indexWorkflowSnapshot(nextSnapshot);
  const rev = (previous?.rev ?? 0) + 1;
  if (previous === undefined) {
    return {
      rev,
      prevRev: null,
      snapshot: nextSnapshot,
      indexed: nextIndexed,
      delta: null,
    };
  }
  const { update } = diffWorkflowSnapshots(previous.indexed, nextSnapshot, nextIndexed);
  return {
    rev,
    prevRev: previous.rev,
    snapshot: nextSnapshot,
    indexed: nextIndexed,
    delta: update,
  };
}

export function applyBroadcastWorkflowFrame(
  cursor: SubscriberWorkflowCursor | undefined,
  frame: BroadcastWorkflowFrame,
): { readonly cursor: SubscriberWorkflowCursor; readonly update: WorkflowRunsUpdate } {
  if (cursor === undefined) {
    return {
      cursor: { rev: frame.rev, indexed: frame.indexed },
      update: frame.snapshot,
    };
  }
  if (frame.delta !== null && cursor.rev !== null && cursor.rev === frame.prevRev) {
    return {
      cursor: { rev: frame.rev, indexed: frame.indexed },
      update: frame.delta,
    };
  }
  const { indexed, update } = diffWorkflowSnapshots(cursor.indexed, frame.snapshot, frame.indexed);
  return {
    cursor: { rev: frame.rev, indexed },
    update,
  };
}
