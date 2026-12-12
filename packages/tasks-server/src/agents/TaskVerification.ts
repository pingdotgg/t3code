import {
  evaluateTaskVerification,
  resolveProducerAgentId,
  TASK_HISTORY_EVENT_KINDS,
  TASK_VERIFICATION_RECORDED_EVENT,
  TaskEventId,
  TaskVerificationPayload,
  taskWorkFingerprint,
  type TaskActor,
  type TaskAgentRun,
  type TaskEvent,
  type TaskVerificationSummary,
  type TaskVerifyInput,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { TaskRepositoryError } from "../persistence/Errors.ts";
import type { TaskRepositoryShape } from "../persistence/TaskRepository.ts";

export type RecordTaskVerificationResult =
  | {
      readonly ok: true;
      readonly dryRun: boolean;
      readonly event: TaskEvent;
      readonly verification: TaskVerificationSummary;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

/**
 * Validates accountability rules and persists a structured verification event tied
 * to an exact revision or artifact. Enforces server-authoritative actor/agent identity,
 * blocks self-certified independent reviews and agent-forged human decisions, and stamps
 * the task's current work fingerprint so later edits mark verification stale.
 */
export const recordTaskVerification = Effect.fn("TaskVerification.record")(function* (params: {
  readonly repository: TaskRepositoryShape;
  readonly eventId: TaskEventId;
  readonly createdAt: string;
  readonly input: TaskVerifyInput;
  readonly actor: TaskActor;
  readonly callerRun: TaskAgentRun | null;
  readonly expectedWorkFingerprint?: string | undefined;
  readonly dryRun: boolean;
}): Effect.fn.Return<RecordTaskVerificationResult, TaskRepositoryError> {
  const { repository, eventId, createdAt, input, actor, callerRun, dryRun } = params;
  const taskOption = yield* repository.getById({ id: input.taskId });
  if (Option.isNone(taskOption)) {
    return { ok: false, error: `Task '${input.taskId}' was not found.` };
  }
  const task = taskOption.value;
  const fingerprint = taskWorkFingerprint(task);
  if (
    params.expectedWorkFingerprint !== undefined &&
    params.expectedWorkFingerprint !== fingerprint
  ) {
    return {
      ok: false,
      error: "The task changed during review. Reopen it and review the latest work.",
    };
  }

  if (input.mode === "human-decision" && actor.type !== "person") {
    return {
      ok: false,
      error:
        "Only a person can record a human-decision verification. Use mode 'self-check', 'deterministic', or 'independent-review' (with outcome 'needs-human' when a person must decide).",
    };
  }

  const checks = input.checks ?? [];
  const hasFailedCheck = checks.some((check) => check.status === "failed");
  const hasPassedCheck = checks.some((check) => check.status === "passed");
  if (input.outcome === "passed" && hasFailedCheck) {
    return {
      ok: false,
      error: "Cannot record verification outcome 'passed' while one or more checks failed.",
    };
  }
  if (input.mode === "deterministic") {
    if (checks.length === 0) {
      return {
        ok: false,
        error: "Deterministic verification requires at least one named check in checks.",
      };
    }
    if (input.outcome === "passed" && !hasPassedCheck) {
      return {
        ok: false,
        error:
          "Deterministic verification with outcome 'passed' requires at least one passing check.",
      };
    }
  }

  const runs = yield* repository.searchAgentRuns({ taskId: task.id, limit: 100 });
  const callerRunId = actor.type === "agent-run" ? actor.agentRunId : null;
  const callerAgentId = callerRun?.agentId ?? null;

  if (input.mode === "independent-review" && actor.type === "agent-run") {
    const producerAgentId = resolveProducerAgentId({
      runs,
      subjectRunId: input.subjectRunId,
      excludeRunId: callerRunId,
    });
    if (callerAgentId === null || producerAgentId === null || producerAgentId === callerAgentId) {
      return {
        ok: false,
        error: `Agent '${callerAgentId ?? "unknown"}' cannot record an independent-review for its own work. Use mode 'self-check' or 'deterministic', or have a different reviewer verify the revision.`,
      };
    }
  }

  const subjectRunId =
    input.subjectRunId ??
    runs.find((run) => run.id !== callerRunId)?.id ??
    callerRun?.id ??
    undefined;

  const payload: TaskVerificationPayload = {
    mode: input.mode,
    outcome: input.outcome,
    ...(input.risk !== undefined ? { risk: input.risk } : {}),
    target: input.target,
    summary: input.summary,
    ...(checks.length > 0 ? { checks } : {}),
    actor,
    ...(callerAgentId !== null ? { agentId: callerAgentId } : {}),
    ...(subjectRunId !== undefined ? { subjectRunId } : {}),
    workFingerprint: fingerprint,
    taskTriggerChangedAt: task.triggerChangedAt,
  };

  const event: TaskEvent = {
    id: eventId,
    taskId: task.id,
    kind: TASK_VERIFICATION_RECORDED_EVENT,
    payload,
    createdAt,
  };

  const stored = dryRun ? event : yield* repository.appendEvent(event);
  const [{ events: historyEvents }, agents, workflowVersion] = yield* Effect.all([
    repository.events({
      taskId: task.id,
      kinds: [...TASK_HISTORY_EVENT_KINDS],
      limit: 200,
    }),
    repository.listAllAgents(),
    repository.workflowVersion(),
  ]);
  const allEvents = dryRun ? [stored, ...historyEvents] : historyEvents;
  const verification = evaluateTaskVerification({
    task,
    events: allEvents,
    runs,
    agents,
    workflowVersion,
  });

  return {
    ok: true,
    dryRun,
    event: stored,
    verification,
  };
});
