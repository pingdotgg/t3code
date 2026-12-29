import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createExistingThreadOutboxController,
  type MissingExistingThreadResult,
  type QueuedExistingMessage,
} from "./threadOutboxExisting.ts";

const env1 = EnvironmentId.make("env-1");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const keyA = scopedThreadKey({ environmentId: env1, threadId: threadA });
const keyB = scopedThreadKey({ environmentId: env1, threadId: threadB });

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
};

function makeMessage(
  id: string,
  overrides?: Partial<Omit<QueuedExistingMessage, "order" | "failure">>,
): Omit<QueuedExistingMessage, "order" | "failure"> {
  return {
    environmentId: env1,
    threadId: threadA,
    messageId: MessageId.make(id),
    commandId: CommandId.make(`cmd-${id}`),
    text: `text-${id}`,
    attachments: [],
    modelSelection,
    runtimeMode: "full-access",
    dispatchMode: "queue",
    createdAt: "2026-12-29T10:00:00.000Z",
    ...overrides,
  };
}

function makeHarness(options?: {
  readonly dispatch?: (
    message: QueuedExistingMessage,
    signal: AbortSignal,
    onCompacted: () => Promise<void>,
    onBeforeDispatch: () => Promise<void>,
  ) => Promise<void>;
  readonly checkMissingThread?: () => Promise<MissingExistingThreadResult>;
}) {
  const registry = AtomRegistry.make();
  const connectedAtom = Atom.make(false).pipe(Atom.keepAlive);
  const canOperateAtom = Atom.make(true).pipe(Atom.keepAlive);
  const shellStatusAtom = Atom.make<EnvironmentShellStatus>("synchronizing").pipe(Atom.keepAlive);
  const threadExistsAtom = Atom.make(false).pipe(Atom.keepAlive);

  let seq = 0;
  let mutations: Promise<void> = Promise.resolve();
  let persisted: ReadonlyArray<QueuedExistingMessage> = [];
  let discardedAfterWrite: Array<string> = [];
  let failNextPersist = false;
  const delivered: Array<MessageId> = [];
  const abortController = new AbortController();

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = mutations.then(fn);
    mutations = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const controller = createExistingThreadOutboxController({
    registry,
    randomUUID: () => `uuid-${++seq}`,
    runSerialized,
    async persistAll(messages, persistOptions) {
      if (failNextPersist) {
        failNextPersist = false;
        throw new Error("disk busy");
      }
      persisted = messages;
      if (persistOptions?.discardAfterWrite) {
        discardedAfterWrite.push(...persistOptions.discardAfterWrite.map((a) => a.path));
      }
    },
    isEnvironmentConnected: (get) => get(connectedAtom),
    canOperateEnvironment: (get) => get(canOperateAtom),
    readShellStatus: (get) => get(shellStatusAtom),
    readThreadExists: (get) => get(threadExistsAtom),
    readShellStatusNow: () => registry.get(shellStatusAtom),
    readThreadExistsNow: () => registry.get(threadExistsAtom),
    isEnvironmentConnectedNow: () => registry.get(connectedAtom),
    removalSignal: () => abortController.signal,
    ...(options?.checkMissingThread ? { checkMissingThread: options.checkMissingThread } : {}),
    dispatchMessage:
      options?.dispatch ??
      (async (message) => {
        delivered.push(message.messageId);
      }),
    onDelivered: () => undefined,
    formatFailure: (error) => (error instanceof Error ? error.message : "failed"),
    archivedThreadFailure: () => "Archived threads can't receive messages.",
  });

  return {
    registry,
    connectedAtom,
    canOperateAtom,
    shellStatusAtom,
    threadExistsAtom,
    controller,
    delivered,
    getPersisted: () => persisted,
    getDiscardedAfterWrite: () => discardedAfterWrite,
    setFailNextPersist: (flag: boolean) => {
      failNextPersist = flag;
    },
  };
}

describe("mobile-nitro existing-thread outbox controller", () => {
  it("wakes reactively when shell transitions from loading to live and drains FIFO", async () => {
    const h = makeHarness();
    const stop = h.controller.start();
    try {
      await h.controller.enqueue(makeMessage("m1"), async () => "pair-1");
      await h.controller.enqueue(makeMessage("m2"), async () => "pair-1");

      // Socket connects while shell is still synchronizing -> waits without wedging.
      h.registry.set(h.connectedAtom, true);
      await Promise.resolve();
      expect(h.delivered).toEqual([]);

      // Shell becomes live and thread exists -> wakes automatically and drains FIFO.
      h.registry.set(h.threadExistsAtom, true);
      h.registry.set(h.shellStatusAtom, "live");
      await vi.waitFor(() => {
        expect(h.delivered).toEqual(["m1", "m2"]);
        expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))).toEqual([]);
      });
    } finally {
      stop();
    }
  });

  it("preserves array identity for unrelated threads and restores persisted messages ahead of new ones", async () => {
    const h = makeHarness();
    await h.controller.enqueue(makeMessage("new-a", { threadId: threadA }), async () => "pair-1");
    await h.controller.enqueue(makeMessage("b1", { threadId: threadB }), async () => "pair-1");
    const refB = h.registry.get(h.controller.messagesForThreadAtom(keyB));

    // Restored persisted message with high order (42) must rebase early enqueues so it sorts first.
    h.controller.restoreLoadedMessages([
      {
        ...makeMessage("old-a", { threadId: threadA }),
        order: 42,
      },
    ]);
    expect(
      h.registry.get(h.controller.messagesForThreadAtom(keyA)).map((m) => m.messageId),
    ).toEqual(["old-a", "new-a"]);
    expect(h.registry.get(h.controller.messagesForThreadAtom(keyB))).toBe(refB);
  });

  it("holds a message synchronously during removal so concurrent drain cannot dispatch it", async () => {
    let releasePersist!: () => void;
    const persistBlocked = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    const dispatched: Array<MessageId> = [];
    const registry = AtomRegistry.make();
    const connectedAtom = Atom.make(false).pipe(Atom.keepAlive);
    const shellStatusAtom = Atom.make<EnvironmentShellStatus>("live").pipe(Atom.keepAlive);
    const threadExistsAtom = Atom.make(true).pipe(Atom.keepAlive);
    let blockNextWrite = false;
    let mutations: Promise<void> = Promise.resolve();
    const controller = createExistingThreadOutboxController({
      registry,
      randomUUID: () => "u-1",
      runSerialized: (fn) => {
        const next = mutations.then(fn);
        mutations = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
      async persistAll() {
        if (blockNextWrite) {
          blockNextWrite = false;
          await persistBlocked;
        }
      },
      isEnvironmentConnected: (get) => get(connectedAtom),
      canOperateEnvironment: () => true,
      readShellStatus: (get) => get(shellStatusAtom),
      readThreadExists: (get) => get(threadExistsAtom),
      readShellStatusNow: () => "live",
      readThreadExistsNow: () => true,
      isEnvironmentConnectedNow: () => registry.get(connectedAtom),
      removalSignal: () => new AbortController().signal,
      dispatchMessage: async (msg) => {
        dispatched.push(msg.messageId);
      },
      onDelivered: () => undefined,
      formatFailure: () => "failed",
      archivedThreadFailure: () => "archived",
    });

    const stop = controller.start();
    try {
      await controller.enqueue(makeMessage("m-rem"), async () => "p1");
      blockNextWrite = true;
      const removePromise = controller.removeMessage(MessageId.make("m-rem"));
      // Reconnect while disk removal is in flight -> synchronous hold blocks dispatch!
      registry.set(connectedAtom, true);
      releasePersist();
      expect(await removePromise).toBe("removed");
      expect(dispatched).toEqual([]);
      expect(registry.get(controller.messagesForThreadAtom(keyA))).toEqual([]);
    } finally {
      stop();
    }
  });

  it("rotates both commandId and compactCommandId on retry and marks archived threads failed", async () => {
    let missingOutcome: MissingExistingThreadResult = "archived";
    const h = makeHarness({
      checkMissingThread: async () => missingOutcome,
    });
    const stop = h.controller.start();
    try {
      await h.controller.enqueue(
        makeMessage("m-cmp", { compactBeforeSend: true }),
        async () => "pair-1",
      );
      const before = h.registry.get(h.controller.messagesForThreadAtom(keyA))[0]!;
      h.registry.set(h.shellStatusAtom, "live");
      h.registry.set(h.connectedAtom, true);

      await vi.waitFor(() => {
        const current = h.registry.get(h.controller.messagesForThreadAtom(keyA))[0];
        expect(current?.failure).toContain("Archived");
      });

      await h.controller.retryMessage(before.messageId);
      const after = h.registry.get(h.controller.messagesForThreadAtom(keyA))[0];
      expect(after?.commandId).not.toBe(before.commandId);
      expect(after?.compactCommandId).not.toBe(before.compactCommandId);

      // Now confirm deletion cleans up the message.
      missingOutcome = "deleted";
      await h.controller.retryMessage(before.messageId);
      await vi.waitFor(() => {
        expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))).toEqual([]);
      });
    } finally {
      stop();
    }
  });

  it("does not double-compact after transient failure and never re-dispatches when post-send persist fails", async () => {
    vi.useFakeTimers();
    let compactCalls = 0;
    let sendCalls = 0;
    let failFirstSendTransient = true;
    const h = makeHarness({
      dispatch: async (message, _signal, onCompacted) => {
        if (message.compactBeforeSend) {
          compactCalls += 1;
          await onCompacted();
        }
        sendCalls += 1;
        if (failFirstSendTransient) {
          failFirstSendTransient = false;
          throw Object.assign(new Error("socket dropped"), { _tag: "ConnectionTransientError" });
        }
        // Force post-dispatch disk removal to fail once so acceptedPendingCleanup takes over.
        h.setFailNextPersist(true);
      },
    });
    const stop = h.controller.start();
    try {
      await h.controller.enqueue(
        makeMessage("m-once", { compactBeforeSend: true }),
        async () => "pair-1",
      );
      h.registry.set(h.threadExistsAtom, true);
      h.registry.set(h.shellStatusAtom, "live");
      h.registry.set(h.connectedAtom, true);

      // Flush initial transient failure, retry timer, and acceptedPendingCleanup retry timer.
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))).toEqual([]);
      expect(compactCalls).toBe(1);
      // 1 transient failure + 1 successful send (never re-dispatched during cleanup retry).
      expect(sendCalls).toBe(2);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("isolates terminal failures per thread and clears only the target environment", async () => {
    const env2 = EnvironmentId.make("env-2");
    const keyEnv2 = scopedThreadKey({ environmentId: env2, threadId: threadA });
    const h = makeHarness({
      dispatch: async (message) => {
        if (message.threadId === threadA) {
          throw Object.assign(new Error("bad model"), {
            _tag: "OrchestrationDispatchCommandError",
          });
        }
        h.delivered.push(message.messageId);
      },
    });
    const stop = h.controller.start();
    try {
      await h.controller.enqueue(makeMessage("a-fail", { threadId: threadA }), async () => "p1");
      await h.controller.enqueue(makeMessage("b-ok", { threadId: threadB }), async () => "p1");
      await h.controller.enqueue(
        makeMessage("e2-stay", { environmentId: env2, threadId: threadA }),
        async () => "p2",
      );
      h.registry.set(h.threadExistsAtom, true);
      h.registry.set(h.shellStatusAtom, "live");
      h.registry.set(h.connectedAtom, true);

      await vi.waitFor(() => {
        expect(h.delivered).toContain("b-ok");
        expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))[0]?.failure).toBe(
          "bad model",
        );
        expect(h.registry.get(h.controller.messagesForThreadAtom(keyEnv2))[0]?.failure).toBe(
          "bad model",
        );
      });

      const { next, changed } = h.controller.clearEnvironmentInMemory(env1);
      expect(changed).toBe(true);
      expect(next.map((m) => m.messageId)).toEqual(["e2-stay"]);
      expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))).toEqual([]);
      expect(
        h.registry.get(h.controller.messagesForThreadAtom(keyEnv2)).map((m) => m.messageId),
      ).toEqual(["e2-stay"]);
    } finally {
      stop();
    }
  });

  it("releases background usage behind failed heads, ignores duplicate retry, preserves files on failed remove, and supports edit", async () => {
    const h = makeHarness({
      dispatch: async () => {
        throw Object.assign(new Error("rejected"), { _tag: "OrchestrationDispatchCommandError" });
      },
    });
    const stop = h.controller.start();
    try {
      await h.controller.enqueue(
        makeMessage("m-head", {
          attachments: [
            {
              id: "a1",
              kind: "image",
              path: "/cache/a1.png",
              name: "a1.png",
              mimeType: "image/png",
              sizeBytes: 12,
              width: 10,
              height: 10,
              thumbnailPath: "",
            },
          ],
        }),
        async () => "p1",
      );
      await h.controller.enqueue(makeMessage("m-tail"), async () => "p1");
      h.registry.set(h.threadExistsAtom, true);
      h.registry.set(h.shellStatusAtom, "live");
      h.registry.set(h.connectedAtom, true);

      await vi.waitFor(() => {
        expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))[0]?.failure).toBe(
          "rejected",
        );
      });
      // Failed FIFO head blocks the thread -> sendableAtom must be empty so background work stops.
      expect(h.registry.get(h.controller.sendableAtom)).toEqual([]);

      // Failed remove must return storage_error and never discard retained attachment files.
      h.setFailNextPersist(true);
      expect(await h.controller.removeMessage(MessageId.make("m-head"))).toBe("storage_error");
      expect(h.getDiscardedAfterWrite()).toEqual([]);
      expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))).toHaveLength(2);

      // Edit works on failed/queued messages and rotates commandId for failed rows.
      expect(
        await h.controller.editMessage(MessageId.make("m-tail"), { text: "edited tail" }),
      ).toBe("saved");
      expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))[1]?.text).toBe("edited tail");

      // Double retry while offline only rotates commandId once (second sees failure === undefined).
      h.registry.set(h.connectedAtom, false);
      const [firstRetry, secondRetry] = await Promise.all([
        h.controller.retryMessage(MessageId.make("m-head")),
        h.controller.retryMessage(MessageId.make("m-head")),
      ]);
      expect(firstRetry).toBe(true);
      expect(secondRetry).toBe(false);
    } finally {
      stop();
    }
  });

  it("ref-counts holds across failed removals and keeps ambiguous sends locked even after preparation failure", async () => {
    let attempt = 0;
    const h = makeHarness({
      dispatch: async (message, _signal, _onCompacted, onBeforeDispatch) => {
        attempt += 1;
        if (attempt === 1) {
          await onBeforeDispatch();
          throw Object.assign(new Error("socket dropped"), { _tag: "ConnectionTransientError" });
        }
        if (attempt === 2) {
          // Non-confirmed preparation failure after an earlier ambiguous dispatch.
          throw new Error("attachment read error");
        }
        h.delivered.push(message.messageId);
      },
    });
    const stop = h.controller.start();
    try {
      const initial = makeMessage("m-hold");
      await h.controller.enqueue(initial, async () => "p1");
      // Editor holds m-hold; a failed removeMessage must NOT drop the editor's hold.
      const releaseEditHold = h.controller.holdMessage(MessageId.make("m-hold"));
      h.setFailNextPersist(true);
      expect(await h.controller.removeMessage(MessageId.make("m-hold"))).toBe("storage_error");
      h.registry.set(h.threadExistsAtom, true);
      h.registry.set(h.shellStatusAtom, "live");
      h.registry.set(h.connectedAtom, true);
      await Promise.resolve();
      expect(h.delivered).toEqual([]);
      expect(h.getPersisted()[0]?.dispatchAttempted).toBeUndefined();

      // Releasing editor hold lets attempt 1 set dispatchAttempted, then attempt 2 fails during preparation.
      releaseEditHold();
      await vi.waitFor(() => {
        expect(h.getPersisted()[0]?.dispatchAttempted).toBe(true);
      });
      expect(await h.controller.editMessage(MessageId.make("m-hold"), { text: "mutated" })).toBe(
        "sending",
      );

      // Trigger retry timer by toggling connection so attempt 2 marks failed without clearing dispatchAttempted.
      h.registry.set(h.connectedAtom, false);
      h.registry.set(h.connectedAtom, true);
      await vi.waitFor(() => {
        expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))[0]?.failure).toBe(
          "attachment read error",
        );
      });
      // Still locked against edits AND retry preserves commandId for server idempotency.
      expect(await h.controller.editMessage(MessageId.make("m-hold"), { text: "mutated" })).toBe(
        "sending",
      );
      h.registry.set(h.connectedAtom, false);
      expect(await h.controller.retryMessage(MessageId.make("m-hold"))).toBe(true);
      expect(h.registry.get(h.controller.messagesForThreadAtom(keyA))[0]?.commandId).toBe(
        initial.commandId,
      );
    } finally {
      stop();
    }
  });
});
