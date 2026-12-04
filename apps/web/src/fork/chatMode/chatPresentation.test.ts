import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type ChatPresentationPolicy,
  hideEmptyAssistantBody,
  resolveChatModeCanvasModel,
  resolveChatPresentationPolicy,
} from "./chatPresentation";
import { deriveMessagesTimelineRows } from "../../components/chat/MessagesTimeline.logic";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  type TimelineAttempt,
  type TimelineEntry,
} from "../../session-logic";

const threadId = ThreadId.make("chat-thread-1");
const run1 = RunId.make("run-1");
const node1 = NodeId.make("node-1");

function ts(second: number) {
  return DateTime.makeUnsafe(`2026-11-21T00:00:${String(second).padStart(2, "0")}.000Z`);
}

function projected(
  position: number,
  item: OrchestrationV2TurnItem,
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  };
}

function userItem(
  ordinal: number,
  id: string,
  text: string,
  inputIntent: "turn_start" | "steer" = "turn_start",
): OrchestrationV2TurnItem {
  const time = ts(ordinal);
  return {
    id: TurnItemId.make(`item-${id}`),
    threadId,
    runId: run1,
    nodeId: node1,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    ordinal,
    type: "user_message",
    status: "completed",
    startedAt: time,
    updatedAt: time,
    completedAt: time,
    messageId: MessageId.make(id),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    inputIntent,
  };
}

function chatReplyItem(
  ordinal: number,
  key: string,
  text: string,
  editedAt?: string,
): OrchestrationV2TurnItem {
  const time = ts(ordinal);
  return {
    id: TurnItemId.make(`turn-item:chat-reply:${key}`),
    threadId,
    runId: run1,
    nodeId: node1,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    ordinal,
    type: "assistant_message",
    status: "completed",
    startedAt: time,
    updatedAt: time,
    completedAt: time,
    messageId: MessageId.make(`chat-reply:${key}`),
    text,
    attachments: [],
    streaming: false,
    ...(editedAt === undefined ? {} : { editedAt }),
  };
}

describe("Chat timeline presentation", () => {
  it("flows editedAt from assistant_message turn items into ChatMessage", () => {
    const editedAt = "2026-11-21T00:05:00.000Z";
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(0, "u1", "Hello")),
        projected(1, chatReplyItem(1, "r1", "Updated reply", editedAt)),
      ],
      optimisticMessages: [],
    });
    const reply = entries[1];
    expect(reply?.kind).toBe("message");
    if (reply?.kind === "message") {
      expect(reply.message.editedAt).toBe(editedAt);
    }
  });

  it("keeps multi-reply turns and steered superseded attempts unfolded, visible, and forkable in Chat mode", () => {
    const supersededAttempt: TimelineAttempt = {
      id: RunAttemptId.make("attempt-1"),
      runId: run1,
      attemptOrdinal: 1,
      rootNodeId: node1,
      status: "superseded",
      completedAt: ts(3),
    };
    const entries: TimelineEntry[] = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(0, "u1", "Start work")),
        projected(1, chatReplyItem(1, "r1", "First reply")),
        projected(2, chatReplyItem(2, "r2", "Second reply")),
        projected(3, userItem(3, "u2", "Steer direction", "steer")),
        projected(4, chatReplyItem(4, "r3", "Third reply after steer")),
      ],
      optimisticMessages: [],
    }).map((entry, index) => (index === 1 ? { ...entry, attempt: supersededAttempt } : entry));

    const chatRows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: true,
      toolCallVisibility: "zen",
      chatPresentation: true,
      latestRun: {
        runId: run1,
        status: "completed",
        startedAt: "2026-11-21T00:00:00.000Z",
        completedAt: "2026-11-21T00:00:05.000Z",
      },
    });

    expect(chatRows.some((row) => row.kind === "turn-fold" || row.kind === "attempt-fold")).toBe(
      false,
    );
    const assistantRows = chatRows.filter(
      (row): row is Extract<(typeof chatRows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );
    expect(assistantRows.map((row) => row.message.text)).toEqual([
      "First reply",
      "Second reply",
      "Third reply after steer",
    ]);
    expect(assistantRows.every((row) => row.showAssistantMeta)).toBe(true);
    expect(assistantRows.every((row) => row.projectedItem?.item.runId === run1)).toBe(true);
    expect(assistantRows.map((row) => row.followsAgentMessage === true)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("suppresses inline working/thinking rows in Chat mode while keeping Classic unchanged", () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(0, "u1", "Run check")),
        projected(1, chatReplyItem(1, "r1", "Progress update")),
      ],
      optimisticMessages: [],
    });

    const common = {
      timelineEntries: entries,
      isWorking: true,
      activeTurnStartedAt: "2026-11-21T00:00:00.000Z",
      runningRunId: run1,
      latestRun: {
        runId: run1,
        status: "running" as const,
        startedAt: "2026-11-21T00:00:00.000Z",
        completedAt: null,
      },
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    const chatRows = deriveMessagesTimelineRows({ ...common, chatPresentation: true });
    expect(chatRows.some((row) => row.kind === "working" || row.kind === "thinking")).toBe(false);
    const chatReply = chatRows.find(
      (row) => row.kind === "message" && row.message.role === "assistant",
    );
    expect(chatReply?.kind === "message" && chatReply.showAssistantMeta).toBe(true);
    expect(chatReply?.kind === "message" && chatReply.assistantCopyStreaming).toBe(false);

    const classicRows = deriveMessagesTimelineRows({ ...common, chatPresentation: false });
    expect(classicRows.some((row) => row.kind === "thinking")).toBe(true);
  });

  it("centralizes visibility, fold, working-row, chrome, and assistant-meta rules in resolveChatPresentationPolicy (#516, #522)", () => {
    const classic: ChatPresentationPolicy = resolveChatPresentationPolicy(false);
    const chat: ChatPresentationPolicy = resolveChatPresentationPolicy(true);

    expect(classic.active).toBe(false);
    expect(classic.hidesWorkingRow).toBe(false);
    expect(classic.disableFolds).toBe(false);
    expect(classic.showUserIntentMarker).toBe(true);
    expect(classic.showUserProjectedStatus).toBe(true);
    expect(classic.showSystemAttribution).toBe(true);
    expect(classic.showUserRevertAction).toBe(true);
    expect(classic.showUserPromptLinkAction).toBe(true);
    expect(classic.showAssistantStatusBadge).toBe(true);
    expect(classic.showAssistantForkAction).toBe(true);
    expect(classic.showActiveTurnDispatchChrome).toBe(true);
    expect(classic.showPermissions).toBe(true);
    expect(classic.detailsCardPopoverOnly).toBe(false);
    expect(classic.effectiveVisibility("zen")).toBe("zen");
    expect(classic.effectiveVisibility(undefined)).toBe("showAll");

    expect(chat.active).toBe(true);
    expect(chat.hidesWorkingRow).toBe(true);
    expect(chat.disableFolds).toBe(true);
    expect(chat.showUserIntentMarker).toBe(false);
    expect(chat.showUserProjectedStatus).toBe(false);
    expect(chat.showSystemAttribution).toBe(false);
    expect(chat.showUserRevertAction).toBe(false);
    expect(chat.showUserPromptLinkAction).toBe(false);
    expect(chat.showAssistantStatusBadge).toBe(false);
    expect(chat.showAssistantForkAction).toBe(false);
    expect(chat.showActiveTurnDispatchChrome).toBe(false);
    expect(chat.showPermissions).toBe(false);
    expect(chat.detailsCardPopoverOnly).toBe(true);
    expect(chat.effectiveVisibility("zen")).toBe("showAll");

    expect(
      chat.assistantMeta({
        isAssistant: true,
        isTerminal: false,
        streaming: false,
        responseInProgress: true,
      }),
    ).toEqual({
      showMeta: true,
      showCopy: true,
      copyStreaming: false,
    });

    expect(
      chat.assistantMeta({
        isAssistant: true,
        isTerminal: false,
        streaming: false,
        responseInProgress: false,
      }),
    ).toEqual({
      showMeta: true,
      showCopy: true,
      copyStreaming: false,
    });

    expect(
      classic.assistantMeta({
        isAssistant: true,
        isTerminal: true,
        streaming: false,
        responseInProgress: false,
      }),
    ).toEqual({
      showMeta: true,
      showCopy: true,
      copyStreaming: false,
    });

    expect(
      hideEmptyAssistantBody("", {
        attachments: [
          {
            type: "image",
            id: "img-1",
            name: "a.png",
            mimeType: "image/png",
            sizeBytes: 12,
          },
        ],
      }),
    ).toBe(true);
    expect(hideEmptyAssistantBody("Caption", { attachments: [] })).toBe(false);
    expect(hideEmptyAssistantBody("", { attachments: [] })).toBe(false);
  });

  it("keeps the standalone worktree setup card visible in Chat mode while background setup runs after agent start (#513)", () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [projected(0, userItem(0, "u1", "Start in worktree"))],
      optimisticMessages: [],
    });
    const worktreeSetup: WorktreeSetupSnapshot = {
      threadId,
      phase: "running",
      startedAt: "2026-11-21T00:00:00.000Z",
      endedAt: null,
      branch: "feat/chat-setup",
      baseRef: "main",
      worktreePath: "/tmp/worktree-setup",
      error: null,
      sequence: 1,
      setupScript: {
        name: "install",
        command: "pnpm install",
        terminalId: "term-setup",
      },
      stages: [
        {
          id: "setup-script",
          status: "running",
          startedAt: "2026-11-21T00:00:00.000Z",
          endedAt: null,
          percent: null,
          detail: null,
          tail: [],
        },
        {
          id: "agent",
          status: "done",
          startedAt: "2026-11-21T00:00:00.000Z",
          endedAt: "2026-11-21T00:00:01.000Z",
          percent: null,
          detail: null,
          tail: [],
        },
      ],
    };

    const common = {
      timelineEntries: entries,
      isWorking: true,
      activeTurnStartedAt: "2026-11-21T00:00:01.000Z",
      runningRunId: run1,
      latestRun: {
        runId: run1,
        status: "running" as const,
        startedAt: "2026-11-21T00:00:01.000Z",
        completedAt: null,
      },
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      worktreeSetup,
    };

    const chatRows = deriveMessagesTimelineRows({ ...common, chatPresentation: true });
    expect(chatRows.some((row) => row.kind === "working")).toBe(false);
    expect(chatRows.find((row) => row.kind === "worktree-setup")).toMatchObject({
      kind: "worktree-setup",
      snapshot: worktreeSetup,
      embedded: true,
    });

    const classicRows = deriveMessagesTimelineRows({ ...common, chatPresentation: false });
    expect(classicRows.some((row) => row.kind === "working")).toBe(true);
    expect(classicRows.some((row) => row.kind === "worktree-setup")).toBe(false);
  });

  it("suppresses context-compaction and run-interrupt rows in Chat mode while keeping Classic unchanged", () => {
    const compactionItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-compact-1"),
      threadId,
      runId: run1,
      nodeId: node1,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: null,
      ordinal: 2,
      type: "compaction",
      status: "completed",
      driver: null,
      startedAt: ts(2),
      updatedAt: ts(2),
      completedAt: ts(2),
      summary: "Context compacted",
    };
    const interruptRequest: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-int-req"),
      threadId,
      runId: run1,
      nodeId: node1,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: null,
      ordinal: 3,
      type: "run_interrupt_request",
      status: "completed",
      startedAt: ts(3),
      updatedAt: ts(3),
      completedAt: ts(3),
      message: "Stopping",
    };
    const interruptResult: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-int-res"),
      threadId,
      runId: run1,
      nodeId: node1,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: null,
      ordinal: 4,
      type: "run_interrupt_result",
      status: "completed",
      startedAt: ts(4),
      updatedAt: ts(4),
      completedAt: ts(4),
      message: "Stopped",
    };

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(0, "u1", "Hello")),
        projected(1, chatReplyItem(1, "r1", "First reply")),
        projected(2, compactionItem),
        projected(3, interruptRequest),
        projected(4, interruptResult),
        projected(5, chatReplyItem(5, "r2", "Second reply")),
      ],
      optimisticMessages: [],
    });

    const common = {
      timelineEntries: entries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      latestRun: {
        runId: run1,
        status: "completed" as const,
        startedAt: "2026-11-21T00:00:00.000Z",
        completedAt: "2026-11-21T00:00:05.000Z",
      },
    };

    const chatRows = deriveMessagesTimelineRows({ ...common, chatPresentation: true });
    expect(chatRows.some((row) => row.kind === "context-compaction")).toBe(false);
    expect(
      chatRows.some(
        (row) =>
          row.kind === "event" &&
          (row.projectedItem.item.type === "run_interrupt_request" ||
            row.projectedItem.item.type === "run_interrupt_result"),
      ),
    ).toBe(false);
    const chatReplies = chatRows.filter(
      (row): row is Extract<(typeof chatRows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );
    expect(chatReplies.map((row) => row.followsAgentMessage === true)).toEqual([false, true]);

    const classicRows = deriveMessagesTimelineRows({ ...common, chatPresentation: false });
    expect(classicRows.some((row) => row.kind === "context-compaction")).toBe(true);
    expect(
      classicRows.some(
        (row) => row.kind === "event" && row.projectedItem.item.type === "run_interrupt_result",
      ),
    ).toBe(true);
  });

  it("resets AgentMessageDivider adjacency across non-message rows such as error banners (A3)", () => {
    const errorItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-err-1"),
      threadId,
      runId: run1,
      nodeId: node1,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: "Error",
      ordinal: 2,
      type: "error",
      status: "failed",
      startedAt: ts(2),
      updatedAt: ts(2),
      completedAt: ts(2),
      failure: {
        class: "provider_error",
        message: "Tool execution failed",
        code: null,
        retryable: null,
      },
    };

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(0, "u1", "Hello")),
        projected(1, chatReplyItem(1, "r1", "Before error")),
        projected(2, errorItem),
        projected(3, chatReplyItem(3, "r2", "After error")),
      ],
      optimisticMessages: [],
    });

    const chatRows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      chatPresentation: true,
      latestRun: {
        runId: run1,
        status: "completed",
        startedAt: "2026-11-21T00:00:00.000Z",
        completedAt: "2026-11-21T00:00:05.000Z",
      },
    });

    expect(chatRows.some((row) => row.kind === "work")).toBe(true);
    const chatReplies = chatRows.filter(
      (row): row is Extract<(typeof chatRows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );
    expect(chatReplies.map((row) => row.followsAgentMessage === true)).toEqual([false, false]);
  });

  it("forces the details card into popover-only mode on Chat surfaces while preserving preferred card width and pre-layout preview placement", () => {
    const ref = { environmentId: EnvironmentId.make("env-1"), threadId };
    const wide = {
      width: 1400,
      narrowestWidth: 1400,
      height: 900,
      padding: 48,
      maxChatWidth: 768,
      maxHtmlPreviewWidth: 768,
      minChatWidth: 640,
      detailsCardWidth: 280,
      composerHeight: 180,
      timelineGutter: 0,
      findBar: null,
    };

    const chatCanvas = resolveChatModeCanvasModel({
      measurements: wide,
      detailsCardMeasurement: { threadRef: ref, width: 280, fullContentHeight: 320 },
      threadRef: ref,
      preview: null,
      detailsCardInlineOpen: true,
      detailsCardPopoverOnly: resolveChatPresentationPolicy(true).detailsCardPopoverOnly,
    });
    expect(chatCanvas.detailsCardPlacement).toBeNull();
    expect(chatCanvas.detailsCardMode).toBe("popover");
    expect(chatCanvas.preferredDetailsCard?.width).toBe(280);

    const classicCanvas = resolveChatModeCanvasModel({
      measurements: wide,
      detailsCardMeasurement: { threadRef: ref, width: 280, fullContentHeight: 320 },
      threadRef: ref,
      preview: null,
      detailsCardInlineOpen: true,
      detailsCardPopoverOnly: resolveChatPresentationPolicy(false).detailsCardPopoverOnly,
    });
    expect(classicCanvas.detailsCardPlacement).not.toBeNull();
    expect(classicCanvas.detailsCardMode).toBe("inline");
    expect(classicCanvas.preferredDetailsCard?.width).toBe(280);

    // Pre-layout: Chat mode does not reserve inline details-card space against floating previews.
    const preview = {
      key: "browser:one",
      width: 320,
      position: { x: 760, y: 150 },
      lastInteraction: "drag" as const,
      source: { width: 1600, height: 1000 },
    };
    const compact = { ...wide, width: 1100, narrowestWidth: 1100, height: 300 };
    const chatWithPreview = resolveChatModeCanvasModel({
      measurements: compact,
      detailsCardMeasurement: { threadRef: ref, width: 280, fullContentHeight: 400 },
      threadRef: ref,
      preview,
      detailsCardInlineOpen: true,
      detailsCardPopoverOnly: true,
    });
    const classicClosedWithPreview = resolveChatModeCanvasModel({
      measurements: compact,
      detailsCardMeasurement: { threadRef: ref, width: 280, fullContentHeight: 400 },
      threadRef: ref,
      preview,
      detailsCardInlineOpen: false,
      detailsCardPopoverOnly: false,
    });
    expect(chatWithPreview.layout.overlapsDetailsCard).toBe(false);
    expect(chatWithPreview.layout).toEqual(classicClosedWithPreview.layout);
  });
});
