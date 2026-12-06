import { rewindToMessage } from "./chat/chatViewSend";
import * as session from "../state/session";
import {
  environmentContextRecord,
  environmentContextReference,
  fileContextReference,
  imageContextReference,
  threadContextReference,
} from "../lib/composerContextRecords";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  planComposerTurn,
  deriveAvailableRevertTurnCounts,
  deriveThreadPendingBackgroundTasks,
} from "./ChatView.logic";
import { resolveThreadErrorBanner } from "./ChatView.logic";
import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { deriveProviderInstanceEntries } from "../providerInstances";
import {
  collectInlineContextIds,
  ensureInlineContextReferences,
  formatInlineContextReference,
} from "../lib/composerContextReferences";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AsyncResult, Atom } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";

import type { Thread } from "../types";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "../composerDraftStore";
import { createMemoryStorage } from "../lib/storage";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import {
  getAntigravitySendBlockReason,
  resolveComposerProviderSelection,
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resetHeldThreadTimeline,
  resolveThreadSwitchTimeline,
  createLocalDispatchSnapshot,
  deriveLockedProvider,
  hasServerAcknowledgedLocalDispatch,
  waitForRevertedMessage,
} from "./ChatView.logic";

const environmentId = EnvironmentId.make("environment-local");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const now = "2026-03-29T00:00:00.000Z";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: threadId,
    environmentId,
    projectId,
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

const completedTurn = {
  runId: RunId.make("turn-1"),
  status: "completed" as const,
  requestedAt: now,
  startedAt: "2026-03-29T00:00:01.000Z",
  completedAt: "2026-03-29T00:00:10.000Z",
  assistantMessageId: null,
};

const readySession = {
  status: "completed" as const,
  providerName: "codex",
  providerInstanceId: ProviderInstanceId.make("codex"),
  activeRunId: null,
  lastError: null,
  updatedAt: "2026-03-29T00:00:10.000Z",
};

describe("hasServerAcknowledgedLocalDispatch", () => {
  it("acknowledges a settled newer background turn", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
      { submissionIntent: "background" },
    );
    const newerTurn = {
      ...completedTurn,
      runId: RunId.make("turn-2"),
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: "2026-03-29T00:01:30.000Z",
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestRun: newerTurn,
        runtime: { ...readySession, updatedAt: newerTurn.completedAt },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it.each([
    ["queued", "message-queued", true],
    ["queued", "message-before-send", false],
    ["preparing", "message-queued", false],
  ] as const)("acknowledges %s with latest message %s: %s", (status, messageId, acknowledged) => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
      { latestUserMessageId: MessageId.make("message-before-send") },
    );
    // The shell hides the silent compaction run, so its runtime reports the queued message's run.
    const queuedRun = {
      ...completedTurn,
      runId: RunId.make("turn-queued"),
      status: "queued" as const,
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: null,
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: queuedRun,
        latestUserMessageId: MessageId.make(messageId),
        runtime: { ...readySession, status },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(acknowledged);
  });

  it("waits for the matching running turn before acknowledging", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
    );
    const runningTurn = {
      ...completedTurn,
      runId: RunId.make("turn-2"),
      status: "running" as const,
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningTurn,
        runtime: {
          ...readySession,
          status: "running",
          activeRunId: RunId.make("turn-other"),
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningTurn,
        runtime: {
          ...readySession,
          status: "running",
          activeRunId: runningTurn.runId,
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("acknowledges a steering message projected onto the current running run", () => {
    const runningRun = {
      ...completedTurn,
      status: "running" as const,
      completedAt: null,
    };
    const runningRuntime = {
      ...readySession,
      status: "running" as const,
      activeRunId: runningRun.runId,
    };
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: runningRun, runtime: runningRuntime }),
      { latestUserMessageId: MessageId.make("message-before-steer") },
    );

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningRun,
        latestUserMessageId: MessageId.make("message-steer"),
        runtime: runningRuntime,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });
});

describe("resolveThreadSwitchTimeline", () => {
  afterEach(() => {
    resetHeldThreadTimeline();
  });

  const held = { threadKey: "env-1:thread-a", entries: ["a1", "a2"] };

  it("paints a remembered destination instead of the last-viewed thread", () => {
    rememberReadyThreadTimeline(held);
    rememberReadyThreadTimeline({ threadKey: "env-1:thread-b", entries: ["b1", "b2"] });
    expect(peekRememberedThreadTimeline<string[]>("env-1:thread-a")).toEqual(["a1", "a2"]);
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-1:thread-a",
        nextEntries: [],
      }),
    ).toEqual(["a1", "a2"]);
  });
});

describe("resolveComposerProviderSelection", () => {
  const catalogModels: ServerProvider["models"] = [
    { slug: "gemini-pro", name: "Gemini Pro", isCustom: false, capabilities: null },
  ];

  function entry(driver: string, instanceId = driver, overrides: Partial<ServerProvider> = {}) {
    return deriveProviderInstanceEntries([
      {
        driver: ProviderDriverKind.make(driver),
        instanceId: ProviderInstanceId.make(instanceId),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: now,
        models: [],
        slashCommands: [],
        skills: [],
        ...overrides,
      },
    ])[0]!;
  }

  function importedThread(instanceId: ProviderInstanceId) {
    return makeThread({
      modelSelection: { instanceId, model: "default" },
      itemCount: 1,
    });
  }

  it.each([["claudeAgent", "claude_work"]])(
    "keeps imported %s history selectable through its custom instance",
    (driver, instanceId) => {
      const importedEntry = entry(driver, instanceId);
      const entries = [entry(driver === "codex" ? "claudeAgent" : "codex"), importedEntry];
      const thread = importedThread(importedEntry.instanceId);
      const lockedProvider = deriveLockedProvider({
        thread,
        selectedProvider: entries[0]!.instanceId,
        threadProvider: thread.modelSelection.instanceId,
        providers: entries.map((entry) => entry.snapshot),
      });

      expect(thread.runtime).toBeNull();
      expect(lockedProvider).toBe(driver);
      expect(
        resolveComposerProviderSelection({
          entries,
          candidateInstanceIds: [thread.modelSelection.instanceId],
          lockedProvider,
          lockedInstanceId: thread.modelSelection.instanceId,
        }).selectedProviderEntry?.instanceId,
      ).toBe(importedEntry.instanceId);
    },
  );

  it("keeps the session driver authoritative over instance and draft selections", () => {
    const selected = entry("claudeAgent", "claude_work");
    const sessionEntry = entry("ollama", "local_models");
    const thread = importedThread(selected.instanceId);

    expect(
      deriveLockedProvider({
        thread: {
          ...thread,
          runtime: {
            ...readySession,
            providerName: sessionEntry.driverKind,
            providerInstanceId: sessionEntry.instanceId,
          },
        },
        selectedProvider: selected.instanceId,
        threadProvider: thread.modelSelection.instanceId,
        providers: [selected.snapshot, sessionEntry.snapshot],
      }),
    ).toBe(sessionEntry.driverKind);
  });

  it("keeps a signed-out selection instead of silently switching providers", () => {
    const signedOutEntry = entry("antigravity", "google_work", {
      status: "error",
      auth: { status: "unauthenticated" },
      models: catalogModels,
    });
    const selection = resolveComposerProviderSelection({
      entries: [entry("codex"), signedOutEntry],
      candidateInstanceIds: [signedOutEntry.instanceId],
      lockedProvider: null,
      lockedInstanceId: null,
    });

    expect(selection.selectedProviderEntry?.instanceId).toBe(signedOutEntry.instanceId);
    expect(
      getAntigravitySendBlockReason(selection.selectedProviderEntry?.snapshot, "gemini-pro"),
    ).toBe("Sign in to Antigravity in provider settings before sending.");
  });

  it("does not continue an existing Antigravity thread in another profile after deletion", () => {
    const missingInstanceId = ProviderInstanceId.make("google_work");
    const selection = resolveComposerProviderSelection({
      entries: [entry("antigravity")],
      candidateInstanceIds: [missingInstanceId],
      lockedProvider: ProviderDriverKind.make("antigravity"),
      lockedInstanceId: missingInstanceId,
    });

    expect(selection.selectedProviderEntry).toBeUndefined();
    expect(selection.unavailableProviderInstanceId).toBe(missingInstanceId);
  });
});

describe("waitForRevertedMessage", () => {
  const threadRef = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t") };
  const messageId = MessageId.make("message-2");
  const requestId = CommandId.make("rollback-1");

  function projectionAtom() {
    const base = makeThreadProjectionFixture();
    const providerThreadId = ProviderThreadId.make("provider-thread");
    const projection = {
      ...base,
      thread: { ...base.thread, activeProviderThreadId: providerThreadId },
      providerThreads: [
        {
          id: providerThreadId,
          driver: "codex",
          providerInstanceId: base.thread.providerInstanceId,
          providerSessionId: ProviderSessionId.make("provider-session"),
          appThreadId: base.thread.id,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 4,
          handoffIds: [],
          forkedFrom: null,
          createdAt: base.updatedAt,
          updatedAt: base.updatedAt,
        },
      ],
      runs: [1, 2, 3, 4].map((ordinal) => ({
        id: RunId.make(`run-${ordinal}`),
        threadId: base.thread.id,
        ordinal,
        providerInstanceId: base.thread.providerInstanceId,
        modelSelection: base.thread.modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message-${ordinal}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: base.updatedAt,
        startedAt: base.updatedAt,
        completedAt: base.updatedAt,
        checkpointId: null,
        contextHandoffId: null,
      })),
      messages: [
        {
          id: messageId,
          threadId: base.thread.id,
          runId: RunId.make("run-2"),
          nodeId: null,
          role: "user",
          text: "second",
          attachments: [],
          streaming: false,
          createdAt: base.updatedAt,
          updatedAt: base.updatedAt,
        },
      ],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
    const state = Atom.make({ data: Option.some(projection) });
    vi.spyOn(environmentThreadDetails, "stateAtom").mockReturnValue(state as never);
    return { state, projection };
  }

  afterEach(() => vi.restoreAllMocks());

  it("restores the rewound message's thread and machine mentions beside the existing draft", async () => {
    const { state, projection } = projectionAtom();
    vi.spyOn(session, "readPreparedConnection").mockReturnValue({
      httpBaseUrl: "http://localhost",
    } as never);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    const thread = (id: string, title: string) =>
      threadContextRecord(
        { environmentId: threadRef.environmentId, threadId: ThreadId.make(id) },
        title,
      );
    const drafted = thread("drafted-thread", "Drafted thread");
    const mentioned = thread("referenced-thread", "Other thread");
    const machine = environmentContextRecord(EnvironmentId.make("env-2"), "Build box");
    useComposerDraftStore.getState().addThreadContexts(threadRef, [drafted]);
    const draftPrompt = useComposerDraftStore.getState().getComposerDraft(threadRef)!.prompt;
    const sentPrompt = ensureInlineContextReferences("Review", [
      threadContextReference(mentioned),
      environmentContextReference(machine),
    ]).trim();

    const result = await rewindToMessage({
      message: {
        id: messageId,
        role: "user",
        runId: projection.messages[0]!.runId,
        streaming: false,
        createdAt: "2026-03-29T00:00:10.000Z",
        updatedAt: "2026-03-29T00:00:10.000Z",
        text: sentPrompt,
        context: { version: 1, records: [mentioned, machine] },
      },
      environmentId: threadRef.environmentId,
      routeThreadRef: threadRef,
      threadId: threadRef.threadId,
      turnCount: 1,
      restoreFiles: false,
      checkpoint: undefined,
      draftTarget: threadRef,
      composerHasPendingAttachments: false,
      createAssetUrl: async () => {
        throw new Error("No attachment expected");
      },
      revertThreadCheckpoint: async () => {
        appAtomRegistry.set(state, {
          data: Option.some({
            ...projection,
            providerThreads: projection.providerThreads.map((providerThread) => ({
              ...providerThread,
              lastRunOrdinal: 1,
            })),
            runs: projection.runs.map((run) =>
              run.ordinal > 1 ? { ...run, status: "rolled_back" as const } : run,
            ),
          }),
        });
        return AsyncResult.success(undefined);
      },
    });

    const prompt = `${draftPrompt}\n\n${sentPrompt}`;
    expect(result).toEqual({ error: null, prompt });
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt,
      threadContexts: [drafted, mentioned],
      environmentContexts: [machine],
    });
  });

  it("keeps failed-send and rewound attachments in memory when durable storage reads are denied without exceeding 100 stored attachments", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    let blobCounter = 0;
    URL.createObjectURL = () => `blob:test-retry-${++blobCounter}`;
    URL.revokeObjectURL = () => {};
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const chatViewSend = await import("./chat/chatViewSend");
      const draftStoreMod = await import("../composerDraftStore");
      const sessionMod = await import("../state/session");
      const threadsMod = await import("../state/threads");
      const registryMod = await import("../rpc/atomRegistry");
      const store = draftStoreMod.useComposerDraftStore.getState();

      const failedSendRef = {
        environmentId,
        threadId: ThreadId.make("failed-send-read-denied"),
      };
      const retryImage = {
        type: "image" as const,
        id: "failed-send-img-1",
        name: "capture.png",
        mimeType: "image/png",
        sizeBytes: 4,
        previewUrl: "blob:original-failed-send",
        file: new File([new Uint8Array([1, 2, 3, 4])], "capture.png", { type: "image/png" }),
      };
      const retryFile = {
        type: "file" as const,
        id: "failed-send-file-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["notes"], "notes.txt", { type: "text/plain" }),
      };

      // 1. Failed send restoration with storage reads denied keeps both image and file in memory.
      failReads = true;
      const restoredImages = chatViewSend.restoreComposerDraft(failedSendRef, {
        draftText: "Retry this message",
        messageText: "Retry this message",
        replyTo: null,
        images: [retryImage],
        files: [retryFile],
        attachments: [retryImage, retryFile],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
      });
      const failedDraft = store.getComposerDraft(failedSendRef);
      expect(restoredImages.map((image) => image.id)).toEqual([retryImage.id]);
      expect(failedDraft?.images.map((image) => image.id)).toEqual([retryImage.id]);
      expect(failedDraft?.files.map((file) => file.id)).toEqual([retryFile.id]);

      // Even if another tab filled durable storage to 100 attachments and reads later recover,
      // persisting the draft never exceeds 100 stored attachments.
      const failedKey = scopedThreadKey(failedSendRef);
      sharedStorage.setItem(
        COMPOSER_DRAFT_STORAGE_KEY,
        JSON.stringify({
          version: 9,
          state: {
            draftsByThreadKey: {
              [failedKey]: {
                prompt: "Other tab full",
                attachments: [],
                files: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
                  id: `other-tab-file-${index}`,
                  name: `other-${index}.txt`,
                  mimeType: "text/plain",
                  sizeBytes: 1,
                })),
              },
            },
            draftThreadsByThreadKey: {},
            logicalProjectDraftThreadKeyByLogicalProjectKey: {},
          },
        }),
      );
      failReads = false;
      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterRecovery = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      const savedDraft = storedAfterRecovery.state.draftsByThreadKey[failedKey];
      expect(
        (savedDraft.attachments?.length ?? 0) + (savedDraft.files?.length ?? 0),
      ).toBeLessThanOrEqual(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);

      // When storage reads succeed and another tab already holds 100 attachments, restoreComposerDraft
      // returns only accepted images (matching the draft) instead of returning rejected clones.
      const fullRef = {
        environmentId,
        threadId: ThreadId.make("failed-send-full-other-tab"),
      };
      const fullKey = scopedThreadKey(fullRef);
      const currentRaw = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      currentRaw.state.draftsByThreadKey[fullKey] = {
        prompt: "Full",
        attachments: [],
        files: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
          id: `full-tab-file-${index}`,
          name: `full-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 1,
        })),
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(currentRaw));
      const rejectedRestore = chatViewSend.restoreComposerDraft(fullRef, {
        draftText: "Overflow retry",
        messageText: "Overflow retry",
        replyTo: null,
        images: [retryImage],
        files: [retryFile],
        attachments: [retryImage, retryFile],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
      });
      expect(rejectedRestore).toEqual([]);
      expect(store.getComposerDraft(fullRef)?.images ?? []).toEqual([]);
      expect(store.getComposerDraft(fullRef)?.files ?? []).toEqual([]);

      // Two identical images with distinct IDs restore with matching images and chips (no dangling chip),
      // and when capacity only fits one, the dropped image's chip is stripped.
      const dupImgRef = {
        environmentId,
        threadId: ThreadId.make("failed-send-duplicate-images"),
      };
      const identicalBytes = new Uint8Array([9, 8, 7, 6]);
      const firstCopy = {
        type: "image" as const,
        id: "dup-img-1",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: identicalBytes.byteLength,
        previewUrl: "blob:dup-1",
        file: new File([identicalBytes], "same.png", {
          type: "image/png",
          lastModified: 1_700_000,
        }),
      };
      const secondCopy = {
        type: "image" as const,
        id: "dup-img-2",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: identicalBytes.byteLength,
        previewUrl: "blob:dup-2",
        file: new File([identicalBytes], "same.png", {
          type: "image/png",
          lastModified: 1_700_000,
        }),
      };
      const firstChip = formatInlineContextReference(imageContextReference(firstCopy));
      const secondChip = formatInlineContextReference(imageContextReference(secondCopy));
      const restoredCopies = chatViewSend.restoreComposerDraft(dupImgRef, {
        draftText: `Compare ${firstChip} and ${secondChip} `,
        messageText: `Compare ${firstChip} and ${secondChip} `,
        replyTo: null,
        images: [firstCopy, secondCopy],
        files: [],
        attachments: [firstCopy, secondCopy],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
      });
      const dupDraft = store.getComposerDraft(dupImgRef);
      expect(restoredCopies.map((img) => img.id)).toEqual(["dup-img-1", "dup-img-2"]);
      expect(dupDraft?.images.map((img) => img.id)).toEqual(["dup-img-1", "dup-img-2"]);
      expect(collectInlineContextIds(dupDraft?.prompt ?? "")).toEqual([
        "image_dup-img-1",
        "image_dup-img-2",
      ]);

      // File-only failed send where all attachments are rejected leaves draft null and clears send refs.
      const fileOnlyFullRef = {
        environmentId,
        threadId: ThreadId.make("failed-send-file-only-rejected"),
      };
      const fileOnlyFullKey = scopedThreadKey(fileOnlyFullRef);
      const rawBeforeFileOnly = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawBeforeFileOnly.state.draftsByThreadKey[fileOnlyFullKey] = {
        prompt: "Full",
        attachments: [],
        files: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
          id: `file-only-full-${index}`,
          name: `full-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 1,
        })),
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawBeforeFileOnly));
      const rejectedFileChip = formatInlineContextReference(fileContextReference(retryFile));
      chatViewSend.restoreComposerDraft(fileOnlyFullRef, {
        draftText: `${rejectedFileChip} `,
        messageText: `${rejectedFileChip} `,
        replyTo: null,
        images: [],
        files: [retryFile],
        attachments: [retryFile],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
      });
      expect(store.getComposerDraft(fileOnlyFullRef)).toBeNull();
      const promptRef = { current: `${rejectedFileChip} ` };
      const composerImagesRef = { current: [retryImage] };
      const composerFilesRef = { current: [retryFile] };
      const composerTerminalContextsRef = {
        current: [
          {
            id: "stale-term",
            threadId: fileOnlyFullRef.threadId,
            createdAt: now,
            terminalId: "default",
            terminalLabel: "Terminal 1",
            lineStart: 1,
            lineEnd: 1,
            text: "stale",
          },
        ],
      };
      const syncedPrompt = chatViewSend.syncRestoredComposerDraftRefs({
        draftTarget: fileOnlyFullRef,
        promptRef,
        composerImagesRef,
        composerFilesRef,
        composerTerminalContextsRef,
      });
      expect(syncedPrompt).toBe("");
      expect(promptRef.current).toBe("");
      expect(composerImagesRef.current).toEqual([]);
      expect(composerFilesRef.current).toEqual([]);
      expect(composerTerminalContextsRef.current).toEqual([]);

      // 2. Rewind with storage reads denied keeps the rewound turn's image and file in memory.
      vi.useRealTimers();
      const rewindRef = {
        environmentId,
        threadId: ThreadId.make("rewind-read-denied"),
      };
      const base = makeThreadProjectionFixture();
      const providerThreadId = ProviderThreadId.make("provider-thread-rewind");
      const projection = {
        ...base,
        thread: {
          ...base.thread,
          id: rewindRef.threadId,
          environmentId,
          projectId,
          activeProviderThreadId: providerThreadId,
        },
        providerThreads: [
          {
            id: providerThreadId,
            driver: "codex",
            providerInstanceId: base.thread.providerInstanceId,
            providerSessionId: ProviderSessionId.make("provider-session-rewind"),
            appThreadId: base.thread.id,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 2,
            handoffIds: [],
            forkedFrom: null,
            createdAt: base.updatedAt,
            updatedAt: base.updatedAt,
          },
        ],
        runs: [1, 2].map((ordinal) => ({
          id: RunId.make(`rewind-run-${ordinal}`),
          threadId: base.thread.id,
          ordinal,
          providerInstanceId: base.thread.providerInstanceId,
          modelSelection: base.thread.modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`rewind-msg-${ordinal}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed" as const,
          requestedAt: base.updatedAt,
          startedAt: base.updatedAt,
          completedAt: base.updatedAt,
          checkpointId: null,
          contextHandoffId: null,
        })),
        messages: [],
      } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
      const stateAtom = Atom.make({ data: Option.some(projection) });
      vi.spyOn(threadsMod.environmentThreadDetails, "stateAtom").mockReturnValue(
        stateAtom as never,
      );
      vi.spyOn(sessionMod, "readPreparedConnection").mockReturnValue({
        httpBaseUrl: "http://localhost",
      } as never);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("att-img")) {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("hello file", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      });

      failReads = true;
      const rewindResult = await chatViewSend.rewindToMessage({
        message: {
          id: MessageId.make("rewind-msg-2"),
          role: "user",
          runId: RunId.make("rewind-run-2"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
          text: "Rewound prompt",
          attachments: [
            {
              type: "image",
              id: "att-img",
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
            {
              type: "file",
              id: "att-file",
              name: "report.txt",
              mimeType: "text/plain",
              sizeBytes: 10,
            },
          ],
        },
        environmentId,
        routeThreadRef: rewindRef,
        threadId: rewindRef.threadId,
        turnCount: 1,
        restoreFiles: false,
        checkpoint: undefined,
        draftTarget: rewindRef,
        composerHasPendingAttachments: false,
        createAssetUrl: async (request) => {
          const resource = request.input.resource;
          const attachmentId = resource._tag === "attachment" ? resource.attachmentId : "unknown";
          return AsyncResult.success({
            relativeUrl: `/assets/${attachmentId}`,
          } as never);
        },
        revertThreadCheckpoint: async () => {
          registryMod.appAtomRegistry.set(stateAtom, {
            data: Option.some({
              ...projection,
              providerThreads: projection.providerThreads.map((providerThread) => ({
                ...providerThread,
                lastRunOrdinal: 1,
              })),
              runs: projection.runs.map((run) =>
                run.ordinal > 1 ? { ...run, status: "rolled_back" as const } : run,
              ),
            }),
          });
          return AsyncResult.success(undefined);
        },
      });
      fetchSpy.mockRestore();

      expect(rewindResult).toEqual({ error: null, prompt: "Rewound prompt" });
      const rewoundDraft = store.getComposerDraft(rewindRef);
      expect(rewoundDraft?.images.map((image) => image.name)).toEqual(["screen.png"]);
      expect(rewoundDraft?.files.map((file) => file.name)).toEqual(["report.txt"]);
    } finally {
      failReads = false;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("rejects with the projected reason when the rollback fails for good", async () => {
    const { state, projection } = projectionAtom();
    const waiting = waitForRevertedMessage(threadRef, 1, requestId, async () => {});
    await Promise.resolve();
    appAtomRegistry.set(state, {
      data: Option.some({
        ...projection,
        thread: {
          ...projection.thread,
          rollbackFailure: { requestId, message: "The provider could not roll back." },
        },
      }),
    });

    await expect(waiting).rejects.toThrow("The provider could not roll back.");
  });

  it.each([
    ["same", "streamed"],
    ["replacement", "streamed"],
    ["replacement", "refetched"],
  ] as const)(
    "waits for the retained rollback suffix when the edited message and run are paged out (%s provider, %s)",
    async (providerIdentity, projectionSource) => {
      vi.useFakeTimers();
      const { state, projection } = projectionAtom();
      const latestRunId = RunId.make("latest-run-9");
      const latestRun = {
        ...projection.runs[3]!,
        id: latestRunId,
        ordinal: 9,
        userMessageId: MessageId.make("latest-message-9"),
        status: "cancelled" as const,
      };
      const bounded = {
        ...projection,
        messages: [],
        providerThreads: projection.providerThreads.map((thread) => ({
          ...thread,
          lastRunOrdinal: 9,
        })),
        runs: [
          {
            ...latestRun,
            id: RunId.make("old-rewound-run-3"),
            userMessageId: MessageId.make("old-rewound-message-3"),
            ordinal: 3,
            status: "rolled_back" as const,
          },
          latestRun,
        ],
      };
      const oldProviderThread = bounded.providerThreads[0]!;
      const completedProviderThread = {
        ...oldProviderThread,
        ...(providerIdentity === "replacement"
          ? { id: ProviderThreadId.make("replacement-provider-thread"), firstRunOrdinal: null }
          : {}),
        lastRunOrdinal: null,
      };
      appAtomRegistry.set(state, { data: Option.some(bounded) });
      let outcome = "pending";
      const waiting = waitForRevertedMessage(threadRef, 0, requestId, async () => {}).then(
        () => {
          outcome = "reverted";
        },
        (error: Error) => {
          outcome = error.message;
        },
      );

      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toBe("pending");

        appAtomRegistry.set(state, {
          data: Option.some({
            ...bounded,
            thread: {
              ...bounded.thread,
              activeProviderThreadId:
                projectionSource === "refetched"
                  ? completedProviderThread.id
                  : oldProviderThread.id,
            },
            providerThreads:
              providerIdentity === "replacement"
                ? [oldProviderThread, completedProviderThread]
                : [completedProviderThread],
            runs: bounded.runs.map((run) =>
              run.id === latestRunId ? { ...run, status: "rolled_back" as const } : run,
            ),
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toBe("reverted");
        await waiting;
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );
});

describe("planComposerTurn", () => {
  const base = {
    messageText: "hello",
    sendQueuesBehindSetup: false,
    isServerThread: false,
    activeMessageCount: 0,
    sendEnvMode: "worktree" as const,
    worktreePath: null,
    activeThreadBranch: "main",
    projectIsGitRepo: true,
    isScratchProject: false,
    resumeCompactionTokens: null,
    keepFullHistory: false,
    phase: "ready" as const,
    dispatchMode: "auto" as const,
    freshContext: false,
  };

  it("prepares a worktree from the selected branch on a new thread", () => {
    expect(planComposerTurn(base)).toMatchObject({
      missingWorktreeBaseBranch: false,
      baseBranchForWorktree: "main",
      shouldQueueBehindActiveRun: false,
    });
  });

  it("refuses a new worktree without a base branch", () => {
    expect(planComposerTurn({ ...base, activeThreadBranch: null })).toMatchObject({
      missingWorktreeBaseBranch: true,
      baseBranchForWorktree: null,
    });
    // A plain folder that tracks repositories has no branch of its own to start from.
    expect(
      planComposerTurn({ ...base, activeThreadBranch: null, projectIsGitRepo: false }),
    ).toMatchObject({ missingWorktreeBaseBranch: false, baseBranchForWorktree: "HEAD" });
    expect(
      planComposerTurn({ ...base, activeThreadBranch: null, isScratchProject: true }),
    ).toMatchObject({
      missingWorktreeBaseBranch: false,
      baseBranchForWorktree: null,
    });
  });

  it("queues behind a compaction of a stale session, except for /compact itself", () => {
    const stale = { ...base, resumeCompactionTokens: 120_000 };
    for (const messageText of ["hello", "/compactfoo"]) {
      expect(planComposerTurn({ ...stale, messageText })).toMatchObject({
        compactBeforeSend: true,
        turnDispatchMode: "queue",
        shouldQueueBehindActiveRun: true,
      });
    }
    for (const messageText of ["/COMPACT", "/compact keep the API notes", "/compact\n  tests"]) {
      expect(planComposerTurn({ ...stale, messageText })).toMatchObject({
        compactBeforeSend: false,
        turnDispatchMode: "auto",
        shouldQueueBehindActiveRun: false,
      });
    }
  });

  it("queues behind a running turn only when asked to", () => {
    const running = {
      ...base,
      isServerThread: true,
      activeMessageCount: 3,
      phase: "running" as const,
    };
    expect(planComposerTurn({ ...running, dispatchMode: "queue" }).shouldQueueBehindActiveRun).toBe(
      true,
    );
    expect(planComposerTurn({ ...running, dispatchMode: "steer" })).toMatchObject({
      shouldQueueBehindActiveRun: false,
      baseBranchForWorktree: null,
    });
    expect(
      planComposerTurn({ ...running, sendQueuesBehindSetup: true, dispatchMode: "steer" }),
    ).toMatchObject({
      turnDispatchMode: "steer",
      shouldQueueBehindActiveRun: true,
    });
    // A fresh session cannot join the running turn, and a stale one is not compacted first.
    expect(
      planComposerTurn({
        ...running,
        dispatchMode: "steer",
        freshContext: true,
        resumeCompactionTokens: 120_000,
      }),
    ).toMatchObject({
      compactBeforeSend: false,
      turnDispatchMode: "queue",
      shouldQueueBehindActiveRun: true,
    });
  });
});

describe("deriveAvailableRevertTurnCounts", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread");
  const otherProviderThreadId = ProviderThreadId.make("other-provider-thread");

  function projection(input: { readonly providerSessionId: ProviderSessionId | null }) {
    const base = makeThreadProjectionFixture();
    const run = (ordinal: number) => ({
      id: RunId.make(`run-${ordinal}`),
      ordinal,
      activeAttemptId: `attempt-${ordinal}`,
    });
    const turn = (ordinal: number, attempt: number, threadId: ProviderThreadId) => ({
      id: `turn-${attempt}-${ordinal}`,
      runAttemptId: `attempt-${attempt}`,
      ordinal,
      providerThreadId: threadId,
    });
    return {
      ...base,
      thread: { ...base.thread, activeProviderThreadId: providerThreadId },
      providerThreads: [
        {
          id: providerThreadId,
          providerInstanceId: base.thread.modelSelection.instanceId,
          providerSessionId: input.providerSessionId,
        },
      ],
      runs: [run(1), run(2), run(3)],
      attempts: [1, 2, 3].map((ordinal) => ({ id: `attempt-${ordinal}`, providerTurnId: null })),
      // Run 2's latest turn moved to another provider thread, so its checkpoint cannot restore
      // this conversation.
      providerTurns: [
        turn(1, 1, providerThreadId),
        turn(1, 2, providerThreadId),
        turn(2, 2, otherProviderThreadId),
        turn(1, 3, providerThreadId),
      ],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
  }

  it("offers the thread start and runs whose latest turn is on the active provider thread", () => {
    const available = deriveAvailableRevertTurnCounts(
      projection({ providerSessionId: ProviderSessionId.make("session") }),
    );
    expect([...available].toSorted()).toEqual([0, 1, 3]);
  });
});

describe("deriveThreadPendingBackgroundTasks", () => {
  const base = makeThreadProjectionFixture();
  const run = (ordinal: number, status: string) => ({
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status,
  });
  const item = (ordinal: number, type: string, nativeId: string, input: string) => ({
    id: TurnItemId.make(`item-${nativeId}`),
    type,
    status: "running",
    title: null,
    runId: RunId.make(`run-${ordinal}`),
    nativeItemRef: { nativeId },
    input,
  });
  const projection = (overrides: object) =>
    ({ ...base, ...overrides }) as unknown as ReturnType<typeof makeThreadProjectionFixture>;

  it("uses the server's full background roster when older subagent rows are outside loaded history", () => {
    const pendingBackgroundTasks = [
      { taskId: "older-child-1", kind: "subagent" },
      { taskId: "older-child-2", kind: "subagent" },
      { taskId: "recent-child", kind: "subagent" },
      { taskId: "shell-1", kind: "command", awaited: true },
    ] as const;
    const detail = projection({
      runs: [run(3, "completed")],
      turnItems: [item(3, "subagent", "recent-child", "")],
    });

    expect(
      deriveThreadPendingBackgroundTasks(detail, { pendingBackgroundTasks, runtime: null }),
    ).toEqual(pendingBackgroundTasks);
    expect(
      deriveThreadPendingBackgroundTasks(detail, { pendingBackgroundTasks: [], runtime: null }),
    ).toEqual([]);
  });

  it.each(["queued", "preparing", "running"] as const)(
    "keeps an earlier run's background shell while a %s follow-up run has a foreground command",
    (followUpStatus) => {
      expect(
        deriveThreadPendingBackgroundTasks(
          projection({
            runs: [run(1, "completed"), run(2, followUpStatus)],
            turnItems: [
              item(1, "command_execution", "shell-1", "sleep 600"),
              item(2, "command_execution", "shell-2", "sleep 15"),
            ],
          }),
          {
            pendingBackgroundTasks: [],
            runtime: {
              status: followUpStatus,
              activeRunId: followUpStatus === "queued" ? null : RunId.make("run-2"),
              providerInstanceId: base.thread.providerInstanceId,
              providerName: null,
              lastError: null,
              updatedAt: now,
            },
          },
        ),
      ).toEqual([{ taskId: "shell-1", description: "sleep 600", kind: "command" }]);
    },
  );
});

describe("resolveThreadErrorBanner", () => {
  const base = {
    isServerThread: true,
    localServerError: null,
    localDraftError: null,
    runtimeError: null,
    runtimeErrorSource: null,
  };

  it.each([
    {
      name: "server runtime error",
      input: { ...base, runtimeError: "Turn failed", runtimeErrorSource: "item-1" },
      expected: {
        threadError: "Turn failed",
        sessionDismissal: { error: "Turn failed", source: "item-1" },
      },
    },
    {
      name: "draft error",
      input: {
        ...base,
        isServerThread: false,
        localDraftError: "Worktree failed",
        runtimeError: "Turn failed",
      },
      expected: { threadError: "Worktree failed", sessionDismissal: null },
    },
  ])("$name", ({ input, expected }) => {
    expect(resolveThreadErrorBanner(input)).toEqual(expected);
  });
});
