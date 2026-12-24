import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createExistingThreadOutboxController,
  type ExistingOutboxStartTurnResult,
  type ExistingThreadOutboxRuntime,
  type QueuedThreadMessage,
} from "./threadOutbox.logic.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1 = ThreadId.make("thread-1");

function makeMessage(
  id: string,
  overrides: Partial<QueuedThreadMessage> = {},
): QueuedThreadMessage {
  return {
    environmentId: ENV_A,
    threadId: THREAD_1,
    messageId: MessageId.make(id),
    commandId: CommandId.make(`cmd-${id}`),
    text: `text-${id}`,
    attachments: [],
    modelSelection: {
      instanceId: ProviderInstanceId.make("prov-1"),
      model: "gpt-5",
    },
    createdAt: "2026-12-24T10:00:00.000Z",
    ...overrides,
  };
}

function createHarness(
  overrides: Partial<{
    readonly sendCompact: ExistingThreadOutboxRuntime["sendCompact"];
    readonly sendTurn: ExistingThreadOutboxRuntime["sendTurn"];
    readonly writeMessages: (
      messages: ReadonlyArray<QueuedThreadMessage>,
      store: Array<QueuedThreadMessage>,
    ) => Promise<void>;
  }> = {},
) {
  const registry = AtomRegistry.make();
  let uuidCounter = 0;
  let mutations: Promise<void> = Promise.resolve();
  const persisted: Array<QueuedThreadMessage> = [];
  const pairings = new Map<EnvironmentId, string | null>([
    [ENV_A, "pair-a"],
    [ENV_B, "pair-b"],
  ]);
  const connectedAtom = Atom.make<ReadonlySet<EnvironmentId>>(new Set<EnvironmentId>()).pipe(
    Atom.keepAlive,
  );
  const shells = new Set<string>([scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 })]);
  const shellStatuses = new Map<EnvironmentId, EnvironmentShellStatus>([
    [ENV_A, "live"],
    [ENV_B, "live"],
  ]);
  const discarded: Array<string> = [];
  const releasedPicks: Array<string> = [];
  const removalControllers = new Map<EnvironmentId, AbortController>();

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = mutations.then(fn);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const controller = createExistingThreadOutboxController({
    registry,
    randomUUID: () => `uuid-${++uuidCounter}`,
    runSerialized,
    ensureStarted: async () => true,
    readPairings: async () => new Map(pairings),
    removalSignal: (environmentId) => {
      let ac = removalControllers.get(environmentId);
      if (!ac) {
        ac = new AbortController();
        removalControllers.set(environmentId, ac);
      }
      return ac.signal;
    },
    writeMessages: async (messages) => {
      if (overrides.writeMessages) {
        await overrides.writeMessages(messages, persisted);
        return;
      }
      persisted.length = 0;
      persisted.push(...messages);
    },
    isEnvironmentConnected: (get, environmentId) => get(connectedAtom).has(environmentId),
    canOperateEnvironment: () => true,
    isEnvironmentReady: (environmentId) => registry.get(connectedAtom).has(environmentId),
    readShellStatus: (environmentId) => shellStatuses.get(environmentId) ?? "live",
    threadExistsInShell: (environmentId, threadId) =>
      shells.has(scopedThreadKey({ environmentId, threadId })),
    uploadAttachments: async () => ({ _tag: "Ready", references: [] }),
    sendCompact: overrides.sendCompact ?? (async () => ({ _tag: "Success" })),
    sendTurn: overrides.sendTurn ?? (async () => ({ _tag: "Success" })),
    formatFailure: (error) => (error instanceof Error ? error.message : "Failed"),
    discardAttachments: (attachments) => {
      for (const att of attachments) discarded.push(att.path);
    },
    releaseModelPick: (target) => {
      releasedPicks.push(scopedThreadKey(target));
    },
  });
  controller.subscribeDrain();

  const setConnected = (environmentId: EnvironmentId, connected: boolean) => {
    const next = new Set(registry.get(connectedAtom));
    if (connected) next.add(environmentId);
    else next.delete(environmentId);
    registry.set(connectedAtom, next);
  };

  return {
    registry,
    controller,
    persisted,
    shells,
    discarded,
    releasedPicks,
    setConnected,
    dispose: () => {
      controller.dispose();
      registry.dispose();
    },
  };
}

describe("mobile-nitro threadOutbox", () => {
  let activeDispose: (() => void) | null = null;
  const setup = (...args: Parameters<typeof createHarness>) => {
    const h = createHarness(...args);
    activeDispose = h.dispose;
    return h;
  };

  afterEach(() => {
    activeDispose?.();
    activeDispose = null;
    vi.useRealTimers();
  });

  it("enqueues offline existing-thread messages and drains in strict FIFO order on reconnect", async () => {
    const delivered: Array<string> = [];
    const { registry, controller, persisted, setConnected } = setup({
      sendTurn: async (message) => {
        delivered.push(message.messageId);
        return { _tag: "Success" };
      },
    });
    const threadKey = scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 });

    await expect(controller.enqueueExistingThreadMessage(makeMessage("m1"))).resolves.toBe(true);
    await expect(controller.enqueueExistingThreadMessage(makeMessage("m2"))).resolves.toBe(true);

    expect(controller.hasQueuedExistingMessages({ environmentId: ENV_A, threadId: THREAD_1 })).toBe(
      true,
    );
    expect(persisted.map((entry) => entry.messageId)).toEqual(["m1", "m2"]);
    expect(delivered).toEqual([]);

    setConnected(ENV_A, true);

    await vi.waitFor(() => {
      expect(delivered).toEqual(["m1", "m2"]);
      expect(registry.get(controller.existingMessagesForThreadAtom(threadKey))).toEqual([]);
    });
    expect(persisted).toEqual([]);
    expect(controller.hasQueuedExistingMessages({ environmentId: ENV_A, threadId: THREAD_1 })).toBe(
      false,
    );
  });

  it("blocks FIFO delivery on terminal failure and resumes after retry with rotated command IDs", async () => {
    let failFirstCompact = true;
    const seenCompactIds: Array<string | undefined> = [];
    const seenTurnCalls: Array<{ readonly messageId: string; readonly commandId: string }> = [];

    const { registry, controller, setConnected } = setup({
      sendCompact: async (message) => {
        seenCompactIds.push(message.compactCommandId);
        if (failFirstCompact) {
          failFirstCompact = false;
          return {
            _tag: "Failure",
            cause: Cause.fail(
              new OrchestrationDispatchCommandError({ message: "Compaction rejected" }),
            ),
          };
        }
        return { _tag: "Success" };
      },
      sendTurn: async (message) => {
        seenTurnCalls.push({ messageId: message.messageId, commandId: message.commandId });
        return { _tag: "Success" };
      },
    });
    const threadKey = scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 });

    await controller.enqueueExistingThreadMessage(makeMessage("m1", { compactBeforeSend: true }));
    await controller.enqueueExistingThreadMessage(makeMessage("m2"));
    setConnected(ENV_A, true);

    await vi.waitFor(() => {
      const entries = registry.get(controller.existingMessagesForThreadAtom(threadKey));
      expect(entries).toHaveLength(2);
      expect(entries[0]?.failure).toBe("Compaction rejected");
      expect(entries[1]?.failure).toBeUndefined();
    });
    expect(seenTurnCalls).toEqual([]);

    await expect(controller.retryQueuedMessage(MessageId.make("m1"))).resolves.toBe(true);

    await vi.waitFor(() => {
      expect(registry.get(controller.existingMessagesForThreadAtom(threadKey))).toEqual([]);
    });
    expect(seenCompactIds).toHaveLength(2);
    expect(seenCompactIds[1]).not.toBe(seenCompactIds[0]);
    expect(seenTurnCalls).toHaveLength(2);
    expect(seenTurnCalls[0]?.messageId).toBe("m1");
    expect(seenTurnCalls[0]?.commandId).not.toBe("cmd-m1");
    expect(seenTurnCalls[1]?.messageId).toBe("m2");
  });

  it("removes queued messages and discards attachments, but refuses to remove an in-flight message", async () => {
    const gate = Promise.withResolvers<ExistingOutboxStartTurnResult>();
    const { registry, controller, discarded, setConnected } = setup({
      sendTurn: () => gate.promise,
    });
    const threadKey = scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 });

    await controller.enqueueExistingThreadMessage(
      makeMessage("m1", {
        attachments: [
          {
            id: "att-1",
            kind: "image",
            path: "composer-attachments/shot.png",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 12,
            width: 10,
            height: 10,
            thumbnailPath: "",
          },
        ],
      }),
    );
    await controller.enqueueExistingThreadMessage(makeMessage("m2"));

    await expect(controller.removeQueuedMessage(MessageId.make("m1"))).resolves.toBe(true);
    expect(discarded).toEqual(["composer-attachments/shot.png"]);
    expect(
      registry.get(controller.existingMessagesForThreadAtom(threadKey)).map((m) => m.messageId),
    ).toEqual(["m2"]);

    setConnected(ENV_A, true);
    await vi.waitFor(() => {
      expect(registry.get(controller.inFlightMessageIdsAtom)[MessageId.make("m2")]).toBe(true);
    });
    await expect(controller.removeQueuedMessage(MessageId.make("m2"))).resolves.toBe(false);

    gate.resolve({ _tag: "Success" });
    await vi.waitFor(() => {
      expect(registry.get(controller.existingMessagesForThreadAtom(threadKey))).toEqual([]);
    });
  });

  it("drops queued messages when the thread no longer exists on a live shell", async () => {
    const delivered: Array<string> = [];
    const { registry, controller, shells, setConnected } = setup({
      sendTurn: async (message) => {
        delivered.push(message.messageId);
        return { _tag: "Success" };
      },
    });
    const threadKey = scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 });
    shells.delete(threadKey);

    await controller.enqueueExistingThreadMessage(makeMessage("m1"));
    setConnected(ENV_A, true);

    await vi.waitFor(() => {
      expect(registry.get(controller.existingMessagesForThreadAtom(threadKey))).toEqual([]);
    });
    expect(delivered).toEqual([]);
  });

  it("retries local cleanup without re-sending sendTurn when post-dispatch persistence fails", async () => {
    vi.useFakeTimers();
    let failRemovalOnce = true;
    let sendCount = 0;

    const { registry, controller, setConnected } = setup({
      writeMessages: async (messages, store) => {
        if (sendCount > 0 && messages.length === 0 && failRemovalOnce) {
          failRemovalOnce = false;
          throw new Error("disk busy");
        }
        store.length = 0;
        store.push(...messages);
      },
      sendTurn: async () => {
        sendCount += 1;
        return { _tag: "Success" };
      },
    });
    const threadKey = scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 });

    await controller.enqueueExistingThreadMessage(makeMessage("m1"));
    setConnected(ENV_A, true);

    await vi.advanceTimersByTimeAsync(0);
    expect(sendCount).toBe(1);
    expect(registry.get(controller.existingMessagesForThreadAtom(threadKey))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(sendCount).toBe(1);
    expect(registry.get(controller.existingMessagesForThreadAtom(threadKey))).toEqual([]);
  });

  it("retries transient delivery errors without marking the message failed and clears only the target environment", async () => {
    vi.useFakeTimers();
    let failTransientOnce = true;
    let attemptsCount = 0;

    const { registry, controller, setConnected } = setup({
      sendTurn: async () => {
        attemptsCount += 1;
        if (failTransientOnce) {
          failTransientOnce = false;
          return {
            _tag: "Failure",
            cause: Cause.fail(
              new ConnectionTransientError({
                reason: "remote-unavailable",
                detail: "offline",
              }),
            ),
          };
        }
        return { _tag: "Success" };
      },
    });
    const threadKeyA = scopedThreadKey({ environmentId: ENV_A, threadId: THREAD_1 });

    await controller.enqueueExistingThreadMessage(makeMessage("m-a", { environmentId: ENV_A }));
    await controller.enqueueExistingThreadMessage(makeMessage("m-b", { environmentId: ENV_B }));

    const removedAttachments: Array<string> = [];
    await controller.clearEnvironment(ENV_B, (attachments) => {
      for (const att of attachments) removedAttachments.push(att.path);
    });
    expect(controller.hasQueuedExistingMessages({ environmentId: ENV_B, threadId: THREAD_1 })).toBe(
      false,
    );
    expect(controller.hasQueuedExistingMessages({ environmentId: ENV_A, threadId: THREAD_1 })).toBe(
      true,
    );

    setConnected(ENV_A, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(attemptsCount).toBe(1);
    expect(registry.get(controller.existingMessagesForThreadAtom(threadKeyA))[0]?.failure).toBe(
      undefined,
    );

    await vi.advanceTimersByTimeAsync(1_500);
    expect(attemptsCount).toBe(2);
    expect(registry.get(controller.existingMessagesForThreadAtom(threadKeyA))).toEqual([]);
    expect(removedAttachments).toEqual([]);
  });
});
