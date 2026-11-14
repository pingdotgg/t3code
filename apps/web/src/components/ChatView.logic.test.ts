import { rewindToMessage } from "./chat/chatViewSend";
import * as session from "../state/session";
import { environmentContextReference, responseContextRecord, responseContextReference, reviewCommentContextRecord, terminalContextRecord, threadContextReference } from "../lib/composerContextRecords";
import { environmentContextRecord, threadContextRecord, formatComposerContextReference, toKindScopedComposerContextId } from "@t2code/shared/composerContextReferences";
import { planComposerTurn, deriveAvailableRevertTurnCounts, hasThreadStartCheckpoint, snapshotComposerSend, resolveProactiveSubagentsOfferRevision, resolveProactiveTurnDiffRevision, prepareRevertedMessageAttachments, boundAttachmentIds, buildExpiredTerminalContextToastCopy, mergeDirectPreviewAnnotation, deriveTimelineWorking, withMessageContext, resolveProactiveTurnDiffAction, threadShellHasStarted, shouldRetargetThreadPullRequestPanel } from "./ChatView.logic";
import type { RightPanelSurface } from "../rightPanelStore";
import { deriveProactiveSubagentsKey, reconcileProjectedSubagent } from "./chat/threadSubagentsPanel.logic";
import { NodeId, TurnItemId, CheckpointId, CheckpointScopeId, ContextHandoffId, CommandId, EnvironmentId, MessageId, ProjectId, ProviderSessionId, ProviderThreadId, ThreadId, RunId } from "@t2code/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ServerProvider } from "@t2code/contracts/server";
import * as DateTime from "effect/DateTime";
import { resolveThreadErrorBanner, isThreadEnvironmentLocked, recallCheckoutIsRepo, rememberCheckoutIsRepo } from "./ChatView.logic";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { ensureInlineContextReferences, formatInlineContextReference } from "@t2code/client-runtime/composer-editor/inline-context-references";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type OrchestrationV2ProjectedTurnItem, type WorktreeSetupSnapshot } from "@t2code/contracts";
import { responseContextRecord, responseContextReference, terminalContextReference } from "../lib/composerContextRecords";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";

import type { Thread } from "../types";
import { DraftId, hydrateImagesFromPersisted, useComposerDraftStore } from "../composerDraftStore";
import { derivePhase } from "../session-logic";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import { getAntigravitySendBlockReason, resolveComposerProviderSelection, holdWorktreeSetupSnapshot, resolveWorktreeSetupProgress, peekRememberedThreadTimeline, rememberReadyThreadTimeline, resetHeldThreadTimeline, resolveThreadSwitchTimeline, timelineHasEphemeralPreviewUrls, createLocalDispatchSnapshot, deriveCommittedServerUserMessageIds, deriveComposerSendState, deriveLockedProvider, hasCompactableConversation, hasServerAcknowledgedLocalDispatch, waitForRevertedMessage } from "./ChatView.logic";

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

describe("deriveComposerSendState", () => {
  it("keeps text sendable while excluding expired terminal pills", () => {
    const state = deriveComposerSendState({
      prompt: `yoo [Terminal 1](t2-context://v1/terminal/ctx-expired) waddup`,
      imageCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId,
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: now,
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("yoo  waddup");
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(true);
  });
});

describe("isThreadEnvironmentLocked", () => {
  it.each([
    { name: "an empty unbound thread", providerThread: null, expected: false },
    {
      name: "an imported session bound before its first run",
      providerThread: "imported",
      expected: true,
    },
  ])("locks $name: $expected", ({ providerThread, expected }) => {
    expect(
      isThreadEnvironmentLocked({
        messageCount: 0,
        hasRuntime: false,
        activeProviderThreadId:
          providerThread === null ? null : ProviderThreadId.make(providerThread),
      }),
    ).toBe(expected);
  });
});

describe("buildExpiredTerminalContextToastCopy", () => {
  it("refers to several expired contexts as them", () => {
    expect(buildExpiredTerminalContextToastCopy(2, "empty")).toEqual({
      title: "Expired terminal contexts won't be sent",
      description: "Remove them or re-add them to include terminal output.",
    });
    expect(buildExpiredTerminalContextToastCopy(2, "omitted")).toEqual({
      title: "Expired terminal contexts omitted from message",
      description: "Re-add them if you want that terminal output included.",
    });
    expect(buildExpiredTerminalContextToastCopy(1, "omitted").description).toBe(
      "Re-add it if you want that terminal output included.",
    );
  });
});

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

  it("holds a first send while the thread shell still reports a preparing run", () => {
    const localDispatch = createLocalDispatchSnapshot(makeThread());
    const preparingRun = {
      ...completedTurn,
      status: "preparing" as const,
      startedAt: null,
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "disconnected",
        latestRun: preparingRun,
        runtime: { ...readySession, status: "preparing", activeRunId: preparingRun.runId },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it.each([
    ["queued", "message-queued", true],
    ["queued", "message-before-send", false],
    ["preparing", "message-queued", false],
    ["starting", "message-queued", false],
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

describe("deriveCommittedServerUserMessageIds", () => {
  it("tracks only committed user turn items, not assistant rows or projection-only messages", () => {
    const turnStartId = MessageId.make("message-turn-start");
    const steerId = MessageId.make("message-steer");
    const assistantId = MessageId.make("message-assistant");
    const committedAt = DateTime.makeUnsafe("2026-06-26T17:50:15.180Z");
    const runId = RunId.make("run:thread:thread-1:ordinal:1");
    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:message-turn-start"),
        item: {
          id: TurnItemId.make("turn-item:message-turn-start"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: committedAt,
          completedAt: committedAt,
          updatedAt: committedAt,
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: turnStartId,
          inputIntent: "turn_start",
          text: "start",
          attachments: [],
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:message-assistant"),
        item: {
          id: TurnItemId.make("turn-item:message-assistant"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed",
          title: null,
          startedAt: committedAt,
          completedAt: committedAt,
          updatedAt: committedAt,
          type: "assistant_message",
          messageId: assistantId,
          text: "working",
          streaming: false,
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:message-steer"),
        item: {
          id: TurnItemId.make("turn-item:message-steer"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: null,
          startedAt: committedAt,
          completedAt: committedAt,
          updatedAt: committedAt,
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: steerId,
          inputIntent: "steer",
          text: "continue",
          attachments: [],
        },
      },
    ];

    expect(deriveCommittedServerUserMessageIds(visibleTurnItems)).toEqual(
      new Set([turnStartId, steerId]),
    );
  });
});

describe("hasCompactableConversation", () => {
  const at = DateTime.makeUnsafe("2026-10-26T08:00:00.000Z");
  const runId = RunId.make("run:thread:thread-1:ordinal:1");
  const itemBase = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  });
  const userMessage = (text: string): OrchestrationV2ProjectedTurnItem => ({
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make("turn-item:user"),
    item: {
      ...itemBase("turn-item:user", 1),
      createdBy: "user",
      creationSource: "web",
      type: "user_message",
      messageId: MessageId.make("message-user"),
      inputIntent: "turn_start",
      text,
      attachments: [],
    },
  });
  const assistantMessage: OrchestrationV2ProjectedTurnItem = {
    position: 1,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make("turn-item:assistant"),
    item: {
      ...itemBase("turn-item:assistant", 2),
      type: "assistant_message",
      messageId: MessageId.make("message-assistant"),
      text: "done",
      streaming: false,
    },
  };

  it("counts a user message beyond the loaded page", () => {
    expect(
      hasCompactableConversation({
        visibleTurnItems: [assistantMessage],
        hasMoreHistory: true,
        latestUserMessageAt: "2026-10-26T08:00:00.000Z",
      }),
    ).toBe(true);
  });

  it("stays unavailable when the thread never had a user message", () => {
    expect(
      hasCompactableConversation({
        visibleTurnItems: [assistantMessage],
        hasMoreHistory: true,
        latestUserMessageAt: null,
      }),
    ).toBe(false);
  });

  it("does not count a lone /compact on a fully loaded thread", () => {
    expect(
      hasCompactableConversation({
        visibleTurnItems: [userMessage("/compact"), assistantMessage],
        hasMoreHistory: false,
        latestUserMessageAt: "2026-10-26T08:00:00.000Z",
      }),
    ).toBe(false);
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

  it("does not paint the last-viewed thread for a destination with nothing remembered", () => {
    rememberReadyThreadTimeline(held);
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-2:thread-b",
        nextEntries: [],
      }),
    ).toEqual([]);
  });

  it("does not remember a timeline that still has handoff blob previews", () => {
    expect(
      timelineHasEphemeralPreviewUrls([
        {
          kind: "message",
          message: {
            id: MessageId.make("preview-message"),
            role: "user",
            text: "Preview",
            runId: null,
            streaming: false,
            createdAt: "2026-09-10T12:00:00.000Z",
            updatedAt: "2026-09-10T12:00:00.000Z",
            attachments: [
              {
                type: "image",
                id: "preview",
                name: "preview.png",
                mimeType: "image/png",
                sizeBytes: 1,
                previewUrl: "blob:handoff",
              },
            ],
          },
        },
      ]),
    ).toBe(true);
    expect(
      timelineHasEphemeralPreviewUrls([
        {
          kind: "message",
          message: {
            id: MessageId.make("preview-message"),
            role: "user",
            text: "Preview",
            runId: null,
            streaming: false,
            createdAt: "2026-09-10T12:00:00.000Z",
            updatedAt: "2026-09-10T12:00:00.000Z",
            attachments: [
              {
                type: "image",
                id: "preview",
                name: "preview.png",
                mimeType: "image/png",
                sizeBytes: 1,
                previewUrl: "https://cdn.example/a.png",
              },
            ],
          },
        },
      ]),
    ).toBe(false);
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

  it.each([
    ["claudeAgent", "claude_work"],
    ["codex", "codex_work"],
    ["ollama", "local_models"],
  ])("keeps imported %s history selectable through its custom instance", (driver, instanceId) => {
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
  });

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

  it.each(["missing", "disabled"] as const)(
    "does not move imported history to another driver when its instance is %s",
    (state) => {
      const imported = entry("claudeAgent", "claude_work", { enabled: false });
      const other = entry("codex");
      const entries = state === "missing" ? [other] : [other, imported];
      const thread = importedThread(imported.instanceId);
      const lockedProvider = deriveLockedProvider({
        thread,
        selectedProvider: other.instanceId,
        threadProvider: thread.modelSelection.instanceId,
        providers: entries.map((entry) => entry.snapshot),
      });

      expect(lockedProvider).not.toBeNull();
      expect(
        resolveComposerProviderSelection({
          entries,
          candidateInstanceIds: [other.instanceId, imported.instanceId],
          lockedProvider,
          lockedInstanceId: imported.instanceId,
        }).selectedProviderEntry,
      ).toBeUndefined();
    },
  );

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

  it("blocks a saved model that a ready catalog no longer lists", () => {
    const provider = entry("antigravity", "google_work", {
      status: "ready",
      models: catalogModels,
    }).snapshot;

    expect(getAntigravitySendBlockReason(provider, "saved-model-not-in-current-catalog")).toBe(
      "That Antigravity model is no longer available. Choose another model.",
    );
    expect(getAntigravitySendBlockReason(provider, "gemini-pro")).toBeNull();
  });

  it("allows a saved native model to retry after a provider error without changing it", () => {
    const provider = entry("antigravity", "google_work", {
      status: "error",
      models: catalogModels,
    }).snapshot;

    expect(
      getAntigravitySendBlockReason(provider, "saved-model-not-in-current-catalog"),
    ).toBeNull();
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

  it("keeps the session's continuation group when another instance was selected", () => {
    const sessionEntry = entry("antigravity", "google_work", {
      enabled: false,
      continuation: { groupKey: "work-profile" },
    });
    const anotherEntry = entry("antigravity", "google_personal", {
      continuation: { groupKey: "personal-profile" },
    });
    const selection = resolveComposerProviderSelection({
      entries: [sessionEntry, anotherEntry],
      candidateInstanceIds: [anotherEntry.instanceId, sessionEntry.instanceId],
      lockedProvider: ProviderDriverKind.make("antigravity"),
      lockedInstanceId: sessionEntry.instanceId,
    });

    expect(selection.selectedProviderEntry).toBeUndefined();
  });
});

describe("checkout Git memory", () => {
  it("does not confuse an environment id containing the separator with a path", () => {
    rememberCheckoutIsRepo(EnvironmentId.make("env"), "a:b", false);
    expect(recallCheckoutIsRepo(EnvironmentId.make("env:a"), "b")).toBeUndefined();
  });
});

describe("threadShellHasStarted", () => {
  it("counts a thread that has a user message but no latest turn", () => {
    expect(
      threadShellHasStarted({ latestRun: null, latestUserMessageAt: now, runtime: null }),
    ).toBe(true);
  });

  it("counts a thread with a live runtime and nothing else", () => {
    expect(
      threadShellHasStarted({
        latestRun: null,
        latestUserMessageAt: null,
        runtime: {
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "starting",
          providerName: "codex",
          activeRunId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    ).toBe(true);
  });

  it("does not count a thread that never sent anything", () => {
    expect(
      threadShellHasStarted({ latestRun: null, latestUserMessageAt: null, runtime: null }),
    ).toBe(false);
    expect(threadShellHasStarted(null)).toBe(false);
  });
});

it("follows a changed server PR link without replacing an unrelated open panel", () => {
  const previous = {
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/t3code",
    number: 42,
    url: "https://github.com/ashutoshpw/t2code/pull/42",
  };
  const current = {
    ...previous,
    number: 43,
    url: "https://github.com/ashutoshpw/t2code/pull/43",
  };
  const surface = {
    id: "pull-request:previous",
    kind: "pull-request",
    projectId: previous.projectId,
    repository: "PingDotGG/T3Code",
    number: previous.number,
  } satisfies RightPanelSurface;

  expect(shouldRetargetThreadPullRequestPanel(previous, current, surface)).toBe(true);
  expect(shouldRetargetThreadPullRequestPanel(previous, previous, surface)).toBe(false);
  expect(shouldRetargetThreadPullRequestPanel(previous, null, surface)).toBe(false);
  expect(shouldRetargetThreadPullRequestPanel(previous, current, { ...surface, number: 99 })).toBe(
    false,
  );
  expect(
    shouldRetargetThreadPullRequestPanel(previous, current, {
      ...surface,
      projectId: "another-project",
    }),
  ).toBe(false);
});

describe("worktree setup visibility", () => {
  const stage = (
    id: "fetch" | "checkout" | "submodules" | "setup-script" | "agent",
    status: "done" | "running" | "failed" | "pending",
  ) => ({
    id,
    status,
    startedAt: now,
    endedAt: status === "running" || status === "pending" ? null : now,
    percent: null,
    detail: null,
    tail: [],
  });
  const base = {
    threadId,
    phase: "running" as const,
    startedAt: now,
    endedAt: null,
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [stage("checkout", "running"), stage("agent", "pending")],
    error: null,
    sequence: 1,
    attemptId: "attempt-1",
  };
  const settledDone = {
    ...base,
    phase: "done" as const,
    endedAt: now,
    stages: [stage("checkout", "done"), stage("setup-script", "done"), stage("agent", "done")],
  };

  it("uses streamed setup progress immediately without reverting to an older held snapshot", () => {
    const newest = { ...settledDone, sequence: 9 };
    const resolve = (latest: WorktreeSetupSnapshot | null, held: WorktreeSetupSnapshot | null) =>
      resolveWorktreeSetupProgress({
        threadId,
        localPreparing: false,
        runStatus: "running",
        latest,
        held,
      });
    expect(resolve(newest, base)).toEqual({ snapshot: newest, isPreparingWorktree: false });
    expect(resolve(base, newest)).toEqual({ snapshot: newest, isPreparingWorktree: false });
    const other = { ...base, threadId: ThreadId.make("another-thread") };
    expect(resolve(other, other)).toEqual({ snapshot: null, isPreparingWorktree: false });
  });

  it("lets a retried setup replace a failure held after the tracker dropped it", () => {
    const failed = { ...settledDone, phase: "failed" as const, sequence: 9 };
    const retry = { ...base, sequence: 0 };
    const held = holdWorktreeSetupSnapshot({ snapshot: failed, released: false }, null);
    expect(held?.snapshot).toBe(failed);
    expect(holdWorktreeSetupSnapshot(held, retry)?.snapshot).toBe(retry);
    expect(holdWorktreeSetupSnapshot({ snapshot: failed, released: false }, retry)?.snapshot).toBe(
      failed,
    );
    const missedDropRetry = {
      ...base,
      attemptId: "attempt-2",
      startedAt: "2026-03-28T23:59:00.000Z",
      sequence: 4,
    };
    expect(
      holdWorktreeSetupSnapshot({ snapshot: failed, released: false }, missedDropRetry)?.snapshot,
    ).toBe(missedDropRetry);
  });

  it("drops a held running setup once the server confirms it has none", () => {
    const expired = { ...base, sequence: 7 };
    expect(holdWorktreeSetupSnapshot({ snapshot: expired, released: false }, null)).toBeNull();
    expect(holdWorktreeSetupSnapshot(null, { ...base, sequence: 0 })?.snapshot.sequence).toBe(0);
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

  it("restores the rewound message's mentions, terminal excerpts and review comments beside the existing draft", async () => {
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
    const excerpt = terminalContextRecord({
      id: "excerpt",
      threadId: threadRef.threadId,
      createdAt: "2026-03-29T00:00:00.000Z",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 2,
      lineEnd: 3,
      text: "build failed\nmissing dependency",
    });
    const review = reviewCommentContextRecord({
      id: "review",
      sectionId: "working-tree",
      sectionTitle: "Working tree",
      filePath: "notes.txt",
      startIndex: 1,
      endIndex: 1,
      rangeLabel: "L2",
      text: "Verify the release date.",
      diff: "+New release note",
    });
    useComposerDraftStore.getState().addThreadContexts(threadRef, [drafted]);
    const draftPrompt = useComposerDraftStore.getState().getComposerDraft(threadRef)!.prompt;
    const sentPrompt = ensureInlineContextReferences("Review", [
      threadContextReference(mentioned),
      environmentContextReference(machine),
      { kind: "terminal", contextId: excerpt.contextId, label: excerpt.label },
      { kind: "review-comment", contextId: review.contextId, label: review.label },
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
        context: { version: 1, records: [mentioned, machine, excerpt, review] },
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
      terminalContexts: [{ id: "excerpt", terminalId: "default", text: excerpt.text }],
      reviewComments: [{ id: "review", filePath: "notes.txt", text: review.text }],
    });
  });

  it("restores the rewound message's inline image chip pointing at the restored image", async () => {
    const { state, projection } = projectionAtom();
    vi.spyOn(session, "readPreparedConnection").mockReturnValue({
      httpBaseUrl: "http://localhost",
    } as never);
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    const record = {
      version: 1 as const,
      kind: "image" as const,
      contextId: toKindScopedComposerContextId("image", "draft-image"),
      label: "red.png",
      attachmentId: "sent-image",
      name: "red.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const result = await rewindToMessage({
      message: {
        id: messageId,
        role: "user",
        runId: projection.messages[0]!.runId,
        streaming: false,
        createdAt: "2026-03-29T00:00:10.000Z",
        updatedAt: "2026-03-29T00:00:10.000Z",
        text: `Look at this image ${formatComposerContextReference(record)} and describe it`,
        attachments: [
          {
            type: "image",
            id: "sent-image",
            name: "red.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        context: { version: 1, records: [record] },
      },
      environmentId: threadRef.environmentId,
      routeThreadRef: threadRef,
      threadId: threadRef.threadId,
      turnCount: 1,
      restoreFiles: false,
      checkpoint: undefined,
      draftTarget: threadRef,
      composerHasPendingAttachments: false,
      createAssetUrl: async () =>
        AsyncResult.success({ relativeUrl: "/attachment/red.png", expiresAt: 0 }),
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

    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef)!;
    const [image] = draft.images;
    const prompt = `Look at this image ${formatComposerContextReference({
      kind: "image",
      contextId: toKindScopedComposerContextId("image", image!.id),
      label: "red.png",
    })} and describe it`;
    expect(result).toEqual({ error: null, prompt });
    expect(draft.prompt).toBe(prompt);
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

  it("waits for the requested target when another client finishes a shallower rewind", async () => {
    vi.useFakeTimers();
    const { state, projection } = projectionAtom();
    let outcome = "pending";
    const waiting = waitForRevertedMessage(threadRef, 1, requestId, async () => {}).then(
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

      // Our command is accepted while the earlier target-3 effect is still running.
      const shallowerRewind = {
        ...projection,
        thread: { ...projection.thread, rollbackRequestId: requestId, rollbackFailure: null },
        providerThreads: projection.providerThreads.map((thread) => ({
          ...thread,
          lastRunOrdinal: 3,
        })),
        runs: projection.runs.map((run) =>
          run.ordinal > 3 ? { ...run, status: "rolled_back" as const } : run,
        ),
      };
      appAtomRegistry.set(state, { data: Option.some(shallowerRewind) });
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toBe("pending");

      appAtomRegistry.set(state, {
        data: Option.some({
          ...shallowerRewind,
          providerThreads: shallowerRewind.providerThreads.map((thread) => ({
            ...thread,
            lastRunOrdinal: 1,
          })),
          runs: shallowerRewind.runs.map((run) =>
            run.ordinal > 1 ? { ...run, status: "rolled_back" as const } : run,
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
  });

  it("rejects a stale edit already rewound by another client during attachment preparation", async () => {
    vi.useFakeTimers();
    const { state, projection } = projectionAtom();
    appAtomRegistry.set(state, {
      data: Option.some({
        ...projection,
        thread: { ...projection.thread, rollbackRequestId: CommandId.make("other-client-rewind") },
        messages: [],
        providerThreads: projection.providerThreads.map((thread) => ({
          ...thread,
          lastRunOrdinal: 1,
        })),
        runs: projection.runs.map((run) =>
          run.ordinal > 1 ? { ...run, status: "rolled_back" as const } : run,
        ),
      }),
    });
    const revert = vi.fn(async () => {});
    let outcome = "pending";
    const waiting = waitForRevertedMessage(threadRef, 1, requestId, revert).then(
      () => {
        outcome = "reverted";
      },
      () => {
        outcome = "rejected";
      },
    );

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toBe("rejected");
      expect(revert).not.toHaveBeenCalled();
      await waiting;
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe("mergeDirectPreviewAnnotation", () => {
  const annotation = (id: string) =>
    ({
      id,
      pageUrl: "http://localhost:5173/",
      pageTitle: null,
      comment: "tighten this",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: {
        dataUrl: "data:image/png;base64,AAAA",
        width: 10,
        height: 10,
        cropRect: { x: 0, y: 0, width: 10, height: 10 },
      },
      createdAt: "2026-10-16T00:00:00.000Z",
    }) as const;
  const image = (id: string) =>
    ({ id, type: "image", name: `${id}.png`, mimeType: "image/png", sizeBytes: 1 }) as never;

  it("drops the screenshot claim when the attachment cap is full", () => {
    const result = mergeDirectPreviewAnnotation({
      images: [],
      fileCount: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      previewAnnotations: [],
      direct: { annotation: annotation("a"), image: image("crop") },
    });
    expect(result.images).toEqual([]);
    expect(result.previewAnnotations[0]?.screenshot).toBeNull();
  });
});

describe("snapshotComposerSend", () => {
  const expired = {
    id: "ctx-expired",
    threadId,
    terminalId: "default",
    terminalLabel: "Terminal 1",
    lineStart: 4,
    lineEnd: 4,
    text: "",
    createdAt: now,
  };
  const live = { ...expired, id: "ctx-live", text: "pnpm test", lineStart: 9, lineEnd: 9 };

  it("drops expired terminal contexts from the contexts and from the prompt", () => {
    const snapshot = snapshotComposerSend({
      prompt: ensureInlineContextReferences("run", [
        terminalContextReference(expired),
        terminalContextReference(live),
      ]),
      images: [],
      files: [],
      terminalContexts: [expired, live],
      sendableTerminalContexts: [live],
      previewAnnotations: [],
      reviewComments: [],
      threadContexts: [],
      environmentContexts: [],
      replyTo: null,
    });

    expect(snapshot.terminalContexts).toEqual([live]);
    expect(snapshot.messageText).toBe(
      ensureInlineContextReferences("run", [terminalContextReference(live)]).trim(),
    );
  });

  it("sends a reply as a reference and restores it without one", () => {
    const replyTo = responseContextRecord({
      citation: {
        version: 1,
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("message-1"),
        text: "Done. I added clamp next to sum.",
        start: 0,
        end: 32,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item-1"),
      subagents: [],
    });
    const reference = responseContextReference(replyTo);
    const snapshot = snapshotComposerSend({
      prompt: ensureInlineContextReferences("", [reference]) + " why there?",
      images: [],
      files: [],
      terminalContexts: [],
      sendableTerminalContexts: [],
      previewAnnotations: [],
      reviewComments: [],
      threadContexts: [],
      environmentContexts: [],
      replyTo,
    });

    expect(snapshot.messageText).toContain(`t2-context://v1/response/${replyTo.contextId}`);
    expect(snapshot.draftText).toBe("why there?");
    expect(snapshot.replyTo).toBe(replyTo);
  });
});

describe("deriveTimelineWorking", () => {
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

  it.each(["preparing", "starting", "queued"] as const)(
    "restores activity from a persisted %s session without a local send",
    (status) => {
      const state = {
        phase: derivePhase({ ...readySession, status }),
        isSendBusy: false,
        isCompacting: false,
        runlessWorkStartedAt: null,
      };
      expect(deriveTimelineWorking(state)).toBe(true);
      expect(deriveTimelineWorking({ ...state, phase: "ready" })).toBe(false);
      expect(
        deriveTimelineWorking({
          ...state,
          phase: derivePhase({ ...readySession, status: "failed" }),
        }),
      ).toBe(false);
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
      planComposerTurn({ ...base, activeThreadBranch: null, projectIsGitRepo: undefined }),
    ).toMatchObject({ missingWorktreeBaseBranch: false, baseBranchForWorktree: undefined });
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
    expect(
      planComposerTurn({ ...running, phase: "connecting", dispatchMode: "queue" })
        .shouldQueueBehindActiveRun,
    ).toBe(true);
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

describe("hasThreadStartCheckpoint", () => {
  function projection(forkTargetThreadId: ThreadId | null) {
    const base = makeThreadProjectionFixture();
    const marker = (targetThreadId: ThreadId) => ({
      visibility: "synthetic",
      sourceThreadId: ThreadId.make("parent"),
      sourceItemId: TurnItemId.make(`turn-item:fork:${targetThreadId}`),
      item: { type: "fork", targetThreadId },
    });
    return {
      ...base,
      checkpoints: [
        {
          id: CheckpointId.make("start"),
          scopeId: CheckpointScopeId.make("root"),
          runId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          status: "ready",
        },
      ],
      visibleTurnItems: forkTargetThreadId === null ? [] : [marker(forkTargetThreadId)],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
  }

  it("treats the first local run as the thread start once this thread's fork marker is loaded", () => {
    const threadId = makeThreadProjectionFixture().thread.id;
    expect(hasThreadStartCheckpoint(projection(null), false)).toBe(true);
    expect(hasThreadStartCheckpoint(projection(threadId), true)).toBe(true);
    // Without our marker, or with only a parent's inherited marker, older local runs may be paged out.
    expect(hasThreadStartCheckpoint(projection(null), true)).toBe(false);
    expect(hasThreadStartCheckpoint(projection(ThreadId.make("parent")), true)).toBe(false);
    expect(hasThreadStartCheckpoint({ ...projection(threadId), checkpoints: [] }, true)).toBe(
      false,
    );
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
      checkpoints: [1, 2, 3].map((ordinal) => ({
        runId: run(ordinal).id,
        appRunOrdinal: ordinal,
        status: "ready",
      })),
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

  it.each([
    [false, "inline"],
    [true, "inline"],
    [true, "injected"],
  ] as const)(
    "offers conversation-only edit after the failed source run (delivered=%s, handoff=%s)",
    (delivered, handoffDelivery) => {
      const base = projection({ providerSessionId: ProviderSessionId.make("session") });
      const [a, b, c] = [base.runs[0]!, base.runs[1]!, base.runs[2]!];
      const handoffId = ContextHandoffId.make("handoff");
      const state: typeof base = {
        ...base,
        providerThreads: base.providerThreads.map((pt) => ({ ...pt, firstRunOrdinal: 2 })),
        runs: [
          { ...a, status: "failed", checkpointId: null, providerThreadId: otherProviderThreadId },
          { ...b, status: "completed", contextHandoffId: handoffId },
          { ...c, status: "completed" },
        ],
        providerTurns: base.providerTurns
          .filter(
            (turn) =>
              turn.runAttemptId !== b.activeAttemptId || turn.providerThreadId === providerThreadId,
          )
          .flatMap((turn) =>
            turn.runAttemptId === a.activeAttemptId
              ? delivered
                ? [{ ...turn, providerThreadId: otherProviderThreadId }]
                : []
              : [turn],
          ),
        checkpoints: [
          {
            ...base.checkpoints[0]!,
            id: CheckpointId.make("before-b"),
            scopeId: CheckpointScopeId.make("root"),
            runId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: null,
            status: "ready",
            conversationOnly: true,
          },
          ...base.checkpoints.slice(1),
        ],
        contextHandoffs: [
          {
            id: handoffId,
            threadId: base.thread.id,
            createdAt: base.updatedAt,
            updatedAt: base.updatedAt,
            createdByProviderInstanceId: null,
            summaryMessageId: null,
            summaryText: "",
            targetRunId: b.id,
            toProviderThreadId: providerThreadId,
            fromProviderThreadIds: [otherProviderThreadId],
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            delivery: { nativeThreadId: "native", status: handoffDelivery, itemIds: [] },
          },
        ],
      };
      const targets = deriveRevertTurnCountByUserMessageId({
        timelineEntries: state.runs.map((run) => {
          const id = MessageId.make(run.id);
          return {
            kind: "message",
            id,
            createdAt: now,
            message: {
              id,
              role: "user",
              runId: run.id,
              inputIntent: "turn_start",
              text: run.id,
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          };
        }),
        checkpoints: [],
        availableRevertTurnCounts: deriveAvailableRevertTurnCounts(state),
        threadStartCheckpointAvailable: true,
      });
      // Only an inline handoff can be resent after the server rewinds the provider conversation.
      expect(targets.get(MessageId.make(b.id))).toBe(handoffDelivery === "inline" ? 1 : undefined);
      expect(targets.get(MessageId.make(c.id))).toBe(2);
      const checkpoint = findRevertCheckpoint(state, 1);
      expect(checkpoint?.id).toBe("before-b");
      expect(
        rewindFileRestore({
          projection: state,
          checkpoint,
          taskFolder: { projectIsWorktree: false },
        }),
      ).toBeNull();
    },
  );

});

describe("withMessageContext", () => {
  const context = { records: [] } as unknown as NonNullable<
    Parameters<typeof withMessageContext>[0]["context"]
  >;

  it("sends the context inline", () => {
    expect(withMessageContext({ text: "hi", context })).toEqual({ text: "hi", context });
  });

  it("sends the text alone without context", () => {
    expect(withMessageContext({ text: "hi", context: undefined })).toEqual({ text: "hi" });
  });
});

describe("boundAttachmentIds", () => {
  it("prefers the uploaded id and falls back to the local one", () => {
    expect(
      boundAttachmentIds([{ id: "upload-1" }, {}], [{ id: "local-1" }, { id: "local-2" }]),
    ).toEqual(["upload-1", "local-2"]);
  });
});

describe("resolveProactiveTurnDiffAction", () => {
  const file = { path: "src/a.ts", kind: "modified", additions: 60, deletions: 0 };
  const repository = (files: ReadonlyArray<typeof file>) => ({
    scopeId: CheckpointScopeId.make("scope-api"),
    name: "api",
    repositoryPath: "/work/api",
    cwd: "/work/api",
    files,
    baselineMissing: files.length === 0,
  });

  it("opens for repository changes in a folder that is not a Git repository", () => {
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: { status: "missing", files: [], repositories: [repository([file])] },
        isGitRepo: false,
      }),
    ).toBe("open");
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: { status: "missing", files: [], repositories: [repository([])] },
        isGitRepo: false,
      }),
    ).toBe("ignore");
  });

  it("keeps waiting on a missing checkpoint and ignores a folder without Git", () => {
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: { status: "missing", files: [] },
        isGitRepo: true,
      }),
    ).toBe("defer");
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: { status: "ready", files: [file] },
        isGitRepo: false,
      }),
    ).toBe("ignore");
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: { status: "ready", files: [file] },
        isGitRepo: true,
      }),
    ).toBe("open");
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

  it("offers nothing without a provider session to rewind", () => {
    expect(deriveAvailableRevertTurnCounts(projection({ providerSessionId: null })).size).toBe(0);
    expect(deriveAvailableRevertTurnCounts(null).size).toBe(0);
  });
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
      name: "local copy of the runtime error",
      input: {
        ...base,
        localServerError: "Turn failed",
        runtimeError: "Turn failed",
        runtimeErrorSource: "item-1",
      },
      expected: {
        threadError: "Turn failed",
        sessionDismissal: { error: "Turn failed", source: "item-1" },
      },
    },
    {
      name: "local server error over a different runtime error",
      input: {
        ...base,
        localServerError: "Upload failed",
        runtimeError: "Turn failed",
        runtimeErrorSource: "item-1",
      },
      expected: { threadError: "Upload failed", sessionDismissal: null },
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

describe("snapshotComposerSend", () => {
  const contents = (prompt: string) => ({
    prompt,
    images: [],
    files: [],
    terminalContexts: [],
    sendableTerminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
  });

  it("keeps the first line's indentation when sending a multi-line message or restoring a reply", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(snapshotComposerSend(contents(`\n  \n${fragment}\n\n`)).messageText).toBe(fragment);
    expect(snapshotComposerSend(contents("  one line  ")).messageText).toBe("one line");

    const responseText = "Show me the body of the function.";
    const replyTo = responseContextRecord({
      citation: {
        version: 1,
        environmentId: EnvironmentId.make("local"),
        threadId: ThreadId.make("thread:reply"),
        messageId: MessageId.make("message:response"),
        text: responseText,
        start: 0,
        end: responseText.length,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item:response"),
      subagents: [],
    });
    const reference = formatInlineContextReference(responseContextReference(replyTo));
    const snapshot = snapshotComposerSend({ ...contents(`${reference} ${fragment}`), replyTo });
    expect(snapshot.draftText).toBe(fragment);
  });
});

describe("resolveProactiveSubagentsOfferRevision", () => {
  it("refreshes revision only when a new active subagent spawns while closed", () => {
    const base = {
      panelIsOpen: false,
      observedUserActionRevision: 1,
      currentUserActionRevision: 2,
    };
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        previousSubagentsKey: undefined,
        nextSubagentsKey: "a1",
        activeSubagentsKey: "a1",
      }),
    ).toBe(1);
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        previousSubagentsKey: "a1,a2",
        nextSubagentsKey: "a1,a2,thread:g1",
        activeSubagentsKey: "a1",
      }),
    ).toBe(1);
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        panelIsOpen: true,
        previousSubagentsKey: "a1",
        nextSubagentsKey: "a1,a2",
        activeSubagentsKey: "a1,a2",
      }),
    ).toBe(1);
    expect(
      resolveProactiveSubagentsOfferRevision({
        ...base,
        previousSubagentsKey: "a1",
        nextSubagentsKey: "a1,a2",
        activeSubagentsKey: "a1,a2",
      }),
    ).toBe(2);
  });
});

describe("resolveProactiveTurnDiffRevision", () => {
  const turn = RunId.make("turn-1");

  it.each([
    {
      name: "opens with the deferred revision once the checkpoint lands",
      deferral: { turnId: turn, revision: 1 },
      completedTurnId: turn,
      diffAction: "open",
      expected: { revision: 1, deferral: undefined },
    },
    {
      name: "starts the next turn from the current revision",
      deferral: { turnId: turn, revision: 1 },
      completedTurnId: RunId.make("turn-2"),
      diffAction: "open",
      expected: { revision: 2, deferral: undefined },
    },
  ] as const)("$name", ({ deferral, completedTurnId, diffAction, expected }) => {
    expect(
      resolveProactiveTurnDiffRevision({
        deferral,
        completedTurnId,
        diffAction,
        userActionRevision: 2,
      }),
    ).toEqual(expected);
  });
});

describe("deriveProactiveSubagentsKey", () => {
  it("excludes workflow member threads and idle descendants while tracking active nested children", () => {
    const workflowId = NodeId.make("wf-1");
    const memberId = ThreadId.make("member-1");
    expect(
      deriveProactiveSubagentsKey({
        subagents: [
          {
            id: workflowId,
            childThreadId: null,
            status: "running",
            workflow: {
              name: "Review",
              phases: [],
              agents: [{ index: 0, label: "Auditor", state: "running", childThreadId: memberId }],
            },
          },
        ],
        childSubagentShells: [
          { id: memberId, status: "running", activityRunStatus: "running" },
          { id: ThreadId.make("grandchild-idle"), status: "completed", activityRunStatus: null },
        ],
      }),
    ).toEqual({ key: "wf-1", activeKey: "wf-1" });
    expect(
      deriveProactiveSubagentsKey({
        subagents: [
          { id: workflowId, childThreadId: null, status: "running", workflow: undefined },
        ],
        childSubagentShells: [
          {
            id: ThreadId.make("grandchild-active"),
            status: "running",
            activityRunStatus: "running",
          },
        ],
      }),
    ).toEqual({ key: "thread:grandchild-active,wf-1", activeKey: "thread:grandchild-active,wf-1" });
  });

  it("groups follow-ups with their child's spawn record so they do not look like new subagents", () => {
    const childThreadId = ThreadId.make("child-1");
    const remoteChild = {
      environmentId: EnvironmentId.make("env-remote"),
      threadId: ThreadId.make("remote-thread"),
      label: "Remote",
    };
    const spawned = deriveProactiveSubagentsKey({
      subagents: [
        { id: NodeId.make("task-1"), childThreadId, status: "completed", workflow: undefined },
        {
          id: NodeId.make("remote-1"),
          childThreadId: null,
          remoteChild,
          status: "completed",
          workflow: undefined,
        },
      ],
      childSubagentShells: [],
    });
    const followedUp = deriveProactiveSubagentsKey({
      subagents: [
        { id: NodeId.make("task-1"), childThreadId, status: "completed", workflow: undefined },
        { id: NodeId.make("task-2"), childThreadId, status: "running", workflow: undefined },
        {
          id: NodeId.make("remote-1"),
          childThreadId: null,
          remoteChild,
          status: "completed",
          workflow: undefined,
        },
        {
          id: NodeId.make("remote-2"),
          childThreadId: null,
          remoteChild,
          status: "completed",
          workflow: undefined,
        },
      ],
      childSubagentShells: [],
    });
    expect(spawned.key).toBe("remote-1|remote:env-remote:remote-thread,task-1|thread:child-1");
    expect(followedUp).toEqual({
      key: "remote-1|remote-2|remote:env-remote:remote-thread,task-1|task-2|thread:child-1",
      activeKey: "task-1|task-2|thread:child-1",
    });
  });
});

describe("reconcileProjectedSubagent", () => {
  const settledAgent = {
    id: "agent-1",
    title: "Metrics Reviewer",
    model: "gemini-4-neon",
    status: "completed" as const,
    progress: null,
    result: "All metrics verified",
    error: null,
    startedAt: "2026-03-29T00:00:01.000Z",
    completedAt: "2026-03-29T00:00:10.000Z",
    updatedAt: "2026-03-29T00:00:10.000Z",
  };
  it("keeps same-run results and reconciles queued follow-up runs", () => {
    expect(
      reconcileProjectedSubagent(settledAgent, {
        status: "completed",
        latestRunRequestedAt: DateTime.makeUnsafe("2026-03-29T00:00:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-03-29T00:00:01.000Z"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-03-29T00:00:10.500Z"),
      }),
    ).toBe(settledAgent);
    const reconciled = reconcileProjectedSubagent(settledAgent, {
      status: "completed",
      latestRunRequestedAt: DateTime.makeUnsafe("2026-03-29T00:00:09.000Z"),
      latestRunStartedAt: DateTime.makeUnsafe("2026-03-29T00:00:12.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-03-29T00:00:20.000Z"),
    });
    expect(reconciled?.startedAt).toBe("2026-03-29T00:00:12.000Z");
    expect(reconciled?.completedAt).toBe("2026-03-29T00:00:20.000Z");
    expect(reconciled?.result).toBeNull();
  });
});
