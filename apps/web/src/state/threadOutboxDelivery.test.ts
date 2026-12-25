import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  createMemoryWebOutboxStorage,
  enqueueWebOutboxMessage,
  holdWebOutboxMessage,
  resetWebThreadOutboxForTest,
  retryWebOutboxMessage,
  updateWebOutboxMessage,
  webOutboxForThreadAtom,
  type WebQueuedThreadMessage,
} from "./threadOutbox";
import {
  createWebThreadOutboxDelivery,
  type WebOutboxDeliveryRuntime,
} from "./threadOutboxDelivery";

const ENV = EnvironmentId.make("env-1");
const THREAD = ThreadId.make("thread-1");
const THREAD_KEY = `${ENV}:${THREAD}`;

function makeRuntime(overrides: Partial<WebOutboxDeliveryRuntime> = {}): WebOutboxDeliveryRuntime {
  return {
    isEnvironmentConnected: () => true,
    canOperateEnvironment: () => true,
    readShellStatus: () => "live",
    threadExistsInShell: () => true,
    isComposerSendInFlight: () => false,
    prepareAttachments: async () => ({ attachments: [], idMap: new Map() }),
    startTurn: async () => undefined,
    formatFailure: async (error) => (error instanceof Error ? error.message : "Failed"),
    ...overrides,
  };
}

async function enqueueMessage(id: string, createdAt: string) {
  await enqueueWebOutboxMessage({
    environmentId: ENV,
    threadId: THREAD,
    messageId: MessageId.make(id),
    commandId: CommandId.make(`cmd-${id}`),
    text: `text-${id}`,
    draftText: `text-${id}`,
    attachments: [],
    modelSelection: {
      instanceId: ProviderInstanceId.make("prov-1"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    titleSeed: `text-${id}`,
    createdAt,
  });
}

describe("web threadOutboxDelivery", () => {
  let activeDelivery: ReturnType<typeof createWebThreadOutboxDelivery> | null = null;
  const startDelivery = (overrides: Partial<WebOutboxDeliveryRuntime> = {}) => {
    activeDelivery = createWebThreadOutboxDelivery(makeRuntime(overrides));
    return activeDelivery;
  };

  beforeEach(() => {
    resetWebThreadOutboxForTest(createMemoryWebOutboxStorage());
  });

  afterEach(() => {
    activeDelivery?.dispose();
    activeDelivery = null;
    vi.useRealTimers();
  });

  it("drains queued messages in strict FIFO order on reconnect", async () => {
    let connected = false;
    const delivered: Array<string> = [];
    const delivery = startDelivery({
      isEnvironmentConnected: () => connected,
      startTurn: async (message: WebQueuedThreadMessage) => {
        delivered.push(message.messageId);
      },
    });

    await enqueueMessage("m1", "2026-12-18T10:00:00.000Z");
    await enqueueMessage("m2", "2026-12-18T10:01:00.000Z");
    await delivery.drainThread(THREAD_KEY);
    expect(delivered).toEqual([]);

    connected = true;
    await delivery.drainThread(THREAD_KEY);
    expect(delivered).toEqual(["m1", "m2"]);
    expect(appAtomRegistry.get(webOutboxForThreadAtom(THREAD_KEY))).toEqual([]);
    delivery.dispose();
  });

  it("stops FIFO queue on terminal failure and resumes after retry with rotated commandId", async () => {
    let failFirst = true;
    const seenCommands: Array<string> = [];
    const delivery = startDelivery({
      startTurn: async (message) => {
        seenCommands.push(message.commandId);
        if (failFirst) {
          failFirst = false;
          throw Object.assign(new Error("Invalid payload"), {
            _tag: "OrchestrationDispatchCommandError",
          });
        }
      },
    });

    await enqueueMessage("m1", "2026-12-18T10:00:00.000Z");
    await enqueueMessage("m2", "2026-12-18T10:01:00.000Z");
    await delivery.drainThread(THREAD_KEY);

    const afterFail = appAtomRegistry.get(webOutboxForThreadAtom(THREAD_KEY));
    expect(afterFail.map((entry) => [entry.messageId, entry.status])).toEqual([
      ["m1", "failed"],
      ["m2", "queued"],
    ]);
    expect(afterFail[0]?.failureReason).toBe("Invalid payload");

    await retryWebOutboxMessage(MessageId.make("m1"));
    await delivery.drainThread(THREAD_KEY);
    expect(appAtomRegistry.get(webOutboxForThreadAtom(THREAD_KEY))).toEqual([]);
    expect(seenCommands).toHaveLength(3);
    expect(seenCommands[1]).not.toBe(seenCommands[0]);
    delivery.dispose();
  });

  it("pauses delivery while held for editing and resumes after release", async () => {
    const delivered: Array<string> = [];
    const delivery = startDelivery({
      startTurn: async (message) => {
        delivered.push(message.messageId);
      },
    });

    const release = holdWebOutboxMessage(MessageId.make("m1"));
    await enqueueMessage("m1", "2026-12-18T10:00:00.000Z");
    await delivery.drainThread(THREAD_KEY);
    expect(delivered).toEqual([]);

    release();
    await delivery.drainThread(THREAD_KEY);
    expect(delivered).toEqual(["m1"]);
    delivery.dispose();
  });

  it("drops queued messages when the thread no longer exists on a live shell", async () => {
    const delivered: Array<string> = [];
    const delivery = startDelivery({
      threadExistsInShell: () => false,
      readShellStatus: () => "live",
      startTurn: async (message) => {
        delivered.push(message.messageId);
      },
    });

    await enqueueMessage("m1", "2026-12-18T10:00:00.000Z");
    await delivery.drainThread(THREAD_KEY);
    expect(delivered).toEqual([]);
    expect(appAtomRegistry.get(webOutboxForThreadAtom(THREAD_KEY))).toEqual([]);
    delivery.dispose();
  });

  it("reclaims a stale sending claim when Web Locks are unavailable", async () => {
    const delivered: Array<{ readonly messageId: string; readonly commandId: string }> = [];
    const delivery = startDelivery({
      startTurn: async (message) => {
        delivered.push({ messageId: message.messageId, commandId: message.commandId });
      },
    });

    await enqueueMessage("m1", "2026-12-18T10:00:00.000Z");
    await updateWebOutboxMessage(MessageId.make("m1"), (current) => ({
      ...current,
      status: "sending",
      claimedAt: 1,
    }));

    await delivery.drainThread(THREAD_KEY);
    expect(delivered).toEqual([{ messageId: "m1", commandId: "cmd-m1" }]);
    expect(appAtomRegistry.get(webOutboxForThreadAtom(THREAD_KEY))).toEqual([]);
    delivery.dispose();
  });
});
