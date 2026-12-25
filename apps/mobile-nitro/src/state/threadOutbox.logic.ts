import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import type { ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ChatAttachment, PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

const SavedOutboxAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

export const QueuedThreadMessage = Schema.Struct({
  environmentId: EnvironmentId,
  pairingId: Schema.optional(Schema.String),
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  attachments: Schema.Array(SavedOutboxAttachment),
  context: Schema.optional(OrchestrationMessageContext),
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  freshContext: Schema.optional(Schema.Boolean),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  compactCommandId: Schema.optional(CommandId),
  compactMessageId: Schema.optional(MessageId),
  createdAt: Schema.String,
  failure: Schema.optional(Schema.String),
});
export type QueuedThreadMessage = typeof QueuedThreadMessage.Type;

export const isQueuedThreadMessage = Schema.is(QueuedThreadMessage);

type MessageIdSet = Readonly<Partial<Record<MessageId, true>>>;

type ExistingOutboxUploadResult =
  | { readonly _tag: "Ready"; readonly references: ReadonlyArray<ChatAttachment> }
  | { readonly _tag: "Failed"; readonly temporary: boolean; readonly message: string };

type AtomReader = <A>(atom: Atom.Atom<A>) => A;

export type ExistingOutboxStartTurnResult =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> };

export interface ExistingThreadOutboxRuntime {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly randomUUID: () => string;
  readonly runSerialized: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly ensureStarted: () => Promise<boolean>;
  readonly readPairings: () => Promise<ReadonlyMap<EnvironmentId, string | null> | null>;
  readonly removalSignal: (environmentId: EnvironmentId) => AbortSignal;
  readonly writeMessages: (messages: ReadonlyArray<QueuedThreadMessage>) => Promise<void>;
  readonly isEnvironmentConnected: (get: AtomReader, environmentId: EnvironmentId) => boolean;
  readonly canOperateEnvironment: (get: AtomReader, environmentId: EnvironmentId) => boolean;
  readonly isEnvironmentReady: (environmentId: EnvironmentId) => boolean;
  readonly readShellStatus: (environmentId: EnvironmentId) => EnvironmentShellStatus;
  readonly threadExistsInShell: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
  readonly resolveThreadFamily?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    onUpdate: () => void,
  ) => { readonly familyRead: ThreadFamilyRead | undefined; readonly release: () => void };
  readonly uploadAttachments: (
    environmentId: EnvironmentId,
    attachments: QueuedThreadMessage["attachments"],
    signal: AbortSignal,
  ) => Promise<ExistingOutboxUploadResult>;
  readonly sendCompact: (
    message: QueuedThreadMessage,
    signal: AbortSignal,
  ) => Promise<ExistingOutboxStartTurnResult>;
  readonly sendTurn: (
    message: QueuedThreadMessage,
    text: string,
    attachments: ReadonlyArray<ChatAttachment>,
    signal: AbortSignal,
  ) => Promise<ExistingOutboxStartTurnResult>;
  readonly formatFailure: (error: unknown) => string;
  readonly discardAttachments: (attachments: QueuedThreadMessage["attachments"]) => void;
  readonly releaseModelPick: (
    target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
    modelSelection: ModelSelection,
  ) => void;
}

const messageThreadKey = (message: Pick<QueuedThreadMessage, "environmentId" | "threadId">) =>
  scopedThreadKey({ environmentId: message.environmentId, threadId: message.threadId });

export function createExistingThreadOutboxController(runtime: ExistingThreadOutboxRuntime) {
  const { registry } = runtime;

  const existingThreadOutboxAtom = Atom.make<ReadonlyArray<QueuedThreadMessage>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("nitro:thread-outbox:messages"),
  );

  const existingMessagesForThreadAtom = Atom.family((threadKey: string) =>
    Atom.make((get): ReadonlyArray<QueuedThreadMessage> =>
      get(existingThreadOutboxAtom).filter((entry) => messageThreadKey(entry) === threadKey),
    ).pipe(Atom.withLabel(`nitro:thread-outbox:messages:${threadKey}`)),
  );

  const inFlightMessageIdsAtom = Atom.make<MessageIdSet>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel("nitro:thread-outbox:messages-in-flight"),
  );

  const retryingAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);

  const existingReadyAtom = Atom.make((get) => {
    const retrying = get(retryingAtom);
    const firstByThread = new Map<string, QueuedThreadMessage>();
    for (const message of get(existingThreadOutboxAtom)) {
      const key = messageThreadKey(message);
      if (!firstByThread.has(key)) firstByThread.set(key, message);
    }
    const heads: Array<QueuedThreadMessage> = [];
    for (const head of firstByThread.values()) {
      if (head.failure !== undefined || retrying[head.messageId] === true) continue;
      if (
        runtime.isEnvironmentConnected(get, head.environmentId) &&
        runtime.canOperateEnvironment(get, head.environmentId)
      ) {
        heads.push(head);
      }
    }
    return heads;
  }).pipe(Atom.withLabel("nitro:thread-outbox:messages-ready"));

  const pendingMessageEnqueuesByThread = new Map<string, number>();
  const attempts = new Map<MessageId, number>();
  const retryTimers = new Map<MessageId, ReturnType<typeof setTimeout>>();
  const inFlightMessageThreads = new Set<string>();
  const acceptedExistingPendingCleanup = new Set<MessageId>();
  const existingFamilyReleases = new Map<MessageId, () => void>();
  let unsubscribeDrain: (() => void) | null = null;
  let disposed = false;

  const readExistingOutbox = () => registry.get(existingThreadOutboxAtom);

  function toggle(
    atom: Atom.Writable<MessageIdSet, MessageIdSet>,
    messageId: MessageId,
    on: boolean,
  ) {
    const { [messageId]: _current, ...rest } = registry.get(atom);
    registry.set(atom, on ? { ...rest, [messageId]: true } : rest);
  }

  function clearRetryTimer(messageId: MessageId) {
    const timer = retryTimers.get(messageId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(messageId);
    }
  }

  function releaseExistingFamily(messageId: MessageId) {
    const release = existingFamilyReleases.get(messageId);
    if (release) {
      existingFamilyReleases.delete(messageId);
      release();
    }
  }

  /** Disk-first serialized mutation for existing-thread messages: write resolves before atom publication. */
  function mutateExistingOutbox(
    mutate: (current: ReadonlyArray<QueuedThreadMessage>) => ReadonlyArray<QueuedThreadMessage>,
  ): Promise<boolean> {
    return runtime.runSerialized(async () => {
      const updated = mutate(readExistingOutbox());
      await runtime.writeMessages(updated);
      registry.set(existingThreadOutboxAtom, updated);
      return true;
    });
  }

  function scheduleMessageRetry(message: QueuedThreadMessage) {
    if (disposed) return;
    clearRetryTimer(message.messageId);
    const attempt = (attempts.get(message.messageId) ?? 0) + 1;
    attempts.set(message.messageId, attempt);
    toggle(retryingAtom, message.messageId, true);
    const timer = setTimeout(() => {
      retryTimers.delete(message.messageId);
      if (!disposed) toggle(retryingAtom, message.messageId, false);
    }, threadOutboxRetryDelayMs(attempt));
    retryTimers.set(message.messageId, timer);
  }

  async function failExistingMessage(message: QueuedThreadMessage, reason: string) {
    attempts.delete(message.messageId);
    clearRetryTimer(message.messageId);
    releaseExistingFamily(message.messageId);
    await mutateExistingOutbox((list) =>
      list.map((entry) =>
        entry.messageId === message.messageId ? { ...entry, failure: reason } : entry,
      ),
    );
  }

  function retryOrFailExistingMessage(message: QueuedThreadMessage, cause: Cause.Cause<unknown>) {
    const error = Cause.squash(cause);
    if (Cause.hasInterrupts(cause) || shouldRetryThreadOutboxDelivery(error)) {
      scheduleMessageRetry(message);
      return Promise.resolve();
    }
    return failExistingMessage(message, runtime.formatFailure(error));
  }

  function drainExisting(heads: ReadonlyArray<QueuedThreadMessage>) {
    if (disposed) return;
    for (const message of heads) {
      if (!inFlightMessageThreads.has(messageThreadKey(message))) {
        void deliverExistingMessage(message).catch(() => {
          scheduleMessageRetry(message);
        });
      }
    }
  }

  async function deliverExistingMessage(message: QueuedThreadMessage) {
    const threadKey = messageThreadKey(message);
    if (disposed || inFlightMessageThreads.has(threadKey)) return;
    inFlightMessageThreads.add(threadKey);
    const signal = runtime.removalSignal(message.environmentId);
    toggle(inFlightMessageIdsAtom, message.messageId, true);
    let shouldRedrain = false;
    try {
      // If dispatch already succeeded earlier and only local removal failed, finish cleanup
      // without re-sending or rotating commandId.
      if (acceptedExistingPendingCleanup.has(message.messageId)) {
        try {
          await mutateExistingOutbox((list) =>
            list.filter((entry) => entry.messageId !== message.messageId),
          );
          acceptedExistingPendingCleanup.delete(message.messageId);
          attempts.delete(message.messageId);
          clearRetryTimer(message.messageId);
          releaseExistingFamily(message.messageId);
          runtime.discardAttachments(message.attachments);
          runtime.releaseModelPick(message, message.modelSelection);
          shouldRedrain = true;
        } catch {
          scheduleMessageRetry(message);
        }
        return;
      }

      const shellStatus = runtime.readShellStatus(message.environmentId);
      let threadExists = runtime.threadExistsInShell(message.environmentId, message.threadId);
      let familyRead: ThreadFamilyRead | undefined;
      if (!threadExists && runtime.resolveThreadFamily) {
        if (!existingFamilyReleases.has(message.messageId)) {
          const handle = runtime.resolveThreadFamily(message.environmentId, message.threadId, () =>
            drainExisting(registry.get(existingReadyAtom)),
          );
          existingFamilyReleases.set(message.messageId, handle.release);
          familyRead = handle.familyRead;
        } else {
          const handle = runtime.resolveThreadFamily(message.environmentId, message.threadId, () =>
            drainExisting(registry.get(existingReadyAtom)),
          );
          familyRead = handle.familyRead;
          handle.release();
        }
        if (familyRead === "settled") {
          threadExists = runtime.threadExistsInShell(message.environmentId, message.threadId);
        }
      }
      const action = resolveThreadOutboxDeliveryAction({
        isCreation: false,
        threadExists,
        shellStatus,
        environmentConnected: true,
        ...(familyRead !== undefined ? { familyRead } : {}),
      });
      if (action === "wait") return;
      if (action === "remove") {
        attempts.delete(message.messageId);
        clearRetryTimer(message.messageId);
        releaseExistingFamily(message.messageId);
        try {
          await mutateExistingOutbox((list) =>
            list.filter((entry) => entry.messageId !== message.messageId),
          );
          runtime.discardAttachments(message.attachments);
          runtime.releaseModelPick(message, message.modelSelection);
          shouldRedrain = true;
        } catch {
          scheduleMessageRetry(message);
        }
        return;
      }

      const uploaded = await runtime.uploadAttachments(
        message.environmentId,
        message.attachments,
        signal,
      );
      if (signal.aborted || disposed) return;
      if (uploaded._tag === "Failed") {
        if (uploaded.temporary || !runtime.isEnvironmentReady(message.environmentId)) {
          scheduleMessageRetry(message);
        } else {
          await failExistingMessage(message, uploaded.message).catch(() => {
            scheduleMessageRetry(message);
          });
        }
        return;
      }
      if (message.compactBeforeSend) {
        const compactResult = await runtime.sendCompact(message, signal);
        if (signal.aborted || disposed) return;
        if (compactResult._tag !== "Success") {
          await retryOrFailExistingMessage(message, compactResult.cause).catch(() => {
            scheduleMessageRetry(message);
          });
          return;
        }
        // Best-effort clear compactBeforeSend; compactCommandId deduplicates any retry if write fails.
        await mutateExistingOutbox((list) =>
          list.map((entry) =>
            entry.messageId === message.messageId ? { ...entry, compactBeforeSend: false } : entry,
          ),
        ).catch(() => undefined);
      }
      const result = await runtime.sendTurn(
        message,
        restoreAttachmentOnlyBootstrapPrompt(message.text, uploaded.references.length > 0),
        uploaded.references,
        signal,
      );
      if (signal.aborted || disposed) return;
      if (result._tag === "Success") {
        attempts.delete(message.messageId);
        clearRetryTimer(message.messageId);
        releaseExistingFamily(message.messageId);
        try {
          await mutateExistingOutbox((list) =>
            list.filter((entry) => entry.messageId !== message.messageId),
          );
          acceptedExistingPendingCleanup.delete(message.messageId);
          runtime.discardAttachments(message.attachments);
          runtime.releaseModelPick(message, message.modelSelection);
          shouldRedrain = true;
        } catch {
          acceptedExistingPendingCleanup.add(message.messageId);
          scheduleMessageRetry(message);
        }
        return;
      }
      await retryOrFailExistingMessage(message, result.cause).catch(() => {
        scheduleMessageRetry(message);
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      toggle(inFlightMessageIdsAtom, message.messageId, false);
      inFlightMessageThreads.delete(threadKey);
      // Restart drain only when this message finished and left the queue so waiting messages do not spin.
      if (shouldRedrain && !disposed) {
        queueMicrotask(() => {
          if (!disposed) drainExisting(registry.get(existingReadyAtom));
        });
      }
    }
  }

  function hasQueuedExistingMessages(target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }): boolean {
    const key = scopedThreadKey(target);
    if ((pendingMessageEnqueuesByThread.get(key) ?? 0) > 0) return true;
    return registry.get(existingMessagesForThreadAtom(key)).length > 0;
  }

  function restoreLoadedMessages(messages: ReadonlyArray<QueuedThreadMessage>): void {
    if (messages.length === 0) return;
    registry.set(existingThreadOutboxAtom, [...readExistingOutbox(), ...messages]);
  }

  function subscribeDrain(): () => void {
    unsubscribeDrain?.();
    unsubscribeDrain = registry.subscribe(existingReadyAtom, drainExisting, { immediate: true });
    return () => {
      unsubscribeDrain?.();
      unsubscribeDrain = null;
    };
  }

  async function enqueueExistingThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
    const key = messageThreadKey(message);
    pendingMessageEnqueuesByThread.set(key, (pendingMessageEnqueuesByThread.get(key) ?? 0) + 1);
    try {
      const signal = runtime.removalSignal(message.environmentId);
      if (!(await runtime.ensureStarted())) return false;
      const pairings = await runtime.readPairings();
      const pairingId = pairings?.get(message.environmentId);
      if (signal.aborted || pairingId === undefined) return false;
      const record: QueuedThreadMessage = {
        ...message,
        pairingId: pairingId ?? undefined,
        ...(message.compactBeforeSend
          ? {
              compactCommandId: message.compactCommandId ?? CommandId.make(runtime.randomUUID()),
              compactMessageId: message.compactMessageId ?? MessageId.make(runtime.randomUUID()),
            }
          : {}),
      };
      return await mutateExistingOutbox((list) => [
        ...list.filter((entry) => entry.messageId !== record.messageId),
        record,
      ]);
    } catch {
      return false;
    } finally {
      const remaining = (pendingMessageEnqueuesByThread.get(key) ?? 1) - 1;
      if (remaining <= 0) pendingMessageEnqueuesByThread.delete(key);
      else pendingMessageEnqueuesByThread.set(key, remaining);
    }
  }

  function retryQueuedMessage(messageId: MessageId): Promise<boolean> {
    return runtime.runSerialized(async () => {
      const current = readExistingOutbox();
      const target = current.find(
        (entry) => entry.messageId === messageId && entry.failure !== undefined,
      );
      if (target === undefined) return false;
      attempts.delete(messageId);
      clearRetryTimer(messageId);
      const updated = current.map((entry) => {
        if (entry.messageId !== messageId) return entry;
        const { failure: _failure, ...rest } = entry;
        return {
          ...rest,
          commandId: CommandId.make(runtime.randomUUID()),
          ...(entry.compactBeforeSend
            ? {
                compactCommandId: CommandId.make(runtime.randomUUID()),
                compactMessageId: MessageId.make(runtime.randomUUID()),
              }
            : {}),
        };
      });
      await runtime.writeMessages(updated);
      registry.set(existingThreadOutboxAtom, updated);
      return true;
    });
  }

  async function removeQueuedMessage(messageId: MessageId): Promise<boolean> {
    const removed = await runtime.runSerialized(async () => {
      if (registry.get(inFlightMessageIdsAtom)[messageId] === true) return false;
      const current = readExistingOutbox();
      const target = current.find((entry) => entry.messageId === messageId);
      if (target === undefined) return true;
      const next = current.filter((entry) => entry.messageId !== messageId);
      await runtime.writeMessages(next);
      attempts.delete(messageId);
      clearRetryTimer(messageId);
      releaseExistingFamily(messageId);
      registry.set(existingThreadOutboxAtom, next);
      return target;
    });
    if (typeof removed === "boolean") return removed;
    runtime.discardAttachments(removed.attachments);
    runtime.releaseModelPick(removed, removed.modelSelection);
    return true;
  }

  function clearEnvironment(
    environmentId: EnvironmentId,
    onRemovedAttachments?: (attachments: QueuedThreadMessage["attachments"]) => void,
  ): Promise<void> {
    return runtime.runSerialized(async () => {
      const removed = readExistingOutbox().filter((entry) => entry.environmentId === environmentId);
      if (removed.length === 0) return;
      for (const entry of removed) {
        attempts.delete(entry.messageId);
        clearRetryTimer(entry.messageId);
        acceptedExistingPendingCleanup.delete(entry.messageId);
        releaseExistingFamily(entry.messageId);
        onRemovedAttachments?.(entry.attachments);
      }
      const kept = readExistingOutbox().filter((entry) => entry.environmentId !== environmentId);
      registry.set(existingThreadOutboxAtom, kept);
      await runtime.writeMessages(kept).catch(() => undefined);
    });
  }

  function dispose(): void {
    disposed = true;
    unsubscribeDrain?.();
    unsubscribeDrain = null;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    for (const release of existingFamilyReleases.values()) release();
    existingFamilyReleases.clear();
    attempts.clear();
    acceptedExistingPendingCleanup.clear();
    inFlightMessageThreads.clear();
    pendingMessageEnqueuesByThread.clear();
  }

  return {
    existingThreadOutboxAtom,
    existingMessagesForThreadAtom,
    inFlightMessageIdsAtom,
    existingReadyAtom,
    readExistingOutbox,
    hasQueuedExistingMessages,
    restoreLoadedMessages,
    subscribeDrain,
    enqueueExistingThreadMessage,
    retryQueuedMessage,
    removeQueuedMessage,
    clearEnvironment,
    dispose,
  };
}
