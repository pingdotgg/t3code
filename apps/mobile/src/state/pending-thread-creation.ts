import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { LocalThreadMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { pendingThreadCreationShell as sharedPendingThreadCreationShell } from "@t3tools/client-runtime/state/thread-outbox";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { mSource } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";
import { deriveUnsentThreadTitle } from "../lib/projectThreadStartTurn";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import type { QueuedThreadMessage } from "./thread-outbox-model";

export type PendingThreadCreationOutcome =
  | { readonly kind: "delivered"; readonly message: QueuedThreadMessage }
  | { readonly kind: "failed"; readonly message: QueuedThreadMessage; readonly reason: string };

export type PendingThreadCreation = {
  readonly message: QueuedThreadMessage;
  readonly outcome: PendingThreadCreationOutcome | null;
};

export function selectThreadCreationDetail<Ref>(input: {
  readonly threadRef: Ref | null;
  readonly threadKey: string | null;
  readonly queuedMessagesByThreadKey: Readonly<
    Record<string, ReadonlyArray<QueuedThreadMessage> | undefined>
  >;
  readonly outcomes: Readonly<Record<string, PendingThreadCreationOutcome | undefined>>;
}): { readonly pendingCreation: PendingThreadCreation | null; readonly detailRef: Ref | null } {
  const pendingCreation = ((): PendingThreadCreation | null => {
    if (input.threadKey === null) {
      return null;
    }
    const queued = input.queuedMessagesByThreadKey[input.threadKey]?.find(
      (message) => message.creation !== undefined,
    );
    const outcome = input.outcomes[input.threadKey] ?? null;
    const message = queued ?? outcome?.message ?? null;
    return message === null ? null : { message, outcome };
  })();
  // The shell can arrive before creation is acknowledged. Wait for delivery
  // before subscribing: an early not-found is cached as a deleted thread.
  // Every detail reader must use this ref, not the route id.
  const detailRef =
    pendingCreation === null || pendingCreation.outcome?.kind === "delivered"
      ? input.threadRef
      : null;
  return { pendingCreation, detailRef };
}

export function resolvePendingThreadCreation(input: {
  readonly threadKey: string | null;
  readonly pending: PendingThreadCreation | null;
  readonly previous: PendingThreadCreation | null;
  readonly detail: {
    readonly messages: ReadonlyArray<{ readonly id: string }>;
    readonly runs: ReadonlyArray<{ readonly status: string }>;
  } | null;
}): PendingThreadCreation | null {
  const creation = input.pending ?? input.previous;
  if (
    creation === null ||
    scopedThreadKey(creation.message.environmentId, creation.message.threadId) !== input.threadKey
  ) {
    return null;
  }
  if (creation.outcome?.kind === "failed") return creation;
  const detail = input.detail;
  const latestRun = detail?.runs.at(-1);
  const terminalStatus = latestRun?.status;
  if (
    terminalStatus === "failed" ||
    terminalStatus === "cancelled" ||
    terminalStatus === "interrupted"
  )
    return null;
  // Message delivery can precede startup; wait for turn timing before replacing the preparing pill.
  if (
    detail !== null &&
    latestRun !== undefined &&
    !isPendingThreadCreationVisible({
      creationMessageId: creation.message.messageId,
      loadedMessageIds: detail.messages.map((message) => message.id),
    })
  ) {
    return null;
  }
  return creation;
}

export const pendingThreadCreationOutcomesAtom = Atom.make<
  Readonly<Record<string, PendingThreadCreationOutcome>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:pending-thread-creation:outcomes"));

const dispatchedCreationMessageIds = new Set<MessageId>();

/** Creation messages currently being deleted locally so delivery waits instead of dispatching `startTurn`. */
export const cancellingCreationMessageIdsAtom = Atom.make<
  Readonly<Partial<Record<MessageId, true>>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:pending-thread-creation:cancelling"));

/** Tracks creation messages whose `startTurn` command has been dispatched to the server. */
export function markPendingThreadCreationDispatched(messageId: MessageId): void {
  dispatchedCreationMessageIds.add(messageId);
}

export function clearPendingThreadCreationDispatched(messageId: MessageId): void {
  dispatchedCreationMessageIds.delete(messageId);
}

export function prunePendingThreadCreationDispatched(
  queuedMessageIds: ReadonlySet<MessageId>,
): void {
  for (const messageId of dispatchedCreationMessageIds) {
    if (!queuedMessageIds.has(messageId)) {
      dispatchedCreationMessageIds.delete(messageId);
    }
  }
}

export function isPendingThreadCreationDispatched(messageId: MessageId): boolean {
  return dispatchedCreationMessageIds.has(messageId);
}

export function markPendingThreadCreationCancelling(messageId: MessageId): void {
  const current = appAtomRegistry.get(cancellingCreationMessageIdsAtom);
  if (current[messageId]) {
    return;
  }
  appAtomRegistry.set(cancellingCreationMessageIdsAtom, { ...current, [messageId]: true });
}

export function clearPendingThreadCreationCancelling(messageId: MessageId): void {
  const current = appAtomRegistry.get(cancellingCreationMessageIdsAtom);
  if (!current[messageId]) {
    return;
  }
  const next = { ...current };
  delete next[messageId];
  appAtomRegistry.set(cancellingCreationMessageIdsAtom, next);
}

export function isPendingThreadCreationCancelling(messageId: MessageId): boolean {
  return appAtomRegistry.get(cancellingCreationMessageIdsAtom)[messageId] === true;
}

export function recordPendingThreadCreationOutcome(outcome: PendingThreadCreationOutcome): void {
  const key = scopedThreadKey(outcome.message.environmentId, outcome.message.threadId);
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {
    ...appAtomRegistry.get(pendingThreadCreationOutcomesAtom),
    [key]: outcome,
  });
}

export function clearPendingThreadCreationOutcome(threadKey: string): void {
  const current = appAtomRegistry.get(pendingThreadCreationOutcomesAtom);
  if (!current[threadKey]) {
    return;
  }
  const next = { ...current };
  delete next[threadKey];
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, next);
}

/** Thread shell and empty detail precede the prompt: worktree setup runs between creation and turn start. */
function isPendingThreadCreationVisible(input: {
  readonly creationMessageId: string;
  readonly loadedMessageIds: ReadonlyArray<string> | null;
}): boolean {
  return !input.loadedMessageIds?.includes(input.creationMessageId);
}

export function pendingThreadCreationMessage(message: QueuedThreadMessage): LocalThreadMessage {
  return {
    id: message.messageId,
    role: "user",
    text: message.text,
    context: message.context,
    // Local draft ids cannot resolve server-side and would spin forever on rejected creation.
    streaming: false,
    createdAt: message.createdAt,
    updatedAt: message.createdAt,
  };
}

/** Launches show as preparing from Send, before the server's shell exists, until their first run. */
export function withLaunchingThreads(
  input: {
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly launches: ReadonlyArray<QueuedThreadMessage>;
    readonly hiddenThreadKeys: ReadonlySet<string>;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<EnvironmentThreadShell> {
  if (input.launches.length === 0) return input.threads;
  const launchByKey = new Map<string, QueuedThreadMessage>();
  for (const message of input.launches) {
    if (!message.creation || input.hiddenThreadKeys.has(threadKey(message))) continue;
    launchByKey.set(scopedThreadKey(message.environmentId, message.threadId), message);
  }
  if (launchByKey.size === 0) return input.threads;
  const threads = input.threads.map((thread) => {
    const key = scopedThreadKey(thread.environmentId, thread.id);
    const launch = launchByKey.get(key);
    if (!launch) return thread;
    launchByKey.delete(key);
    return asLaunchingThread(thread);
  });
  for (const launch of launchByKey.values()) {
    const shell = pendingThreadCreationShell(launch, resolve);
    if (shell) threads.push(asLaunchingThread(shell));
  }
  return threads;
}

export function pendingThreadCreationShell(
  message: QueuedThreadMessage,
  resolve: MessageResolver = mSource,
): EnvironmentThreadShell | null {
  const { creation, modelSelection } = message;
  if (!creation || !modelSelection) {
    return null;
  }
  return sharedPendingThreadCreationShell(
    { ...message, modelSelection, creation },
    deriveUnsentThreadTitle(message, resolve),
  );
}
