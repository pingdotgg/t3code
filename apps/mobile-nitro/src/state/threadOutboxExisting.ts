import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import {
  canEditOutboxMessage,
  groupOutboxMessagesByThread,
  isConfirmedOutboxRejection,
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import type { ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { SavedDraftAttachment } from "./attachmentSchema.ts";

export const QueuedExistingMessage = Schema.Struct({
  environmentId: EnvironmentId,
  pairingId: Schema.optional(Schema.String),
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  /** Monotonic enqueue sequence for clock-skew-safe FIFO delivery order. */
  order: Schema.optional(Schema.Number),
  text: Schema.String,
  attachments: Schema.Array(SavedDraftAttachment),
  context: Schema.optional(OrchestrationMessageContext),
  modelSelection: ModelSelection,
  /** Explicit permission mode to apply; omitted when shell/detail was unavailable at enqueue time. */
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  dispatchMode: Schema.Literals(["auto", "queue", "steer", "restart"]),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  compactCommandId: Schema.optional(CommandId),
  compactMessageId: Schema.optional(MessageId),
  freshContext: Schema.optional(Schema.Boolean),
  /** True once a send attempt may have reached the server and has not been terminally rejected. */
  dispatchAttempted: Schema.optional(Schema.Boolean),
  createdAt: Schema.String,
  /** Why the server refused it; it then waits for Retry or Remove. */
  failure: Schema.optional(Schema.String),
});
export type QueuedExistingMessage = typeof QueuedExistingMessage.Type;

export const isQueuedExistingMessage = Schema.is(QueuedExistingMessage);

export function sameQueuedExistingMessage(
  left: QueuedExistingMessage,
  right: QueuedExistingMessage,
): boolean {
  return (
    left === right ||
    (left.messageId === right.messageId &&
      left.commandId === right.commandId &&
      left.order === right.order &&
      left.text === right.text &&
      left.failure === right.failure &&
      left.dispatchAttempted === right.dispatchAttempted &&
      left.compactBeforeSend === right.compactBeforeSend &&
      left.compactCommandId === right.compactCommandId &&
      left.attachments.length === right.attachments.length)
  );
}

export type MissingExistingThreadResult = "deleted" | "archived" | "unavailable" | "retry";
export type RemoveExistingMessageResult = "removed" | "sending" | "storage_error";
export type EditExistingMessageResult = "saved" | "empty" | "sending" | "removed" | "storage_error";

export type AtomReader = <A>(atom: Atom.Atom<A>) => A;

export interface ExistingOutboxHost {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly randomUUID: () => string;
  readonly runSerialized: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly persistAll: (
    messages: ReadonlyArray<QueuedExistingMessage>,
    options?: {
      readonly discardAfterWrite?: ReadonlyArray<QueuedExistingMessage["attachments"][number]>;
      readonly discardIrrevocable?: ReadonlyArray<QueuedExistingMessage["attachments"][number]>;
    },
  ) => Promise<void>;
  readonly isEnvironmentConnected: (get: AtomReader, environmentId: EnvironmentId) => boolean;
  readonly canOperateEnvironment: (get: AtomReader, environmentId: EnvironmentId) => boolean;
  readonly readShellStatus: (
    get: AtomReader,
    environmentId: EnvironmentId,
  ) => EnvironmentShellStatus;
  readonly readThreadExists: (
    get: AtomReader,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => boolean;
  readonly readShellStatusNow: (environmentId: EnvironmentId) => EnvironmentShellStatus;
  readonly readThreadExistsNow: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
  readonly isEnvironmentConnectedNow: (environmentId: EnvironmentId) => boolean;
  readonly removalSignal: (environmentId: EnvironmentId) => AbortSignal;
  readonly mountThreadFamily?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    onUpdate: () => void,
  ) => {
    readonly read: () => ThreadFamilyRead | undefined;
    readonly refresh: () => void;
    readonly release: () => void;
  } | null;
  readonly checkMissingThread?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal: AbortSignal,
  ) => Promise<MissingExistingThreadResult>;
  readonly dispatchMessage: (
    message: QueuedExistingMessage,
    signal: AbortSignal,
    onCompacted: () => Promise<void>,
    onBeforeDispatch: () => Promise<void>,
  ) => Promise<void>;
  readonly onDelivered: (message: QueuedExistingMessage) => void;
  readonly onRemoved?: (message: QueuedExistingMessage) => void;
  readonly formatFailure: (error: unknown) => string;
  readonly archivedThreadFailure: () => string;
  readonly unavailableThreadFailure?: () => string;
  readonly persistFailureAlert?: () => void;
}

const EMPTY_MESSAGES: ReadonlyArray<QueuedExistingMessage> = Object.freeze([]);

export function createExistingThreadOutboxController(host: ExistingOutboxHost) {
  const { registry } = host;

  const messagesAtom = Atom.make<ReadonlyArray<QueuedExistingMessage>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("nitro:thread-outbox:existing-messages"),
  );

  let previousGrouped: Readonly<Record<string, ReadonlyArray<QueuedExistingMessage>>> =
    Object.freeze({});
  const byThreadKeyAtom = Atom.make((get) => {
    previousGrouped = groupOutboxMessagesByThread(
      get(messagesAtom),
      previousGrouped,
      sameQueuedExistingMessage,
    );
    return previousGrouped;
  }).pipe(Atom.keepAlive, Atom.withLabel("nitro:thread-outbox:existing-by-thread"));

  const messagesForThreadAtom = Atom.family((threadKey: string) =>
    Atom.make(
      (get): ReadonlyArray<QueuedExistingMessage> =>
        get(byThreadKeyAtom)[threadKey] ?? EMPTY_MESSAGES,
    ).pipe(Atom.withLabel(`nitro:thread-outbox:existing-thread:${threadKey}`)),
  );

  const countForThreadAtom = Atom.family((threadKey: string) =>
    Atom.make((get): number => get(messagesForThreadAtom(threadKey)).length).pipe(
      Atom.withLabel(`nitro:thread-outbox:existing-count:${threadKey}`),
    ),
  );

  type MessageIdSet = Readonly<Partial<Record<MessageId, true>>>;
  const retryingAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
  const heldAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
  const inFlightIdsAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);

  const isInFlightAtom = Atom.family((messageId: MessageId) =>
    Atom.make((get): boolean => get(inFlightIdsAtom)[messageId] === true),
  );

  const toggle = (atom: typeof retryingAtom, messageId: MessageId, on: boolean) => {
    const current = registry.get(atom);
    if (on) {
      if (current[messageId] === true) return;
      registry.set(atom, { ...current, [messageId]: true });
      return;
    }
    if (!(messageId in current)) return;
    const { [messageId]: _removed, ...rest } = current;
    registry.set(atom, rest);
  };

  // Only actionable per-thread heads (and rows behind actionable heads) keep background usage alive.
  // A terminally failed or held FIFO head pauses that thread so iOS/Android releases background work.
  const sendableAtom = Atom.make((get) => {
    const byThread = get(byThreadKeyAtom);
    const held = get(heldAtom);
    const sendable: Array<QueuedExistingMessage> = [];
    for (const queue of Object.values(byThread)) {
      const head = queue[0];
      if (!head || head.failure !== undefined || held[head.messageId] === true) continue;
      sendable.push(head);
    }
    return sendable;
  });

  // Tracks per-environment connected transitions to reset backoff immediately on reconnect.
  const connectedEnvsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const byThread = get(byThreadKeyAtom);
    const connected = new Set<EnvironmentId>();
    const checked = new Set<EnvironmentId>();
    for (const queue of Object.values(byThread)) {
      const head = queue[0];
      if (!head || head.failure !== undefined || checked.has(head.environmentId)) continue;
      checked.add(head.environmentId);
      if (host.isEnvironmentConnected(get, head.environmentId)) {
        connected.add(head.environmentId);
      }
    }
    return connected;
  });

  // Reactively subscribes to each actionable head's connection, session scope, shell status,
  // and per-thread shell presence while preserving array identity when head IDs are unchanged.
  let previousReadyHeads: ReadonlyArray<QueuedExistingMessage> = EMPTY_MESSAGES;
  const readyHeadsAtom = Atom.make((get): ReadonlyArray<QueuedExistingMessage> => {
    const byThread = get(byThreadKeyAtom);
    const retrying = get(retryingAtom);
    const held = get(heldAtom);
    const heads: Array<QueuedExistingMessage> = [];
    for (const queue of Object.values(byThread)) {
      const head = queue[0];
      if (!head || head.failure !== undefined) continue;
      if (held[head.messageId] === true || retrying[head.messageId] === true) continue;
      // Track shell status and this specific thread's presence reactively so "wait" wakes cleanly.
      const shellStatus = host.readShellStatus(get, head.environmentId);
      const threadExists = host.readThreadExists(get, head.environmentId, head.threadId);
      const connected = host.isEnvironmentConnected(get, head.environmentId);
      const canOperate = host.canOperateEnvironment(get, head.environmentId);
      if (!connected || !canOperate) continue;
      if (shellStatus !== "live" && !threadExists) continue;
      heads.push(head);
    }
    if (
      heads.length === previousReadyHeads.length &&
      heads.every((head, index) => sameQueuedExistingMessage(head, previousReadyHeads[index]!))
    ) {
      return previousReadyHeads;
    }
    previousReadyHeads = heads.length === 0 ? EMPTY_MESSAGES : heads;
    return previousReadyHeads;
  }).pipe(Atom.withLabel("nitro:thread-outbox:existing-ready"));

  const attempts = new Map<MessageId, number>();
  const retryTimers = new Map<MessageId, ReturnType<typeof setTimeout>>();
  const heldCounts = new Map<MessageId, number>();
  const inFlightThreads = new Set<string>();
  const acceptedPendingCleanup = new Set<MessageId>();
  const pendingEnqueuesByThread = new Map<string, number>();

  const acquireHold = (messageId: MessageId): (() => void) => {
    const nextCount = (heldCounts.get(messageId) ?? 0) + 1;
    heldCounts.set(messageId, nextCount);
    if (nextCount === 1) toggle(heldAtom, messageId, true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (heldCounts.get(messageId) ?? 1) - 1;
      if (remaining <= 0) {
        heldCounts.delete(messageId);
        toggle(heldAtom, messageId, false);
      } else {
        heldCounts.set(messageId, remaining);
      }
    };
  };
  const familyHandles = new Map<
    MessageId,
    {
      readonly read: () => ThreadFamilyRead | undefined;
      readonly refresh: () => void;
      readonly release: () => void;
      readonly lastFailedRefreshAt?: number;
    }
  >();

  let nextOrder = 0;

  const readMessages = () => registry.get(messagesAtom);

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
    toggle(retryingAtom, messageId, false);
  };

  const scheduleRetry = (message: QueuedExistingMessage) => {
    const existing = retryTimers.get(message.messageId);
    if (existing !== undefined) clearTimeout(existing);
    const attempt = (attempts.get(message.messageId) ?? 0) + 1;
    attempts.set(message.messageId, attempt);
    toggle(retryingAtom, message.messageId, true);
    const timer = setTimeout(() => {
      retryTimers.delete(message.messageId);
      toggle(retryingAtom, message.messageId, false);
    }, threadOutboxRetryDelayMs(attempt));
    retryTimers.set(message.messageId, timer);
  };

  const settleMessages = (
    matches: (message: QueuedExistingMessage) => boolean,
    failure?: string,
    clearDispatchAttempted = false,
  ): Promise<void> =>
    host.runSerialized(async () => {
      const current = readMessages();
      if (!current.some(matches)) return;
      const discarded: Array<QueuedExistingMessage["attachments"][number]> = [];
      const next = current.flatMap((message) => {
        if (!matches(message)) return [message];
        attempts.delete(message.messageId);
        clearRetryTimer(message.messageId);
        releaseFamily(message.messageId);
        if (failure !== undefined) {
          if (clearDispatchAttempted) {
            const { dispatchAttempted: _cleared, ...rest } = message;
            return [{ ...rest, failure }];
          }
          return [{ ...message, failure }];
        }
        discarded.push(...message.attachments);
        return [];
      });
      registry.set(messagesAtom, next);
      await host
        .persistAll(next, discarded.length > 0 ? { discardIrrevocable: discarded } : undefined)
        .catch(() => undefined);
    });

  const deliverHead = async (head: QueuedExistingMessage): Promise<void> => {
    const threadKey = scopedThreadKey({
      environmentId: head.environmentId,
      threadId: head.threadId,
    });
    if (inFlightThreads.has(threadKey)) return;
    inFlightThreads.add(threadKey);
    toggle(inFlightIdsAtom, head.messageId, true);
    const signal = host.removalSignal(head.environmentId);
    let shouldRedrain = false;
    let reachedTurnDispatch = false;

    try {
      if (acceptedPendingCleanup.has(head.messageId)) {
        try {
          await host.runSerialized(async () => {
            const current = readMessages();
            const removed = current.find((entry) => entry.messageId === head.messageId);
            if (!removed) return;
            const next = current.filter((entry) => entry.messageId !== head.messageId);
            await host.persistAll(next, { discardAfterWrite: removed.attachments });
            registry.set(messagesAtom, next);
          });
          acceptedPendingCleanup.delete(head.messageId);
          attempts.delete(head.messageId);
          clearRetryTimer(head.messageId);
          releaseFamily(head.messageId);
          shouldRedrain = true;
        } catch {
          scheduleRetry(head);
        }
        return;
      }

      if (registry.get(heldAtom)[head.messageId] === true) return;

      let threadExists = host.readThreadExistsNow(head.environmentId, head.threadId);
      let familyRead: ThreadFamilyRead | undefined;
      if (!threadExists && host.mountThreadFamily) {
        let handle = familyHandles.get(head.messageId);
        if (!handle) {
          const mounted = host.mountThreadFamily(head.environmentId, head.threadId, () => {
            drain(registry.get(readyHeadsAtom));
          });
          if (mounted !== null) {
            handle = mounted;
            familyHandles.set(head.messageId, handle);
          }
        }
        if (handle) {
          familyRead = handle.read();
          if (familyRead === "failed") {
            const delay = threadOutboxRetryDelayMs((attempts.get(head.messageId) ?? 0) + 1);
            const now = Date.now();
            if (
              handle.lastFailedRefreshAt === undefined ||
              now - handle.lastFailedRefreshAt >= delay
            ) {
              familyHandles.set(head.messageId, { ...handle, lastFailedRefreshAt: now });
              handle.refresh();
            }
            scheduleRetry(head);
            return;
          }
          if (familyRead === "settled") {
            threadExists = host.readThreadExistsNow(head.environmentId, head.threadId);
          }
        }
      }

      const action = resolveThreadOutboxDeliveryAction({
        isCreation: false,
        threadExists,
        shellStatus: host.readShellStatusNow(head.environmentId),
        environmentConnected: host.isEnvironmentConnectedNow(head.environmentId),
        ...(familyRead !== undefined ? { familyRead } : {}),
      });
      if (action === "wait") return;
      if (action === "remove") {
        const missingCheck = host.checkMissingThread
          ? await host.checkMissingThread(head.environmentId, head.threadId, signal)
          : "deleted";
        if (signal.aborted) return;
        if (missingCheck === "retry") {
          scheduleRetry(head);
          return;
        }
        if (missingCheck === "archived" || missingCheck === "unavailable") {
          await settleMessages(
            (entry) => entry.messageId === head.messageId,
            missingCheck === "archived"
              ? host.archivedThreadFailure()
              : (host.unavailableThreadFailure?.() ?? host.archivedThreadFailure()),
          );
          return;
        }
        await settleMessages((entry) => entry.messageId === head.messageId);
        shouldRedrain = true;
        return;
      }

      await host.dispatchMessage(
        head,
        signal,
        async () => {
          await host
            .runSerialized(async () => {
              const current = readMessages();
              const next = current.map((entry) =>
                entry.messageId === head.messageId ? { ...entry, compactBeforeSend: false } : entry,
              );
              registry.set(messagesAtom, next);
              await host.persistAll(next);
            })
            .catch(() => undefined);
        },
        async () => {
          await host.runSerialized(async () => {
            const current = readMessages();
            const target = current.find((entry) => entry.messageId === head.messageId);
            if (!target) return;
            if (target.dispatchAttempted !== true) {
              const next = current.map((entry) =>
                entry.messageId === head.messageId ? { ...entry, dispatchAttempted: true } : entry,
              );
              await host.persistAll(next);
              registry.set(messagesAtom, next);
            }
          });
          reachedTurnDispatch = true;
        },
      );
      if (signal.aborted) return;

      host.onDelivered(head);
      attempts.delete(head.messageId);
      clearRetryTimer(head.messageId);
      releaseFamily(head.messageId);
      try {
        await host.runSerialized(async () => {
          const current = readMessages();
          const removed = current.find((entry) => entry.messageId === head.messageId);
          if (!removed) return;
          const next = current.filter((entry) => entry.messageId !== head.messageId);
          await host.persistAll(next, { discardAfterWrite: removed.attachments });
          registry.set(messagesAtom, next);
        });
        acceptedPendingCleanup.delete(head.messageId);
        shouldRedrain = true;
      } catch {
        acceptedPendingCleanup.add(head.messageId);
        scheduleRetry(head);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (shouldRetryThreadOutboxDelivery(error)) {
        scheduleRetry(head);
        return;
      }
      await settleMessages(
        (entry) => entry.messageId === head.messageId,
        host.formatFailure(error),
        reachedTurnDispatch && isConfirmedOutboxRejection(error),
      );
    } finally {
      toggle(inFlightIdsAtom, head.messageId, false);
      inFlightThreads.delete(threadKey);
      if (shouldRedrain) {
        const nextHead = registry.get(byThreadKeyAtom)[threadKey]?.[0];
        if (
          nextHead &&
          registry.get(readyHeadsAtom).some((c) => c.messageId === nextHead.messageId)
        ) {
          void deliverHead(nextHead);
        }
      }
    }
  };

  const drain = (heads: ReadonlyArray<QueuedExistingMessage>) => {
    for (const head of heads) {
      void deliverHead(head);
    }
  };

  const restoreLoadedMessages = (loaded: ReadonlyArray<QueuedExistingMessage>) => {
    if (loaded.length === 0) return;
    const maxRestoredByThread = new Map<string, number>();
    let maxRestoredOrder = 0;
    for (const message of loaded) {
      const ord = message.order ?? 0;
      if (ord > maxRestoredOrder) maxRestoredOrder = ord;
      const key = scopedThreadKey({
        environmentId: message.environmentId,
        threadId: message.threadId,
      });
      if (ord > (maxRestoredByThread.get(key) ?? -1)) maxRestoredByThread.set(key, ord);
    }
    const existing = readMessages();
    const existingIds = new Set(existing.map((entry) => entry.messageId));
    // Rebase only early-enqueued rows on threads that also restored older persisted messages,
    // preserving object & array identity for unrelated threads.
    let orderCursor = Math.max(nextOrder, maxRestoredOrder);
    const rebasedExisting = existing.map((entry) => {
      const key = scopedThreadKey({ environmentId: entry.environmentId, threadId: entry.threadId });
      const threadMaxRestored = maxRestoredByThread.get(key);
      if (threadMaxRestored === undefined) return entry;
      if (entry.order !== undefined && entry.order > threadMaxRestored) return entry;
      orderCursor += 1;
      return { ...entry, order: orderCursor };
    });
    nextOrder = orderCursor;
    const merged = [
      ...loaded.filter((entry) => !existingIds.has(entry.messageId)),
      ...rebasedExisting,
    ];
    registry.set(messagesAtom, merged);
  };

  const enqueue = async (
    input: Omit<QueuedExistingMessage, "order" | "failure">,
    resolvePairingId: () => Promise<string | null | undefined>,
  ): Promise<boolean> => {
    const threadKey = scopedThreadKey({
      environmentId: input.environmentId,
      threadId: input.threadId,
    });
    const signal = host.removalSignal(input.environmentId);
    pendingEnqueuesByThread.set(threadKey, (pendingEnqueuesByThread.get(threadKey) ?? 0) + 1);
    try {
      return await host.runSerialized(async () => {
        const pairingId = await resolvePairingId();
        if (signal.aborted || pairingId === undefined) return false;
        nextOrder += 1;
        const entry: QueuedExistingMessage = {
          ...input,
          ...(pairingId !== null ? { pairingId } : {}),
          order: nextOrder,
          ...(input.compactBeforeSend
            ? {
                compactCommandId: input.compactCommandId ?? CommandId.make(host.randomUUID()),
                compactMessageId: input.compactMessageId ?? MessageId.make(host.randomUUID()),
              }
            : {}),
        };
        const current = readMessages();
        const next = [...current.filter((item) => item.messageId !== entry.messageId), entry];
        try {
          await host.persistAll(next);
        } catch {
          return false;
        }
        if (signal.aborted) {
          await host.persistAll(readMessages()).catch(() => undefined);
          return false;
        }
        registry.set(messagesAtom, next);
        return true;
      });
    } finally {
      const remaining = (pendingEnqueuesByThread.get(threadKey) ?? 1) - 1;
      if (remaining <= 0) pendingEnqueuesByThread.delete(threadKey);
      else pendingEnqueuesByThread.set(threadKey, remaining);
    }
  };

  const retryMessage = (messageId: MessageId): Promise<boolean> =>
    host.runSerialized(async () => {
      if (registry.get(inFlightIdsAtom)[messageId] === true) return false;
      if (acceptedPendingCleanup.has(messageId)) return false;
      const current = readMessages();
      const target = current.find((entry) => entry.messageId === messageId);
      if (!target || target.failure === undefined) return false;
      const next = current.map((entry) => {
        if (entry.messageId !== messageId) return entry;
        const { failure: _failure, ...rest } = entry;
        // Preserve commandId when an earlier attempt may already have reached the server
        // so retry hits server-side idempotency instead of starting a duplicate turn.
        if (entry.dispatchAttempted === true) {
          return rest;
        }
        const { dispatchAttempted: _attempted, ...fresh } = rest;
        return {
          ...fresh,
          commandId: CommandId.make(host.randomUUID()),
          ...(fresh.compactBeforeSend
            ? {
                compactCommandId: CommandId.make(host.randomUUID()),
                compactMessageId: MessageId.make(host.randomUUID()),
              }
            : {}),
        };
      });
      try {
        await host.persistAll(next);
      } catch {
        host.persistFailureAlert?.();
        return false;
      }
      attempts.delete(messageId);
      clearRetryTimer(messageId);
      registry.set(messagesAtom, next);
      return true;
    });

  const holdMessage = (messageId: MessageId): (() => void) => acquireHold(messageId);

  const editMessage = (
    messageId: MessageId,
    update: { readonly text: string },
  ): Promise<EditExistingMessageResult> =>
    host.runSerialized(async () => {
      if (registry.get(inFlightIdsAtom)[messageId] === true) return "sending";
      if (acceptedPendingCleanup.has(messageId)) return "sending";
      const current = readMessages();
      const target = current.find((entry) => entry.messageId === messageId);
      if (!target) return "removed";
      const status = target.failure !== undefined ? "failed" : "queued";
      if (!canEditOutboxMessage(status, target.dispatchAttempted)) return "sending";
      if (update.text.trim().length === 0 && target.attachments.length === 0) return "empty";
      const next = current.map((entry) => {
        if (entry.messageId !== messageId) return entry;
        const { failure: _failure, dispatchAttempted: _attempted, ...rest } = entry;
        return {
          ...rest,
          text: update.text,
          ...(entry.failure !== undefined
            ? {
                commandId: CommandId.make(host.randomUUID()),
                ...(rest.compactBeforeSend
                  ? {
                      compactCommandId: CommandId.make(host.randomUUID()),
                      compactMessageId: MessageId.make(host.randomUUID()),
                    }
                  : {}),
              }
            : {}),
        };
      });
      try {
        await host.persistAll(next);
      } catch {
        return "storage_error";
      }
      attempts.delete(messageId);
      clearRetryTimer(messageId);
      registry.set(messagesAtom, next);
      return "saved";
    });

  const removeMessage = async (messageId: MessageId): Promise<RemoveExistingMessageResult> => {
    if (registry.get(inFlightIdsAtom)[messageId] === true) return "sending";
    // Synchronously hold before awaiting serialization so drain cannot start delivering it mid-removal.
    const releaseHold = acquireHold(messageId);
    try {
      return await host.runSerialized(async () => {
        if (registry.get(inFlightIdsAtom)[messageId] === true) return "sending";
        const current = readMessages();
        const target = current.find((entry) => entry.messageId === messageId);
        if (!target) return "removed";
        const next = current.filter((entry) => entry.messageId !== messageId);
        try {
          await host.persistAll(next, { discardAfterWrite: target.attachments });
        } catch {
          return "storage_error";
        }
        attempts.delete(messageId);
        clearRetryTimer(messageId);
        releaseFamily(messageId);
        registry.set(messagesAtom, next);
        host.onRemoved?.(target);
        return "removed";
      });
    } finally {
      releaseHold();
    }
  };

  const hasQueuedMessages = (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }): boolean => {
    const key = scopedThreadKey(ref);
    if ((pendingEnqueuesByThread.get(key) ?? 0) > 0) return true;
    return (registry.get(byThreadKeyAtom)[key]?.length ?? 0) > 0;
  };

  const clearEnvironmentInMemory = (
    environmentId: EnvironmentId,
  ): {
    readonly next: ReadonlyArray<QueuedExistingMessage>;
    readonly discarded: ReadonlyArray<QueuedExistingMessage["attachments"][number]>;
    readonly changed: boolean;
  } => {
    const current = readMessages();
    const discarded: Array<QueuedExistingMessage["attachments"][number]> = [];
    const next = current.flatMap((message) => {
      if (message.environmentId !== environmentId) return [message];
      attempts.delete(message.messageId);
      clearRetryTimer(message.messageId);
      releaseFamily(message.messageId);
      discarded.push(...message.attachments);
      return [];
    });
    const changed = next.length !== current.length;
    if (changed) registry.set(messagesAtom, next);
    return { next, discarded, changed };
  };

  const start = () => {
    let previouslyConnected = registry.get(connectedEnvsAtom);
    const unsubReconnect = registry.subscribe(connectedEnvsAtom, (connected) => {
      for (const envId of connected) {
        if (previouslyConnected.has(envId)) continue;
        // Reconnect immediately resets backoff for this environment's queued heads.
        const byThread = registry.get(byThreadKeyAtom);
        for (const queue of Object.values(byThread)) {
          const head = queue[0];
          if (!head || head.environmentId !== envId) continue;
          if (retryTimers.has(head.messageId)) {
            attempts.delete(head.messageId);
            clearRetryTimer(head.messageId);
          }
        }
      }
      previouslyConnected = connected;
    });
    const unsubReady = registry.subscribe(readyHeadsAtom, drain, { immediate: true });
    return () => {
      unsubReconnect();
      unsubReady();
    };
  };

  return {
    messagesAtom,
    byThreadKeyAtom,
    messagesForThreadAtom,
    countForThreadAtom,
    isInFlightAtom,
    sendableAtom,
    readyHeadsAtom,
    readMessages,
    restoreLoadedMessages,
    enqueue,
    retryMessage,
    holdMessage,
    editMessage,
    removeMessage,
    hasQueuedMessages,
    clearEnvironmentInMemory,
    drain,
    start,
  };
}
