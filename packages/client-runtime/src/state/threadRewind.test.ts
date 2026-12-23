import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ThreadStructure, ThreadStructureVisibleTurnItem } from "./models.ts";
import {
  deriveAvailableRevertTurnCounts,
  deriveProjectionRevertTurnCounts,
  hasThreadStartCheckpoint,
  resolveRevertConfirmDialogCopy,
  resolveUnrestoredRepositoriesWarning,
  runComposerCheckpointRewind,
  supportsThreadConversationRollback,
  waitForThreadCheckpointRollback,
  type ThreadRollbackProjection,
} from "./threadRewind.ts";

const NOW = DateTime.makeUnsafe("2026-12-23T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-1");
const SCOPE_ID = CheckpointScopeId.make("scope-root");
const PROVIDER_INSTANCE = ProviderInstanceId.make("codex-main");
const PROVIDER_THREAD = ProviderThreadId.make("provider-thread-1");

function makeCheckpoint(
  ordinal: number,
  runId: RunId | null,
  status: OrchestrationV2Checkpoint["status"] = "ready",
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(`cp-${ordinal}`),
    threadId: THREAD_ID,
    nodeId: NodeId.make("node-1"),
    scopeId: SCOPE_ID,
    parentCheckpointId: null,
    ordinalWithinScope: ordinal,
    appRunOrdinal: runId === null ? null : ordinal,
    runId,
    ref: CheckpointRef.make(`refs/t3/cp-${ordinal}`),
    status,
    files: [],
    capturedAt: NOW,
  };
}

function makeVisibleUserItem(
  ordinal: number,
  messageId: string,
  runId: RunId,
  inputIntent: "turn_start" | "queued_turn" | "steer" = "turn_start",
): ThreadStructureVisibleTurnItem {
  return {
    visibility: "local",
    sourceThreadId: THREAD_ID,
    item: {
      id: TurnItemId.make(`item-user-${ordinal}`),
      runId,
      attemptId: null,
      ordinal,
      type: "user_message",
      messageId: MessageId.make(messageId),
      inputIntent,
      text: `Prompt ${ordinal}`,
      attachments: [],
      createdAt: NOW,
      updatedAt: NOW,
    },
  } as unknown as ThreadStructureVisibleTurnItem;
}

function makeProjection(overrides?: Partial<ThreadStructure>): ThreadStructure {
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const attempt1 = RunAttemptId.make("attempt-1");
  const attempt2 = RunAttemptId.make("attempt-2");
  const turn1 = ProviderTurnId.make("pturn-1");
  const turn2 = ProviderTurnId.make("pturn-2");
  const providerThread = {
    id: PROVIDER_THREAD,
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    providerInstanceId: PROVIDER_INSTANCE,
    providerSessionId: ProviderSessionId.make("session-1"),
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 2,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as OrchestrationV2ProviderThread;
  const runs: OrchestrationV2Run[] = [
    {
      id: run1,
      ordinal: 1,
      status: "completed",
      activeAttemptId: attempt1,
    } as OrchestrationV2Run,
    {
      id: run2,
      ordinal: 2,
      status: "completed",
      activeAttemptId: attempt2,
    } as OrchestrationV2Run,
  ];
  const attempts: OrchestrationV2RunAttempt[] = [
    { id: attempt1, runId: run1, providerTurnId: turn1 } as OrchestrationV2RunAttempt,
    { id: attempt2, runId: run2, providerTurnId: turn2 } as OrchestrationV2RunAttempt,
  ];
  const providerTurns: OrchestrationV2ProviderTurn[] = [
    {
      id: turn1,
      providerThreadId: PROVIDER_THREAD,
      runAttemptId: attempt1,
      ordinal: 1,
    } as OrchestrationV2ProviderTurn,
    {
      id: turn2,
      providerThreadId: PROVIDER_THREAD,
      runAttemptId: attempt2,
      ordinal: 2,
    } as OrchestrationV2ProviderTurn,
  ];
  return {
    thread: {
      id: THREAD_ID,
      activeProviderThreadId: PROVIDER_THREAD,
      modelSelection: { instanceId: PROVIDER_INSTANCE, model: "gpt-5" },
      rollbackFailure: null,
      rollbackUnrestored: null,
    },
    providerThreads: [providerThread],
    checkpoints: [makeCheckpoint(0, null), makeCheckpoint(1, run1), makeCheckpoint(2, run2)],
    checkpointScopes: [{ id: SCOPE_ID, kind: "root" }],
    attempts,
    providerTurns,
    runs,
    contextHandoffs: [],
    visibleTurnItems: [
      makeVisibleUserItem(1, "msg-1", run1, "turn_start"),
      makeVisibleUserItem(2, "msg-2", run2, "turn_start"),
      makeVisibleUserItem(3, "msg-steer", run2, "steer"),
    ],
    ...overrides,
  } as unknown as ThreadStructure;
}

describe("threadRewind", () => {
  it("derives revert target turn counts from a thread projection", () => {
    const projection = makeProjection();
    expect(hasThreadStartCheckpoint(projection, false)).toBe(true);
    expect(hasThreadStartCheckpoint(projection, true)).toBe(false);

    const available = deriveAvailableRevertTurnCounts(projection);
    expect(available.get(null)).toBe(0);
    expect(available.get(RunId.make("run-1"))).toBe(1);
    expect(available.get(RunId.make("run-2"))).toBe(2);

    const targets = deriveProjectionRevertTurnCounts({
      projection,
      supportsConversationRollback: true,
      hasMoreHistory: false,
    });
    expect(targets.get(MessageId.make("msg-1"))).toBe(0);
    expect(targets.get(MessageId.make("msg-2"))).toBe(1);
    expect(targets.has(MessageId.make("msg-steer"))).toBe(false);
  });

  it("omits unsettled runs and respects supportsConversationRollback", () => {
    const projection = makeProjection();
    expect(
      deriveProjectionRevertTurnCounts({
        projection,
        supportsConversationRollback: false,
        hasMoreHistory: false,
      }).size,
    ).toBe(0);

    const withUnsettled = deriveProjectionRevertTurnCounts({
      projection,
      supportsConversationRollback: true,
      hasMoreHistory: false,
      unsettledRunId: RunId.make("run-2"),
    });
    expect(withUnsettled.get(MessageId.make("msg-1"))).toBe(0);
    expect(withUnsettled.has(MessageId.make("msg-2"))).toBe(false);
  });

  it("gates provider rollback support consistently", () => {
    const providers = [
      { instanceId: "codex-main", supportsConversationRollback: true },
      { instanceId: "unsupported", supportsConversationRollback: false },
    ];
    expect(
      supportsThreadConversationRollback({
        canOperateThread: true,
        isProviderSubagent: false,
        providers,
        activeProviderInstanceId: "codex-main",
        fallbackProviderInstanceId: "unsupported",
      }),
    ).toBe(true);
    expect(
      supportsThreadConversationRollback({
        canOperateThread: true,
        isProviderSubagent: true,
        providers,
        activeProviderInstanceId: "codex-main",
        fallbackProviderInstanceId: "codex-main",
      }),
    ).toBe(false);
    expect(
      supportsThreadConversationRollback({
        canOperateThread: true,
        isProviderSubagent: false,
        providers,
        activeProviderInstanceId: "unsupported",
        fallbackProviderInstanceId: "codex-main",
      }),
    ).toBe(false);
  });

  it("waits until witness run rolls back and returns unrestored repositories", async () => {
    const requestId = CommandId.make("cmd-rollback-1");
    let current: ThreadRollbackProjection = makeProjection();
    const listeners = new Set<() => void>();
    const waiting = waitForThreadCheckpointRollback({
      readProjection: () => current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      turnCount: 1,
      requestId,
      revert: async () => {
        current = {
          ...current,
          thread: {
            ...current.thread,
            rollbackUnrestored: { requestId, repositories: ["repo-a"] },
          },
          providerThreads: current.providerThreads.map((pt) => ({ ...pt, lastRunOrdinal: 1 })),
          runs: current.runs.map((run) =>
            run.ordinal > 1 ? { ...run, status: "rolled_back" } : run,
          ),
        };
        for (const listener of listeners) listener();
      },
    });
    await expect(waiting).resolves.toEqual(["repo-a"]);
  });

  it("orchestrates composer rewind, restores attachments, and applies recalled draft", async () => {
    const requestId = CommandId.make("cmd-rewind-1");
    let current: ThreadRollbackProjection = makeProjection();
    const listeners = new Set<() => void>();
    const attachment: ChatAttachment = {
      type: "file",
      id: "server-att-1",
      name: "report.csv",
      mimeType: "text/csv",
      sizeBytes: 42,
    };

    const result = await runComposerCheckpointRewind({
      message: {
        text: "Ultrathink:\nCheck this CSV",
        attachments: [attachment],
      },
      composerHasPendingAttachments: false,
      existingAttachmentCount: 0,
      turnCount: 1,
      requestId,
      readProjection: () => current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      restoreAttachment: async (item) => ({
        id: "local-att-1",
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        isMedia: false,
      }),
      summarizeAttachment: (item) => item,
      discardAttachments: () => {
        throw new Error("should not discard on success");
      },
      revert: async () => {
        current = {
          ...current,
          thread: {
            ...current.thread,
            rollbackUnrestored: { requestId, repositories: ["repo-b"] },
          },
          providerThreads: current.providerThreads.map((pt) => ({ ...pt, lastRunOrdinal: 1 })),
          runs: current.runs.map((run) =>
            run.ordinal > 1 ? { ...run, status: "rolled_back" } : run,
          ),
        };
        for (const listener of listeners) listener();
      },
      applyDraft: (draft) => draft,
    });

    expect(result.unrestoredRepositories).toEqual(["repo-b"]);
    expect(result.applied.text).toContain("Check this CSV");
    expect(result.applied.text).toContain("t3-context://v1/file/");
    expect(result.applied.attachments).toHaveLength(1);
    expect(result.applied.records).toHaveLength(1);
  });

  it("blocks rewind before touching the server when attachments exceed the limit or are pending", async () => {
    let reverted = false;
    await expect(
      runComposerCheckpointRewind({
        message: { text: "Hello", attachments: [] },
        composerHasPendingAttachments: true,
        existingAttachmentCount: 0,
        turnCount: 1,
        requestId: CommandId.make("cmd-pending"),
        readProjection: () => makeProjection(),
        subscribe: () => () => {},
        restoreAttachment: async () => {
          throw new Error("should not run");
        },
        summarizeAttachment: () => {
          throw new Error("should not run");
        },
        discardAttachments: () => {},
        revert: async () => {
          reverted = true;
        },
        applyDraft: () => undefined,
      }),
    ).rejects.toThrow();

    await expect(
      runComposerCheckpointRewind({
        message: {
          text: "Too many",
          attachments: [
            { type: "file", id: "a1", name: "a.txt", mimeType: "text/plain", sizeBytes: 10 },
          ],
        },
        composerHasPendingAttachments: false,
        existingAttachmentCount: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        turnCount: 1,
        requestId: CommandId.make("cmd-limit"),
        readProjection: () => makeProjection(),
        subscribe: () => () => {},
        restoreAttachment: async () => {
          throw new Error("should not run");
        },
        summarizeAttachment: () => {
          throw new Error("should not run");
        },
        discardAttachments: () => {},
        revert: async () => {
          reverted = true;
        },
        applyDraft: () => undefined,
      }),
    ).rejects.toThrow();

    expect(reverted).toBe(false);
  });

  it("discards restored attachments when rollback fails", async () => {
    const discarded: string[] = [];
    const attachment: ChatAttachment = {
      type: "image",
      id: "img-1",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 100,
    };

    await expect(
      runComposerCheckpointRewind({
        message: { text: "Retry", attachments: [attachment] },
        composerHasPendingAttachments: false,
        existingAttachmentCount: 0,
        turnCount: 1,
        requestId: CommandId.make("cmd-fail"),
        readProjection: () => makeProjection(),
        subscribe: () => () => {},
        restoreAttachment: async (item) => ({
          id: "local-img-1",
          name: item.name,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          isMedia: true,
        }),
        summarizeAttachment: (item) => item,
        discardAttachments: (items) => {
          for (const item of items) discarded.push(item.id);
        },
        revert: async () => {
          throw new Error("rollback failed");
        },
        applyDraft: () => undefined,
      }),
    ).rejects.toThrow("rollback failed");

    expect(discarded).toEqual(["local-img-1"]);
  });

  it("preserves attachments after post-acceptance timeout and restores when rollback settles later", async () => {
    const requestId = CommandId.make("cmd-late-settle");
    let current: ThreadRollbackProjection = makeProjection();
    const listeners = new Set<() => void>();
    const discarded: string[] = [];
    let reserved = 0;
    let lateAppliedText: string | null = null;
    const attachment: ChatAttachment = {
      type: "image",
      id: "img-late",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 100,
    };

    await expect(
      runComposerCheckpointRewind({
        message: { text: "Late recall", attachments: [attachment] },
        composerHasPendingAttachments: false,
        existingAttachmentCount: 0,
        turnCount: 1,
        requestId,
        timeoutMs: 10,
        readProjection: () => current,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        reserveAttachmentSlots: (count) => {
          reserved += count;
          return () => {
            reserved -= count;
          };
        },
        restoreAttachment: async (item) => ({
          id: "local-img-late",
          name: item.name,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          isMedia: true,
        }),
        summarizeAttachment: (item) => item,
        discardAttachments: (items) => {
          for (const item of items) discarded.push(item.id);
        },
        revert: async () => {},
        applyDraft: (draft, markDraftPublished) => {
          markDraftPublished();
          return draft.text;
        },
        onLateApplied: ({ applied }) => {
          lateAppliedText = applied;
        },
      }),
    ).rejects.toThrow("Timed out waiting for the thread to rewind.");

    expect(discarded).toEqual([]);
    expect(reserved).toBe(1);

    current = {
      ...current,
      providerThreads: current.providerThreads.map((pt) => ({ ...pt, lastRunOrdinal: 1 })),
      runs: current.runs.map((run) => (run.ordinal > 1 ? { ...run, status: "rolled_back" } : run)),
    };
    for (const listener of listeners) listener();
    await vi.waitFor(() => {
      expect(lateAppliedText).toBe("Late recall");
    });

    expect(reserved).toBe(0);
    expect(discarded).toEqual([]);
  });

  it("skips attachment file cleanup when applyDraft fails after publishing to the live draft", async () => {
    const requestId = CommandId.make("cmd-persist-fail");
    let current: ThreadRollbackProjection = makeProjection();
    const listeners = new Set<() => void>();
    const discarded: string[] = [];
    const attachment: ChatAttachment = {
      type: "image",
      id: "img-published",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 100,
    };

    await expect(
      runComposerCheckpointRewind({
        message: { text: "Published draft", attachments: [attachment] },
        composerHasPendingAttachments: false,
        existingAttachmentCount: 0,
        turnCount: 1,
        requestId,
        readProjection: () => current,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        restoreAttachment: async (item) => ({
          id: "local-img-published",
          name: item.name,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          isMedia: true,
        }),
        summarizeAttachment: (item) => item,
        discardAttachments: (items) => {
          for (const item of items) discarded.push(item.id);
        },
        revert: async () => {
          current = {
            ...current,
            providerThreads: current.providerThreads.map((pt) => ({ ...pt, lastRunOrdinal: 1 })),
            runs: current.runs.map((run) =>
              run.ordinal > 1 ? { ...run, status: "rolled_back" } : run,
            ),
          };
          for (const listener of listeners) listener();
        },
        applyDraft: (_draft, markDraftPublished) => {
          markDraftPublished();
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");

    expect(discarded).toEqual([]);
  });

  it("resolves dialog copy for files, repositories, and conversation-only rollback", () => {
    const filesCopy = resolveRevertConfirmDialogCopy("files");
    expect(filesCopy.title).toBe("Edit from here?");
    expect(filesCopy.restoreFilesLabel).toBe("Revert files too");
    expect(filesCopy.keepChangesLabel).toBe("Revert and keep changes");

    const reposCopy = resolveRevertConfirmDialogCopy("repositories");
    expect(reposCopy.restoreFilesLabel).toBe("Revert repositories too");

    const conversationOnlyCopy = resolveRevertConfirmDialogCopy(null);
    expect(conversationOnlyCopy.restoreFilesLabel).toBeNull();
    expect(conversationOnlyCopy.message).not.toContain("Revert files too");

    const warning = resolveUnrestoredRepositoriesWarning(["repo-a", "repo-b"]);
    expect(warning.title).toBe("Some repositories were not rewound");
    expect(warning.description).toContain("repo-a, repo-b");
  });
});
