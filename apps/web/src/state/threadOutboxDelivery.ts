import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { ATTACHMENT_UPLOADS_PER_ENVIRONMENT } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import {
  awaitAtomResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  computeOutboxLeaseRemainingMs,
  isConfirmedOutboxRejection,
  isOutboxClaimClockSkewed,
  outboxStageCommandId,
  rebindOutboxContextAttachments,
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import { threadFamilyRead, type ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, SnapShotSource } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { draftSendState } from "../components/chat/chatViewSend";
import { environmentFileUploadLimit } from "../components/chat/composerAttachmentFiles";
import { newMessageId, randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { ensureWorktreeLayoutApproved } from "../worktreeLayoutApproval";
import { assetEnvironment } from "./assets";
import { attachmentEnvironment } from "./attachments";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, readPreparedConnection } from "./session";
import { environmentShell } from "./shell";
import {
  ensureWebOutboxSynced,
  loadWebThreadOutbox,
  onWebOutboxCrossTabWake,
  onWebOutboxEnvironmentCleared,
  readWebOutboxBlob,
  removeWebOutboxMessage,
  updateWebOutboxMessage,
  waitForPendingWebOutboxEditRelease,
  webOutboxByThreadKeyAtom,
  webOutboxHeldIdsAtom,
  type WebQueuedAttachment,
  type WebQueuedThreadMessage,
} from "./threadOutbox";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "./threads";

type OutboxTurnAttachment =
  | ChatAttachment
  | {
      readonly type: "image";
      readonly id: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly dataUrl: string;
      readonly source?: SnapShotSource;
    };

export type MissingThreadCheckResult = "deleted" | "archived" | "unavailable" | "retry";

export interface WebOutboxDeliveryRuntime {
  readonly isEnvironmentConnected: (environmentId: EnvironmentId) => boolean;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly readShellStatus: (
    environmentId: EnvironmentId,
  ) => ReturnType<typeof environmentShell.statusAtom> extends import("effect/reactivity/Atom").Atom<
    infer T
  >
    ? T
    : never;
  readonly threadExistsInShell: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
  readonly mountThreadFamily?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    onUpdate: () => void,
  ) => {
    readonly read: () => ThreadFamilyRead | undefined;
    readonly refresh: () => void;
    readonly release: () => void;
  } | null;
  /** Verifies whether a thread missing from the live shell is archived (keep/fail) vs deleted (drop). */
  readonly checkMissingThread?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal: AbortSignal,
  ) => Promise<MissingThreadCheckResult>;
  readonly isComposerSendInFlight: (threadKey: string) => boolean;
  readonly prepareAttachments: (
    message: WebQueuedThreadMessage,
    signal: AbortSignal,
    onAttachmentUploaded?: (localId: string, serverId: string) => Promise<void>,
  ) => Promise<{
    readonly attachments: ReadonlyArray<OutboxTurnAttachment>;
    readonly idMap: ReadonlyMap<string, string>;
    readonly mintedIds: ReadonlyArray<string>;
  }>;
  readonly cleanupMintedAttachments?: (
    environmentId: EnvironmentId,
    attachmentIds: ReadonlyArray<string>,
  ) => Promise<void>;
  readonly syncBranch?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    branch: string,
    commandId: WebQueuedThreadMessage["commandId"],
    signal: AbortSignal,
  ) => Promise<void>;
  readonly sendCompact?: (message: WebQueuedThreadMessage, signal: AbortSignal) => Promise<void>;
  readonly approveWorktreeLayout?: (
    message: WebQueuedThreadMessage,
  ) => Promise<{ readonly approved: true } | { readonly approved: false; readonly reason: string }>;
  readonly startTurn: (
    message: WebQueuedThreadMessage,
    attachments: ReadonlyArray<OutboxTurnAttachment>,
    context: OrchestrationMessageContext | undefined,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly formatFailure: (error: unknown) => Promise<string>;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("Could not encode image attachment."));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image attachment."));
    reader.readAsDataURL(blob);
  });
}

const STALE_SENDING_CLAIM_MS = 60_000;
const LEASE_HEARTBEAT_MS = 20_000;

function transientTransportError(detail: string): ConnectionTransientError {
  return new ConnectionTransientError({ reason: "transport", detail });
}

async function withThreadLock<T>(
  threadKey: string,
  work: (usedLock: boolean) => Promise<T>,
): Promise<T | null> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks?.request) {
    return locks.request(`t3code:outbox:${threadKey}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return null;
      return work(true);
    });
  }
  return work(false);
}

/** Checks whether another tab currently holds the per-message edit lock on this head message. */
async function isMessageLockedForEdit(messageId: MessageId): Promise<boolean> {
  const pendingRelease = waitForPendingWebOutboxEditRelease(messageId);
  if (pendingRelease) await pendingRelease;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return false;
  return locks.request(
    `t3code:outbox:edit:${messageId}`,
    { ifAvailable: true },
    (lock) => lock === null,
  );
}

class OutboxAttachmentTransferError extends Schema.TaggedError<OutboxAttachmentTransferError>()(
  "OutboxAttachmentTransferError",
  {
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? "Attachment upload failed."
      : `Attachment upload failed (${this.status}).`;
  }
}

const isOutboxAttachmentTransferError = Schema.is(OutboxAttachmentTransferError);

async function putAttachmentBlob(
  url: string,
  mimeType: string,
  blob: Blob,
  signal: AbortSignal,
): Promise<void> {
  const response = await globalThis.fetch(url, {
    method: "PUT",
    headers: { "Content-Type": mimeType },
    body: blob,
    signal,
  });
  if (!response.ok) {
    throw new OutboxAttachmentTransferError({ status: response.status });
  }
}

interface UploadSemaphore {
  active: number;
  readonly waiters: Array<() => void>;
}

const environmentUploadSemaphores = new Map<EnvironmentId, UploadSemaphore>();

async function withEnvironmentUploadSlot<T>(
  environmentId: EnvironmentId,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  let sem = environmentUploadSemaphores.get(environmentId);
  if (!sem) {
    sem = { active: 0, waiters: [] };
    environmentUploadSemaphores.set(environmentId, sem);
  }
  if (sem.active >= ATTACHMENT_UPLOADS_PER_ENVIRONMENT) {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(transientTransportError("Aborted"));
        return;
      }
      const onAbort = () => {
        const idx = sem!.waiters.indexOf(onGrant);
        if (idx >= 0) sem!.waiters.splice(idx, 1);
        reject(transientTransportError("Aborted"));
      };
      const onGrant = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      sem!.waiters.push(onGrant);
    });
  }
  sem.active += 1;
  try {
    return await work();
  } finally {
    sem.active -= 1;
    const next = sem.waiters.shift();
    if (next) next();
    else if (sem.active === 0) environmentUploadSemaphores.delete(environmentId);
  }
}

function createDefaultRuntime(): WebOutboxDeliveryRuntime {
  return {
    isEnvironmentConnected: (environmentId) =>
      appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId)) ===
      "connected",
    canOperateEnvironment: (environmentId) =>
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    readShellStatus: (environmentId) =>
      appAtomRegistry.get(environmentShell.statusAtom(environmentId)),
    threadExistsInShell: (environmentId, threadId) =>
      appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !==
      null,
    mountThreadFamily: (environmentId, threadId, onUpdate) => {
      const serverConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
      // Do not cache an inert handle before config arrives.
      if (serverConfig === null) return null;
      if (serverConfig.shellThreadFamilies !== true) {
        return { read: () => undefined, refresh: () => undefined, release: () => undefined };
      }
      const releaseMount = threadFamilies.mount(appAtomRegistry, environmentId, threadId);
      const familyAtom = threadFamilies.familyAtom(environmentId, threadId);
      const unsub = appAtomRegistry.subscribe(familyAtom, () => onUpdate());
      return {
        read: () => threadFamilyRead(appAtomRegistry.get(familyAtom)),
        refresh: () => threadFamilies.refresh(appAtomRegistry, environmentId, threadId),
        release: () => {
          unsub();
          releaseMount();
        },
      };
    },
    async checkMissingThread(environmentId, threadId, signal) {
      if (signal.aborted) return "retry";
      const serverConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
      if (serverConfig === null) return "retry";
      if (serverConfig.threadLinkMetadata !== true) return "unavailable";
      try {
        const metadata = await Effect.runPromise(
          awaitAtomResult(
            appAtomRegistry,
            orchestrationEnvironment.threadLinkMetadata({
              environmentId,
              input: { threadIds: [threadId] },
            }),
            { refresh: true },
          ),
          { signal },
        );
        return metadata[threadId] !== undefined ? "archived" : "deleted";
      } catch {
        return "retry";
      }
    },
    isComposerSendInFlight: (threadKey) => draftSendState(threadKey).sendInFlight.current,
    async prepareAttachments(message, signal, onAttachmentUploaded) {
      if (message.attachments.length === 0) {
        return { attachments: [], idMap: new Map(), mintedIds: [] };
      }
      const m = await getMessages();
      const serverConfig = appAtomRegistry.get(
        serverEnvironment.configValueAtom(message.environmentId),
      );
      if (serverConfig === null) {
        throw transientTransportError("Environment config unavailable.");
      }
      const supportsUploads = serverConfig.environment.capabilities.attachmentUploads !== false;
      const { maxFileAttachmentBytes: maxUploadBytes } = environmentFileUploadLimit(
        serverConfig,
        readPreparedConnection(message.environmentId),
      );
      const idMap = new Map<string, string>();
      const mintedIds: Array<string> = [];
      const uploadController = new AbortController();
      const onParentAbort = () => uploadController.abort();
      if (signal.aborted) uploadController.abort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
      const uploadSignal = uploadController.signal;

      const prepareOne = async (item: WebQueuedAttachment): Promise<OutboxTurnAttachment> => {
        if (uploadSignal.aborted) {
          throw transientTransportError("Aborted");
        }
        if (item.type === "file") {
          if (!supportsUploads || maxUploadBytes === null) {
            throw new Error(m(msg("This server does not support file attachments.")));
          }
          if (item.sizeBytes > maxUploadBytes) {
            throw new Error(fileAttachmentTooLargeMessage(item.name, maxUploadBytes, m));
          }
        }
        if (item.uploadedAttachmentId && supportsUploads) {
          const verification = await Effect.runPromise(
            verifyPersistedAttachmentUpload({
              registry: appAtomRegistry,
              createAssetUrl: assetEnvironment.createUrl,
              environmentId: message.environmentId,
              attachmentId: item.uploadedAttachmentId,
            }),
            { signal: uploadSignal },
          ).catch((error) => ({ status: "failed" as const, error }));
          if (verification.status === "verified") {
            idMap.set(item.id, item.uploadedAttachmentId);
            return {
              type: item.type,
              id: item.uploadedAttachmentId,
              name: item.name,
              mimeType: item.mimeType,
              sizeBytes: item.sizeBytes,
              ...(item.type === "image" && item.imageSource ? { source: item.imageSource } : {}),
              ...(item.type === "file" && item.fileSource ? { source: item.fileSource } : {}),
            };
          }
          if (verification.status === "failed") {
            throw verification.error;
          }
        }

        const blob = item.blobKey ? await readWebOutboxBlob(item.blobKey) : null;
        if (!blob) {
          throw new Error(
            m(msg`Attachment “${{ name: item.name }}” is no longer available locally.`),
          );
        }
        if (supportsUploads) {
          return withEnvironmentUploadSlot(message.environmentId, uploadSignal, async () => {
            const cycle = await Effect.runPromise(
              runAttachmentUploadCycle({
                registry: appAtomRegistry,
                createUploadUrl: attachmentEnvironment.createUploadUrl,
                remove: attachmentEnvironment.remove,
                environmentId: message.environmentId,
                upload: {
                  ...(item.type === "file" ? { type: "file" as const } : {}),
                  name: item.name,
                  mimeType: item.mimeType,
                  sizeBytes: blob.size,
                },
                resolveUploadUrl: (relativeUrl) => {
                  const connection = readPreparedConnection(message.environmentId);
                  return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
                },
                transport: (url) =>
                  Effect.tryPromise({
                    try: (transportSignal) =>
                      putAttachmentBlob(url, item.mimeType, blob, transportSignal),
                    catch: (cause) =>
                      isOutboxAttachmentTransferError(cause)
                        ? cause
                        : new OutboxAttachmentTransferError({ cause }),
                  }),
              }),
              { signal: uploadSignal },
            );
            if (cycle.status === "failed") {
              if (cycle.attachmentId) mintedIds.push(cycle.attachmentId);
              throw cycle.error;
            }
            mintedIds.push(cycle.attachmentId);
            idMap.set(item.id, cycle.attachmentId);
            await onAttachmentUploaded?.(item.id, cycle.attachmentId).catch(() => undefined);
            return {
              type: item.type,
              id: cycle.attachmentId,
              name: item.name,
              mimeType: item.mimeType,
              sizeBytes: blob.size,
              ...(item.type === "image" && item.imageSource ? { source: item.imageSource } : {}),
              ...(item.type === "file" && item.fileSource ? { source: item.fileSource } : {}),
            };
          });
        }

        if (item.type !== "image") {
          throw new Error(m(msg("This server does not support file attachments.")));
        }
        const dataUrl = await blobToDataUrl(blob);
        return {
          type: "image",
          id: item.id,
          name: item.name,
          mimeType: item.mimeType,
          sizeBytes: blob.size,
          dataUrl,
          ...(item.imageSource ? { source: item.imageSource } : {}),
        };
      };

      try {
        let firstError: unknown;
        let hasError = false;
        const settled = await Promise.allSettled(
          message.attachments.map(async (item) => {
            try {
              return await prepareOne(item);
            } catch (error) {
              if (!hasError) {
                hasError = true;
                firstError = error;
                uploadController.abort();
              }
              throw error;
            }
          }),
        );
        if (hasError) {
          if (!shouldRetryThreadOutboxDelivery(firstError) && mintedIds.length > 0) {
            for (const attachmentId of mintedIds) {
              deletePendingAttachmentUpload({
                registry: appAtomRegistry,
                remove: attachmentEnvironment.remove,
                environmentId: message.environmentId,
                attachmentId,
              });
            }
          }
          throw firstError;
        }
        const attachments = settled.map((entry) => {
          if (entry.status !== "fulfilled") throw entry.reason;
          return entry.value;
        });
        return { attachments, idMap, mintedIds };
      } finally {
        signal.removeEventListener("abort", onParentAbort);
      }
    },
    async cleanupMintedAttachments(environmentId, attachmentIds) {
      for (const attachmentId of attachmentIds) {
        deletePendingAttachmentUpload({
          registry: appAtomRegistry,
          remove: attachmentEnvironment.remove,
          environmentId,
          attachmentId,
        });
      }
    },
    async syncBranch(environmentId, threadId, branch, commandId, signal) {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.updateMetadata,
        {
          environmentId,
          input: { commandId: outboxStageCommandId(commandId, "branch"), threadId, branch },
        },
        { reportFailure: false, signal },
      );
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          throw transientTransportError("Interrupted");
        }
        throw squashAtomCommandFailure(result);
      }
    },
    async sendCompact(message, signal) {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: message.environmentId,
          input: {
            commandId:
              message.compactCommandId ?? outboxStageCommandId(message.commandId, "compact"),
            threadId: message.threadId,
            message: {
              messageId: message.compactMessageId ?? newMessageId(),
              role: "user",
              text: "/compact",
              attachments: [],
              idleCompaction: "onReturn",
            },
            modelSelection: message.modelSelection,
            runtimeMode: message.runtimeMode,
            interactionMode: message.interactionMode,
            // Queued, since steering an active turn with /compact is rejected.
            dispatchMode: "queue",
            resendAfterSocketLoss: false,
          },
        },
        { reportFailure: false, signal },
      );
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          throw transientTransportError("Interrupted");
        }
        throw squashAtomCommandFailure(result);
      }
    },
    async approveWorktreeLayout(message) {
      const wb = message.worktreeBootstrap;
      if (!wb) return { approved: true };
      const thread = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({
          environmentId: message.environmentId,
          threadId: message.threadId,
        }),
      );
      if (!thread || thread.worktreePath !== null || thread.itemCount > 0) {
        return { approved: true };
      }
      const approval = await ensureWorktreeLayoutApproved({
        environmentId: message.environmentId,
        projectId: wb.existingThread.projectId,
        projectTitle: wb.existingThread.title,
      });
      if (approval.status === "proceed") return { approved: true };
      const m = await getMessages();
      return {
        approved: false,
        reason:
          approval.status === "blocked"
            ? approval.message
            : m(msg("Worktree setup approval was cancelled.")),
      };
    },
    async startTurn(message, attachments, context, signal) {
      const thread = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({
          environmentId: message.environmentId,
          threadId: message.threadId,
        }),
      );
      const wb = message.worktreeBootstrap;
      if (
        wb !== undefined &&
        thread !== null &&
        thread.worktreePath === null &&
        thread.itemCount > 0 &&
        message.dispatchAttempted !== true
      ) {
        const m = await getMessages();
        throw new Error(
          m(
            msg(
              "This thread already started without a worktree. Remove this message or start a new thread.",
            ),
          ),
        );
      }
      if (thread && message.runtimeMode !== thread.runtimeMode) {
        const runtimeResult = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setRuntimeMode,
          {
            environmentId: message.environmentId,
            input: {
              commandId: outboxStageCommandId(message.commandId, "runtime-mode"),
              threadId: message.threadId,
              runtimeMode: message.runtimeMode,
              createdAt: message.createdAt,
            },
          },
          { reportFailure: false, signal },
        );
        if (runtimeResult._tag === "Failure") {
          if (isAtomCommandInterrupted(runtimeResult)) {
            throw transientTransportError("Interrupted");
          }
          throw squashAtomCommandFailure(runtimeResult);
        }
      }
      if (thread && message.interactionMode !== thread.interactionMode) {
        const interactionResult = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setInteractionMode,
          {
            environmentId: message.environmentId,
            input: {
              commandId: outboxStageCommandId(message.commandId, "interaction-mode"),
              threadId: message.threadId,
              interactionMode: message.interactionMode,
              createdAt: message.createdAt,
            },
          },
          { reportFailure: false, signal },
        );
        if (interactionResult._tag === "Failure") {
          if (isAtomCommandInterrupted(interactionResult)) {
            throw transientTransportError("Interrupted");
          }
          throw squashAtomCommandFailure(interactionResult);
        }
      }
      // Keep bootstrap whenever this row carries worktree intent and either the thread is still empty
      // or a prior launch attempt may have already claimed `commandId` in ThreadLaunchService.
      const keepBootstrap =
        wb !== undefined &&
        (message.dispatchAttempted === true ||
          thread === null ||
          (thread.worktreePath === null && thread.itemCount === 0));
      const bootstrap = keepBootstrap
        ? {
            existingThread: wb.existingThread,
            prepareWorktree: {
              projectCwd: wb.prepareWorktree.projectCwd,
              ...(wb.prepareWorktree.baseBranch !== undefined
                ? { baseBranch: wb.prepareWorktree.baseBranch }
                : {}),
              ...(wb.prepareWorktree.plainProjectBaseBranch !== undefined
                ? { plainProjectBaseBranch: wb.prepareWorktree.plainProjectBaseBranch }
                : {}),
              ...(wb.prepareWorktree.startFromOrigin !== undefined
                ? { startFromOrigin: wb.prepareWorktree.startFromOrigin }
                : {}),
              ...(wb.prepareWorktree.repositories !== undefined
                ? { repositories: wb.prepareWorktree.repositories }
                : {}),
            },
            ...(wb.runSetupScript !== undefined ? { runSetupScript: wb.runSetupScript } : {}),
          }
        : undefined;
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: message.environmentId,
          input: {
            commandId: message.commandId,
            threadId: message.threadId,
            message: {
              messageId: message.messageId,
              role: "user",
              text: message.text,
              attachments,
              ...(context ? { context } : {}),
            },
            modelSelection: message.modelSelection,
            titleSeed: message.titleSeed,
            runtimeMode: message.runtimeMode,
            interactionMode: message.interactionMode,
            ...(message.dispatchMode ? { dispatchMode: message.dispatchMode } : {}),
            ...(message.freshContext ? { freshContext: true } : {}),
            ...(bootstrap ? { bootstrap } : {}),
            createdAt: message.createdAt,
            resendAfterSocketLoss: false,
          },
        },
        { reportFailure: false, signal },
      );
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          throw transientTransportError("Interrupted");
        }
        throw squashAtomCommandFailure(result);
      }
    },
    async formatFailure(error) {
      const m = await getMessages();
      return error instanceof Error
        ? (errorDisplayMessage(error, m) ?? error.message)
        : m(msg("Failed to send queued message."));
    },
  };
}

export function createWebThreadOutboxDelivery(runtime: WebOutboxDeliveryRuntime) {
  const inFlightThreads = new Map<string, Promise<void>>();
  const dirtyThreads = new Set<string>();
  const attempts = new Map<MessageId, number>();
  const acceptedPendingCleanup = new Set<MessageId>();
  const retryTimers = new Map<MessageId, ReturnType<typeof setTimeout>>();
  const lockWaitThreads = new Set<string>();
  const envSubscriptions = new Map<EnvironmentId, () => void>();
  const threadShellSubscriptions = new Map<string, () => void>();
  const envAbortControllers = new Map<EnvironmentId, AbortController>();
  const familyHandles = new Map<
    MessageId,
    {
      readonly read: () => ThreadFamilyRead | undefined;
      readonly refresh: () => void;
      readonly release: () => void;
      readonly lastFailedRefreshAt?: number;
    }
  >();
  let disposed = false;

  const getEnvironmentSignal = (environmentId: EnvironmentId): AbortSignal => {
    let controller = envAbortControllers.get(environmentId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      envAbortControllers.set(environmentId, controller);
    }
    return controller.signal;
  };

  const releaseFamily = (messageId: MessageId) => {
    const handle = familyHandles.get(messageId);
    if (handle) {
      familyHandles.delete(messageId);
      handle.release();
    }
  };

  const clearRetryTimer = (messageId: MessageId) => {
    const timer = retryTimers.get(messageId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(messageId);
    }
  };

  const resetEnvironmentBackoff = (environmentId: EnvironmentId) => {
    const byThread = appAtomRegistry.get(webOutboxByThreadKeyAtom);
    for (const [threadKey, queue] of Object.entries(byThread)) {
      const head = queue[0];
      if (!head || head.environmentId !== environmentId) continue;
      if (retryTimers.has(head.messageId)) {
        clearRetryTimer(head.messageId);
        attempts.delete(head.messageId);
      }
      lockWaitThreads.delete(threadKey);
    }
  };

  const scheduleRetry = (messageId: MessageId, threadKey: string, overrideDelayMs?: number) => {
    clearRetryTimer(messageId);
    const attempt = (attempts.get(messageId) ?? 0) + 1;
    attempts.set(messageId, attempt);
    const delay = overrideDelayMs ?? threadOutboxRetryDelayMs(attempt);
    const timer = setTimeout(() => {
      retryTimers.delete(messageId);
      if (!disposed) void drainThread(threadKey);
    }, delay);
    retryTimers.set(messageId, timer);
  };

  const drainThread = (threadKey: string): Promise<void> => {
    if (disposed) return Promise.resolve();
    const existing = inFlightThreads.get(threadKey);
    if (existing) {
      dirtyThreads.add(threadKey);
      return existing;
    }

    // Fast-path synchronous pre-check before touching Web Locks or IndexedDB.
    const preHead = appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey]?.[0];
    if (!preHead) return Promise.resolve();
    if (!acceptedPendingCleanup.has(preHead.messageId)) {
      if (preHead.status === "failed") return Promise.resolve();
      if (appAtomRegistry.get(webOutboxHeldIdsAtom)[preHead.messageId] === true) {
        return Promise.resolve();
      }
      if (retryTimers.has(preHead.messageId)) return Promise.resolve();
      if (runtime.isComposerSendInFlight(threadKey)) return Promise.resolve();
      if (
        !runtime.isEnvironmentConnected(preHead.environmentId) ||
        !runtime.canOperateEnvironment(preHead.environmentId)
      ) {
        return Promise.resolve();
      }
    }

    const run = (async () => {
      try {
        const acquired = await withThreadLock(threadKey, async (usedLock) => {
          lockWaitThreads.delete(threadKey);
          // 0 IndexedDB reads when no other tab bumped the outbox version.
          await ensureWebOutboxSynced();
          while (!disposed) {
            const queue = appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey];
            const head = queue?.[0];
            if (!head) return;

            if (acceptedPendingCleanup.has(head.messageId)) {
              if (retryTimers.has(head.messageId)) return;
              try {
                await removeWebOutboxMessage(head.messageId, { allowSending: true });
                acceptedPendingCleanup.delete(head.messageId);
                attempts.delete(head.messageId);
                clearRetryTimer(head.messageId);
                releaseFamily(head.messageId);
                continue;
              } catch {
                scheduleRetry(head.messageId, threadKey);
                return;
              }
            }

            if (head.status === "failed") return;
            if (appAtomRegistry.get(webOutboxHeldIdsAtom)[head.messageId] === true) return;
            if (retryTimers.has(head.messageId)) return;
            if (runtime.isComposerSendInFlight(threadKey)) return;
            if (
              !runtime.isEnvironmentConnected(head.environmentId) ||
              !runtime.canOperateEnvironment(head.environmentId)
            ) {
              return;
            }
            if (await isMessageLockedForEdit(head.messageId)) {
              lockWaitThreads.add(threadKey);
              scheduleRetry(head.messageId, threadKey, 15_000);
              return;
            }

            let threadExists = runtime.threadExistsInShell(head.environmentId, head.threadId);
            let familyRead: ThreadFamilyRead | undefined;
            if (!threadExists && runtime.mountThreadFamily) {
              let handle = familyHandles.get(head.messageId);
              if (!handle) {
                const mounted = runtime.mountThreadFamily(head.environmentId, head.threadId, () => {
                  if (!disposed) void drainThread(threadKey);
                });
                if (mounted !== null) {
                  handle = mounted;
                  familyHandles.set(head.messageId, handle);
                }
              }
              if (handle) {
                familyRead = handle.read();
                if (familyRead === "failed") {
                  const retryDelay = threadOutboxRetryDelayMs(
                    (attempts.get(head.messageId) ?? 0) + 1,
                  );
                  const now = Date.now();
                  if (
                    handle.lastFailedRefreshAt === undefined ||
                    now - handle.lastFailedRefreshAt >= retryDelay
                  ) {
                    familyHandles.set(head.messageId, { ...handle, lastFailedRefreshAt: now });
                    handle.refresh();
                  }
                  scheduleRetry(head.messageId, threadKey);
                  return;
                }
                if (familyRead === "settled") {
                  threadExists = runtime.threadExistsInShell(head.environmentId, head.threadId);
                }
              }
            }

            const action = resolveThreadOutboxDeliveryAction({
              isCreation: false,
              threadExists,
              shellStatus: runtime.readShellStatus(head.environmentId),
              environmentConnected: runtime.isEnvironmentConnected(head.environmentId),
              ...(familyRead !== undefined ? { familyRead } : {}),
            });
            if (action === "wait") return;
            if (action === "remove") {
              const signal = getEnvironmentSignal(head.environmentId);
              const checkResult = runtime.checkMissingThread
                ? await runtime.checkMissingThread(head.environmentId, head.threadId, signal)
                : "deleted";
              if (signal.aborted) return;
              if (checkResult === "retry") {
                scheduleRetry(head.messageId, threadKey);
                return;
              }
              if (checkResult === "archived" || checkResult === "unavailable") {
                attempts.delete(head.messageId);
                clearRetryTimer(head.messageId);
                releaseFamily(head.messageId);
                const m = await getMessages();
                const reason =
                  checkResult === "archived"
                    ? m(
                        msg(
                          "Archived threads can't receive messages. Unarchive the thread, then retry.",
                        ),
                      )
                    : m(
                        msg(
                          "This thread could not be verified on the server. Retry or remove this message.",
                        ),
                      );
                await updateWebOutboxMessage(head.messageId, (current) => ({
                  ...current,
                  status: "failed",
                  claimedAt: undefined,
                  claimToken: undefined,
                  failureReason: reason,
                }));
                return;
              }
              attempts.delete(head.messageId);
              clearRetryTimer(head.messageId);
              releaseFamily(head.messageId);
              await removeWebOutboxMessage(head.messageId, { allowSending: true });
              continue;
            }

            const now = Date.now();
            const claimToken = randomUUID();
            let freshClaimRemainingMs: number | null = null;
            let clampedClockSkew = false;
            const claimed = await updateWebOutboxMessage(
              head.messageId,
              (current) => {
                if (current.status === "queued") {
                  return {
                    ...current,
                    status: "sending",
                    claimedAt: now,
                    claimToken,
                    failureReason: undefined,
                  };
                }
                if (current.status === "sending") {
                  if (usedLock) {
                    return {
                      ...current,
                      status: "sending",
                      claimedAt: now,
                      claimToken,
                      failureReason: undefined,
                    };
                  }
                  if (isOutboxClaimClockSkewed(current.claimedAt, now)) {
                    // Normalize future timestamps once so recovery happens after one lease window.
                    clampedClockSkew = true;
                    freshClaimRemainingMs = STALE_SENDING_CLAIM_MS;
                    return { ...current, claimedAt: now };
                  }
                  const remaining = computeOutboxLeaseRemainingMs(
                    current.claimedAt,
                    now,
                    STALE_SENDING_CLAIM_MS,
                  );
                  if (remaining === 0) {
                    return {
                      ...current,
                      status: "sending",
                      claimedAt: now,
                      claimToken,
                      failureReason: undefined,
                    };
                  }
                  freshClaimRemainingMs = remaining;
                }
                return null;
              },
              { silentBroadcast: usedLock },
            );
            if (!claimed || clampedClockSkew) {
              releaseFamily(head.messageId);
              if (freshClaimRemainingMs !== null) {
                scheduleRetry(head.messageId, threadKey, freshClaimRemainingMs);
                return;
              }
              const nextHead = appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey]?.[0];
              if (!nextHead || nextHead.messageId === head.messageId) return;
              continue;
            }

            const envSignal = getEnvironmentSignal(claimed.environmentId);
            const attemptController = new AbortController();
            const onEnvAbort = () => attemptController.abort();
            if (envSignal.aborted) attemptController.abort();
            else envSignal.addEventListener("abort", onEnvAbort, { once: true });
            const signal = attemptController.signal;

            const ownsClaim = (current: WebQueuedThreadMessage) =>
              usedLock || current.claimToken === claimToken;

            // Renew lease on plain HTTP (no Web Locks) silently so 20s ticks never re-render UI.
            const heartbeatTimer = usedLock
              ? null
              : setInterval(() => {
                  if (disposed || signal.aborted) return;
                  void updateWebOutboxMessage(
                    claimed.messageId,
                    (current) =>
                      current.status === "sending" && current.claimToken === claimToken
                        ? { ...current, claimedAt: Date.now() }
                        : null,
                    { silentBroadcast: true, silentAtom: true },
                  )
                    .then((updated) => {
                      if (updated === null) attemptController.abort();
                    })
                    .catch(() => undefined);
                }, LEASE_HEARTBEAT_MS);

            let dispatched = false;
            let inStartTurn = false;
            let mintedIds: ReadonlyArray<string> = [];
            let dispatchStarted = claimed.dispatchAttempted === true;
            try {
              if (claimed.worktreeBootstrap && runtime.approveWorktreeLayout) {
                const approval = await runtime.approveWorktreeLayout(claimed);
                if (!approval.approved) {
                  throw new Error(approval.reason);
                }
              }
              const prepared = await runtime.prepareAttachments(
                claimed,
                signal,
                async (localId, serverId) => {
                  await updateWebOutboxMessage(
                    claimed.messageId,
                    (current) => {
                      if (!ownsClaim(current)) return null;
                      return {
                        ...current,
                        attachments: current.attachments.map((att) =>
                          att.id === localId ? { ...att, uploadedAttachmentId: serverId } : att,
                        ),
                      };
                    },
                    { silentBroadcast: true, silentAtom: true },
                  );
                },
              );
              mintedIds = prepared.mintedIds;
              if (signal.aborted) return;
              const context = rebindOutboxContextAttachments(claimed.context, prepared.idMap);

              if (claimed.syncBranch && runtime.syncBranch) {
                await runtime.syncBranch(
                  claimed.environmentId,
                  claimed.threadId,
                  claimed.syncBranch,
                  claimed.commandId,
                  signal,
                );
              }
              if (claimed.compactBeforeSend && runtime.sendCompact) {
                await runtime.sendCompact(claimed, signal);
                try {
                  await updateWebOutboxMessage(
                    claimed.messageId,
                    (current) =>
                      ownsClaim(current) ? { ...current, compactBeforeSend: false } : null,
                    { silentBroadcast: true },
                  );
                } catch {
                  // Non-fatal: deterministic compactCommandId deduplicates any retry.
                }
              }

              // Mark dispatchAttempted only once uploads and preliminary stages pass and we are
              // about to dispatch the main turn, so pre-turn rejections stay editable and retryable.
              if (!dispatchStarted) {
                const marked = await updateWebOutboxMessage(
                  claimed.messageId,
                  (current) =>
                    current.status === "sending" && ownsClaim(current)
                      ? { ...current, dispatchAttempted: true }
                      : null,
                  { silentBroadcast: true },
                );
                if (!marked) return;
                dispatchStarted = true;
              }

              inStartTurn = true;
              await runtime.startTurn(
                { ...claimed, dispatchAttempted: true },
                prepared.attachments,
                context,
                signal,
              );
              inStartTurn = false;
              dispatched = true;
            } catch (error) {
              if (signal.aborted) return;
              if (shouldRetryThreadOutboxDelivery(error)) {
                await updateWebOutboxMessage(
                  claimed.messageId,
                  (current) =>
                    ownsClaim(current)
                      ? {
                          ...current,
                          status: "queued",
                          claimedAt: undefined,
                          claimToken: undefined,
                        }
                      : null,
                  { silentBroadcast: usedLock },
                ).catch(() => undefined);
                scheduleRetry(claimed.messageId, threadKey);
                return;
              }
              if (mintedIds.length > 0 && runtime.cleanupMintedAttachments) {
                void runtime
                  .cleanupMintedAttachments(claimed.environmentId, mintedIds)
                  .catch(() => undefined);
              }
              attempts.delete(claimed.messageId);
              clearRetryTimer(claimed.messageId);
              releaseFamily(claimed.messageId);
              const confirmedRejection = inStartTurn && isConfirmedOutboxRejection(error);
              const reason = await runtime.formatFailure(error);
              await updateWebOutboxMessage(claimed.messageId, (current) =>
                ownsClaim(current)
                  ? {
                      ...current,
                      status: "failed",
                      dispatchAttempted: confirmedRejection ? undefined : current.dispatchAttempted,
                      claimedAt: undefined,
                      claimToken: undefined,
                      failureReason: reason,
                    }
                  : null,
              ).catch(() => undefined);
              return;
            } finally {
              envSignal.removeEventListener("abort", onEnvAbort);
              if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
            }

            if (dispatched) {
              attempts.delete(claimed.messageId);
              clearRetryTimer(claimed.messageId);
              try {
                await removeWebOutboxMessage(claimed.messageId, {
                  allowSending: true,
                  ...(!usedLock ? { expectedClaimToken: claimToken } : {}),
                });
                acceptedPendingCleanup.delete(claimed.messageId);
                releaseFamily(claimed.messageId);
              } catch {
                acceptedPendingCleanup.add(claimed.messageId);
                scheduleRetry(claimed.messageId, threadKey);
                return;
              }
            }
          }
          return true;
        });
        if (acquired === null && !disposed) {
          // Another tab holds this thread lock. Wait for cross-tab wake with a gentle fallback.
          lockWaitThreads.add(threadKey);
          const head = appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey]?.[0];
          if (head && head.status !== "failed") {
            scheduleRetry(head.messageId, threadKey, 15_000);
          }
        }
      } catch {
        // Storage or lock failure: schedule bounded backoff instead of wedging or rejecting unhandled.
        if (!disposed) {
          const head = appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey]?.[0];
          if (head && head.status !== "failed") {
            scheduleRetry(head.messageId, threadKey);
          }
        }
      } finally {
        inFlightThreads.delete(threadKey);
        if (!disposed && dirtyThreads.delete(threadKey)) {
          void drainThread(threadKey);
        }
      }
    })();
    inFlightThreads.set(threadKey, run);
    return run;
  };

  const syncSubscriptions = (
    actionableEnvs: ReadonlySet<EnvironmentId>,
    actionableThreads: ReadonlySet<string>,
  ) => {
    for (const [envId, unsubscribe] of envSubscriptions) {
      if (!actionableEnvs.has(envId)) {
        unsubscribe();
        envSubscriptions.delete(envId);
      }
    }
    for (const envId of actionableEnvs) {
      if (envSubscriptions.has(envId)) continue;
      let wasConnected = runtime.isEnvironmentConnected(envId);
      const unsubPhase = appAtomRegistry.subscribe(
        environmentPresentations.connectionPhaseAtom(envId),
        (phase) => {
          const isConnected = phase === "connected";
          if (isConnected && !wasConnected) {
            resetEnvironmentBackoff(envId);
          }
          wasConnected = isConnected;
          if (isConnected) drainAll();
        },
      );
      const unsubSession = appAtomRegistry.subscribe(
        environmentSession.sessionStateAtom(envId),
        () => {
          if (runtime.canOperateEnvironment(envId)) drainAll();
        },
      );
      const unsubShell = appAtomRegistry.subscribe(environmentShell.statusAtom(envId), () =>
        drainAll(),
      );
      envSubscriptions.set(envId, () => {
        unsubPhase();
        unsubSession();
        unsubShell();
      });
    }

    // Subscribe ONLY to the specific queued threads' shells (O(1) per queued thread),
    // never to whole-environment environmentThreadsAtom (which fires on every streaming delta).
    for (const [threadKey, unsubscribe] of threadShellSubscriptions) {
      if (!actionableThreads.has(threadKey)) {
        unsubscribe();
        threadShellSubscriptions.delete(threadKey);
      }
    }
    for (const threadKey of actionableThreads) {
      if (threadShellSubscriptions.has(threadKey)) continue;
      const ref = parseScopedThreadKey(threadKey);
      if (!ref) continue;
      const unsub = appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(ref), () => {
        if (!disposed) void drainThread(threadKey);
      });
      threadShellSubscriptions.set(threadKey, unsub);
    }
  };

  const drainAll = () => {
    if (disposed) return;
    const byThread = appAtomRegistry.get(webOutboxByThreadKeyAtom);
    const heldIds = appAtomRegistry.get(webOutboxHeldIdsAtom);
    const actionableEnvs = new Set<EnvironmentId>();
    const actionableThreads = new Set<string>();
    const liveMessageIds = new Set<MessageId>();
    const liveEnvs = new Set<EnvironmentId>();

    for (const [threadKey, queue] of Object.entries(byThread)) {
      for (const entry of queue) {
        liveMessageIds.add(entry.messageId);
        liveEnvs.add(entry.environmentId);
      }
      const head = queue[0];
      if (!head) continue;
      const actionable =
        acceptedPendingCleanup.has(head.messageId) ||
        (head.status !== "failed" && heldIds[head.messageId] !== true);
      if (!actionable) continue;
      actionableEnvs.add(head.environmentId);
      actionableThreads.add(threadKey);
      void drainThread(threadKey);
    }

    // Prune all message- and environment-scoped bookkeeping for rows removed in another tab.
    for (const messageId of familyHandles.keys()) {
      if (!liveMessageIds.has(messageId)) releaseFamily(messageId);
    }
    for (const messageId of attempts.keys()) {
      if (!liveMessageIds.has(messageId)) attempts.delete(messageId);
    }
    for (const messageId of acceptedPendingCleanup) {
      if (!liveMessageIds.has(messageId)) acceptedPendingCleanup.delete(messageId);
    }
    for (const messageId of retryTimers.keys()) {
      if (!liveMessageIds.has(messageId)) clearRetryTimer(messageId);
    }
    for (const key of lockWaitThreads) {
      if (!actionableThreads.has(key)) lockWaitThreads.delete(key);
    }
    for (const envId of envAbortControllers.keys()) {
      if (!liveEnvs.has(envId)) envAbortControllers.delete(envId);
    }
    syncSubscriptions(actionableEnvs, actionableThreads);
  };

  const unsubOutbox = appAtomRegistry.subscribe(webOutboxByThreadKeyAtom, () => drainAll(), {
    immediate: true,
  });
  const unsubHeld = appAtomRegistry.subscribe(webOutboxHeldIdsAtom, () => drainAll());
  const unsubCleared = onWebOutboxEnvironmentCleared((environmentId) => {
    envAbortControllers.get(environmentId)?.abort();
    envAbortControllers.delete(environmentId);
    resetEnvironmentBackoff(environmentId);
  });
  const unsubCrossTab = onWebOutboxCrossTabWake((wakeThreadKey) => {
    if (disposed) return;
    if (wakeThreadKey) {
      if (lockWaitThreads.delete(wakeThreadKey)) {
        const head = appAtomRegistry.get(webOutboxByThreadKeyAtom)[wakeThreadKey]?.[0];
        if (head) {
          clearRetryTimer(head.messageId);
          attempts.delete(head.messageId);
        }
      }
      void drainThread(wakeThreadKey);
      return;
    }
    for (const key of lockWaitThreads) {
      const head = appAtomRegistry.get(webOutboxByThreadKeyAtom)[key]?.[0];
      if (head) {
        clearRetryTimer(head.messageId);
        attempts.delete(head.messageId);
      }
    }
    lockWaitThreads.clear();
    drainAll();
  });

  return {
    drainAll,
    drainThread,
    dispose() {
      disposed = true;
      unsubOutbox();
      unsubHeld();
      unsubCleared();
      unsubCrossTab();
      for (const controller of envAbortControllers.values()) controller.abort();
      envAbortControllers.clear();
      for (const unsubscribe of envSubscriptions.values()) unsubscribe();
      envSubscriptions.clear();
      for (const unsubscribe of threadShellSubscriptions.values()) unsubscribe();
      threadShellSubscriptions.clear();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      for (const handle of familyHandles.values()) handle.release();
      familyHandles.clear();
      acceptedPendingCleanup.clear();
      lockWaitThreads.clear();
      dirtyThreads.clear();
      attempts.clear();
    },
  };
}

let activeDelivery: ReturnType<typeof createWebThreadOutboxDelivery> | null = null;

export function triggerWebThreadOutboxDrain(threadKey?: string): void {
  if (!activeDelivery) return;
  if (threadKey) void activeDelivery.drainThread(threadKey);
  else activeDelivery.drainAll();
}

export function ThreadOutboxDeliveryCoordinator() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the global outbox delivery coordinator to IndexedDB and environment readiness while mounted
  useEffect(() => {
    let cancelled = false;
    const delivery = createWebThreadOutboxDelivery(createDefaultRuntime());
    activeDelivery = delivery;
    void loadWebThreadOutbox()
      .then(() => {
        if (!cancelled) delivery.drainAll();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (activeDelivery === delivery) activeDelivery = null;
      delivery.dispose();
    };
  }, []);
  return null;
}
