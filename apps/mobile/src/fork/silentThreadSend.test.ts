import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  MessageId,
  NodeId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RunId,
  silentTriggerMessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { buildThreadFeed, deriveThreadFeedPresentation } from "../lib/threadActivity";

const threadId = ThreadId.make("mobile-silent-thread");
const run1 = RunId.make("run-1");
const run2 = RunId.make("run-2");
const node1 = NodeId.make("node-1");
const node2 = NodeId.make("node-2");

function ts(second: number) {
  return DateTime.makeUnsafe(`2026-12-04T00:00:${String(second).padStart(2, "0")}.000Z`);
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

describe("silent thread send triggers on Mobile", () => {
  it("hides silent triggers from Classic and Chat feeds while keeping assistant replies", () => {
    const humanId = MessageId.make("msg-human-1");
    const silentId = silentTriggerMessageId(MessageId.make("mobile-trigger-1"));
    const anchoredSilentId = silentTriggerMessageId(MessageId.make("mobile-anchored-1"));

    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      projected(0, {
        id: TurnItemId.make("item-human-1"),
        threadId,
        runId: run1,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 1,
        type: "user_message",
        status: "completed",
        startedAt: ts(1),
        updatedAt: ts(1),
        completedAt: ts(1),
        messageId: humanId,
        text: "Hello mobile",
        attachments: [],
        createdBy: "user",
        creationSource: "mobile",
        inputIntent: "turn_start",
      }),
      projected(1, {
        id: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}1`),
        threadId,
        runId: run1,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 2,
        type: "assistant_message",
        status: "completed",
        startedAt: ts(2),
        updatedAt: ts(2),
        completedAt: ts(2),
        messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}1`),
        text: "First answer",
        attachments: [],
        streaming: false,
      }),
      projected(2, {
        id: TurnItemId.make("item-silent-1"),
        threadId,
        runId: run2,
        nodeId: node2,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 3,
        type: "user_message",
        status: "completed",
        startedAt: ts(3),
        updatedAt: ts(3),
        completedAt: ts(3),
        messageId: silentId,
        text: "Silent system prompt",
        attachments: [],
        createdBy: "system",
        creationSource: "mcp",
        inputIntent: "turn_start",
      }),
      projected(3, {
        id: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}2`),
        threadId,
        runId: run2,
        nodeId: node2,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 4,
        type: "assistant_message",
        status: "completed",
        startedAt: ts(4),
        updatedAt: ts(4),
        completedAt: ts(4),
        messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}2`),
        text: "Follow-up answer",
        attachments: [],
        streaming: false,
      }),
    ];

    const rawFeed = buildThreadFeed(visibleTurnItems, {
      anchoredMessages: [
        {
          id: anchoredSilentId,
          role: "user",
          text: "Anchored silent trigger",
          attachments: [],
          streaming: false,
          createdAt: "2026-12-04T00:00:05.000Z",
          updatedAt: "2026-12-04T00:00:05.000Z",
        },
      ],
    });

    for (const chatPresentation of [false, true]) {
      const presented = deriveThreadFeedPresentation(
        rawFeed,
        null,
        new Set(),
        new Set(),
        null,
        false,
        undefined,
        {
          toolCallVisibility: "showAll",
          revealedMessageId: null,
          chatPresentation,
        },
      );
      const messages = presented.filter(
        (entry): entry is Extract<(typeof presented)[number], { type: "message" }> =>
          entry.type === "message",
      );
      expect(messages.map((entry) => [entry.message.role, entry.message.text])).toEqual([
        ["user", "Hello mobile"],
        ["assistant", "First answer"],
        ["assistant", "Follow-up answer"],
      ]);
    }
  });

  it("preserves startsResponse boundary in Classic Mobile Zen mode while a silent run is active", () => {
    const humanId = MessageId.make("msg-human-zen");
    const silentId = silentTriggerMessageId(MessageId.make("mobile-trigger-zen"));
    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      projected(0, {
        id: TurnItemId.make("item-human-zen"),
        threadId,
        runId: run1,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 1,
        type: "user_message",
        status: "completed",
        startedAt: ts(1),
        updatedAt: ts(1),
        completedAt: ts(1),
        messageId: humanId,
        text: "Hello mobile",
        attachments: [],
        createdBy: "user",
        creationSource: "mobile",
        inputIntent: "turn_start",
      }),
      projected(1, {
        id: TurnItemId.make("item-asst-zen"),
        threadId,
        runId: run1,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 2,
        type: "assistant_message",
        status: "completed",
        startedAt: ts(2),
        updatedAt: ts(3),
        completedAt: ts(3),
        messageId: MessageId.make("msg-asst-zen"),
        text: "Finished mobile answer from Turn 1",
        attachments: [],
        streaming: false,
      }),
      projected(2, {
        id: TurnItemId.make("item-silent-zen"),
        threadId,
        runId: run2,
        nodeId: node2,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 3,
        type: "user_message",
        status: "completed",
        startedAt: ts(10),
        updatedAt: ts(10),
        completedAt: ts(10),
        messageId: silentId,
        text: "Silent background check",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        inputIntent: "turn_start",
      }),
    ];

    const rawFeed = buildThreadFeed(visibleTurnItems);
    const presented = deriveThreadFeedPresentation(
      rawFeed,
      {
        runId: run2,
        status: "running",
        startedAt: "2026-12-04T00:00:10.000Z",
        completedAt: null,
        turnEnded: false,
      },
      new Set(),
      new Set(),
      "2026-12-04T00:00:10.000Z",
      false,
      undefined,
      {
        toolCallVisibility: "zen",
        revealedMessageId: null,
        chatPresentation: false,
      },
    );

    const messageTexts = presented.flatMap((entry) =>
      entry.type === "message" ? [entry.message.text] : [],
    );
    expect(messageTexts).toEqual(["Hello mobile", "Finished mobile answer from Turn 1"]);
    const thinking = presented.find((entry) => entry.type === "thinking");
    expect(thinking?.type === "thinking" ? thinking.label : null).not.toBe(
      "Finished mobile answer from Turn 1",
    );
  });
});
