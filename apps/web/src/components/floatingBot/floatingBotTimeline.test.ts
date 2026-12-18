import {
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  computePreservedUpwardScrollTop,
  deriveFloatingBotBubbles,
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

function baseFields(id: string, ordinal: number, providerTurnId: ProviderTurnId | null = null) {
  return {
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    ordinal,
    runId: RUN_ID,
    nodeId: null,
    providerThreadId: null,
    providerTurnId,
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

describe("floatingBotTimeline", () => {
  it("groups consecutive tools into one work pill, dedupes send_message replies, and carries emotion metadata", () => {
    const providerTurnId = "turn-1" as ProviderTurnId;
    const rows: OrchestrationV2ProjectedTurnItem[] = [
      makeProjectedRow(
        {
          ...baseFields("u1", 1, providerTurnId),
          type: "user_message",
          messageId: MessageId.make("m1"),
          text: "mbp4 배포됐어?",
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
          attachments: [],
        },
        1,
      ),
      makeProjectedRow(
        {
          ...baseFields("c1", 2, providerTurnId),
          type: "command_execution",
          input: "ssh mbp-m4 version",
          description: "Check mbp4 version",
        },
        2,
      ),
      makeProjectedRow(
        {
          ...baseFields("f1", 3, providerTurnId),
          type: "file_change",
          fileName: "apps/desktop/src/window/FloatingBotGlass.ts",
          additions: 14,
          deletions: 2,
        },
        3,
      ),
      makeProjectedRow(
        {
          ...baseFields("dt1", 4, providerTurnId),
          type: "dynamic_tool",
          toolName: "send_message",
          input: { message: "배포 완료했습니다.", emotion: { label: "happy" }, final: true },
          output: {
            sentMessage: "배포 완료했습니다.",
            emotion: { label: "happy" },
            final: true,
          },
        },
        4,
      ),
      makeProjectedRow(
        {
          ...baseFields("a1", 5, providerTurnId),
          type: "assistant_message",
          messageId: MessageId.make("m2"),
          text: "배포 완료했습니다.",
          streaming: false,
        },
        5,
      ),
    ];

    const bubbles = deriveFloatingBotBubbles({
      visibleTurnItems: rows,
      optimisticMessages: [
        { id: "m1", text: "mbp4 배포됐어?", attachments: [], createdAt: "2026-12-18T12:00:00Z" },
        {
          id: "m-pending",
          text: "다음 작업 시작해줘",
          attachments: [],
          createdAt: "2026-12-18T12:01:00Z",
        },
      ],
    });

    expect(bubbles).toHaveLength(4);
    expect(bubbles[0]).toMatchObject({ kind: "user", messageId: "m1", pending: false });
    expect(bubbles[1]).toMatchObject({
      kind: "work",
      running: false,
      summary: "2 steps · Edit FloatingBotGlass.ts",
    });
    expect(bubbles[2]).toMatchObject({
      kind: "assistant",
      text: "배포 완료했습니다.",
      botMessage: { emotion: "happy", final: true },
    });
    expect(bubbles[3]).toMatchObject({
      kind: "user",
      messageId: "m-pending",
      pending: true,
    });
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
});
