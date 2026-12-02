import {
  type CommandId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

/**
 * An app-owned task's standing with its parent: `live` while its child works on it, `finished`
 * once its result reached the parent or never will (a cancel), `stopped` when a Stop ended it
 * before its result reached the parent. Resume reopens a stopped task once.
 */
export type DelegatedTaskLifecycle = "live" | "finished" | "stopped";

export function delegatedTaskLifecycle(
  task: Pick<OrchestrationV2Subagent, "status" | "stoppedBy" | "cancelledRunId">,
): DelegatedTaskLifecycle {
  if (task.stoppedBy !== undefined && task.cancelledRunId === undefined) return "stopped";
  return isOrchestrationV2WorkActive(task.status) || task.status === "idle" ? "live" : "finished";
}

/** Whether a Stop on this thread ended delegated tasks that Resume can reopen. */
export function hasStoppedDelegatedTasks(projection: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "stoppedBy" | "cancelledRunId">
  >;
}): boolean {
  return projection.subagents.some(
    (task) => task.origin === "app_owned" && delegatedTaskLifecycle(task) === "stopped",
  );
}

/** Stop disposes the result the parent was owed, and names the Stop that did. */
export function stopDelegatedTask(
  task: OrchestrationV2Subagent,
  stopCommandId: CommandId,
  now: DateTime.Utc,
): OrchestrationV2Subagent {
  return {
    ...task,
    stoppedBy: stopCommandId,
    completionDelivery: { state: "disposed", observedByRunId: null },
    updatedAt: now,
  };
}

/** The task's status while the child run that continues it waits in or leaves the queue. */
export function liveDelegatedTaskStatus(
  run: Pick<OrchestrationV2Run, "status" | "queueHeld">,
): OrchestrationV2Subagent["status"] {
  if (run.status === "queued") return run.queueHeld === true ? "idle" : "pending";
  return run.status === "waiting" ? "waiting" : "running";
}

/**
 * Resume reopens a task its Stop ended, so the parent is owed its result again. `live` means its
 * child goes on with it: the task has no result until that work ends. `redeliver` means its child
 * has nothing left to do for it: the task keeps the result it has, which then reaches the parent.
 * Undefined for a task no Stop ended, so a second Resume changes nothing.
 */
export function resumeDelegatedTask(
  task: OrchestrationV2Subagent,
  resume:
    | { readonly type: "live"; readonly status: OrchestrationV2Subagent["status"] }
    | { readonly type: "redeliver" },
  now: DateTime.Utc,
): OrchestrationV2Subagent | undefined {
  if (delegatedTaskLifecycle(task) !== "stopped") return undefined;
  const { stoppedBy: _stoppedBy, ...rest } = task;
  const owed: OrchestrationV2Subagent = {
    ...rest,
    completionDelivery: { state: "pending", observedByRunId: null },
    updatedAt: now,
  };
  if (resume.type === "redeliver" || isOrchestrationV2WorkActive(task.status)) return owed;
  return { ...owed, status: resume.status, result: null, completedAt: null };
}
