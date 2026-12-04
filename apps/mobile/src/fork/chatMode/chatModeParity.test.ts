import {
  CHAT_THREAD_TAG,
  CommandId,
  EnvironmentId,
  isChatThread,
  MessageId,
  NodeId,
  type OrchestrationV2ProjectedTurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveComposerSendPresentation } from "../../features/threads/composerSendPresentation";
import { draftThreadShell } from "../../features/threads/draft-thread-shell";
import { createPendingTurnAppender } from "../../features/threads/pending-thread-feed";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import { buildThreadFeed, deriveThreadFeedPresentation } from "../../lib/threadActivity";
import { pendingThreadCreationShell } from "../../state/pending-thread-creation";
import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  type QueuedThreadMessage,
} from "../../state/thread-outbox-model";
import {
  resolveChatComposerSendPresentation,
  resolveChatFeedDisplay,
} from "./chatFeedPresentation";

const threadId = ThreadId.make("mobile-chat-thread");
const runId = RunId.make("run-1");
const nodeId = NodeId.make("node-1");

const baseStartTurnSpec = {
  projectId: ProjectId.make("project-1"),
  projectCwd: "/workspace/app",
  threadId: "relaunch-1",
  commandId: "cmd-1",
  messageId: "msg-1",
  createdAt: "2026-11-21T00:00:00.000Z",
  text: "Check logs",
  uploadedAttachments: [],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  workspaceMode: "local" as const,
  branch: null,
  worktreePath: null,
  startFromOrigin: false,
  worktreeBranchName: "",
};

describe("mobile Chat mode parity", () => {
  it("preserves Chat vs Classic mode when relaunching locally via isChatThread", () => {
    const chatRelaunch = buildProjectThreadStartTurnInput({
      ...baseStartTurnSpec,
      chat: isChatThread({ tags: [CHAT_THREAD_TAG] }),
    });
    expect(chatRelaunch.bootstrap.createThread.chat).toBe(true);

    const classicRelaunch = buildProjectThreadStartTurnInput({
      ...baseStartTurnSpec,
      chat: isChatThread({ tags: [] }),
    });
    expect(classicRelaunch.bootstrap.createThread.chat).toBe(false);
  });

  it("omits chat when spec.chat is undefined so pre-upgrade outbox entries stay Classic (#518)", () => {
    const preUpgrade = buildProjectThreadStartTurnInput(baseStartTurnSpec);
    expect("chat" in preUpgrade.bootstrap.createThread).toBe(false);
    expect(preUpgrade.bootstrap.createThread.chat).toBeUndefined();
  });

  it("round-trips creation.chat through the persisted thread outbox codec", () => {
    const queued: QueuedThreadMessage = {
      environmentId: EnvironmentId.make("env-1"),
      threadId,
      messageId: MessageId.make("msg-outbox"),
      commandId: CommandId.make("cmd-outbox"),
      text: "Start chat",
      attachments: [],
      creation: {
        projectId: ProjectId.make("project-1"),
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        chat: false,
      },
      createdAt: "2026-11-21T00:00:00.000Z",
    };

    const decoded = decodeQueuedThreadMessage(encodeQueuedThreadMessage(queued));
    expect(decoded.creation?.chat).toBe(false);
  });

  it("stamps t3:chat on pendingThreadCreationShell only when creation.chat is true (#521)", () => {
    const baseQueued: QueuedThreadMessage = {
      environmentId: EnvironmentId.make("env-1"),
      threadId,
      messageId: MessageId.make("msg-pending"),
      commandId: CommandId.make("cmd-pending"),
      text: "Hello",
      attachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project-1"),
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        chat: true,
      },
      createdAt: "2026-11-21T00:00:00.000Z",
    };

    const chatShell = pendingThreadCreationShell(baseQueued);
    expect(isChatThread(chatShell?.source)).toBe(true);

    const classicShell = pendingThreadCreationShell({
      ...baseQueued,
      creation: { ...baseQueued.creation!, chat: false },
    });
    expect(isChatThread(classicShell?.source)).toBe(false);

    const legacyShell = pendingThreadCreationShell({
      ...baseQueued,
      creation: {
        projectId: ProjectId.make("project-1"),
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
      },
    });
    expect(isChatThread(legacyShell?.source)).toBe(false);
  });

  it("propagates editedAt, image/file assistant attachments, and keeps multi-reply Chat turns unfolded", () => {
    const t0 = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-11-21T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-21T00:00:02.000Z");
    const editedAt = "2026-11-21T00:03:00.000Z";
    const items: OrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-u1"),
        item: {
          id: TurnItemId.make("item-u1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          startedAt: t0,
          updatedAt: t0,
          completedAt: t0,
          messageId: MessageId.make("u1"),
          text: "Send chart and report",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:chat-reply:1"),
        item: {
          id: TurnItemId.make("turn-item:chat-reply:1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 1,
          type: "assistant_message",
          status: "completed",
          startedAt: t1,
          updatedAt: t1,
          completedAt: t1,
          messageId: MessageId.make("chat-reply:1"),
          text: "First reply",
          attachments: [
            {
              type: "image",
              id: "img-1",
              name: "chart.png",
              mimeType: "image/png",
              sizeBytes: 120,
            },
          ],
          streaming: false,
          editedAt,
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:chat-reply:2"),
        item: {
          id: TurnItemId.make("turn-item:chat-reply:2"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 2,
          type: "assistant_message",
          status: "completed",
          startedAt: t2,
          updatedAt: t2,
          completedAt: t2,
          messageId: MessageId.make("chat-reply:2"),
          text: "Second reply",
          attachments: [
            {
              type: "file",
              id: "file-1",
              name: "report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 512,
            },
          ],
          streaming: false,
        },
      },
    ];

    const feed = buildThreadFeed(items);

    const presented = deriveThreadFeedPresentation(
      feed,
      {
        runId,
        status: "completed",
        startedAt: "2026-11-21T00:00:00.000Z",
        completedAt: "2026-11-21T00:00:02.000Z",
      },
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "zen", revealedMessageId: null, chatPresentation: true },
    );

    expect(presented.some((entry) => entry.type === "run-fold")).toBe(false);
    const assistantMessages = presented
      .filter(
        (entry): entry is Extract<(typeof presented)[number], { type: "message" }> =>
          entry.type === "message" && entry.message.role === "assistant",
      )
      .map((entry) => entry.message);
    expect(assistantMessages.map((msg) => msg.text)).toEqual(["First reply", "Second reply"]);
    expect(assistantMessages[0]?.editedAt).toBe(editedAt);
    expect(assistantMessages[0]?.attachments).toHaveLength(1);
    expect(assistantMessages[1]?.attachments).toHaveLength(1);
  });

  it("keeps completed error, pending approval_request, and unanswered user_input_request under Zen in Chat mode (#524)", () => {
    const t0 = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-11-21T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-21T00:00:02.000Z");
    const t3 = DateTime.makeUnsafe("2026-11-21T00:00:03.000Z");

    const items: OrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-u1"),
        item: {
          id: TurnItemId.make("item-u1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          startedAt: t0,
          updatedAt: t0,
          completedAt: t0,
          messageId: MessageId.make("u1"),
          text: "Deploy release",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-err"),
        item: {
          id: TurnItemId.make("item-err"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 1,
          type: "error",
          status: "completed",
          startedAt: t1,
          updatedAt: t1,
          completedAt: t1,
          failure: {
            class: "provider_error",
            code: "provider_error",
            message: "Tool execution timed out",
            retryable: false,
          },
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-approval"),
        item: {
          id: TurnItemId.make("item-approval"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 2,
          type: "approval_request",
          status: "pending",
          startedAt: t2,
          updatedAt: t2,
          completedAt: null,
          requestId: RuntimeRequestId.make("req-approval-1"),
          requestKind: "command",
          prompt: "Allow running deploy script?",
        },
      },
      {
        position: 3,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-input"),
        item: {
          id: TurnItemId.make("item-input"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 3,
          type: "user_input_request",
          status: "pending",
          startedAt: t3,
          updatedAt: t3,
          completedAt: null,
          requestId: RuntimeRequestId.make("req-input-1"),
          questions: [],
        },
      },
    ];

    const activeRun = {
      runId,
      status: "running" as const,
      startedAt: "2026-11-21T00:00:00.000Z",
      completedAt: null,
    };
    const [userItem, errorItem, approvalItem, userInputItem] = items;

    for (const [item, expectedType] of [
      [errorItem!, "error"],
      [approvalItem!, "approval_request"],
      [userInputItem!, "user_input_request"],
    ] as const) {
      const feed = buildThreadFeed([userItem!, item]);
      const chatPresented = deriveThreadFeedPresentation(
        feed,
        activeRun,
        new Set(),
        new Set(),
        "2026-11-21T00:00:00.000Z",
        false,
        undefined,
        { toolCallVisibility: "zen", revealedMessageId: null, chatPresentation: true },
      );
      const chatActivityTypes = chatPresented
        .filter(
          (entry): entry is Extract<(typeof chatPresented)[number], { type: "activity-group" }> =>
            entry.type === "activity-group",
        )
        .flatMap((entry) => entry.activities.map((activity) => activity.projectedItem.item.type));
      expect(chatActivityTypes).toContain(expectedType);

      const classicZenPresented = deriveThreadFeedPresentation(
        feed,
        activeRun,
        new Set(),
        new Set(),
        "2026-11-21T00:00:00.000Z",
        false,
        undefined,
        { toolCallVisibility: "zen", revealedMessageId: null, chatPresentation: false },
      );
      const classicActivityTypes = classicZenPresented
        .filter(
          (
            entry,
          ): entry is Extract<(typeof classicZenPresented)[number], { type: "activity-group" }> =>
            entry.type === "activity-group",
        )
        .flatMap((entry) => entry.activities.map((activity) => activity.projectedItem.item.type));
      expect(classicActivityTypes).not.toContain(expectedType);
    }
  });

  it("normalizes Chat feed display to showAll without run folds while leaving Classic untouched", () => {
    expect(
      resolveChatFeedDisplay({
        toolCallVisibility: "zen",
        revealedMessageId: null,
        chatPresentation: true,
      }),
    ).toEqual({
      toolCallVisibility: "showAll",
      revealedMessageId: null,
      allowRunFolds: false,
    });

    expect(
      resolveChatFeedDisplay({
        toolCallVisibility: "zen",
        revealedMessageId: MessageId.make("m-1"),
        chatPresentation: false,
      }),
    ).toEqual({
      toolCallVisibility: "zen",
      revealedMessageId: MessageId.make("m-1"),
      allowRunFolds: true,
    });
  });

  it("keeps completed error standalone when adjacent to tools or requests and out of settled folds (#582)", () => {
    const t0 = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-11-21T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-21T00:00:02.000Z");
    const t3 = DateTime.makeUnsafe("2026-11-21T00:00:03.000Z");
    const items: OrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-user-err"),
        item: {
          id: TurnItemId.make("item-user-err"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          startedAt: t0,
          updatedAt: t0,
          completedAt: t0,
          messageId: MessageId.make("u-err"),
          text: "Run check",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-cmd-adj"),
        item: {
          id: TurnItemId.make("item-cmd-adj"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 1,
          type: "command_execution",
          status: "completed",
          startedAt: t1,
          updatedAt: t1,
          completedAt: t1,
          input: "pnpm test",
          output: "ok",
          exitCode: 0,
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-completed-err"),
        item: {
          id: TurnItemId.make("item-completed-err"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 2,
          type: "error",
          status: "completed",
          startedAt: t2,
          updatedAt: t2,
          completedAt: t2,
          failure: {
            class: "provider_error",
            message: "Transient tool warning",
            code: null,
            retryable: true,
          },
        },
      },
      {
        position: 3,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-reply-err"),
        item: {
          id: TurnItemId.make("item-reply-err"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 3,
          type: "assistant_message",
          status: "completed",
          startedAt: t3,
          updatedAt: t3,
          completedAt: t3,
          messageId: MessageId.make("a-err"),
          text: "Done",
          attachments: [],
          streaming: false,
        },
      },
    ];

    const feed = buildThreadFeed(items);
    const settledRun = {
      runId,
      status: "completed" as const,
      startedAt: "2026-11-21T00:00:00.000Z",
      completedAt: "2026-11-21T00:00:03.000Z",
    };

    // Chat mode with Zen preference: completed error is standalone, never collapsed into work-toggle.
    const chatPresented = deriveThreadFeedPresentation(
      feed,
      settledRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "zen", revealedMessageId: null, chatPresentation: true },
    );
    expect(chatPresented.some((entry) => entry.type === "work-toggle")).toBe(false);
    expect(
      chatPresented.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((a) => a.projectedItem.item.type === "error"),
      ),
    ).toBe(true);

    // Classic settled run: completed error stays out of the "Worked for" fold too.
    const classicPresented = deriveThreadFeedPresentation(
      feed,
      settledRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, chatPresentation: false },
    );
    expect(classicPresented.some((entry) => entry.type === "run-fold")).toBe(true);
    expect(
      classicPresented.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((a) => a.projectedItem.item.type === "error"),
      ),
    ).toBe(true);
  });

  it("omits liveFold and pending-fold chrome in Chat mode while keeping Thinking and Sending rows (U5 / 2A)", () => {
    const t0 = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
    const activeRun = {
      runId,
      status: "running" as const,
      startedAt: "2026-11-21T00:00:00.000Z",
      completedAt: null,
    };
    const feed = buildThreadFeed([
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-u-active"),
        item: {
          id: TurnItemId.make("item-u-active"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          startedAt: t0,
          updatedAt: t0,
          completedAt: t0,
          messageId: MessageId.make("u-active"),
          text: "Investigate",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
      },
    ]);

    const chatActive = deriveThreadFeedPresentation(
      feed,
      activeRun,
      new Set(),
      new Set(),
      "2026-11-21T00:00:00.000Z",
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, chatPresentation: true },
    );
    expect(chatActive.some((entry) => entry.type === "run-fold")).toBe(false);
    expect(chatActive.some((entry) => entry.type === "thinking")).toBe(true);

    const classicActive = deriveThreadFeedPresentation(
      feed,
      activeRun,
      new Set(),
      new Set(),
      "2026-11-21T00:00:00.000Z",
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, chatPresentation: false },
    );
    expect(classicActive.some((entry) => entry.type === "run-fold")).toBe(true);

    const appendPendingTurn = createPendingTurnAppender();
    const pendingEntry = {
      type: "message" as const,
      id: "msg-pending-1",
      createdAt: "2026-11-21T00:00:05.000Z",
      pendingMessage: {
        environmentId: EnvironmentId.make("env-1"),
        threadId,
        messageId: MessageId.make("msg-pending-1"),
        commandId: CommandId.make("cmd-pending-1"),
        text: "Hello",
        attachments: [],
        createdAt: "2026-11-21T00:00:05.000Z",
      },
      acknowledged: false,
      message: {
        id: MessageId.make("msg-pending-1"),
        role: "user" as const,
        text: "Hello",
        attachments: [],
        createdAt: "2026-11-21T00:00:05.000Z",
        updatedAt: "2026-11-21T00:00:05.000Z",
        runId: null,
        streaming: false,
        visibility: "local" as const,
        sourceThreadId: threadId,
      },
    };
    const chatPending = appendPendingTurn([pendingEntry], { zen: true });
    expect(chatPending.some((entry) => entry.type === "pending-fold")).toBe(false);
    expect(chatPending.some((entry) => entry.type === "thinking")).toBe(true);
  });

  it("filters compaction and run_interrupt_result rows in Chat mode while keeping Classic rows", () => {
    const t0 = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-11-21T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-21T00:00:02.000Z");
    const t3 = DateTime.makeUnsafe("2026-11-21T00:00:03.000Z");
    const items: OrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-compact-cmd"),
        item: {
          id: TurnItemId.make("item-compact-cmd"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          startedAt: t0,
          updatedAt: t0,
          completedAt: t0,
          messageId: MessageId.make("u-compact"),
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-compact-1"),
        item: {
          id: TurnItemId.make("item-compact-1"),
          threadId,
          runId: RunId.make("run-2"),
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 1,
          type: "compaction",
          status: "completed",
          driver: null,
          startedAt: t1,
          updatedAt: t1,
          completedAt: t1,
          summary: "Context compacted",
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-int-res"),
        item: {
          id: TurnItemId.make("item-int-res"),
          threadId,
          runId: RunId.make("run-3"),
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 2,
          type: "run_interrupt_result",
          status: "completed",
          startedAt: t2,
          updatedAt: t2,
          completedAt: t2,
          message: "Stopped",
        },
      },
      {
        position: 3,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-reply"),
        item: {
          id: TurnItemId.make("item-reply"),
          threadId,
          runId: RunId.make("run-3"),
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 3,
          type: "assistant_message",
          status: "completed",
          startedAt: t3,
          updatedAt: t3,
          completedAt: t3,
          messageId: MessageId.make("a-1"),
          text: "Visible reply",
          attachments: [],
          streaming: false,
        },
      },
    ];

    const feed = buildThreadFeed(items);
    const settledRun = {
      runId: RunId.make("run-3"),
      status: "completed" as const,
      startedAt: "2026-11-21T00:00:00.000Z",
      completedAt: "2026-11-21T00:00:03.000Z",
    };

    const chatPresented = deriveThreadFeedPresentation(
      feed,
      settledRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, chatPresentation: true },
    );
    expect(chatPresented).toHaveLength(1);
    expect(chatPresented[0]?.type).toBe("message");

    const activeCompactRun = {
      runId: RunId.make("run-compact"),
      status: "running" as const,
      startedAt: "2026-11-21T00:00:00.000Z",
      completedAt: null,
    };
    const activeCompactFeed = buildThreadFeed([
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-compact-cmd"),
        item: {
          id: TurnItemId.make("item-compact-cmd"),
          threadId,
          runId: RunId.make("run-compact"),
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          startedAt: t0,
          updatedAt: t0,
          completedAt: t0,
          messageId: MessageId.make("u-compact"),
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
      },
    ]);
    const chatActiveCompactPresented = deriveThreadFeedPresentation(
      activeCompactFeed,
      activeCompactRun,
      new Set(),
      new Set(),
      "2026-11-21T00:00:00.000Z",
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, chatPresentation: true },
    );
    expect(chatActiveCompactPresented.some((entry) => entry.type === "thinking")).toBe(true);

    const classicPresented = deriveThreadFeedPresentation(
      feed,
      settledRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, chatPresentation: false },
    );
    expect(classicPresented.length).toBeGreaterThan(1);
    expect(
      classicPresented.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((a) => a.projectedItem.item.type === "compaction"),
      ),
    ).toBe(true);
    expect(
      classicPresented.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((a) => a.projectedItem.item.type === "run_interrupt_result"),
      ),
    ).toBe(true);
  });

  it("simplifies composer send presentation via resolveChatComposerSendPresentation and tags Chat drafts (U1, #626)", () => {
    const chatDraft = draftThreadShell({
      environmentId: EnvironmentId.make("env-1"),
      threadId,
      projectId: ProjectId.make("project-1"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-11-21T00:00:00.000Z",
      chat: true,
    });
    expect(isChatThread(chatDraft.source)).toBe(true);

    const classicDraft = draftThreadShell({
      environmentId: EnvironmentId.make("env-1"),
      threadId,
      projectId: ProjectId.make("project-1"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-11-21T00:00:00.000Z",
      chat: false,
    });
    expect(isChatThread(classicDraft.source)).toBe(false);

    const chatSend = resolveChatComposerSendPresentation(
      true,
      resolveComposerSendPresentation({
        editingQueuedMessage: false,
        running: true,
        canSteer: true,
        followUpBehavior: "steer",
        deliveryDeferred: false,
      }),
      false,
    );
    expect(chatSend).toEqual({
      label: "Send",
      icon: "arrow.up",
      action: "steer",
      alternate: null,
      offersFollowUpChoice: false,
    });

    const chatDeferredIdleSend = resolveChatComposerSendPresentation(
      isChatThread(chatDraft.source),
      resolveComposerSendPresentation({
        editingQueuedMessage: false,
        running: false,
        canSteer: true,
        followUpBehavior: "steer",
        deliveryDeferred: true,
      }),
      false,
    );
    expect(chatDeferredIdleSend).toEqual({
      label: "Send",
      icon: "arrow.up",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    });

    const chatQueuedEditSend = resolveChatComposerSendPresentation(
      true,
      resolveComposerSendPresentation({
        editingQueuedMessage: true,
        running: true,
        canSteer: true,
        followUpBehavior: "steer",
        deliveryDeferred: true,
      }),
      true,
    );
    expect(chatQueuedEditSend).toEqual({
      label: "Update queued message",
      icon: "checkmark",
      action: null,
      alternate: null,
      offersFollowUpChoice: false,
    });

    const classicSend = resolveChatComposerSendPresentation(
      isChatThread(classicDraft.source),
      resolveComposerSendPresentation({
        editingQueuedMessage: false,
        running: true,
        canSteer: true,
        followUpBehavior: "steer",
        deliveryDeferred: false,
      }),
      false,
    );
    expect(classicSend).toEqual({
      label: "Steer",
      icon: "arrow.turn.left.up",
      action: "steer",
      alternate: "queue",
      offersFollowUpChoice: true,
    });
  });
});
