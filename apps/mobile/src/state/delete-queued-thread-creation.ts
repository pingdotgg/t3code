import { deleteQueuedThreadCreation as deleteQueuedCreation } from "@t3tools/client-runtime/state/thread-outbox";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { orchestrationEnvironment } from "./orchestration";
import { clearPendingThreadCreationOutcome } from "./pending-thread-creation";
import { threadOutboxManager, type QueuedThreadMessage } from "./thread-outbox";
import { removeThreadOutboxMessage } from "./thread-outbox-removal";
import {
  deletingQueuedMessageIdsAtom,
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "./use-thread-outbox";

/** The creation of a thread this device still has queued, whether or not the server has it. */
export function queuedThreadCreation(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): QueuedThreadMessage | undefined {
  const queued = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  return queued[scopedThreadKey(environmentId, threadId)]?.find(
    (message) => message.creation !== undefined,
  );
}

/** Resolves once delivery is not sending the message; a held message is not picked up again. */
function sendSettled(messageId: MessageId): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    unsubscribe = appAtomRegistry.subscribe(
      dispatchingQueuedMessageIdsAtom,
      (dispatching) => {
        if (settled || dispatching[messageId]) return;
        settled = true;
        unsubscribe?.();
        resolve();
      },
      { immediate: true },
    );
    if (settled) unsubscribe();
  });
}

function setDeleting(messageId: MessageId, deleting: boolean): void {
  const { [messageId]: _current, ...others } = appAtomRegistry.get(deletingQueuedMessageIdsAtom);
  appAtomRegistry.set(
    deletingQueuedMessageIdsAtom,
    deleting ? { ...others, [messageId]: true } : others,
  );
}

const holds = new Map<MessageId, { count: number; readonly heldByEditor: boolean }>();

/**
 * Keeps a queued creation from sending while its thread is being deleted, and ends its wait on a
 * stalled upload. Take it before any await: a send that starts cannot be undone. Returns the release.
 */
export function holdQueuedThreadCreation(creation: QueuedThreadMessage): () => void {
  const { messageId } = creation;
  let hold = holds.get(messageId);
  if (hold === undefined) {
    hold = {
      count: 0,
      heldByEditor: appAtomRegistry.get(editingQueuedMessageIdsAtom)[messageId] === true,
    };
    holds.set(messageId, hold);
    setDeleting(messageId, true);
    holdEditingQueuedMessage(messageId);
  }
  hold.count += 1;
  const held = hold;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.count -= 1;
    if (held.count > 0) return;
    holds.delete(messageId);
    if (!held.heldByEditor) releaseEditingQueuedMessage(messageId);
    setDeleting(messageId, false);
  };
}

const deletions = new Map<MessageId, Promise<void>>();

/**
 * Deletes a thread whose creation is still queued: waits out a send in flight, then drops the
 * creation and its follow-ups from the outbox, deleting the thread on the server too when a send
 * had already created it. Rejects with the reason when it could not, and the launch goes on.
 * A second delete of the same thread joins the first.
 */
export function deleteQueuedThreadCreation(
  creation: QueuedThreadMessage,
  deleteOnServer: () => Promise<void>,
): Promise<void> {
  const { environmentId, threadId, messageId } = creation;
  const running = deletions.get(messageId);
  if (running !== undefined) return running;
  const release = holdQueuedThreadCreation(creation);
  const deletion = sendSettled(messageId)
    .then(() =>
      deleteQueuedCreation({
        registry: appAtomRegistry,
        threadLinkMetadata: orchestrationEnvironment.threadLinkMetadata,
        environmentId,
        threadId,
        deleteOnServer,
        removeLocally: async () => {
          const threadKey = scopedThreadKey(environmentId, threadId);
          const queued =
            appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[threadKey] ?? [];
          // The creation goes first: a failure part way must not leave it to launch alone.
          const creationFirst = [
            ...queued.filter((message) => message.creation !== undefined),
            ...queued.filter((message) => message.creation === undefined),
          ];
          for (const message of creationFirst) await removeThreadOutboxMessage(message);
          clearPendingThreadCreationOutcome(threadKey);
        },
      }),
    )
    .finally(() => {
      deletions.delete(messageId);
      release();
    });
  deletions.set(messageId, deletion);
  return deletion;
}
