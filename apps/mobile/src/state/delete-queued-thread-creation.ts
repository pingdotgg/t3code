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

const deletions = new Map<MessageId, Promise<void>>();

/**
 * Deletes a thread whose creation is still queued: holds the creation so a stalled upload lets go
 * of it and no send starts, then drops it and its follow-ups from the outbox, deleting the thread
 * on the server too when a send had already created it. Rejects with the reason when it could not,
 * and the launch goes on. A second delete of the same thread joins the first.
 */
export function deleteQueuedThreadCreation(
  creation: QueuedThreadMessage,
  deleteOnServer: () => Promise<void>,
): Promise<void> {
  const { environmentId, threadId, messageId } = creation;
  const running = deletions.get(messageId);
  if (running !== undefined) return running;
  const heldByEditor = appAtomRegistry.get(editingQueuedMessageIdsAtom)[messageId] === true;
  setDeleting(messageId, true);
  holdEditingQueuedMessage(messageId);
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
      if (!heldByEditor) releaseEditingQueuedMessage(messageId);
      setDeleting(messageId, false);
    });
  deletions.set(messageId, deletion);
  return deletion;
}
