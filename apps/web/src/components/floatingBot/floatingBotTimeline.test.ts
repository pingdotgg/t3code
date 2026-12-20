import {
  ChatAttachmentId,
  DEFAULT_THREAD_DELIVERY_STATUS_RULES,
  matchesFromThreadDeliveryStatusRuleIds,
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { attachmentContextRecord } from "../../lib/composerContextRecords";
import { isImageAttachment } from "../../types";
import {
  partitionUserMessageFiles,
  resolveUserMessageAttachments,
} from "../chat/TimelineUserMessageRow.logic";

import {
  computePreservedUpwardScrollTop,
  deriveFloatingBotBubbles,
  resolveFloatingBotDeliveryStatusBubbleId,
  shouldAutoLoadEarlierFloatingBotHistory,
} from "./floatingBotTimeline";

const THREAD_ID = ThreadId.make("bot-local");
const RUN_ID = RunId.make("run-1");
const NOW = DateTime.makeUnsafe("2026-12-18T12:00:00.000Z");

function makeProjectedRow(
  item: OrchestrationV2TurnItem,
  position: number,
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: THREAD_ID,
    sourceItemId: item.id,
    item,
  };
}

function baseFields(
  id: string,
  ordinal: number,
  options: { readonly providerTurnId?: ProviderTurnId; readonly runId?: RunId | null } = {},
) {
  return {
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    ordinal,
    runId: options.runId === undefined ? RUN_ID : options.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: options.providerTurnId ?? null,
    nativeItemRef: null,
    parentItemId: null,
    source: { kind: "system" as const },
    status: "completed" as const,
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
  };
}

type Fields = ReturnType<typeof baseFields>;

function userMessage(
  fields: Fields,
  text: string,
  sender: Partial<
    Pick<
      Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
      "createdBy" | "creationSource" | "inputIntent" | "scheduledTaskId"
    >
  > = {},
): OrchestrationV2TurnItem {
  return {
    ...fields,
    type: "user_message",
    messageId: MessageId.make(`m-${fields.id}`),
    text,
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
    attachments: [],
    ...sender,
  };
}

function assistantMessage(fields: Fields, text: string): OrchestrationV2TurnItem {
  return {
    ...fields,
    type: "assistant_message",
    messageId: MessageId.make(`m-${fields.id}`),
    text,
    streaming: false,
  };
}

function sendMessage(fields: Fields, message: string, final: boolean): OrchestrationV2TurnItem {
  const sent = { emotion: { label: "happy" as const }, final };
  return {
    ...fields,
    type: "dynamic_tool",
    toolName: "send_message",
    input: { message, ...sent },
    output: { sentMessage: message, ...sent },
  };
}

function providerError(
  fields: Fields,
  message: string,
  failureClass: "usage_limit" | "provider_error" = "usage_limit",
): OrchestrationV2TurnItem {
  return {
    ...fields,
    status: "failed",
    type: "error",
    failure: { class: failureClass, message, code: null, retryable: null },
  };
}

function bubblesOf(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  unfinishedRunIds: ReadonlyArray<RunId> = [],
) {
  return deriveFloatingBotBubbles({
    visibleTurnItems: items.map((item, index) => makeProjectedRow(item, index + 1)),
    optimisticMessages: [],
    unfinishedRunIds: new Set(unfinishedRunIds),
  }).map((bubble) =>
    bubble.kind === "error"
      ? bubble.message
      : bubble.kind === "automation"
        ? bubble.runs.map((run) => run.summary).join(", ")
        : bubble.text,
  );
}

describe("floatingBotTimeline", () => {
  it("shows what the user wrote and what the bot sent, and none of the run's other text or steps", () => {
    const turn = { providerTurnId: "turn-1" as ProviderTurnId };
    const rows = [
      userMessage(baseFields("u1", 1, turn), "mbp4 배포됐어?"),
      assistantMessage(baseFields("a0", 2, turn), "확인해 보겠습니다."),
      {
        ...baseFields("c1", 3, turn),
        type: "command_execution",
        input: "ssh mbp-m4 version",
        description: "Check mbp4 version",
      },
      sendMessage(baseFields("dt0", 4, turn), "버전을 확인하는 중입니다.", false),
      sendMessage(baseFields("dt1", 5, turn), "배포 완료했습니다.", true),
      assistantMessage(baseFields("a1", 6, turn), "배포 완료했습니다."),
      userMessage(baseFields("u2", 7), "하위 스레드 보고", {
        createdBy: "agent",
        creationSource: "mcp",
      }),
      assistantMessage(baseFields("a2", 8), "보고를 확인했습니다."),
    ] satisfies OrchestrationV2TurnItem[];

    const bubbles = deriveFloatingBotBubbles({
      visibleTurnItems: rows.map((item, index) => makeProjectedRow(item, index + 1)),
      optimisticMessages: [
        { id: "m-u1", text: "mbp4 배포됐어?", attachments: [], createdAt: "2026-12-18T12:00:00Z" },
        {
          id: "m-pending",
          text: "다음 작업 시작해줘",
          attachments: [],
          createdAt: "2026-12-18T12:01:00Z",
        },
      ],
      unfinishedRunIds: new Set(),
    });

    expect(bubbles).toMatchObject([
      { kind: "user", messageId: "m-u1", pending: false },
      { kind: "assistant", text: "버전을 확인하는 중입니다.", botMessage: { final: false } },
      {
        kind: "assistant",
        id: "a1",
        text: "배포 완료했습니다.",
        botMessage: { emotion: "happy", final: true },
      },
      { kind: "user", messageId: "m-pending", pending: true },
    ]);
  });

  it("shows a reply the bot left as plain text once its run completed, as synced and older history holds", () => {
    const local = [
      userMessage(baseFields("u1", 1), "오늘 일정 알려줘"),
      assistantMessage(baseFields("a1", 2), "캘린더를 확인하겠습니다."),
      assistantMessage(baseFields("a2", 3), "오늘은 회의가 두 건 있습니다."),
    ];
    expect(bubblesOf(local, [RUN_ID])).toEqual(["오늘 일정 알려줘"]);
    expect(bubblesOf(local)).toEqual(["오늘 일정 알려줘", "오늘은 회의가 두 건 있습니다."]);

    // A message that steers the run does not end the exchange, so the text before it is no reply.
    const turn = { providerTurnId: "turn-2" as ProviderTurnId };
    expect(
      bubblesOf([
        userMessage(baseFields("u1", 1), "배포해 줘"),
        assistantMessage(baseFields("a1", 2), "로그부터 보겠습니다."),
        userMessage(baseFields("u2", 3), "스테이징에만", { inputIntent: "steer" }),
        sendMessage(baseFields("dt1", 4, turn), "스테이징에 배포했습니다.", true),
        assistantMessage(baseFields("a2", 5, turn), "스테이징에 배포했습니다."),
      ]),
    ).toEqual(["배포해 줘", "스테이징에만", "스테이징에 배포했습니다."]);

    const synced = { runId: null };
    expect(
      bubblesOf([
        userMessage(baseFields("bot-sync:1", 1, synced), "다른 Mac에서 보낸 질문", {
          creationSource: "server",
        }),
        assistantMessage(baseFields("bot-sync:2", 2, synced), "다른 Mac에서 한 답"),
        userMessage(baseFields("u2", 3), "이어서 질문"),
        sendMessage(baseFields("dt1", 4), "진행 상황입니다.", false),
        assistantMessage(baseFields("a3", 5), "마지막 답입니다."),
      ]),
    ).toEqual([
      "다른 Mac에서 보낸 질문",
      "다른 Mac에서 한 답",
      "이어서 질문",
      "진행 상황입니다.",
      "마지막 답입니다.",
    ]);
  });

  it("merges an error that repeats with no bubble in between into one bubble that counts it", () => {
    const rateLimit = "Claude API rate limit reached. Try again later.";
    const agentPrompt = (id: string, ordinal: number) =>
      userMessage(baseFields(id, ordinal), "하위 스레드 보고", {
        createdBy: "agent",
        creationSource: "mcp",
      });
    const rows = [
      userMessage(baseFields("u1", 1), "상태 알려줘"),
      providerError(baseFields("e1", 2), rateLimit),
      agentPrompt("p1", 3),
      providerError(baseFields("e2", 4), rateLimit),
      agentPrompt("p2", 5),
      providerError(baseFields("e3", 6), rateLimit),
      providerError(baseFields("e4", 7), "Network unreachable.", "provider_error"),
      providerError(baseFields("e5", 8), rateLimit),
      userMessage(baseFields("u2", 9), "다시 해줘"),
      providerError(baseFields("e6", 10), rateLimit),
    ];

    expect(
      deriveFloatingBotBubbles({
        visibleTurnItems: rows.map((item, index) => makeProjectedRow(item, index + 1)),
        optimisticMessages: [],
        unfinishedRunIds: new Set(),
      }),
    ).toMatchObject([
      { kind: "user", text: "상태 알려줘" },
      { kind: "error", id: "e1", message: rateLimit, tone: "limit", count: 3 },
      { kind: "error", id: "e4", message: "Network unreachable.", tone: "failure", count: 1 },
      { kind: "error", id: "e5", message: rateLimit, tone: "limit", count: 1 },
      { kind: "user", text: "다시 해줘" },
      { kind: "error", id: "e6", message: rateLimit, tone: "limit", count: 1 },
    ]);
  });

  it("shows a scheduled task's prompts as one automation row that lists its runs, and keeps a repeated error merged across them", () => {
    const rateLimit = "Claude API rate limit reached. Try again later.";
    const briefing = ScheduledTaskId.make("task-briefing");
    const weekly = ScheduledTaskId.make("task-weekly");
    const rows = [
      userMessage(baseFields("u1", 1), "상태 알려줘"),
      userMessage(baseFields("s1", 2), "아침 브리핑\n메일과 일정을 요약해 줘.", {
        scheduledTaskId: briefing,
      }),
      providerError(baseFields("e1", 3), rateLimit),
      userMessage(baseFields("p1", 4), "하위 스레드 보고", {
        createdBy: "agent",
        creationSource: "mcp",
      }),
      userMessage(baseFields("s2", 5), "아침 브리핑\n메일과 일정을 요약해 줘.", {
        scheduledTaskId: briefing,
      }),
      providerError(baseFields("e2", 6), rateLimit),
      // Queued behind the run in progress: it gets a row once its own run starts.
      {
        ...userMessage(baseFields("s3", 7), "주간 보고", {
          scheduledTaskId: weekly,
          inputIntent: "queued_turn",
        }),
        status: "pending" as const,
      },
      sendMessage(baseFields("dt1", 8), "브리핑을 보냈습니다.", false),
      userMessage(baseFields("s4", 9), "주간 보고", { scheduledTaskId: weekly }),
    ];

    expect(
      deriveFloatingBotBubbles({
        visibleTurnItems: rows.map((item, index) => makeProjectedRow(item, index + 1)),
        optimisticMessages: [],
        unfinishedRunIds: new Set(),
      }),
    ).toMatchObject([
      { kind: "user", text: "상태 알려줘" },
      {
        kind: "automation",
        id: "s1",
        runs: [
          { id: "s1", scheduledTaskId: briefing, summary: "아침 브리핑" },
          { id: "s2", scheduledTaskId: briefing, summary: "아침 브리핑" },
        ],
      },
      { kind: "error", id: "e1", message: rateLimit, count: 2 },
      { kind: "assistant", text: "브리핑을 보냈습니다." },
      { kind: "automation", id: "s4", runs: [{ id: "s4", summary: "주간 보고" }] },
    ]);
  });

  it("keeps a message's attachments and records, so image references in its text draw as chips and its images as tiles", () => {
    const images = ["before.png", "after.png", "diff.png"].map((name, index) => ({
      type: "image" as const,
      id: ChatAttachmentId.make(`att-${index}`),
      name,
      mimeType: "image/png",
      sizeBytes: 1024,
    }));
    const records = images.map((attachment) =>
      attachmentContextRecord({ attachment, attachmentId: attachment.id }),
    );
    const [before, after, diff] = records.map(formatComposerContextReference);
    const text = `Compare ${before} with ${after}, then check ${diff} too.`;
    const [bubble] = deriveFloatingBotBubbles({
      visibleTurnItems: [
        makeProjectedRow(
          {
            ...userMessage(baseFields("u1", 1), text),
            attachments: images,
            context: { version: 1, records },
          } as OrchestrationV2TurnItem,
          1,
        ),
      ],
      optimisticMessages: [],
      unfinishedRunIds: new Set(),
    });
    if (bubble?.kind !== "user") throw new Error("expected a user bubble");

    // What the main timeline's row and the floating bubble both draw from.
    const { resolvedContext, attachmentReferences, regularImages, unchippedFiles } =
      resolveUserMessageAttachments({
        text: bubble.text,
        context: bubble.context,
        userImages: bubble.attachments.filter(isImageAttachment),
        otherUserFiles: partitionUserMessageFiles(bubble.attachments).otherUserFiles,
      });
    expect(attachmentReferences.map((reference) => reference.attachmentId)).toEqual(
      images.map((image) => image.id),
    );
    expect(
      attachmentReferences.every((reference) =>
        resolvedContext.recordsById.has(reference.contextId),
      ),
    ).toBe(true);
    expect(regularImages.map((image) => image.name)).toEqual(images.map((image) => image.name));
    expect(unchippedFiles).toEqual([]);
  });

  it("triggers upward infinite scroll near top and preserves scroll position when older turns prepend", () => {
    expect(
      shouldAutoLoadEarlierFloatingBotHistory({
        scrollTop: 90,
        hasMoreHistory: true,
        loading: false,
        hasError: false,
      }),
    ).toBe(true);
    expect(
      shouldAutoLoadEarlierFloatingBotHistory({
        scrollTop: 260,
        hasMoreHistory: true,
        loading: false,
        hasError: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadEarlierFloatingBotHistory({
        scrollTop: 20,
        hasMoreHistory: true,
        loading: true,
        hasError: false,
      }),
    ).toBe(false);
    expect(computePreservedUpwardScrollTop(420, 48, 960)).toBe(588);
  });

  it("matches delivery status to the exact assistant bubble or same-run send_message bubble", () => {
    const matches = matchesFromThreadDeliveryStatusRuleIds(
      ["merged"],
      DEFAULT_THREAD_DELIVERY_STATUS_RULES,
    );
    const run1 = RunId.make("run-exact");
    const run2 = RunId.make("run-sent");
    const visibleTurnItems = [
      makeProjectedRow(userMessage(baseFields("u1", 1, { runId: run1 }), "Merge it"), 0),
      makeProjectedRow(assistantMessage(baseFields("a1", 2, { runId: run1 }), "Merged."), 1),
      makeProjectedRow(userMessage(baseFields("u2", 3, { runId: run2 }), "Deploy it"), 2),
      makeProjectedRow(sendMessage(baseFields("s2", 4, { runId: run2 }), "Deployed.", true), 3),
      makeProjectedRow(assistantMessage(baseFields("a2", 5, { runId: run2 }), "Sent."), 4),
    ];
    const bubbles = deriveFloatingBotBubbles({
      visibleTurnItems,
      optimisticMessages: [],
      unfinishedRunIds: new Set(),
    });

    expect(
      resolveFloatingBotDeliveryStatusBubbleId({
        bubbles,
        visibleTurnItems,
        deliveryStatus: {
          matches,
          messageId: MessageId.make("m-a1"),
          evaluatedAt: "2026-12-20T00:00:00.000Z",
        },
      }),
    ).toBe("a1");

    expect(
      resolveFloatingBotDeliveryStatusBubbleId({
        bubbles,
        visibleTurnItems,
        deliveryStatus: {
          matches,
          messageId: MessageId.make("m-a2"),
          evaluatedAt: "2026-12-20T00:00:00.000Z",
        },
      }),
    ).toBe("s2");

    expect(
      resolveFloatingBotDeliveryStatusBubbleId({
        bubbles,
        visibleTurnItems,
        deliveryStatus: {
          matches: [],
          messageId: MessageId.make("m-a2"),
          evaluatedAt: "2026-12-20T00:00:00.000Z",
        },
      }),
    ).toBeNull();
  });

  it("carries completion timestamps on assistant replies and updates merged error timestamps", () => {
    const startedAt = DateTime.makeUnsafe("2026-12-18T12:00:00.000Z");
    const finishedAt = DateTime.makeUnsafe("2026-12-18T12:02:30.000Z");
    const laterErrorAt = DateTime.makeUnsafe("2026-12-18T12:05:00.000Z");
    const rows: OrchestrationV2TurnItem[] = [
      userMessage({ ...baseFields("u1", 1), startedAt, updatedAt: startedAt }, "Check status"),
      assistantMessage({ ...baseFields("a1", 2), startedAt, updatedAt: finishedAt }, "All good."),
      providerError({ ...baseFields("e1", 3), startedAt, updatedAt: startedAt }, "Rate limited"),
      providerError(
        { ...baseFields("e2", 4), startedAt: laterErrorAt, updatedAt: laterErrorAt },
        "Rate limited",
      ),
    ];

    const bubbles = deriveFloatingBotBubbles({
      visibleTurnItems: rows.map((item, index) => makeProjectedRow(item, index + 1)),
      optimisticMessages: [],
      unfinishedRunIds: new Set(),
    });

    expect(bubbles).toMatchObject([
      { kind: "user", createdAt: "2026-12-18T12:00:00.000Z" },
      { kind: "assistant", createdAt: "2026-12-18T12:02:30.000Z" },
      { kind: "error", count: 2, createdAt: "2026-12-18T12:05:00.000Z" },
    ]);
  });
});
