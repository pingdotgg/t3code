import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  clearWebThreadOutboxEnvironment,
  createMemoryWebOutboxStorage,
  enqueueWebOutboxMessage,
  hasWebOutboxBacklog,
  holdWebOutboxMessage,
  readWebOutboxBlob,
  removeWebOutboxMessage,
  retryWebOutboxMessage,
  saveEditedWebOutboxMessage,
  setWebOutboxStorageForTests,
  updateWebOutboxMessage,
  webOutboxForThreadAtom,
  type WebOutboxStorage,
  type WebQueuedThreadMessage,
} from "./threadOutbox";
import {
  createWebThreadOutboxDelivery,
  type MissingThreadCheckResult,
  type WebOutboxDeliveryRuntime,
} from "./threadOutboxDelivery";

const env1 = EnvironmentId.make("env-1");
const env2 = EnvironmentId.make("env-2");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const keyA = scopedThreadKey({ environmentId: env1, threadId: threadA });
const keyB = scopedThreadKey({ environmentId: env1, threadId: threadB });

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
};

function makeDraft(overrides?: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly messageId?: MessageId;
  readonly text?: string;
  readonly compactBeforeSend?: boolean;
  readonly blob?: Blob;
}) {
  const messageId =
    overrides?.messageId ?? MessageId.make(`msg-${Math.random().toString(36).slice(2)}`);
  const text = overrides?.text ?? "hello offline";
  return {
    environmentId: overrides?.environmentId ?? env1,
    threadId: overrides?.threadId ?? threadA,
    messageId,
    text,
    draftText: text,
    attachments: overrides?.blob
      ? [
          {
            id: "att-1",
            type: "image" as const,
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: overrides.blob.size,
            blob: overrides.blob,
          },
        ]
      : [],
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    titleSeed: text,
    ...(overrides?.compactBeforeSend ? { compactBeforeSend: true } : {}),
    createdAt: "2026-12-29T10:00:00.000Z",
  };
}

describe("web threadOutbox store and delivery", () => {
  let storage: WebOutboxStorage;

  beforeEach(() => {
    storage = createMemoryWebOutboxStorage();
    setWebOutboxStorageForTests(storage);
  });

  it("preserves per-thread FIFO order and structural sharing across unrelated threads", async () => {
    await enqueueWebOutboxMessage(
      makeDraft({ threadId: threadA, messageId: MessageId.make("a1"), text: "first" }),
    );
    await enqueueWebOutboxMessage(
      makeDraft({ threadId: threadB, messageId: MessageId.make("b1"), text: "other" }),
    );
    const refB = appAtomRegistry.get(webOutboxForThreadAtom(keyB));

    await enqueueWebOutboxMessage(
      makeDraft({ threadId: threadA, messageId: MessageId.make("a2"), text: "second" }),
    );
    expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA)).map((m) => m.messageId)).toEqual([
      "a1",
      "a2",
    ]);
    // Thread B's atom reference must remain identical so unrelated ChatViews do not re-render.
    expect(appAtomRegistry.get(webOutboxForThreadAtom(keyB))).toBe(refB);
    expect(hasWebOutboxBacklog(env1, threadA)).toBe(true);
  });

  it("rejects empty, sending, or dispatchAttempted edits and rotates command IDs when retrying failed rows", async () => {
    const queued = await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("m1"), text: "v1", compactBeforeSend: true }),
    );
    expect(
      await saveEditedWebOutboxMessage(queued.messageId, { text: "", draftText: "   " }),
    ).toEqual({
      _tag: "empty",
    });

    const edited = await saveEditedWebOutboxMessage(queued.messageId, {
      text: "v2",
      draftText: "v2",
    });
    expect(edited._tag).toBe("saved");

    await updateWebOutboxMessage(queued.messageId, (current) => ({
      ...current,
      status: "sending",
      dispatchAttempted: true,
    }));
    expect(
      await saveEditedWebOutboxMessage(queued.messageId, { text: "v3", draftText: "v3" }),
    ).toEqual({
      _tag: "sending",
    });
    expect(await removeWebOutboxMessage(queued.messageId)).toBe(false);

    await updateWebOutboxMessage(queued.messageId, (current) => ({
      ...current,
      status: "failed",
      failureReason: "attachment upload failed after ambiguous dispatch",
    }));
    // Ambiguous failed row (dispatchAttempted still true) must stay locked from edits and keep commandId on retry.
    expect(
      await saveEditedWebOutboxMessage(queued.messageId, { text: "v3", draftText: "v3" }),
    ).toEqual({
      _tag: "sending",
    });
    const ambiguousRetry = await retryWebOutboxMessage(queued.messageId);
    expect(ambiguousRetry?.commandId).toBe(queued.commandId);
    expect(ambiguousRetry?.dispatchAttempted).toBe(true);

    // Confirmed server refusal clears dispatchAttempted so retry rotates command IDs.
    await updateWebOutboxMessage(queued.messageId, (current) => ({
      ...current,
      status: "failed",
      dispatchAttempted: undefined,
      failureReason: "server refused",
    }));
    const retried = await retryWebOutboxMessage(queued.messageId);
    expect(retried?.status).toBe("queued");
    expect(retried?.commandId).not.toBe(queued.commandId);
    expect(retried?.compactCommandId).not.toBe(queued.compactCommandId);
    expect(retried?.failureReason).toBeUndefined();
  });

  it("deletes attachment blobs atomically on remove and clearEnvironment", async () => {
    const blob1 = new Blob(["img1"], { type: "image/png" });
    const blob2 = new Blob(["img2"], { type: "image/png" });
    const m1 = await enqueueWebOutboxMessage(makeDraft({ environmentId: env1, blob: blob1 }));
    const m2 = await enqueueWebOutboxMessage(makeDraft({ environmentId: env2, blob: blob2 }));

    expect(await readWebOutboxBlob(m1.attachments[0]!.blobKey!)).not.toBeNull();
    expect(await removeWebOutboxMessage(m1.messageId)).toBe(true);
    expect(await readWebOutboxBlob(m1.attachments[0]!.blobKey!)).toBeNull();

    await clearWebThreadOutboxEnvironment(env2);
    expect(await readWebOutboxBlob(m2.attachments[0]!.blobKey!)).toBeNull();
    expect(hasWebOutboxBacklog(env2, threadA)).toBe(false);
  });

  it("drains FIFO on reconnect, pauses on edit hold, and does not double-compact after transient failure", async () => {
    const delivered: Array<string> = [];
    let compactCalls = 0;
    let connected = false;
    let failFirstTurnTransient = true;

    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => connected,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      sendCompact: async () => {
        compactCalls += 1;
      },
      startTurn: async (message) => {
        if (failFirstTurnTransient) {
          failFirstTurnTransient = false;
          throw Object.assign(new Error("socket dropped"), { _tag: "ConnectionTransientError" });
        }
        delivered.push(message.messageId);
      },
      formatFailure: async (error) => (error instanceof Error ? error.message : "failed"),
    };

    const m1 = await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("m1"), text: "first", compactBeforeSend: true }),
    );
    await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m2"), text: "second" }));

    const releaseHold = holdWebOutboxMessage(m1.messageId, keyA);
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      // Offline + held: nothing dispatches.
      await delivery.drainThread(keyA);
      expect(delivered).toEqual([]);

      connected = true;
      await delivery.drainThread(keyA);
      expect(delivered).toEqual([]);

      // Release hold: first attempt runs /compact then hits transient startTurn error.
      releaseHold();
      await delivery.drainThread(keyA);
      expect(compactCalls).toBe(1);
      expect(delivered).toEqual([]);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0]?.compactBeforeSend).toBe(false);

      // Simulate reconnect retry: second attempt must NOT re-run /compact and drains both in FIFO order.
      const delivery2 = createWebThreadOutboxDelivery(runtime);
      try {
        await delivery2.drainThread(keyA);
        expect(compactCalls).toBe(1);
        expect(delivered).toEqual(["m1", "m2"]);
        expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))).toEqual([]);
      } finally {
        delivery2.dispose();
      }
    } finally {
      delivery.dispose();
    }
  });

  it("marks archived threads as failed instead of silently deleting queued messages", async () => {
    let missingOutcome: MissingThreadCheckResult = "archived";
    const startTurn = vi.fn(async () => undefined);
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => false,
      checkMissingThread: async () => missingOutcome,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn,
      formatFailure: async (error) => (error instanceof Error ? error.message : "failed"),
    };

    const m1 = await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m-arch") }));
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await delivery.drainThread(keyA);
      const rows = appAtomRegistry.get(webOutboxForThreadAtom(keyA));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("failed");
      expect(rows[0]?.failureReason).toContain("Archived");
      expect(startTurn).not.toHaveBeenCalled();

      // When the server confirms deletion, retrying removes the entry cleanly.
      missingOutcome = "deleted";
      await retryWebOutboxMessage(m1.messageId);
      await delivery.drainThread(keyA);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))).toEqual([]);
    } finally {
      delivery.dispose();
    }
  });

  it("never re-dispatches when post-dispatch local delete fails (acceptedPendingCleanup)", async () => {
    let failDeleteOnce = true;
    const baseStorage = createMemoryWebOutboxStorage();
    const flakyStorage: WebOutboxStorage = {
      ...baseStorage,
      async deleteMessage(messageId, options) {
        if (failDeleteOnce) {
          failDeleteOnce = false;
          throw new Error("IndexedDB busy");
        }
        return baseStorage.deleteMessage(messageId, options);
      },
    };
    setWebOutboxStorageForTests(flakyStorage);

    let startTurnCalls = 0;
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn: async () => {
        startTurnCalls += 1;
      },
      formatFailure: async (error) => (error instanceof Error ? error.message : "failed"),
    };

    vi.useFakeTimers();
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m-once") }));
      await delivery.drainThread(keyA);
      expect(startTurnCalls).toBe(1);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(startTurnCalls).toBe(1);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))).toEqual([]);
    } finally {
      delivery.dispose();
      vi.useRealTimers();
    }
  });

  it("cleans up minted server attachments on terminal startTurn failure", async () => {
    const cleaned: Array<ReadonlyArray<string>> = [];
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({
        attachments: [],
        idMap: new Map(),
        mintedIds: ["srv-att-1", "srv-att-2"],
      }),
      cleanupMintedAttachments: async (_envId, ids) => {
        cleaned.push(ids);
      },
      startTurn: async (_msg: WebQueuedThreadMessage) => {
        throw Object.assign(new Error("Validation rejected"), {
          _tag: "OrchestrationDispatchCommandError",
        });
      },
      formatFailure: async (error) => (error instanceof Error ? error.message : "failed"),
    };

    await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m-term") }));
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await delivery.drainThread(keyA);
      expect(cleaned).toEqual([["srv-att-1", "srv-att-2"]]);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0]?.status).toBe("failed");
    } finally {
      delivery.dispose();
    }
  });

  it("drains independent threads concurrently even when another thread fails or blocks", async () => {
    let releaseA!: () => void;
    const blockA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const delivered: Array<string> = [];
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn: async (message) => {
        if (message.threadId === threadA) await blockA;
        delivered.push(message.messageId);
      },
      formatFailure: async (error) => (error instanceof Error ? error.message : "failed"),
    };

    await enqueueWebOutboxMessage(
      makeDraft({ threadId: threadA, messageId: MessageId.make("a-slow") }),
    );
    await enqueueWebOutboxMessage(
      makeDraft({ threadId: threadB, messageId: MessageId.make("b-1") }),
    );
    await enqueueWebOutboxMessage(
      makeDraft({ threadId: threadB, messageId: MessageId.make("b-2") }),
    );

    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await delivery.drainThread(keyB);
      // Thread B finishes completely in FIFO order while Thread A is still blocked in-flight.
      expect(delivered).toEqual(["b-1", "b-2"]);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyB))).toEqual([]);
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0]?.status).toBe("sending");

      releaseA();
      await delivery.drainThread(keyA);
      expect(delivered).toEqual(["b-1", "b-2", "a-slow"]);
    } finally {
      delivery.dispose();
    }
  });

  it("aborts in-flight delivery on clearEnvironment and never resurrects a failed row", async () => {
    let capturedSignal: AbortSignal | undefined;
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn: async (_msg, _att, _ctx, signal) => {
        capturedSignal = signal;
        await dispatchGate;
        throw Object.assign(new Error("aborted after clear"), {
          _tag: "OrchestrationDispatchCommandError",
        });
      },
      formatFailure: async () => "failed",
    };

    await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m-abort") }));
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      const drainPromise = delivery.drainThread(keyA);
      await vi.waitFor(() => {
        expect(capturedSignal).toBeDefined();
      });
      await clearWebThreadOutboxEnvironment(env1);
      expect(capturedSignal?.aborted).toBe(true);
      releaseDispatch();
      await drainPromise;
      expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))).toEqual([]);
    } finally {
      delivery.dispose();
    }
  });

  it("backs off thread family refreshes on failed reads and recovers when settled", async () => {
    let readState: "pending" | "failed" | "settled" = "failed";
    let threadVisible = false;
    let refreshCalls = 0;
    const delivered: Array<string> = [];
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => threadVisible,
      mountThreadFamily: (_envId, _threadId, _onUpdate) => ({
        read: () => readState,
        refresh: () => {
          refreshCalls += 1;
        },
        release: () => undefined,
      }),
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn: async (message) => {
        delivered.push(message.messageId);
      },
      formatFailure: async () => "failed",
    };

    vi.useFakeTimers();
    await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m-fam") }));
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await delivery.drainThread(keyA);
      expect(refreshCalls).toBe(1);
      // Immediate second drain call must respect backoff and not hammer refresh().
      await delivery.drainThread(keyA);
      expect(refreshCalls).toBe(1);

      readState = "settled";
      threadVisible = true;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(delivered).toEqual(["m-fam"]);
    } finally {
      delivery.dispose();
      vi.useRealTimers();
    }
  });

  it("transfers worktreeBootstrap to the next queued message when removing the first, and enforces edit revision CAS", async () => {
    const bootstrap = {
      existingThread: { projectId: ProjectId.make("proj-1"), title: "New chat" },
      prepareWorktree: { projectCwd: "/repo", baseBranch: "main" },
      runSetupScript: true,
    };
    const m1 = await enqueueWebOutboxMessage({
      ...makeDraft({ messageId: MessageId.make("wt-1"), text: "first" }),
      worktreeBootstrap: bootstrap,
    });
    const m2 = await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("wt-2"), text: "second" }),
    );

    expect(await removeWebOutboxMessage(m1.messageId, { preserveWorktreeBootstrap: true })).toBe(
      true,
    );
    const remaining = appAtomRegistry.get(webOutboxForThreadAtom(keyA));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.messageId).toBe(m2.messageId);
    expect(remaining[0]?.worktreeBootstrap).toEqual(bootstrap);

    // First edit bumps revision 0 -> 1; stale revision 0 is rejected as a conflict.
    const saved = await saveEditedWebOutboxMessage(m2.messageId, {
      text: "second v2",
      draftText: "second v2",
      expectedRevision: 0,
    });
    expect(saved._tag).toBe("saved");
    const stale = await saveEditedWebOutboxMessage(m2.messageId, {
      text: "second stale",
      draftText: "second stale",
      expectedRevision: 0,
    });
    expect(stale).toEqual({ _tag: "conflict" });
  });

  it("locks edits per-message so holding message 2 never blocks message 1, and keeps upload failures editable", async () => {
    const delivered: Array<string> = [];
    let failUploadOnce = true;
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async (message, _signal, onUploaded) => {
        if (message.messageId === "per-1" && failUploadOnce) {
          failUploadOnce = false;
          throw Object.assign(new Error("upload dropped"), { _tag: "ConnectionTransientError" });
        }
        await onUploaded?.("att-1", "srv-persisted-1");
        return { attachments: [], idMap: new Map(), mintedIds: ["srv-persisted-1"] };
      },
      startTurn: async (message) => {
        delivered.push(message.messageId);
      },
      formatFailure: async () => "failed",
    };

    const m1 = await enqueueWebOutboxMessage(
      makeDraft({
        messageId: MessageId.make("per-1"),
        text: "first",
        blob: new Blob(["x"], { type: "image/png" }),
      }),
    );
    const m2 = await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("per-2"), text: "second" }),
    );
    const releaseHoldM2 = holdWebOutboxMessage(m2.messageId, keyA);
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      // First attempt fails during upload -> dispatchAttempted must remain unset so m1 stays editable.
      await delivery.drainThread(keyA);
      const afterUploadDrop = appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0];
      expect(afterUploadDrop?.dispatchAttempted).toBeUndefined();
      const edited = await saveEditedWebOutboxMessage(m1.messageId, {
        text: "first edited",
        draftText: "first edited",
      });
      expect(edited._tag).toBe("saved");
      delivery.dispose();

      // Re-draining delivers m1 even while m2 is held for editing, then pauses before m2.
      const delivery2 = createWebThreadOutboxDelivery(runtime);
      try {
        await delivery2.drainThread(keyA);
        expect(delivered).toEqual(["per-1"]);
        expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA)).map((m) => m.messageId)).toEqual([
          "per-2",
        ]);
        releaseHoldM2();
        await delivery2.drainThread(keyA);
        expect(delivered).toEqual(["per-1", "per-2"]);
      } finally {
        delivery2.dispose();
      }
    } finally {
      releaseHoldM2();
      delivery.dispose();
    }
  });

  it("normalizes backwards clock skew on non-Web-Lock leases and protects replacement owners via claimToken", async () => {
    vi.useFakeTimers();
    const baseEpoch = 1_798_538_400_000;
    vi.setSystemTime(baseEpoch);
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    const delivered: Array<string> = [];
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn: async (message) => {
        delivered.push(message.messageId);
      },
      formatFailure: async () => "failed",
    };

    const m1 = await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("skew-1") }));
    // Simulate another tab having claimed the row with a clock 1 hour ahead.
    await updateWebOutboxMessage(m1.messageId, (current) => ({
      ...current,
      status: "sending",
      claimedAt: baseEpoch + 3_600_000,
      claimToken: "old-owner-token",
    }));

    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await delivery.drainThread(keyA);
      // First observation clamps future timestamp to now and waits one 60s lease window (not 61 min).
      expect(delivered).toEqual([]);
      // An expired owner trying to delete with its old claimToken must fail once reclaimed.
      await vi.advanceTimersByTimeAsync(60_500);
      expect(delivered).toEqual(["skew-1"]);
    } finally {
      delivery.dispose();
      if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
      else delete (navigator as unknown as Record<string, unknown>).locks;
      vi.useRealTimers();
    }
  });

  it("marks rows failed when missing-thread verification capability is unavailable instead of silently deleting", async () => {
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => false,
      checkMissingThread: async () => "unavailable",
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      startTurn: async () => undefined,
      formatFailure: async () => "failed",
    };
    await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m-old-srv") }));
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      await delivery.drainThread(keyA);
      const rows = appAtomRegistry.get(webOutboxForThreadAtom(keyA));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("failed");
      expect(rows[0]?.failureReason).toContain("verified");
    } finally {
      delivery.dispose();
    }
  });

  it("persists runtimeMode changes and allows empty captions for attachment-only offline edits", async () => {
    const attachmentRow = await enqueueWebOutboxMessage(
      makeDraft({
        messageId: MessageId.make("m-att-edit"),
        text: "original caption",
        blob: new Blob(["1234"], { type: "image/png" }),
      }),
    );
    const saved = await saveEditedWebOutboxMessage(attachmentRow.messageId, {
      text: "[User attached one or more files]",
      draftText: "",
      runtimeMode: "approval-required",
      expectedRevision: 0,
    });
    expect(saved._tag).toBe("saved");
    const updated = appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0];
    expect(updated?.runtimeMode).toBe("approval-required");
    expect(updated?.draftText).toBe("");
    expect(updated?.revision).toBe(1);
  });

  it("keeps a failed environment clear pending so removed rows cannot resurrect on re-pair", async () => {
    let failClearOnce = true;
    const base = createMemoryWebOutboxStorage();
    const wrapped: WebOutboxStorage = {
      ...base,
      async clearEnvironment(environmentId, options) {
        if (failClearOnce) {
          failClearOnce = false;
          throw new Error("IndexedDB locked");
        }
        await base.clearEnvironment(environmentId, options);
      },
    };
    setWebOutboxStorageForTests(wrapped);

    await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("m-old-pairing"), text: "stale" }),
    );
    await expect(clearWebThreadOutboxEnvironment(env1)).rejects.toThrow("IndexedDB locked");
    // In-memory state must immediately drop the removed environment's rows.
    expect(appAtomRegistry.get(webOutboxForThreadAtom(keyA))).toEqual([]);

    // Re-pairing and enqueuing must first flush the pending clear so stale rows are deleted before the new row lands.
    await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("m-new-pairing"), text: "fresh" }),
    );
    // A stale clear from another tab whose token was already retired must never delete the fresh row.
    await base.clearEnvironment(env1, { shouldStillClear: () => false });
    const loaded = await base.loadMessages();
    expect(loaded.map((row) => row.messageId)).toEqual(["m-new-pairing"]);
  });

  it("clears dispatchAttempted only on confirmed pre-commit rejections and keeps pre-turn compact rejections recoverable", async () => {
    let failMode: "compact" | "ambiguous-v2" | "confirmed-v2" = "compact";
    const runtime: WebOutboxDeliveryRuntime = {
      isEnvironmentConnected: () => true,
      canOperateEnvironment: () => true,
      readShellStatus: () => "live",
      threadExistsInShell: () => true,
      isComposerSendInFlight: () => false,
      prepareAttachments: async () => ({ attachments: [], idMap: new Map(), mintedIds: [] }),
      sendCompact: async () => {
        if (failMode === "compact") {
          throw Object.assign(new Error("compact rejected"), {
            _tag: "OrchestrationV2DispatchCommandError",
            rejected: true,
          });
        }
      },
      startTurn: async () => {
        if (failMode === "ambiguous-v2") {
          throw Object.assign(new Error("post-commit replay read failed"), {
            _tag: "OrchestrationV2DispatchCommandError",
          });
        }
        throw Object.assign(new Error("model rejected"), {
          _tag: "OrchestrationV2DispatchCommandError",
          rejected: true,
        });
      },
      formatFailure: async (err) => (err instanceof Error ? err.message : "failed"),
    };
    const row = await enqueueWebOutboxMessage(
      makeDraft({ messageId: MessageId.make("m-v2-rej"), compactBeforeSend: true }),
    );
    const delivery = createWebThreadOutboxDelivery(runtime);
    try {
      // 1. Pre-turn compact rejection leaves dispatchAttempted unset so Retry rotates compactCommandId.
      await delivery.drainThread(keyA);
      const afterCompactFail = appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0]!;
      expect(afterCompactFail.status).toBe("failed");
      expect(afterCompactFail.dispatchAttempted).toBeUndefined();
      const retriedAfterCompact = await retryWebOutboxMessage(row.messageId);
      expect(retriedAfterCompact?.compactCommandId).not.toBe(row.compactCommandId);

      // 2. Ambiguous V2 error (no `rejected: true`) keeps dispatchAttempted locked and preserves commandId.
      failMode = "ambiguous-v2";
      await delivery.drainThread(keyA);
      const afterAmbiguous = appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0]!;
      expect(afterAmbiguous.status).toBe("failed");
      expect(afterAmbiguous.dispatchAttempted).toBe(true);
      expect(
        await saveEditedWebOutboxMessage(row.messageId, { text: "blocked", draftText: "blocked" }),
      ).toEqual({ _tag: "sending" });
      const retriedAmbiguous = await retryWebOutboxMessage(row.messageId);
      expect(retriedAmbiguous?.commandId).toBe(afterAmbiguous.commandId);

      // 3. Confirmed V2 rejection (`rejected: true`) clears dispatchAttempted so edit/retry rotates commandId.
      failMode = "confirmed-v2";
      await delivery.drainThread(keyA);
      const afterConfirmed = appAtomRegistry.get(webOutboxForThreadAtom(keyA))[0]!;
      expect(afterConfirmed.status).toBe("failed");
      expect(afterConfirmed.dispatchAttempted).toBeUndefined();
      const edited = await saveEditedWebOutboxMessage(row.messageId, {
        text: "fixed prompt",
        draftText: "fixed prompt",
      });
      expect(edited._tag).toBe("saved");
      if (edited._tag === "saved") {
        expect(edited.message.commandId).not.toBe(afterConfirmed.commandId);
      }
    } finally {
      delivery.dispose();
    }
  });
});
