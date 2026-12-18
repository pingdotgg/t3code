import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { runAttachmentUploadCycle } from "@t3tools/client-runtime/state/attachments";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type EnvironmentId,
  type MessageId,
  type OrchestrationMessageContext,
  type SnapShotSource,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { attachmentEnvironment } from "./attachments";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { readEnvironmentScope, readPreparedConnection } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";
import { newMessageId } from "../lib/utils";
import { draftSendState } from "../components/chat/chatViewSend";
import {
  loadWebThreadOutbox,
  readWebOutboxBlob,
  removeWebOutboxMessage,
  updateWebOutboxMessage,
  webOutboxByThreadKeyAtom,
  webOutboxHeldIdsAtom,
  type WebQueuedThreadMessage,
} from "./threadOutbox";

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

export interface WebOutboxDeliveryRuntime {
  readonly isEnvironmentConnected: (environmentId: EnvironmentId) => boolean;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly readShellStatus: (
    environmentId: EnvironmentId,
  ) => ReturnType<typeof environmentShell.statusAtom> extends import("effect/reactivity").Atom.Atom<
    infer T
  >
    ? T
    : never;
  readonly threadExistsInShell: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
  readonly isComposerSendInFlight: (threadKey: string) => boolean;
  readonly prepareAttachments: (message: WebQueuedThreadMessage) => Promise<{
    readonly attachments: ReadonlyArray<OutboxTurnAttachment>;
    readonly idMap: ReadonlyMap<string, string>;
  }>;
  readonly syncBranch?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    branch: string,
  ) => Promise<void>;
  readonly sendCompact?: (message: WebQueuedThreadMessage) => Promise<void>;
  readonly startTurn: (
    message: WebQueuedThreadMessage,
    attachments: ReadonlyArray<OutboxTurnAttachment>,
    context: OrchestrationMessageContext | undefined,
  ) => Promise<void>;
  readonly formatFailure: (error: unknown) => Promise<string>;
}

function rebindContextAttachments(
  context: OrchestrationMessageContext | undefined,
  idMap: ReadonlyMap<string, string>,
): OrchestrationMessageContext | undefined {
  if (!context || idMap.size === 0) return context;
  let changed = false;
  const records = context.records.map((record) => {
    if ((record.kind === "image" || record.kind === "file") && "attachmentId" in record) {
      const bound = idMap.get(record.attachmentId);
      if (bound && bound !== record.attachmentId) {
        changed = true;
        return { ...record, attachmentId: bound };
      }
    }
    return record;
  });
  return changed ? { ...context, records } : context;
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

async function withThreadLock<T>(threadKey: string, work: () => Promise<T>): Promise<T | null> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks?.request) {
    return locks.request(`t3code:outbox:${threadKey}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return null;
      return work();
    });
  }
  return work();
}

class OutboxAttachmentTransferError extends Schema.TaggedError<OutboxAttachmentTransferError>()(
  "OutboxAttachmentTransferError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : "Attachment upload failed.";
  }
}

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
    throw new Error(`Attachment upload failed (${response.status}).`);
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
      appAtomRegistry
        .get(environmentThreadShells.environmentThreadsAtom(environmentId))
        .some((thread) => thread.id === threadId),
    isComposerSendInFlight: (threadKey) => draftSendState(threadKey).sendInFlight.current,
    async prepareAttachments(message) {
      if (message.attachments.length === 0) {
        return { attachments: [], idMap: new Map() };
      }
      const serverConfig = appAtomRegistry.get(
        serverEnvironment.configValueAtom(message.environmentId),
      );
      const supportsUploads = serverConfig?.environment.capabilities.attachmentUploads !== false;
      const attachments: Array<OutboxTurnAttachment> = [];
      const idMap = new Map<string, string>();

      for (const item of message.attachments) {
        if (!item.blobKey && item.uploadedAttachmentId) {
          attachments.push({
            type: item.type,
            id: item.uploadedAttachmentId,
            name: item.name,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
            ...(item.type === "image" && item.imageSource ? { source: item.imageSource } : {}),
            ...(item.type === "file" && item.fileSource ? { source: item.fileSource } : {}),
          });
          continue;
        }
        const blob = item.blobKey ? await readWebOutboxBlob(item.blobKey) : null;
        if (!blob) {
          throw new Error(`Attachment '${item.name}' is no longer available locally.`);
        }
        if (supportsUploads) {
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
                  try: (signal) => putAttachmentBlob(url, item.mimeType, blob, signal),
                  catch: (cause) => new OutboxAttachmentTransferError({ cause }),
                }),
            }),
          );
          if (cycle.status === "failed") {
            throw cycle.error;
          }
          idMap.set(item.id, cycle.attachmentId);
          attachments.push({
            type: item.type,
            id: cycle.attachmentId,
            name: item.name,
            mimeType: item.mimeType,
            sizeBytes: blob.size,
            ...(item.type === "image" && item.imageSource ? { source: item.imageSource } : {}),
            ...(item.type === "file" && item.fileSource ? { source: item.fileSource } : {}),
          });
        } else {
          if (item.type !== "image") {
            throw new Error("This server does not support file attachments.");
          }
          const dataUrl = await blobToDataUrl(blob);
          attachments.push({
            type: "image",
            id: item.id,
            name: item.name,
            mimeType: item.mimeType,
            sizeBytes: blob.size,
            dataUrl,
            ...(item.imageSource ? { source: item.imageSource } : {}),
          });
        }
      }
      return { attachments, idMap };
    },
    async syncBranch(environmentId, threadId, branch) {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.updateMetadata,
        { environmentId, input: { threadId, branch } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
    },
    async sendCompact(message) {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: message.environmentId,
          input: {
            threadId: message.threadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: "/compact",
              attachments: [],
              idleCompaction: "onReturn",
            },
            modelSelection: message.modelSelection,
            runtimeMode: message.runtimeMode,
            interactionMode: message.interactionMode,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
    },
    async startTurn(message, attachments, context) {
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
            createdAt: message.createdAt,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          throw Object.assign(new Error("Interrupted"), { _tag: "ConnectionTransientError" });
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
  const attempts = new Map<MessageId, number>();
  const retryTimers = new Map<MessageId, ReturnType<typeof setTimeout>>();
  const envSubscriptions = new Map<EnvironmentId, () => void>();
  let disposed = false;

  const clearRetryTimer = (messageId: MessageId) => {
    const timer = retryTimers.get(messageId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(messageId);
    }
  };

  const scheduleRetry = (messageId: MessageId, threadKey: string) => {
    clearRetryTimer(messageId);
    const attempt = (attempts.get(messageId) ?? 0) + 1;
    attempts.set(messageId, attempt);
    const timer = setTimeout(() => {
      retryTimers.delete(messageId);
      if (!disposed) void drainThread(threadKey);
    }, threadOutboxRetryDelayMs(attempt));
    retryTimers.set(messageId, timer);
  };

  const drainThread = (threadKey: string): Promise<void> => {
    if (disposed) return Promise.resolve();
    const existing = inFlightThreads.get(threadKey);
    if (existing) return existing;
    const run = (async () => {
      try {
        await withThreadLock(threadKey, async () => {
          while (!disposed) {
            const queue = appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey];
            const head = queue?.[0];
            if (!head) return;
            if (head.status === "failed") return;
            if (appAtomRegistry.get(webOutboxHeldIdsAtom)[head.messageId] === true) return;
            if (retryTimers.has(head.messageId)) return;
            if (runtime.isComposerSendInFlight(threadKey)) return;
            if (!runtime.canOperateEnvironment(head.environmentId)) return;

            const action = resolveThreadOutboxDeliveryAction({
              isCreation: false,
              threadExists: runtime.threadExistsInShell(head.environmentId, head.threadId),
              shellStatus: runtime.readShellStatus(head.environmentId),
              environmentConnected: runtime.isEnvironmentConnected(head.environmentId),
            });
            if (action === "wait") return;
            if (action === "remove") {
              attempts.delete(head.messageId);
              clearRetryTimer(head.messageId);
              await removeWebOutboxMessage(head.messageId);
              continue;
            }

            await updateWebOutboxMessage(head.messageId, (current) => ({
              ...current,
              status: "sending",
              failureReason: undefined,
            }));

            try {
              const { attachments, idMap } = await runtime.prepareAttachments(head);
              const context = rebindContextAttachments(head.context, idMap);
              if (head.syncBranch && runtime.syncBranch) {
                await runtime.syncBranch(head.environmentId, head.threadId, head.syncBranch);
              }
              if (head.compactBeforeSend && runtime.sendCompact) {
                await runtime.sendCompact(head);
              }
              await runtime.startTurn(head, attachments, context);
              attempts.delete(head.messageId);
              clearRetryTimer(head.messageId);
              await removeWebOutboxMessage(head.messageId);
            } catch (error) {
              if (shouldRetryThreadOutboxDelivery(error)) {
                await updateWebOutboxMessage(head.messageId, (current) => ({
                  ...current,
                  status: "queued",
                }));
                scheduleRetry(head.messageId, threadKey);
                return;
              }
              attempts.delete(head.messageId);
              clearRetryTimer(head.messageId);
              const reason = await runtime.formatFailure(error);
              await updateWebOutboxMessage(head.messageId, (current) => ({
                ...current,
                status: "failed",
                failureReason: reason,
              }));
              return;
            }
          }
        });
      } finally {
        inFlightThreads.delete(threadKey);
      }
    })();
    inFlightThreads.set(threadKey, run);
    return run;
  };

  const drainAll = () => {
    if (disposed) return;
    const byThread = appAtomRegistry.get(webOutboxByThreadKeyAtom);
    const activeEnvs = new Set<EnvironmentId>();
    for (const [threadKey, queue] of Object.entries(byThread)) {
      const head = queue[0];
      if (!head) continue;
      activeEnvs.add(head.environmentId);
      void drainThread(threadKey);
    }
    syncEnvironmentSubscriptions(activeEnvs);
  };

  const syncEnvironmentSubscriptions = (activeEnvs: ReadonlySet<EnvironmentId>) => {
    for (const [envId, unsubscribe] of envSubscriptions) {
      if (!activeEnvs.has(envId)) {
        unsubscribe();
        envSubscriptions.delete(envId);
      }
    }
    for (const envId of activeEnvs) {
      if (envSubscriptions.has(envId)) continue;
      const unsubPhase = appAtomRegistry.subscribe(
        environmentPresentations.connectionPhaseAtom(envId),
        () => drainAll(),
      );
      const unsubShell = appAtomRegistry.subscribe(environmentShell.statusAtom(envId), () =>
        drainAll(),
      );
      const unsubThreads = appAtomRegistry.subscribe(
        environmentThreadShells.environmentThreadsAtom(envId),
        () => drainAll(),
      );
      envSubscriptions.set(envId, () => {
        unsubPhase();
        unsubShell();
        unsubThreads();
      });
    }
  };

  const unsubOutbox = appAtomRegistry.subscribe(webOutboxByThreadKeyAtom, () => drainAll(), {
    immediate: true,
  });
  const unsubHeld = appAtomRegistry.subscribe(webOutboxHeldIdsAtom, () => drainAll());

  return {
    drainAll,
    drainThread,
    dispose() {
      disposed = true;
      unsubOutbox();
      unsubHeld();
      for (const unsubscribe of envSubscriptions.values()) unsubscribe();
      envSubscriptions.clear();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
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
    void loadWebThreadOutbox().then(() => {
      if (!cancelled) delivery.drainAll();
    });
    return () => {
      cancelled = true;
      if (activeDelivery === delivery) activeDelivery = null;
      delivery.dispose();
    };
  }, []);
  return null;
}
