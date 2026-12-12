import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { fullReadAt } from "@t3tools/provider-core/server/usageLimits";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  exhaustedUsageWindow,
  usageObservationFresh,
  usageWindowAppliesToModel,
  usageWindowLimitEnd,
} from "@t3tools/shared/usageLimits";
import { recordedUsageLimitEnd, refusalEnds, refusalHolds } from "./AccountRouting.ts";
import { typedByPersonInClient } from "./CommandPolicy.ts";
import type { RecordedUsageLimit } from "./ProjectionStore.ts";
import { continuationSource } from "./RestartBackgroundNote.ts";

export const MAX_AUTOMATIC_RESUMES_PER_DEMAND = 1;

/** Remaining quota percent at or below which unattended recovery resumes defer. */
export const SCARCITY_REMAINING_PERCENT_THRESHOLD = 15;

/** Remaining quota percent at or below which cross-provider lockout spillover defers. */
export const LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD = 30;

export type RecoveryOriginKind = "usage_limit" | "automatic" | "external_agent";

export interface ClassifiedRecoverySend {
  readonly kind: RecoveryOriginKind;
  readonly targetRunId: RunId | undefined;
  readonly explicitContinuation: boolean;
}

function isSentByThreadDelegator(
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "lineage" | "delegatedFrom">,
  sender: {
    readonly senderThreadId?: string | undefined;
    readonly linkedSender?:
      | { readonly environmentId: string; readonly threadId: string }
      | undefined;
  },
): boolean {
  return (
    (thread.lineage.parentThreadId !== null &&
      sender.senderThreadId === thread.lineage.parentThreadId) ||
    (thread.delegatedFrom != null &&
      sender.linkedSender?.environmentId === thread.delegatedFrom.environmentId &&
      sender.linkedSender.threadId === thread.delegatedFrom.threadId)
  );
}

/**
 * Classifies whether a `message.dispatch` command is a recovery-origin send that must obey the
 * per-(thread, demand) cap, backoff, epoch fence, scarcity admission, and compact cross-provider
 * handoff rules. User sends, delegator follow-ups, scheduled starts, completion/question wakes,
 * and server-restart continuations return null.
 */
export function classifyRecoverySend(input: {
  readonly command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;
  readonly hasDelegatedCompletion: boolean;
}): ClassifiedRecoverySend | null {
  const { command, projection, hasDelegatedCompletion } = input;
  if (command.usageLimitContinuationOfRunId !== undefined) {
    return {
      kind: "usage_limit",
      targetRunId: command.usageLimitContinuationOfRunId,
      explicitContinuation: true,
    };
  }
  if (command.automaticContinuationOfRunId !== undefined) {
    return {
      kind: "automatic",
      targetRunId: command.automaticContinuationOfRunId,
      explicitContinuation: true,
    };
  }
  if (command.restartContinuationOfRunId !== undefined) return null;
  if (command.createdBy === "user") return null;
  if (isSentByThreadDelegator(projection.thread, command)) return null;
  if (
    command.scheduledTaskId !== undefined ||
    hasDelegatedCompletion ||
    command.notification !== undefined
  )
    return null;

  if (command.manualContinuationOfRunId !== undefined) {
    return {
      kind: "external_agent",
      targetRunId: command.manualContinuationOfRunId,
      explicitContinuation: true,
    };
  }
  // A sender's demand belongs to its new work. Recovery tools can also have a
  // demand of their own, so their explicit intent takes precedence over that ID.
  if (
    command.creationSource === "mcp" &&
    (command.agentRecovery ||
      command.text.startsWith("Automatic resume by Chat Doctor.") ||
      command.text.startsWith("Automatic restart by Chat Doctor.") ||
      /^(?:continue|resume)(?: where you left off)?[.!]?$/i.test(command.text.trim()) ||
      (command.demandId == null &&
        command.senderThreadId === undefined &&
        command.linkedSender === undefined &&
        /^continue\b/i.test(command.text.trimStart())))
  ) {
    const latest = latestExecutedRun(projection.runs);
    if (latest !== null && (latest.status === "failed" || latest.status === "interrupted")) {
      return {
        kind: "external_agent",
        targetRunId: latest.id,
        explicitContinuation: false,
      };
    }
  }
  return null;
}

/** Stable demand identifier for a run on its thread, falling back to the continuation chain's root run. */
export function demandKeyForRun(
  run: OrchestrationV2Run,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): string {
  if (run.demandId != null) return run.demandId;
  const origin = continuationSource(run, projection);
  return origin.demandId ?? origin.id;
}

/** Whether a historical run in `projection` was started by a recovery-origin send. */
export function isRecoveryRun(
  run: OrchestrationV2Run,
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
): boolean {
  if (
    run.recoveryOrigin === true ||
    run.usageLimitContinuationOfRunId !== undefined ||
    run.automaticContinuationOfRunId !== undefined
  )
    return true;
  if (run.manualContinuationOfRunId === undefined) return false;
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  if (message === undefined) return false;
  return message.createdBy !== "user" && !isSentByThreadDelegator(projection.thread, message);
}

/** Counts active, queued, and executed recovery runs already admitted for `(threadId, demandKey)`. */
export function countRecoveryResumesForDemand(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  demandKey: string,
): number {
  let count = 0;
  for (const run of projection.runs) {
    if (run.status === "rolled_back") continue;
    // A resume cancelled before reaching a provider (e.g., cut by server restart) never ran.
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (!isRecoveryRun(run, projection)) continue;
    if (demandKeyForRun(run, projection) === demandKey) count += 1;
  }
  return count;
}

function isUserInitiatedMessage(message: OrchestrationV2ConversationMessage): boolean {
  return (
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.delegatedCompletion === undefined
  );
}

/**
 * True when a person started this chat (interactive user chat), exempting it from unattended
 * scarcity deferral. Delegated subagents, scheduled chats, workflow runs, and agent-launched
 * chats return false unless a person later typed in the chat.
 */
export function threadStartedByUser(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): boolean {
  const { thread, runs, messages } = projection;
  if (
    isDelegatedAppThread(thread) ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.workflowRun != null
  ) {
    return false;
  }
  if (messages.some((message) => typedByPersonInClient(message))) {
    return true;
  }
  if (thread.launchedFrom != null) {
    return false;
  }
  const firstRun = runs.reduce<OrchestrationV2Run | undefined>(
    (earliest, candidate) =>
      earliest === undefined || candidate.ordinal < earliest.ordinal ? candidate : earliest,
    undefined,
  );
  const firstMessage =
    firstRun === undefined
      ? messages[0]
      : messages.find((candidate) => candidate.id === firstRun.userMessageId);
  if (firstMessage === undefined) return thread.createdBy === "user";
  return isUserInitiatedMessage(firstMessage);
}

export type RecoveryResumeGuardDecision =
  | {
      readonly kind: "allow";
      readonly demandKey: string;
      readonly priorResumes: number;
    }
  | {
      readonly kind: "cap_reached";
      readonly demandKey: string;
      readonly priorResumes: number;
      readonly maxResumes: number;
    }
  | {
      readonly kind: "backoff";
      readonly demandKey: string;
      readonly priorResumes: number;
      readonly notBeforeMs: number;
    };

export function evaluateRecoveryResumeGuard(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">;
  readonly targetRun: OrchestrationV2Run;
  readonly targetInstanceId: ProviderInstanceId;
  readonly targetFailureClass: string | null | undefined;
  readonly targetResetAt: string | null | undefined;
  readonly nowMs: number;
  readonly allowEarlySameInstance?: boolean;
  readonly maxResumes?: number;
}): RecoveryResumeGuardDecision {
  const maxResumes = input.maxResumes ?? MAX_AUTOMATIC_RESUMES_PER_DEMAND;
  const demandKey = demandKeyForRun(input.targetRun, input.projection);
  const priorResumes = countRecoveryResumesForDemand(input.projection, demandKey);
  if (priorResumes >= maxResumes) {
    return { kind: "cap_reached", demandKey, priorResumes, maxResumes };
  }
  if (
    input.targetFailureClass === "usage_limit" &&
    input.targetResetAt != null &&
    input.targetInstanceId === input.targetRun.providerInstanceId &&
    input.allowEarlySameInstance !== true
  ) {
    const resetMs = Date.parse(input.targetResetAt);
    if (Number.isFinite(resetMs) && resetMs > input.nowMs) {
      return { kind: "backoff", demandKey, priorResumes, notBeforeMs: resetMs };
    }
  }
  return { kind: "allow", demandKey, priorResumes };
}

export type RecoveryScarcityDecision =
  | {
      readonly kind: "allow";
      readonly reason: "user_started_exempt" | "provider_unknown" | "sufficient_headroom";
    }
  | {
      readonly kind: "defer";
      readonly reason:
        | "target_allowance_exhausted"
        | "target_usage_limited"
        | "low_remaining_headroom"
        | "lockout_spillover_headroom";
      readonly remainingPercent?: number;
    };

function providerHasActiveLimit(
  provider: ServerProvider,
  nowMs: number,
  recordedLimits: ReadonlyMap<ProviderInstanceId, ReadonlyArray<RecordedUsageLimit>>,
): boolean {
  const limits = provider.usageLimits;
  if (limits?.usageAllowed === false) return true;
  if (limits?.unavailable?.reason !== "unsupported" && exhaustedUsageWindow(provider, nowMs))
    return true;
  const refusals = recordedLimits.get(provider.instanceId) ?? [];
  return refusals.some(
    (refusal) =>
      refusalHolds(provider, refusal) && recordedUsageLimitEnd(provider, refusal).end > nowMs,
  );
}

/**
 * Checks whether allowance on `targetInstanceId` is too scarce for an unattended recovery resume.
 * Chats started by the user are always exempt from scarcity deferral.
 */
export function evaluateRecoveryScarcity(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly targetInstanceId: ProviderInstanceId;
  readonly targetModel: string;
  readonly sourceDriver: ProviderDriverKind | null;
  readonly startedByUser: boolean;
  readonly nowMs: number;
  readonly recordedLimits: ReadonlyMap<ProviderInstanceId, ReadonlyArray<RecordedUsageLimit>>;
}): RecoveryScarcityDecision {
  if (input.startedByUser) {
    return { kind: "allow", reason: "user_started_exempt" };
  }
  const target = input.providers.find((provider) => provider.instanceId === input.targetInstanceId);
  if (target === undefined) {
    return { kind: "allow", reason: "provider_unknown" };
  }
  const limits = target.usageLimits;
  if (limits?.usageAllowed === false) {
    return { kind: "defer", reason: "target_allowance_exhausted" };
  }
  const canonicalTargetModel =
    resolveSelectableModel(target.driver, input.targetModel, target.models) ?? input.targetModel;
  const targetRefusals = input.recordedLimits.get(target.instanceId) ?? [];
  if (refusalEnds(target, targetRefusals, input.nowMs, canonicalTargetModel).length > 0) {
    return { kind: "defer", reason: "target_usage_limited" };
  }
  if (!limits || limits.unavailable?.reason === "unsupported" || limits.windows.length === 0) {
    return { kind: "allow", reason: "sufficient_headroom" };
  }
  // A routing estimate can reach zero without any usage. For a stream-only login,
  // deferring on that estimate would prevent the turn that refreshes the reading.
  if (exhaustedUsageWindow(target, input.nowMs, canonicalTargetModel)) {
    return { kind: "defer", reason: "low_remaining_headroom", remainingPercent: 0 };
  }
  const readAt = fullReadAt(limits);
  let minRemaining = 100;
  for (const window of limits.windows) {
    // The exhaustion check above already accounts for banked resets and pooled limits.
    if (
      window.usedPercent >= 100 ||
      !usageWindowAppliesToModel(target, window, canonicalTargetModel) ||
      !usageObservationFresh(window.observedAt ?? readAt, input.nowMs) ||
      usageWindowLimitEnd(limits, window) <= input.nowMs
    )
      continue;
    minRemaining = Math.min(minRemaining, 100 - window.usedPercent);
  }
  if (minRemaining <= SCARCITY_REMAINING_PERCENT_THRESHOLD) {
    return {
      kind: "defer",
      reason: "low_remaining_headroom",
      remainingPercent: minRemaining,
    };
  }
  const isCrossProviderSpillover =
    input.sourceDriver !== null && target.driver !== input.sourceDriver;
  if (
    isCrossProviderSpillover &&
    minRemaining <= LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD &&
    input.providers.some(
      (provider) =>
        provider.instanceId !== target.instanceId &&
        provider.enabled &&
        providerHasActiveLimit(provider, input.nowMs, input.recordedLimits),
    )
  ) {
    return {
      kind: "defer",
      reason: "lockout_spillover_headroom",
      remainingPercent: minRemaining,
    };
  }
  return { kind: "allow", reason: "sufficient_headroom" };
}
