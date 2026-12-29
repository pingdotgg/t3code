import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { ConnectionTransientError } from "../connection/model.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import { isTransportConnectionErrorMessage } from "../errors/transport.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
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
  return input.environmentConnected && input.shellStatus === "live" ? "send" : "wait";
}

export const queuedModeChanged = msg(
  "Restore the previous thread permissions before retrying this message.",
);

/** A queued message may follow a stricter thread mode, but cannot grant itself more access. */
export function queuedRuntimeMode(
  requested: RuntimeMode | undefined,
  current: RuntimeMode | undefined,
): RuntimeMode | undefined {
  if (current === undefined) return requested === "full-access" ? requested : undefined;
  return isRuntimeModeAbove(current, requested) ? undefined : current;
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

/** Derives a stable per-stage command ID so retries stay idempotent. */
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
function groupOutboxMessagesByThread<T extends OrderedOutboxMessage>(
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

export function queuedDisplayText(text: string): string {
  return isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : assistantCitationsToPlainText(
        composerFileLinksToPlainText(
          replaceComposerContextReferences(text, (reference) => reference.label),
        ),
      ).trim();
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

// One removal signal spans all threads of an environment until it is unpaired.
const uploadPermits = new WeakMap<AbortSignal, Semaphore.Semaphore>();

export async function runOutboxUploads<T, R>(
  environment: AbortSignal,
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<Array<R>> {
  const permits = uploadPermits.get(environment) ?? Semaphore.makeUnsafe(concurrency);
  uploadPermits.set(environment, permits);
  const results = new Array<R>(items.length);
  let failure: { error: unknown } | undefined;
  // Wait for active uploads to persist their ids before retrying a failed batch.
  await Promise.all(
    items.map((item, index) =>
      Effect.runPromise(
        permits.withPermit(
          Effect.promise(async () => {
            if (failure) return;
            try {
              environment.throwIfAborted();
              results[index] = await worker(item);
            } catch (error) {
              failure ??= { error };
            }
          }),
        ),
      ),
    ),
  );
  if (failure) throw failure.error;
  return results;
}

/** Runs an atom command inside outbox delivery, normalizing interrupts to transient retry errors. */
export async function runOutboxAtomCommand<W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<W, A, E>,
  input: W,
  signal: AbortSignal,
): Promise<void> {
  const result = await runAtomCommand(registry, command, input, { reportFailure: false, signal });
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) {
      throw new ConnectionTransientError({ reason: "transport", detail: "Interrupted" });
    }
    throw squashAtomCommandFailure(result);
  }
}

export interface OutboxEntryBase extends OrderedOutboxMessage {
  readonly commandId: CommandId;
  readonly dispatchAttempted?: boolean | undefined;
  readonly compactBeforeSend?: boolean | undefined;
  readonly compactCommandId?: CommandId | undefined;
  readonly failure?: string | undefined;
}

export type OutboxAtomReader = <A>(atom: Atom.Atom<A>) => A;

export interface ThreadOutboxControllerHost<T extends OutboxEntryBase> {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly labelPrefix: string;
  readonly randomUUID: () => string;
  readonly allocatesOrder?: boolean;
  readonly isSameMessage: (left: T, right: T) => boolean;
  readonly isEnvironmentConnected: (get: OutboxAtomReader, environmentId: EnvironmentId) => boolean;
  readonly canOperateEnvironment: (get: OutboxAtomReader, environmentId: EnvironmentId) => boolean;
  readonly readShellStatus: (
    get: OutboxAtomReader,
    environmentId: EnvironmentId,
  ) => EnvironmentShellStatus;
  readonly readThreadExists: (
    get: OutboxAtomReader,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => boolean;
  readonly removalSignal: (environmentId: EnvironmentId) => AbortSignal;
  readonly persistUpsert: (entry: T, allNext: ReadonlyArray<T>) => Promise<T>;
  readonly persistRemove: (entry: T, allNext: ReadonlyArray<T>) => Promise<void>;
  readonly persistClearEnvironment: (
    environmentId: EnvironmentId,
    removed: ReadonlyArray<T>,
    allNext: ReadonlyArray<T>,
  ) => Promise<void>;
  readonly checkMissingThread?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal: AbortSignal,
  ) => Promise<"deleted" | "send" | "retry">;
  readonly serialize?: <R>(fn: () => Promise<R>) => Promise<R>;
  readonly withMessageLock?: <R>(id: MessageId, fn: () => Promise<R>) => Promise<R | null>;
  readonly load?: (expected?: T, requireHead?: boolean) => Promise<ReadonlyArray<T> | null>;
  readonly dispatch: (
    entry: T,
    signal: AbortSignal,
    patchEntry: (updater: (current: T) => T) => Promise<void>,
    beforeSend: () => Promise<void>,
  ) => Promise<void>;
  readonly onDelivered?: (entry: T) => void;
  readonly onRemoved?: (entry: T) => void;
  readonly formatFailure: (error: unknown) => string | Promise<string>;
}

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

/** Shared reactive FIFO outbox controller used by both web and mobile-nitro. */
export function createThreadOutboxController<T extends OutboxEntryBase>(
  host: ThreadOutboxControllerHost<T>,
) {
  const { registry, labelPrefix } = host;
  const EMPTY: ReadonlyArray<T> = Object.freeze([]);
  type IdSet = Readonly<Partial<Record<MessageId, true>>>;

  const messagesAtom = Atom.make<ReadonlyArray<T>>(EMPTY).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${labelPrefix}:outbox:messages`),
  );

  let prevGrouped: Readonly<Record<string, ReadonlyArray<T>>> = Object.freeze({});
  const byThreadKeyAtom = Atom.make((get) => {
    prevGrouped = groupOutboxMessagesByThread(get(messagesAtom), prevGrouped, host.isSameMessage);
    return prevGrouped;
  }).pipe(Atom.keepAlive, Atom.withLabel(`${labelPrefix}:outbox:by-thread`));

  const messagesForThreadAtom = Atom.family((threadKey: string) =>
    Atom.make((get): ReadonlyArray<T> => get(byThreadKeyAtom)[threadKey] ?? EMPTY).pipe(
      Atom.withLabel(`${labelPrefix}:outbox:thread:${threadKey}`),
    ),
  );
  const countForThreadAtom = Atom.family((threadKey: string) =>
    Atom.make((get): number => get(messagesForThreadAtom(threadKey)).length).pipe(
      Atom.withLabel(`${labelPrefix}:outbox:count:${threadKey}`),
    ),
  );
  const pendingCountForEnvAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): number => {
      let n = 0;
      for (const m of get(messagesAtom)) {
        if (m.environmentId === environmentId && m.failure === undefined) n += 1;
      }
      return n;
    }),
  );
  const failedCountForEnvAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): number => {
      let n = 0;
      for (const m of get(messagesAtom)) {
        if (m.environmentId === environmentId && m.failure !== undefined) n += 1;
      }
      return n;
    }),
  );

  const retryingAtom = Atom.make<IdSet>({}).pipe(Atom.keepAlive);
  const heldAtom = Atom.make<IdSet>({}).pipe(Atom.keepAlive);
  const inFlightIdsAtom = Atom.make<IdSet>({}).pipe(Atom.keepAlive);
  const isInFlightAtom = Atom.family((messageId: MessageId) =>
    Atom.make((get): boolean => get(inFlightIdsAtom)[messageId] === true),
  );

  const toggle = (atom: typeof retryingAtom, id: MessageId, on: boolean) => {
    const cur = registry.get(atom);
    if (on) {
      if (cur[id] === true) return;
      registry.set(atom, { ...cur, [id]: true });
    } else if (id in cur) {
      const { [id]: _removed, ...rest } = cur;
      registry.set(atom, rest);
    }
  };

  const sendableAtom = Atom.make((get) => {
    const held = get(heldAtom);
    const out: Array<T> = [];
    for (const q of Object.values(get(byThreadKeyAtom))) {
      const head = q[0];
      if (head && head.failure === undefined && held[head.messageId] !== true) out.push(head);
    }
    return out;
  });

  const connectedEnvsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const connected = new Set<EnvironmentId>();
    const checked = new Set<EnvironmentId>();
    for (const q of Object.values(get(byThreadKeyAtom))) {
      const head = q[0];
      if (!head || head.failure !== undefined || checked.has(head.environmentId)) continue;
      checked.add(head.environmentId);
      if (host.isEnvironmentConnected(get, head.environmentId)) connected.add(head.environmentId);
    }
    return connected;
  });

  let prevReady: ReadonlyArray<T> = EMPTY;
  const readyHeadsAtom = Atom.make((get): ReadonlyArray<T> => {
    const retrying = get(retryingAtom);
    const held = get(heldAtom);
    const heads: Array<T> = [];
    for (const q of Object.values(get(byThreadKeyAtom))) {
      const head = q[0];
      if (!head || head.failure !== undefined) continue;
      if (held[head.messageId] === true || retrying[head.messageId] === true) continue;
      if (
        host.readShellStatus(get, head.environmentId) !== "live" ||
        !host.isEnvironmentConnected(get, head.environmentId) ||
        !host.canOperateEnvironment(get, head.environmentId)
      ) {
        continue;
      }
      heads.push(head);
    }
    if (
      heads.length === prevReady.length &&
      heads.every((h, i) => host.isSameMessage(h, prevReady[i]!))
    ) {
      return prevReady;
    }
    prevReady = heads.length === 0 ? EMPTY : heads;
    return prevReady;
  }).pipe(Atom.withLabel(`${labelPrefix}:outbox:ready`));

  const attempts = new Map<MessageId, number>();
  const retryFibers = new Map<MessageId, Fiber.Fiber<void>>();
  const inFlightThreads = new Set<string>();
  const acceptedPendingCleanup = new Set<MessageId>();
  const pendingEnqueues = new Map<string, number>();
  let mutationQueue: Promise<void> = Promise.resolve();
  let nextOrder = 0;

  const serialize = <R>(fn: () => Promise<R>): Promise<R> => {
    if (host.serialize) return host.serialize(fn);
    const next = mutationQueue.then(fn, fn);
    mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const readMessages = () => registry.get(messagesAtom);
  const clearRetryTimer = (id: MessageId) => {
    const fiber = retryFibers.get(id);
    if (fiber !== undefined) {
      retryFibers.delete(id);
      Effect.runFork(Fiber.interrupt(fiber));
    }
    toggle(retryingAtom, id, false);
  };
  const scheduleRetry = (id: MessageId, delayOverrideMs?: number) => {
    const prev = retryFibers.get(id);
    if (prev !== undefined) Effect.runFork(Fiber.interrupt(prev));
    const attempt = (attempts.get(id) ?? 0) + 1;
    attempts.set(id, attempt);
    toggle(retryingAtom, id, true);
    const delayMs = delayOverrideMs ?? threadOutboxRetryDelayMs(attempt);
    const fiber = Effect.runFork(
      Effect.sleep(delayMs).pipe(
        Effect.andThen(
          Effect.sync(() => {
            retryFibers.delete(id);
            toggle(retryingAtom, id, false);
          }),
        ),
      ),
    );
    retryFibers.set(id, fiber);
  };

  const replaceMessages = (next: ReadonlyArray<T>) => {
    for (const m of next) {
      if (m.order !== undefined && m.order > nextOrder) nextOrder = m.order;
    }
    const cur = readMessages();
    if (cur.length === next.length && next.every((m, i) => host.isSameMessage(m, cur[i]!))) return;
    registry.set(messagesAtom, next);
  };

  const refresh = async (expected?: T, requireHead = false) => {
    const loaded = await host.load?.(expected, requireHead);
    if (loaded) replaceMessages(loaded);
  };

  const patchMessage = (messageId: MessageId, updater: (current: T) => T): Promise<void> =>
    serialize(async () => {
      const cur = readMessages();
      const target = cur.find((m) => m.messageId === messageId);
      if (!target) return;
      const updated = updater(target);
      const next = cur.map((m) => (m.messageId === messageId ? updated : m));
      const persisted = await host.persistUpsert(updated, next);
      replaceMessages(cur.map((m) => (m.messageId === messageId ? persisted : m)));
    });

  const deliverHead = async (initialHead: T): Promise<void> => {
    const threadKey = scopedThreadKey({
      environmentId: initialHead.environmentId,
      threadId: initialHead.threadId,
    });
    if (inFlightThreads.has(threadKey)) return;
    inFlightThreads.add(threadKey);
    toggle(inFlightIdsAtom, initialHead.messageId, true);
    const activeId = initialHead.messageId;
    const readHead = () => registry.get(byThreadKeyAtom)[threadKey]?.[0];
    try {
      const run = async () => {
        if (host.load) {
          try {
            await serialize(() => refresh(initialHead, true));
          } catch {
            scheduleRetry(activeId);
            return;
          }
        }
        const head = readHead();
        if (!head || head.messageId !== activeId) return;
        if (head.failure !== undefined || registry.get(heldAtom)[head.messageId]) return;
        const signal = host.removalSignal(head.environmentId);
        if (signal.aborted) return;
        const removeHead = async () => {
          await serialize(async () => {
            const cur = readMessages();
            const target = cur.find((m) => m.messageId === head.messageId);
            if (!target) return;
            const next = cur.filter((m) => m.messageId !== head.messageId);
            await host.persistRemove(target, next);
            replaceMessages(next);
          });
        };
        if (acceptedPendingCleanup.has(head.messageId)) {
          try {
            await removeHead();
            acceptedPendingCleanup.delete(head.messageId);
            attempts.delete(head.messageId);
            clearRetryTimer(head.messageId);
          } catch {
            scheduleRetry(head.messageId);
          }
          return;
        }
        const get = <A>(a: Atom.Atom<A>) => registry.get(a);
        if (!host.canOperateEnvironment(get, head.environmentId)) return;
        const action = resolveThreadOutboxDeliveryAction({
          isCreation: false,
          threadExists: host.readThreadExists(get, head.environmentId, head.threadId),
          shellStatus: host.readShellStatus(get, head.environmentId),
          environmentConnected: host.isEnvironmentConnected(get, head.environmentId),
        });
        if (action === "wait") return;
        if (action === "remove") {
          const check = host.checkMissingThread
            ? await host.checkMissingThread(head.environmentId, head.threadId, signal)
            : "deleted";
          if (signal.aborted) return;
          if (check === "retry") {
            scheduleRetry(head.messageId);
            return;
          }
          if (check === "deleted") {
            try {
              await removeHead();
              attempts.delete(head.messageId);
              clearRetryTimer(head.messageId);
            } catch {
              scheduleRetry(head.messageId);
            }
            return;
          }
        }
        const beforeSend = async () => {
          if (
            signal.aborted ||
            host.readShellStatus(get, head.environmentId) !== "live" ||
            !host.canOperateEnvironment(get, head.environmentId)
          ) {
            throw new ConnectionTransientError({
              reason: "transport",
              detail: "Session unavailable",
            });
          }
          if (!head.dispatchAttempted) {
            await patchMessage(head.messageId, (m) => ({ ...m, dispatchAttempted: true }));
          }
        };
        try {
          await host.dispatch(
            head,
            signal,
            (updater) => patchMessage(head.messageId, updater),
            beforeSend,
          );
        } catch (error) {
          if (signal.aborted) return;
          if (shouldRetryThreadOutboxDelivery(error)) {
            scheduleRetry(head.messageId);
            return;
          }
          const reason = await host.formatFailure(error);
          // Only a definitive rejection invalidates a receipt, and only for that command.
          const rejectedId =
            isDispatchError(error) &&
            error.commandType === "message.dispatch" &&
            !isAtomCommandOutcomeUnknown(AsyncResult.fail(error))
              ? error.commandId
              : undefined;
          try {
            await patchMessage(head.messageId, (m) => ({
              ...m,
              ...(rejectedId === m.commandId
                ? { commandId: CommandId.make(host.randomUUID()), dispatchAttempted: undefined }
                : {}),
              ...(m.compactBeforeSend &&
              rejectedId === (m.compactCommandId ?? outboxStageCommandId(m.commandId, "compact"))
                ? {
                    compactCommandId: CommandId.make(host.randomUUID()),
                    compactMessageId: MessageId.make(host.randomUUID()),
                  }
                : {}),
              failure: reason,
            }));
            attempts.delete(head.messageId);
            clearRetryTimer(head.messageId);
          } catch {
            scheduleRetry(head.messageId);
          }
          return;
        }
        if (signal.aborted) return;
        host.onDelivered?.(head);
        attempts.delete(head.messageId);
        clearRetryTimer(head.messageId);
        try {
          await removeHead();
          acceptedPendingCleanup.delete(head.messageId);
        } catch {
          acceptedPendingCleanup.add(head.messageId);
          scheduleRetry(head.messageId);
        }
      };
      const ran = await withMessageLock(activeId, run);
      if (ran === null && readHead()?.messageId === activeId) scheduleRetry(activeId, 5_000);
    } finally {
      toggle(inFlightIdsAtom, activeId, false);
      inFlightThreads.delete(threadKey);
      // Another tab can advance the queue while this thread is waiting for the lock.
      const nextHead = readHead();
      if (
        nextHead &&
        nextHead.messageId !== activeId &&
        registry.get(readyHeadsAtom).some((c) => c.messageId === nextHead.messageId)
      ) {
        void deliverHead(nextHead);
      }
    }
  };

  const enqueue = async (entry: T): Promise<T | null> => {
    const threadKey = scopedThreadKey({
      environmentId: entry.environmentId,
      threadId: entry.threadId,
    });
    const signal = host.removalSignal(entry.environmentId);
    pendingEnqueues.set(threadKey, (pendingEnqueues.get(threadKey) ?? 0) + 1);
    try {
      return await serialize(async () => {
        if (signal.aborted) return null;
        let withOrder = entry;
        if (!host.allocatesOrder && entry.order === undefined) {
          nextOrder += 1;
          withOrder = { ...entry, order: nextOrder };
        }
        const cur = readMessages();
        const next = cur.filter((m) => m.messageId !== withOrder.messageId);
        next.push(withOrder);
        const persisted = await host.persistUpsert(withOrder, next);
        if (signal.aborted) return null;
        next[next.length - 1] = persisted;
        replaceMessages(next);
        return persisted;
      });
    } finally {
      const rem = (pendingEnqueues.get(threadKey) ?? 1) - 1;
      if (rem <= 0) pendingEnqueues.delete(threadKey);
      else pendingEnqueues.set(threadKey, rem);
    }
  };

  const holds = new Map<MessageId, number>();
  const hold = (messageId: MessageId): (() => void) => {
    let released = false;
    holds.set(messageId, (holds.get(messageId) ?? 0) + 1);
    toggle(heldAtom, messageId, true);
    return () => {
      if (released) return;
      released = true;
      const remaining = (holds.get(messageId) ?? 1) - 1;
      if (remaining > 0) {
        holds.set(messageId, remaining);
        return;
      }
      holds.delete(messageId);
      toggle(heldAtom, messageId, false);
    };
  };

  const withMessageLock = <R>(id: MessageId, fn: () => Promise<R>) =>
    host.withMessageLock ? host.withMessageLock(id, fn) : fn();

  const mutate = async (id: MessageId, change: (current: T) => T | null | undefined) => {
    const busy = () => registry.get(inFlightIdsAtom)[id] || acceptedPendingCleanup.has(id);
    const initial = readMessages().find((m) => m.messageId === id);
    if (!initial || busy()) return null;
    const release = hold(id);
    try {
      return await withMessageLock(id, () =>
        serialize(async () => {
          if (host.load) await refresh(initial);
          const cur = readMessages();
          const target = cur.find((m) => m.messageId === id);
          if (!target || busy() || !host.isSameMessage(initial, target)) return null;
          const updated = change(target);
          if (updated === undefined) return null;
          if (updated === null) {
            const next = cur.filter((m) => m.messageId !== id);
            await host.persistRemove(target, next);
            replaceMessages(next);
            host.onRemoved?.(target);
          } else {
            const next = cur.map((m) => (m.messageId === id ? updated : m));
            const saved = await host.persistUpsert(updated, next);
            replaceMessages(next.map((m) => (m.messageId === id ? saved : m)));
          }
          attempts.delete(id);
          clearRetryTimer(id);
          return target;
        }),
      );
    } finally {
      release();
    }
  };

  const retry = async (id: MessageId) =>
    (await mutate(id, (entry) =>
      entry.failure === undefined ? undefined : { ...entry, failure: undefined },
    )) !== null;

  const update = async (id: MessageId, updater: (current: T) => T) =>
    (await mutate(id, (entry) => {
      if (entry.dispatchAttempted) return undefined;
      return updater(entry.failure === undefined ? entry : { ...entry, failure: undefined });
    })) !== null;

  const remove = (id: MessageId) => mutate(id, () => null);

  const clearEnvironment = (environmentId: EnvironmentId): Promise<void> =>
    serialize(async () => {
      const cur = readMessages();
      const removed: Array<T> = [];
      const next = cur.filter((m) => {
        if (m.environmentId !== environmentId) return true;
        attempts.delete(m.messageId);
        clearRetryTimer(m.messageId);
        removed.push(m);
        return false;
      });
      replaceMessages(next);
      await host.persistClearEnvironment(environmentId, removed, next);
    });

  const hasBacklog = (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => {
    const key = scopedThreadKey(ref);
    return (
      (pendingEnqueues.get(key) ?? 0) > 0 || (registry.get(byThreadKeyAtom)[key]?.length ?? 0) > 0
    );
  };

  const start = () => {
    let prevConnected = registry.get(connectedEnvsAtom);
    const unsubConn = registry.subscribe(connectedEnvsAtom, (connected) => {
      for (const envId of connected) {
        if (prevConnected.has(envId)) continue;
        for (const q of Object.values(registry.get(byThreadKeyAtom))) {
          const head = q[0];
          if (head && head.environmentId === envId && retryFibers.has(head.messageId)) {
            attempts.delete(head.messageId);
            clearRetryTimer(head.messageId);
          }
        }
      }
      prevConnected = connected;
    });
    const unsubReady = registry.subscribe(
      readyHeadsAtom,
      (heads) => {
        for (const head of heads) void deliverHead(head);
      },
      { immediate: true },
    );
    return () => {
      unsubConn();
      unsubReady();
      for (const fiber of retryFibers.values()) Effect.runFork(Fiber.interrupt(fiber));
      retryFibers.clear();
      attempts.clear();
    };
  };

  return {
    messagesAtom,
    byThreadKeyAtom,
    messagesForThreadAtom,
    countForThreadAtom,
    pendingCountForEnvAtom,
    failedCountForEnvAtom,
    isInFlightAtom,
    sendableAtom,
    readyHeadsAtom,
    hydrate: replaceMessages,
    reload: () => serialize(refresh),
    enqueue,
    hold,
    update,
    retry,
    remove,
    clearEnvironment,
    hasBacklog,
    start,
  };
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
