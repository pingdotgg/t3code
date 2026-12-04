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

  it("keeps silent steers out of Mobile run folds, activity groups, and Zen mode", () => {
    const humanId = MessageId.make("msg-human-steer");
    for (const inputIntent of ["steer", "promoted_queued_to_steer"] as const) {
      const steerSilentId = silentTriggerMessageId(MessageId.make(`mobile-steer-${inputIntent}`));
      const commandItem = (ordinal: number): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(`item-cmd-${inputIntent}-${ordinal}`),
        threadId,
        runId: run1,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: `Run step-${ordinal}`,
        ordinal,
        type: "command_execution",
        status: "completed",
        startedAt: ts(ordinal),
        updatedAt: ts(ordinal + 1),
        completedAt: ts(ordinal + 1),
        input: `echo step-${ordinal}`,
        output: `step-${ordinal}`,
        exitCode: 0,
      });
      const steerItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make(`item-steer-${inputIntent}`),
        threadId,
        runId: run1,
        nodeId: node1,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 4,
        type: "user_message",
        status: "completed",
        startedAt: ts(4),
        updatedAt: ts(4),
        completedAt: ts(4),
        messageId: steerSilentId,
        text: "Hidden steer",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        inputIntent,
      };
      const humanItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make(`item-human-${inputIntent}`),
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
      };

      const settledFeed = buildThreadFeed([
        projected(0, humanItem),
        projected(1, commandItem(2)),
        projected(2, {
          id: TurnItemId.make(`item-mid-asst-${inputIntent}`),
          threadId,
          runId: run1,
          nodeId: node1,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 3,
          type: "assistant_message",
          status: "completed",
          startedAt: ts(3),
          updatedAt: ts(3),
          completedAt: ts(3),
          messageId: MessageId.make(`msg-mid-asst-${inputIntent}`),
          text: "Intermediate update",
          attachments: [],
          streaming: false,
        }),
        projected(3, steerItem),
        projected(4, commandItem(5)),
        projected(5, {
          id: TurnItemId.make(`item-final-asst-${inputIntent}`),
          threadId,
          runId: run1,
          nodeId: node1,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 6,
          type: "assistant_message",
          status: "completed",
          startedAt: ts(6),
          updatedAt: ts(6),
          completedAt: ts(6),
          messageId: MessageId.make(`msg-final-asst-${inputIntent}`),
          text: "Final answer",
          attachments: [],
          streaming: false,
        }),
      ]);

      const presented = deriveThreadFeedPresentation(
        settledFeed,
        null,
        new Set(),
        new Set(),
        null,
        false,
        undefined,
        {
          toolCallVisibility: "showAll",
          revealedMessageId: null,
          chatPresentation: false,
        },
      );
      const folds = presented.filter((entry) => entry.type === "run-fold");
      expect(folds).toHaveLength(1);
      expect(folds[0]?.type === "run-fold" ? folds[0].runId : null).toBe(run1);

      const zenPresented = deriveThreadFeedPresentation(
        settledFeed,
        null,
        new Set(),
        new Set(),
        null,
        false,
        undefined,
        {
          toolCallVisibility: "zen",
          revealedMessageId: null,
          chatPresentation: false,
        },
      );
      expect(
        zenPresented.flatMap((entry) => (entry.type === "message" ? [entry.message.text] : [])),
      ).toEqual(["Hello mobile", "Final answer"]);

      const liveFeed = buildThreadFeed([
        projected(0, humanItem),
        projected(1, commandItem(2)),
        projected(2, steerItem),
        projected(3, commandItem(5)),
      ]);
      const activityGroups = liveFeed.filter((entry) => entry.type === "activity-group");
      expect(activityGroups).toHaveLength(1);
      expect(
        activityGroups[0]?.type === "activity-group" ? activityGroups[0].activities : [],
      ).toHaveLength(2);
    }
  });
});
