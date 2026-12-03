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
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  type QueuedThreadMessage,
} from "../state/thread-outbox-model";
import { buildProjectThreadStartTurnInput } from "./projectThreadStartTurn";
import { buildThreadFeed, deriveThreadFeedPresentation } from "./threadActivity";

const threadId = ThreadId.make("mobile-chat-thread");
const runId = RunId.make("run-1");
const nodeId = NodeId.make("node-1");

describe("mobile Chat mode parity", () => {
  it("preserves Chat vs Classic mode when relaunching locally via isChatThread", () => {
    const baseSpec = {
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

    const chatRelaunch = buildProjectThreadStartTurnInput({
      ...baseSpec,
      chat: isChatThread({ tags: [CHAT_THREAD_TAG] }),
    });
    expect(chatRelaunch.bootstrap.createThread.chat).toBe(true);

    const classicRelaunch = buildProjectThreadStartTurnInput({
      ...baseSpec,
      chat: isChatThread({ tags: [] }),
    });
    expect(classicRelaunch.bootstrap.createThread.chat).toBe(false);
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
});
