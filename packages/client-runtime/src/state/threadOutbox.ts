import type { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";

import { isTransportConnectionErrorMessage } from "../errors/transport.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import type { EnvironmentShellStatus } from "./shell.ts";
import type { ThreadFamilyRead } from "./threadFamilies.ts";

const THREAD_OUTBOX_MAX_RETRY_DELAY_MS = 16_000;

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

/** Where a message this client still holds stands in its thread. Times are in the host's clock. */
export interface QueuedThreadMessagePlace {
  readonly messageId: MessageId;
  readonly writtenAtMs: number;
  /**
   * The last message this client delivered ahead of it. `atMs` is when the host confirmed that
   * one, known only when the confirmation cannot have been the replay of an older receipt.
   */
  readonly behind?: { readonly messageId: MessageId; readonly atMs?: number };
}

/** Shown with a message that goes back to its sender because its thread moved on meanwhile. */
export const threadMovedOnMessage = msg(
  "Newer messages were sent in this thread before this one could be delivered. Send it again if it still applies.",
);

export type ThreadOutboxStaleness = "current" | "ask";

/**
 * Whether a thread's shell row rules out a user message newer than a queued one. The row names
 * no author, so a newer time is "ask": it may be the queued message itself, accepted with its
 * reply lost, and only the thread's messages can tell.
 */
export function resolveThreadOutboxStaleness(
  input: QueuedThreadMessagePlace & {
    readonly rowCurrent: boolean;
    readonly latestUserAuthoredMessageAt: string | null | undefined;
  },
): ThreadOutboxStaleness {
  if (!input.rowCurrent) return "ask";
  const latestMs = Date.parse(input.latestUserAuthoredMessageAt ?? "");
  if (!(latestMs > input.writtenAtMs)) return "current";
  return input.behind?.atMs !== undefined && latestMs <= input.behind.atMs ? "current" : "ask";
}

/**
 * Whether someone else wrote in the thread after a queued message, from the thread's messages.
 * A message the host already holds is not stale: its resend replays the stored receipt.
 */
export function threadMessagesMovedOn(
  messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      | "id"
      | "role"
      | "text"
      | "createdBy"
      | "creationSource"
      | "scheduledTaskId"
      | "idleCompaction"
      | "createdAt"
    >
  >,
  place: QueuedThreadMessagePlace,
): boolean {
  if (messages.some((message) => message.id === place.messageId)) return false;
  const behindId = place.behind?.messageId;
  const behindMessage = messages.find((message) => message.id === behindId);
  const sinceMs = Math.max(
    place.writtenAtMs,
    behindMessage === undefined
      ? (place.behind?.atMs ?? place.writtenAtMs)
      : DateTime.toEpochMillis(behindMessage.createdAt),
  );
  return messages.some(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined &&
      idleCompactionOf(message) === undefined &&
      message.id !== behindId &&
      DateTime.toEpochMillis(message.createdAt) > sinceMs,
  );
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
      // A shared upload's failure decides by what made the upload fail.
      case "AttachmentUploadError":
        return "cause" in error && shouldRetryThreadOutboxDelivery(error.cause);
      default:
        break;
    }
  }
  return isTransportConnectionErrorMessage(errorMessage(error));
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
