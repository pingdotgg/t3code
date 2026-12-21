import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const LIMIT_FAILOVER_WINDOW_MS = 10 * 60 * 1000;

export function usageLimitFailoverChainState(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "usageLimitContinuationOfRunId">
  >,
  failedRunId: RunId,
): {
  readonly switchCount: number;
  readonly attemptedInstanceIds: ReadonlySet<ProviderInstanceId>;
} {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const attemptedInstanceIds = new Set<ProviderInstanceId>();
  const visited = new Set<RunId>();
  let switchCount = 0;
  let current = byId.get(failedRunId);
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    attemptedInstanceIds.add(current.providerInstanceId);
    const parentId = current.usageLimitContinuationOfRunId;
    if (parentId === undefined) break;
    const parent = byId.get(parentId);
    if (parent !== undefined && parent.providerInstanceId !== current.providerInstanceId) {
      switchCount += 1;
    }
    current = parent;
  }
  return { switchCount, attemptedInstanceIds };
}

export function limitFailoverCommand(input: {
  readonly threadId: ThreadId;
  readonly failedRunId: RunId;
  readonly targetSelection: ModelSelection;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly hadSideEffects: boolean;
  readonly attempt?: number;
  readonly nonce?: number;
}): OrchestrationV2Command {
  const text = input.hadSideEffects
    ? `The previous provider account (${input.fromLabel}) reached its usage limit mid-turn. You are continuing on ${input.toLabel} via context handoff. Some commands, edits, or tool calls may have already executed before the limit hit: inspect current workspace and git state before repeating any side-effecting action, then continue where you left off.`
    : `The previous provider account (${input.fromLabel}) reached its usage limit. Continue where you left off.`;
  const identity = `${input.threadId}:${input.failedRunId}`;
  const commandKey =
    input.nonce !== undefined
      ? `limit-failover:${identity}:${input.nonce}:${input.attempt ?? 0}`
      : input.attempt !== undefined && input.attempt > 0
        ? `limit-failover:${identity}:${input.attempt}`
        : `limit-failover:${identity}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(commandKey),
    messageId: MessageId.make(commandKey),
    threadId: input.threadId,
    usageLimitContinuationOfRunId: input.failedRunId,
    modelSelection: input.targetSelection,
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
