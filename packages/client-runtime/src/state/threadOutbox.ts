import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";

import { scopedThreadKey } from "../environment/scoped.ts";
import { isTransportConnectionErrorMessage } from "../errors/transport.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import type { EnvironmentShellStatus } from "./shell.ts";
import type { ThreadFamilyRead } from "./threadFamilies.ts";

const THREAD_OUTBOX_MAX_RETRY_DELAY_MS = 16_000;
const CLOCK_SKEW_TOLERANCE_MS = 5_000;

export function threadOutboxRetryDelayMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), THREAD_OUTBOX_MAX_RETRY_DELAY_MS);
}

export type ThreadOutboxDeliveryAction = "wait" | "remove" | "send";

export function resolveThreadOutboxDeliveryAction(input: {
  readonly isCreation: boolean;
  readonly threadExists: boolean;
  readonly shellStatus: EnvironmentShellStatus;
  readonly environmentConnected: boolean;
  /**
   * Set when the shell can leave idle subagent children out: absence alone is not deletion there,
   * only a settled family read without the row is.
   */
  readonly familyRead?: ThreadFamilyRead;
}): ThreadOutboxDeliveryAction {
  if (input.isCreation) {
    if (input.threadExists) {
      return "remove";
    }
    // Wait for live shells; an unsynchronized list can hide delivered creations and cause duplicate re-issuance.
    return input.environmentConnected && input.shellStatus === "live" ? "send" : "wait";
  }
  if (!input.threadExists) {
    return input.shellStatus === "live" &&
      (input.familyRead === undefined || input.familyRead === "settled")
      ? "remove"
      : "wait";
  }
  return input.environmentConnected ? "send" : "wait";
}

function errorMessage(error: unknown): string | null {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    return typeof error.message === "string" ? error.message : null;
  }
  return typeof error === "string" ? error : null;
}

function isTransientUploadHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Dispatch/auth rejections invalidate payloads; other typed failures may be disconnected transports and must retry. */
export function shouldRetryThreadOutboxDelivery(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    switch (error._tag) {
      case "OrchestrationDispatchCommandError":
      case "EnvironmentAuthorizationError":
        return false;
      case "ConnectionTransientError":
      case "RpcClientError":
      case "EnvironmentRpcUnavailableError":
      case "EnvironmentNotRegisteredError":
        return true;
      // A shared upload's failure decides by HTTP status or what made the upload fail.
      case "AttachmentUploadError":
      case "OutboxAttachmentTransferError": {
        if ("status" in error && typeof error.status === "number") {
          return isTransientUploadHttpStatus(error.status);
        }
        if ("cause" in error && error.cause !== undefined) {
          return shouldRetryThreadOutboxDelivery(error.cause);
        }
        return false;
      }
      default:
        break;
    }
  }
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) {
    return true;
  }
  return isTransportConnectionErrorMessage(errorMessage(error));
}

export type ThreadOutboxCommandStage = "settings-sync" | "start-turn";
export type ThreadOutboxFailureAction = "retry" | "restore";

export function resolveThreadOutboxFailureAction(input: {
  readonly stage: ThreadOutboxCommandStage;
  readonly error: unknown;
  readonly interrupted: boolean;
}): ThreadOutboxFailureAction {
  // A rejected command ID is answered from its stored receipt, so only transport failures can heal.
  return input.interrupted || shouldRetryThreadOutboxDelivery(input.error) ? "retry" : "restore";
}

export type ThreadOutboxStage = "compact" | "runtime-mode" | "interaction-mode" | "branch";

/** Derives a stable per-stage command ID so retries stay idempotent and explicit retry rotates all stages. */
export function outboxStageCommandId(commandId: CommandId, stage: ThreadOutboxStage): CommandId {
  return CommandId.make(`${commandId}:${stage}`);
}

export interface OrderedOutboxMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly order?: number | undefined;
  readonly createdAt: string;
}

function compareOutboxMessageOrder(
  left: Pick<OrderedOutboxMessage, "order" | "createdAt" | "messageId">,
  right: Pick<OrderedOutboxMessage, "order" | "createdAt" | "messageId">,
): number {
  const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  const createdComparison = left.createdAt.localeCompare(right.createdAt);
  if (createdComparison !== 0) return createdComparison;
  return left.messageId.localeCompare(right.messageId);
}

const EMPTY_GROUPED_OUTBOX: Readonly<Record<string, ReadonlyArray<never>>> = Object.freeze({});

/**
 * Groups outbox messages by scoped thread key in deterministic FIFO order while preserving
 * array references from `previous` for threads whose messages did not change.
 */
export function groupOutboxMessagesByThread<T extends OrderedOutboxMessage>(
  messages: ReadonlyArray<T>,
  previous?: Readonly<Record<string, ReadonlyArray<T>>>,
  isSameMessage: (left: T, right: T) => boolean = Object.is,
): Readonly<Record<string, ReadonlyArray<T>>> {
  if (messages.length === 0) {
    return previous && Object.keys(previous).length === 0
      ? previous
      : (EMPTY_GROUPED_OUTBOX as Readonly<Record<string, ReadonlyArray<T>>>);
  }
  const byId = new Map<MessageId, T>();
  for (const message of messages) {
    byId.set(message.messageId, message);
  }
  const nextMutable: Record<string, Array<T>> = {};
  for (const message of byId.values()) {
    const key = scopedThreadKey({
      environmentId: message.environmentId,
      threadId: message.threadId,
    });
    (nextMutable[key] ??= []).push(message);
  }
  const nextKeys = Object.keys(nextMutable);
  let allUnchanged = previous !== undefined && Object.keys(previous).length === nextKeys.length;
  const result: Record<string, ReadonlyArray<T>> = {};
  for (const key of nextKeys) {
    const list = nextMutable[key]!;
    if (list.length > 1) list.sort(compareOutboxMessageOrder);
    const prevList = previous?.[key];
    if (
      prevList !== undefined &&
      prevList.length === list.length &&
      list.every((entry, index) => isSameMessage(entry, prevList[index]!))
    ) {
      result[key] = prevList;
    } else {
      result[key] = list;
      allUnchanged = false;
    }
  }
  return allUnchanged && previous !== undefined ? previous : result;
}

/** Rebinds draft attachment IDs inside composer context records to their uploaded server IDs. */
export function rebindOutboxContextAttachments(
  context: OrchestrationMessageContext | undefined,
  idMap: ReadonlyMap<string, string>,
): OrchestrationMessageContext | undefined {
  if (!context || idMap.size === 0) return context;
  let changed = false;
  const records = context.records.map((record) => {
    if ((record.kind === "image" || record.kind === "file") && "attachmentId" in record) {
      const bound = idMap.get(record.attachmentId);
      if (bound !== undefined && bound !== record.attachmentId) {
        changed = true;
        return { ...record, attachmentId: bound };
      }
    }
    return record;
  });
  return changed ? { ...context, records } : context;
}

/** True when a persisted claim timestamp lies suspiciously in the future (clock stepped backwards). */
export function isOutboxClaimClockSkewed(claimedAt: number | undefined, now: number): boolean {
  return claimedAt !== undefined && claimedAt > now + CLOCK_SKEW_TOLERANCE_MS;
}

/** Returns ms remaining before a durable sending lease expires, or 0 if reclaimable now. */
export function computeOutboxLeaseRemainingMs(
  claimedAt: number | undefined,
  now: number,
  leaseMs: number,
): number {
  if (claimedAt === undefined) return 0;
  // Clock stepped backwards: callers should clamp claimedAt to now once so the wait ends after one lease window.
  if (isOutboxClaimClockSkewed(claimedAt, now)) return leaseMs;
  const elapsed = now - claimedAt;
  if (elapsed >= leaseMs) return 0;
  return Math.max(100, leaseMs - elapsed);
}

/** True only when the server explicitly confirmed the command was rejected before commit. */
export function isConfirmedOutboxRejection(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("_tag" in error)) return false;
  if (error._tag !== "OrchestrationV2DispatchCommandError") return false;
  const rejected = "rejected" in error && error.rejected === true;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  return rejected || code === ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE;
}

/** Only rows that have not been ambiguously dispatched may be edited in place. */
export function canEditOutboxMessage(
  status: "queued" | "sending" | "failed",
  dispatchAttempted: boolean | undefined,
): boolean {
  if (status === "sending") return false;
  if (dispatchAttempted === true) return false;
  return true;
}

/** A queued thread creation, as much of it as the list needs to show it before the server has it. */
export interface PendingThreadCreationInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly createdAt: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly creation: {
    readonly projectId: ProjectId;
    readonly branch: string | null;
    readonly workspaceMode: "local" | "worktree";
    readonly worktreePath: string | null;
  };
}

/** The thread shell a queued creation lists as until the server reports its own. */
export function pendingThreadCreationShell(
  input: PendingThreadCreationInput,
  title: string,
): EnvironmentThreadShell {
  const { creation } = input;
  const timestamp = DateTime.makeUnsafe(input.createdAt);
  return presentThreadShell(input.environmentId, {
    id: input.threadId,
    projectId: creation.projectId,
    title,
    providerInstanceId: input.modelSelection.instanceId,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode: input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: creation.branch,
    pullRequests: [],
    worktreePath: creation.workspaceMode === "worktree" ? null : creation.worktreePath,
    linkedPullRequest: null,
    branchPullRequest: null,
    lineage: { rootThreadId: input.threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "mobile",
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "preparing",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: timestamp,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    deletedAt: null,
  });
}
