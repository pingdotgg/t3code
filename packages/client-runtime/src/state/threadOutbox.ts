import type { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  idleCompactionOf,
  type OrchestrationV2ThreadProjection,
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

/** What a client knew about a thread when it queued a message there. */
export interface QueuedMessagePosition {
  readonly messageId: MessageId;
  readonly createdAt: string;
  /** The thread's `latestUserWroteAt` then, in the server's time. */
  readonly knownLatestUserMessageAt?: string | null;
  /** This client's message that waited right ahead of it. */
  readonly queuedAfter?: MessageId;
}

export const THREAD_MOVED_ON_NOTICE = msg(
  "Your message was not sent, because this thread has newer messages. Check it before you send it.",
);

/** When the user last wrote in the thread; older servers also count agents' messages. */
export function latestUserWroteAt(
  thread: Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestUserAuthoredMessageAt">,
): string | null {
  return thread.latestUserAuthoredMessageAt === undefined
    ? (thread.latestUserMessageAt ?? null)
    : thread.latestUserAuthoredMessageAt;
}

// The known time is the server's, so a slow device clock does not make a message the user had
// already seen look newer.
const isNewerThanQueued = (queued: QueuedMessagePosition, at: number) =>
  at > Date.parse(queued.createdAt) &&
  (queued.knownLatestUserMessageAt == null || at > Date.parse(queued.knownLatestUserMessageAt));

/**
 * Whether the thread's row leaves open that someone wrote there after the message was queued.
 * The server stamps this client's own deliveries on arrival, so only `threadMovedOn` can tell.
 */
export function threadMayHaveMovedOn(
  queued: QueuedMessagePosition,
  thread: Parameters<typeof latestUserWroteAt>[0],
): boolean {
  const latest = latestUserWroteAt(thread);
  return latest !== null && isNewerThanQueued(queued, Date.parse(latest));
}

/**
 * What the thread's newest messages say about a queued one: the user has written there from another
 * client since, it is `delivered` already (its reply was lost), or the thread is as it was.
 */
export function threadMovedOn(
  queued: QueuedMessagePosition,
  { messages, runs }: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
): "movedOn" | "delivered" | "current" {
  const has = (messageId: MessageId | undefined) =>
    messages.some((message) => message.id === messageId) ||
    runs.some((run) => run.userMessageId === messageId);
  if (has(queued.messageId)) return "delivered";
  const written = messages.filter(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined &&
      idleCompactionOf(message) === undefined,
  );
  // A long turn can push its own prompt out of the messages the server returns.
  if (written.length === 0 && runs.length > 0)
    return has(queued.queuedAfter) ? "current" : "movedOn";
  // The message ahead went out only after its own check, so only later ones count.
  const ahead = written.find((message) => message.id === queued.queuedAfter);
  const aheadAt = ahead === undefined ? -Infinity : DateTime.toEpochMillis(ahead.createdAt);
  return written.some((message) => {
    const at = DateTime.toEpochMillis(message.createdAt);
    return at > aheadAt && isNewerThanQueued(queued, at);
  })
    ? "movedOn"
    : "current";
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
