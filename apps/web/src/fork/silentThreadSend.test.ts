import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  MessageId,
  NodeId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RunId,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
  silentTriggerMessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import {
  resolveUserMessageGrouping,
  resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { buildComposerPromptHistoryEntries } from "../components/chat/composerPromptHistory";
import {
  deriveMessagesTimelineRows,
  liveAnswerPreview,
} from "../components/chat/MessagesTimeline.logic";
import {
  deriveRevertTurnCountByUserMessageId,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../session-logic";

const threadId = ThreadId.make("silent-thread-1");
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

function userItem(
  ordinal: number,
  id: MessageId,
  text: string,
  options?: {
    readonly runId?: RunId;
    readonly nodeId?: NodeId;
    readonly createdBy?: "user" | "system" | "agent";
    readonly inputIntent?: "turn_start" | "steer" | "queued_turn" | "promoted_queued_to_steer";
  },
): OrchestrationV2TurnItem {
  const time = ts(ordinal);
  return {
    id: TurnItemId.make(`item-${id}`),
    threadId,
    runId: options?.runId ?? run1,
    nodeId: options?.nodeId ?? node1,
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
    messageId: id,
    text,
    attachments: [],
    createdBy: options?.createdBy ?? "user",
    creationSource:
      options?.createdBy === "user" || options?.createdBy === undefined ? "web" : "mcp",
    inputIntent: options?.inputIntent ?? "turn_start",
  };
}

function assistantItem(
  ordinal: number,
  id: string,
  text: string,
  options?: { readonly runId?: RunId; readonly nodeId?: NodeId; readonly chatReply?: boolean },
): OrchestrationV2TurnItem {
  const time = ts(ordinal);
  return {
    id: TurnItemId.make(
      options?.chatReply ? `${CHAT_REPLY_TURN_ITEM_ID_PREFIX}${id}` : `item-asst-${id}`,
    ),
    threadId,
    runId: options?.runId ?? run1,
    nodeId: options?.nodeId ?? node1,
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
    messageId: MessageId.make(
      options?.chatReply ? `${CHAT_REPLY_MESSAGE_ID_PREFIX}${id}` : `msg-asst-${id}`,
    ),
    text,
    attachments: [],
    streaming: false,
  };
}

describe("silent thread send triggers on Web", () => {
  it("hides silent triggers from Classic and Chat timelines while keeping assistant replies", () => {
    const humanId = MessageId.make("msg-human-1");
    const silentId = silentTriggerMessageId(MessageId.make("mcp:trigger-1"));
    expect(silentId.startsWith(SILENT_TRIGGER_MESSAGE_ID_PREFIX)).toBe(true);

    const visibleTurnItems = [
      projected(0, userItem(1, humanId, "Hi there")),
      projected(1, assistantItem(2, "reply-1", "Hello!", { chatReply: true })),
      projected(
        2,
        userItem(3, silentId, "Internal system check", {
          runId: run2,
          nodeId: node2,
          createdBy: "agent",
        }),
      ),
      projected(
        3,
        assistantItem(4, "reply-2", "Checked and ready.", {
          runId: run2,
          nodeId: node2,
          chatReply: true,
        }),
      ),
    ];

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      plans: [],
      attempts: [],
      optimisticMessages: [],
      anchoredMessages: [
        {
          id: silentTriggerMessageId(MessageId.make("anchored-1")),
          role: "user",
          text: "Anchored silent trigger",
          runId: null,
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: "2026-12-04T00:00:05.000Z",
          updatedAt: "2026-12-04T00:00:05.000Z",
        },
      ],
    });

    const entryIds = entries.map((entry) => entry.id);
    // Silent turn_start stays as a boundary entry in timelineEntries; anchored silent entries drop.
    expect(entryIds).toContain(silentId);
    expect(entryIds).not.toContain(silentTriggerMessageId(MessageId.make("anchored-1")));

    for (const chatPresentation of [false, true]) {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        isWorking: false,
        activeTurnStartedAt: null,
        chatPresentation,
      });
      const messageRows = rows.filter(
        (row): row is Extract<(typeof rows)[number], { kind: "message" }> => row.kind === "message",
      );
      expect(messageRows.map((row) => [row.message.role, row.message.text])).toEqual([
        ["user", "Hi there"],
        ["assistant", "Hello!"],
        ["assistant", "Checked and ready."],
      ]);
    }
  });

  it("preserves turn boundaries while a silent run is active (Zen, Classic ShowAll, and revert)", () => {
    const humanId = MessageId.make("msg-human-active");
    const silentId = silentTriggerMessageId(MessageId.make("mcp:trigger-active"));
    const commandItem = (
      ordinal: number,
      runId: RunId,
      nodeId: NodeId,
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(`item-cmd-${ordinal}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: "Read README.md",
      ordinal,
      type: "command_execution",
      status: "completed",
      startedAt: ts(ordinal),
      updatedAt: ts(ordinal),
      completedAt: ts(ordinal),
      input: "cat README.md",
      output: "ok",
      exitCode: 0,
    });

    const activeEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(1, humanId, "Hi there")),
        projected(1, commandItem(2, run1, node1)),
        projected(2, assistantItem(3, "turn1-answer", "Finished answer from Turn 1")),
        projected(
          3,
          userItem(4, silentId, "Silent background wake", {
            runId: run2,
            nodeId: node2,
            createdBy: "agent",
          }),
        ),
      ],
      plans: [],
      attempts: [],
      optimisticMessages: [],
    });

    // (a) Zen mode keeps Turn 1's finished answer visible and does not leak it as Run 2's preview.
    const zenRows = deriveMessagesTimelineRows({
      timelineEntries: activeEntries,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      isWorking: true,
      activeTurnStartedAt: "2026-12-04T00:00:04.000Z",
      latestRun: {
        runId: run2,
        status: "running",
        startedAt: "2026-12-04T00:00:04.000Z",
        completedAt: null,
        turnEnded: false,
      },
      runningRunId: run2,
      toolCallVisibility: "zen",
    });
    expect(zenRows.flatMap((row) => (row.kind === "message" ? [row.message.text] : []))).toEqual([
      "Hi there",
      "Finished answer from Turn 1",
    ]);
    expect(liveAnswerPreview(activeEntries)).toBeNull();

    // (b) Classic ShowAll places working row after Turn 1 answer and preserves Turn 1 fold & controls.
    const classicRows = deriveMessagesTimelineRows({
      timelineEntries: activeEntries,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      isWorking: true,
      activeTurnStartedAt: "2026-12-04T00:00:04.000Z",
      latestRun: {
        runId: run2,
        status: "running",
        startedAt: "2026-12-04T00:00:04.000Z",
        completedAt: null,
        turnEnded: false,
      },
      runningRunId: run2,
      toolCallVisibility: "showAll",
    });
    const answerIndex = classicRows.findIndex(
      (row) => row.kind === "message" && row.message.text === "Finished answer from Turn 1",
    );
    const workingIndex = classicRows.findIndex((row) => row.kind === "working");
    expect(workingIndex).toBeGreaterThan(answerIndex);
    const answerRow = classicRows[answerIndex];
    expect(answerRow?.kind === "message" && answerRow.showAssistantMeta).toBe(true);
    expect(answerRow?.kind === "message" && answerRow.showAssistantCopyButton).toBe(true);
    expect(classicRows.some((row) => row.kind === "turn-fold" && row.runId === run1)).toBe(true);
    expect(classicRows.some((row) => row.kind === "message" && row.message.id === silentId)).toBe(
      false,
    );

    // (c) Revert turn count after a tool-only silent turn counts the silent turn.
    const run3 = RunId.make("run-3");
    const node3 = NodeId.make("node-3");
    const laterId = MessageId.make("msg-human-3");
    const revertEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        projected(0, userItem(1, humanId, "Fix bug")),
        projected(1, assistantItem(2, "r1", "Done.")),
        projected(
          2,
          userItem(3, silentId, "Silent tool turn", {
            runId: run2,
            nodeId: node2,
            createdBy: "agent",
          }),
        ),
        projected(3, commandItem(4, run2, node2)),
        projected(4, userItem(5, laterId, "Add tests", { runId: run3, nodeId: node3 })),
        projected(5, assistantItem(6, "r3", "Added.", { runId: run3, nodeId: node3 })),
      ],
      plans: [],
      attempts: [],
      optimisticMessages: [],
    });
    const checkpoint = (runId: RunId, count: number) => ({
      runId,
      checkpointTurnCount: count,
      checkpointRef: `checkpoint-${count}` as never,
      status: "ready" as const,
      files: [],
      assistantMessageId: null,
      completedAt: "2026-12-04T00:00:09.000Z",
    });
    expect(
      deriveRevertTurnCountByUserMessageId({
        timelineEntries: revertEntries,
        threadStartCheckpointAvailable: true,
        checkpoints: [checkpoint(run1, 1), checkpoint(run2, 2), checkpoint(run3, 3)] as never,
      }).get(laterId),
    ).toBe(2);

    // (d) Silent steers stay hidden, never split Turn 1's fold or live work group, and never expose
    // intermediate assistant commentary in Zen mode.
    for (const inputIntent of ["steer", "promoted_queued_to_steer"] as const) {
      const steerSilentId = silentTriggerMessageId(MessageId.make(`mcp:silent-${inputIntent}`));
      const steerEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          projected(0, userItem(1, humanId, "Hi")),
          projected(1, commandItem(2, run1, node1)),
          projected(2, assistantItem(3, `r1-mid-${inputIntent}`, "Working on it.")),
          projected(
            3,
            userItem(4, steerSilentId, "Hidden steer", {
              runId: run1,
              nodeId: node1,
              createdBy: "agent",
              inputIntent,
            }),
          ),
          projected(4, commandItem(5, run1, node1)),
          projected(5, assistantItem(6, `r1-steered-${inputIntent}`, "Done after steer.")),
        ],
        plans: [],
        attempts: [],
        optimisticMessages: [],
      });
      const steerRows = deriveMessagesTimelineRows({
        timelineEntries: steerEntries,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        isWorking: false,
        activeTurnStartedAt: null,
        toolCallVisibility: "showAll",
      });
      expect(
        steerRows.some((row) => row.kind === "message" && row.message.id === steerSilentId),
      ).toBe(false);
      const allTurnFolds = steerRows.filter((row) => row.kind === "turn-fold");
      expect(allTurnFolds).toHaveLength(1);
      expect(allTurnFolds[0]?.runId).toBe(run1);

      const zenRows = deriveMessagesTimelineRows({
        timelineEntries: steerEntries,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        isWorking: false,
        activeTurnStartedAt: null,
        toolCallVisibility: "zen",
      });
      expect(zenRows.flatMap((row) => (row.kind === "message" ? [row.message.text] : []))).toEqual([
        "Hi",
        "Done after steer.",
      ]);

      const liveEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          projected(0, userItem(1, humanId, "Hi")),
          projected(1, commandItem(2, run1, node1)),
          projected(
            2,
            userItem(3, steerSilentId, "Hidden steer", {
              runId: run1,
              nodeId: node1,
              createdBy: "agent",
              inputIntent,
            }),
          ),
          projected(3, commandItem(4, run1, node1)),
        ],
        plans: [],
        attempts: [],
        optimisticMessages: [],
      });
      const liveRows = deriveMessagesTimelineRows({
        timelineEntries: liveEntries,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        isWorking: true,
        runningRunId: run1,
        activeTurnStartedAt: "2026-12-04T00:00:01.000Z",
        toolCallVisibility: "showAll",
      });
      const liveWorkRows = liveRows.filter(
        (row): row is Extract<(typeof liveRows)[number], { kind: "work" | "work-live" }> =>
          row.kind === "work" || row.kind === "work-live",
      );
      expect(liveWorkRows).toHaveLength(1);
      expect(liveWorkRows[0]?.groupedEntries).toHaveLength(2);
    }
  });

  it("drops a silent user entry passed directly to deriveMessagesTimelineRows", () => {
    const silentId = silentTriggerMessageId(MessageId.make("direct-1"));
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: silentId,
          kind: "message",
          createdAt: "2026-12-04T00:00:01.000Z",
          message: {
            id: silentId,
            role: "user",
            text: "Hidden prompt",
            runId: run1,
            streaming: false,
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: "2026-12-04T00:00:01.000Z",
            updatedAt: "2026-12-04T00:00:01.000Z",
          },
        },
        {
          id: MessageId.make("asst-1"),
          kind: "message",
          createdAt: "2026-12-04T00:00:02.000Z",
          message: {
            id: MessageId.make("asst-1"),
            role: "assistant",
            text: "Visible answer",
            runId: run1,
            streaming: false,
            createdAt: "2026-12-04T00:00:02.000Z",
            updatedAt: "2026-12-04T00:00:02.000Z",
          },
        },
      ],
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      isWorking: false,
      activeTurnStartedAt: null,
    });
    const messageRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> => row.kind === "message",
    );
    expect(messageRows.map((row) => row.message.text)).toEqual(["Visible answer"]);
  });

  it("excludes silent triggers from prompt history, user grouping, and queued user runs", () => {
    const humanId = MessageId.make("msg-human-2");
    const silentId = silentTriggerMessageId(MessageId.make("queued-1"));

    expect(
      resolveUserMessagePresentation({
        id: silentId,
        role: "user",
        text: "System trigger",
        createdBy: "agent",
        creationSource: "mcp",
      }).attribution,
    ).toBe("t3code");

    const history = buildComposerPromptHistoryEntries([
      {
        id: humanId,
        role: "user",
        text: "User message",
        createdBy: "user",
        creationSource: "web",
      },
      {
        id: silentId,
        role: "user",
        text: "System trigger",
        createdBy: "agent",
        creationSource: "mcp",
      },
    ]);
    expect(history.map((entry) => entry.prompt)).toEqual(["User message"]);

    const grouping = resolveUserMessageGrouping(
      { id: humanId, role: "user", text: "User message", createdBy: "user" },
      { id: silentId, role: "user", text: "System trigger", createdBy: "agent" },
      undefined,
    );
    expect(grouping.groupedWithPrevious).toBe(false);

    const queuedRuns = getUserQueuedThreadRuns({
      thread: { tags: [] },
      runs: [
        {
          id: run1,
          status: "queued",
          userMessageId: humanId,
        } as never,
        {
          id: run2,
          status: "queued",
          userMessageId: silentId,
        } as never,
      ],
      messages: [],
    });
    expect(queuedRuns.map((run) => run.id)).toEqual([run1]);
  });
});
