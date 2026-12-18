import { MessageId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createOutboxPersistence } from "./threadOutbox.logic.ts";

interface TestChat {
  readonly messageId: MessageId;
  readonly threadKey: string;
  readonly attachmentPath: string;
}

const chatOf = (id: string): TestChat => ({
  messageId: MessageId.make(`msg-${id}`),
  threadKey: `env-1:thread-${id}`,
  attachmentPath: `composer-attachments/${id}.png`,
});

function createHarness() {
  const registry = AtomRegistry.make();
  const outboxAtom = Atom.make<ReadonlyArray<TestChat>>([]).pipe(Atom.keepAlive);
  const undeliveredKeysAtom = Atom.make(new Set<string>()).pipe(Atom.keepAlive);
  const inFlight = new Set<MessageId>();
  const discarded: string[] = [];
  let saved: ReadonlyArray<TestChat> = [];
  let nextSave: ((chats: ReadonlyArray<TestChat>) => Promise<void>) | undefined;
  let onPublish: ((chats: ReadonlyArray<TestChat>) => void) | undefined;

  const persistence = createOutboxPersistence<TestChat>({
    registry,
    outboxAtom,
    publishOutbox: (chats) => {
      registry.set(undeliveredKeysAtom, new Set(chats.map((chat) => chat.threadKey)));
      registry.set(outboxAtom, chats);
      onPublish?.(chats);
    },
    saveOutbox: async (chats) => {
      const override = nextSave;
      nextSave = undefined;
      if (override !== undefined) {
        await override(chats);
        return;
      }
      saved = chats;
    },
    isInFlight: (messageId) => inFlight.has(messageId),
    onRemoved: (chat) => {
      discarded.push(chat.attachmentPath);
    },
  });

  return {
    registry,
    outboxAtom,
    undeliveredKeysAtom,
    inFlight,
    discarded,
    persistence,
    getSaved: () => saved,
    setSaved: (chats: ReadonlyArray<TestChat>) => {
      saved = chats;
    },
    setNextSave: (handler: (chats: ReadonlyArray<TestChat>) => Promise<void>) => {
      nextSave = handler;
    },
    setOnPublish: (handler: ((chats: ReadonlyArray<TestChat>) => void) | undefined) => {
      onPublish = handler;
    },
  };
}

it("keeps a queued chat, its undelivered key, and its attachments when deletion fails to persist", async () => {
  const harness = createHarness();
  const chat = chatOf("fail-persist");
  await harness.persistence.setOutbox([chat]);

  harness.setNextSave(async () => {
    throw new Error("ENOSPC");
  });
  await expect(harness.persistence.removeQueuedChat(chat.messageId)).rejects.toThrow("ENOSPC");

  expect(harness.registry.get(harness.outboxAtom)).toEqual([chat]);
  expect([...harness.registry.get(harness.undeliveredKeysAtom)]).toEqual([chat.threadKey]);
  expect(harness.getSaved()).toEqual([chat]);
  expect(harness.discarded).toEqual([]);
  expect(harness.registry.get(harness.persistence.removingAtom)).toEqual({});

  // Once disk writes recover, a retry persists removal, updates memory, and cleans up attachments.
  await expect(harness.persistence.removeQueuedChat(chat.messageId)).resolves.toBe("removed");
  expect(harness.registry.get(harness.outboxAtom)).toEqual([]);
  expect([...harness.registry.get(harness.undeliveredKeysAtom)]).toEqual([]);
  expect(harness.getSaved()).toEqual([]);
  expect(harness.discarded).toEqual([chat.attachmentPath]);
});

it("returns sending and leaves an in-flight chat untouched", async () => {
  const harness = createHarness();
  const chat = chatOf("in-flight");
  await harness.persistence.setOutbox([chat]);
  harness.inFlight.add(chat.messageId);

  let writeCalls = 0;
  harness.setNextSave(async () => {
    writeCalls += 1;
  });

  await expect(harness.persistence.removeQueuedChat(chat.messageId)).resolves.toBe("sending");
  expect(writeCalls).toBe(0);
  expect(harness.registry.get(harness.outboxAtom)).toEqual([chat]);
  expect([...harness.registry.get(harness.undeliveredKeysAtom)]).toEqual([chat.threadKey]);
  expect(harness.getSaved()).toEqual([chat]);
  expect(harness.discarded).toEqual([]);
});

it("serializes deletion with concurrent finish, enqueue, and overlapping deletes without losing or resurrecting chats", async () => {
  const harness = createHarness();
  const deleting = chatOf("delete-me");
  const delivering = chatOf("deliver-me");
  const added = chatOf("added");
  await harness.persistence.setOutbox([deleting, delivering]);

  const deleteWriteStarted = Promise.withResolvers<void>();
  const releaseDeleteWrite = Promise.withResolvers<void>();
  harness.setNextSave(async (chats) => {
    deleteWriteStarted.resolve();
    await releaseDeleteWrite.promise;
    harness.setSaved(chats);
  });

  const firstRemoval = harness.persistence.removeQueuedChat(deleting.messageId);
  await deleteWriteStarted.promise;

  // Deleting holds removingAtom across overlapping removals so delivery cannot pick it up mid-write.
  expect(harness.registry.get(harness.persistence.removingAtom)[deleting.messageId]).toBe(true);
  const secondRemoval = harness.persistence.removeQueuedChat(deleting.messageId);

  // While the delete write is in flight, another task finishes and a new task is enqueued.
  const finishWrite = harness.persistence.setOutbox(
    harness.registry.get(harness.outboxAtom).filter((c) => c.messageId !== delivering.messageId),
  );
  const enqueueWrite = harness.persistence.setOutbox([
    ...harness.registry.get(harness.outboxAtom),
    added,
  ]);

  releaseDeleteWrite.resolve();
  await expect(firstRemoval).resolves.toBe("removed");
  await expect(secondRemoval).resolves.toBe("removed");
  await Promise.all([finishWrite, enqueueWrite]);

  expect(harness.registry.get(harness.persistence.removingAtom)).toEqual({});
  expect(harness.registry.get(harness.outboxAtom)).toEqual([added]);
  expect([...harness.registry.get(harness.undeliveredKeysAtom)]).toEqual([added.threadKey]);
  expect(harness.getSaved()).toEqual([added]);
  expect(harness.discarded).toEqual([deleting.attachmentPath]);
});

it("writes the latest outbox when publish synchronously triggers another publish", async () => {
  const harness = createHarness();
  const first = chatOf("first");
  const second = chatOf("second");
  let reentered = false;
  let innerWrite: Promise<void> | undefined;

  harness.setOnPublish((chats) => {
    if (reentered || chats.length !== 2) return;
    reentered = true;
    // Simulates drain() -> deliver() -> finish() publishing a newer list before outer setOutbox returns.
    innerWrite = harness.persistence.setOutbox([second]);
  });

  await harness.persistence.setOutbox([first, second]);
  await innerWrite;

  expect(harness.registry.get(harness.outboxAtom)).toEqual([second]);
  expect(harness.getSaved()).toEqual([second]);
});
