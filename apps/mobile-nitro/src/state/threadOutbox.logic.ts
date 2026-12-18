import type { MessageId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

export type MessageIdSet = Readonly<Partial<Record<MessageId, true>>>;

/**
 * Serialized outbox persistence and active-delete hold state. Orders disk writes so concurrent
 * publishes cannot overwrite newer state, and persists deletions before dropping them from memory.
 */
export function createOutboxPersistence<Chat extends { readonly messageId: MessageId }>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly outboxAtom: Atom.Writable<ReadonlyArray<Chat>>;
  readonly publishOutbox: (chats: ReadonlyArray<Chat>) => void;
  readonly saveOutbox: (chats: ReadonlyArray<Chat>) => Promise<void>;
  readonly isInFlight: (messageId: MessageId) => boolean;
  readonly onRemoved: (chat: Chat) => void;
}) {
  const removingAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
  const removingCounts = new Map<MessageId, number>();
  let writes: Promise<void> = Promise.resolve();

  const readOutbox = () => input.registry.get(input.outboxAtom);

  function setRemoving(messageId: MessageId, on: boolean) {
    const { [messageId]: _current, ...rest } = input.registry.get(removingAtom);
    input.registry.set(removingAtom, on ? { ...rest, [messageId]: true } : rest);
  }

  function beginRemoving(messageId: MessageId): () => void {
    const next = (removingCounts.get(messageId) ?? 0) + 1;
    removingCounts.set(messageId, next);
    if (next === 1) setRemoving(messageId, true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (removingCounts.get(messageId) ?? 0) - 1;
      if (remaining > 0) {
        removingCounts.set(messageId, remaining);
        return;
      }
      removingCounts.delete(messageId);
      setRemoving(messageId, false);
    };
  }

  function queueOutboxWrite<T>(step: () => Promise<T>): Promise<T> {
    const result = writes.then(step);
    writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function setOutbox(chats: ReadonlyArray<Chat>): Promise<void> {
    input.publishOutbox(chats);
    return queueOutboxWrite(() => input.saveOutbox(readOutbox()));
  }

  async function removeQueuedChat(messageId: MessageId): Promise<"removed" | "sending"> {
    if (input.isInFlight(messageId)) return "sending";
    if (!readOutbox().some((entry) => entry.messageId === messageId)) return "removed";
    const release = beginRemoving(messageId);
    try {
      return await queueOutboxWrite(async () => {
        if (input.isInFlight(messageId)) return "sending";
        const current = readOutbox();
        const chat = current.find((entry) => entry.messageId === messageId);
        if (chat === undefined) return "removed";
        await input.saveOutbox(current.filter((entry) => entry.messageId !== messageId));
        input.publishOutbox(readOutbox().filter((entry) => entry.messageId !== messageId));
        input.onRemoved(chat);
        return "removed";
      });
    } finally {
      release();
    }
  }

  return {
    removingAtom,
    setOutbox,
    removeQueuedChat,
  };
}
