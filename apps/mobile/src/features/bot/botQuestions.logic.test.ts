import {
  botQuestionsByMessage,
  parseBotQuestionGroups,
  type BotQuestion,
} from "@t3tools/client-runtime/state/bot-work";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { orderBotQuestionsForTimeline } from "./botQuestions.logic";

const time = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`);

const row = (id: string, runId: string, minute: number, fields: Record<string, unknown>) => ({
  item: {
    id,
    runId,
    ordinal: minute,
    status: "completed",
    providerTurnId: `turn-${runId}`,
    nativeItemRef: null,
    startedAt: time(minute),
    updatedAt: time(minute),
    ...fields,
  } as unknown as OrchestrationV2TurnItem,
});

const sent = (id: string, runId: string, minute: number, text: string, final = false) =>
  row(id, runId, minute, {
    type: "dynamic_tool",
    toolName: "mcp__t3-code__send_message",
    nativeItemRef: { driver: "claudeAgent", nativeId: `toolu_${id}`, strength: "strong" },
    output: { sentMessage: text, emotion: { label: "thinking" }, final },
  });

const reply = (id: string, runId: string, minute: number, text: string) =>
  row(id, runId, minute, { type: "assistant_message", messageId: `message-${id}`, text });

const makeQuestion = (
  id: number,
  overrides: Partial<BotQuestion> & Pick<BotQuestion, "status" | "askedAt">,
): BotQuestion => ({
  id,
  text: `Question ${id}`,
  options: ["Option A", "Option B"],
  recommended: "Option A",
  reason: null,
  answer: overrides.status === "answered" ? "Option A" : null,
  resolvedAt: null,
  closeReason: null,
  ...overrides,
});

describe("orderBotQuestionsForTimeline", () => {
  it("orders answered, cancelled, and pending questions chronologically with deterministic id tie-breaks", () => {
    const groups = parseBotQuestionGroups(
      JSON.stringify({
        version: 1,
        questions: [
          makeQuestion(10, {
            status: "answered",
            askedAt: "2026-12-20T10:05:00.000Z",
            resolvedAt: "2026-12-20T10:15:00.000Z",
            answer: "Option B",
            messageToolUseId: "toolu_multi",
          }),
          makeQuestion(11, {
            status: "cancelled",
            askedAt: "2026-12-20T10:05:00.000Z",
            resolvedAt: "2026-12-20T10:16:00.000Z",
            closeReason: "Superseded",
            messageToolUseId: "toolu_multi",
          }),
          makeQuestion(12, {
            status: "pending",
            askedAt: "2026-12-20T10:05:00.000Z",
            messageToolUseId: "toolu_multi",
          }),
          makeQuestion(2, {
            status: "cancelled",
            askedAt: "2026-12-20T10:01:00.000Z",
            resolvedAt: "2026-12-20T10:02:00.000Z",
            closeReason: "No longer needed",
            messageToolUseId: "toolu_early",
          }),
          makeQuestion(9, {
            status: "answered",
            askedAt: "2026-12-20T10:05:00.000Z",
            resolvedAt: "2026-12-20T10:20:00.000Z",
            answer: "Option A",
            messageToolUseId: "toolu_multi",
          }),
        ],
      }),
    );

    expect(groups).not.toBeNull();
    const ordered = orderBotQuestionsForTimeline(groups!);
    expect(ordered.map((question) => [question.id, question.status])).toEqual([
      [2, "cancelled"],
      [9, "answered"],
      [10, "answered"],
      [11, "cancelled"],
      [12, "pending"],
    ]);

    const rows = [
      sent("early", "run-1", 1, "Cancelled early question"),
      sent("multi", "run-2", 5, "Multiple questions in one message", true),
      reply("multi-settled", "run-2", 5, "Multiple questions in one message"),
    ];
    const byMessage = botQuestionsByMessage({
      questions: ordered,
      rows,
      history: { hasMoreHistory: false },
    });

    expect([...byMessage].map(([itemId, items]) => [itemId, items.map((q) => q.id)])).toEqual([
      ["early", [2]],
      ["multi-settled", [9, 10, 11, 12]],
    ]);
  });

  it("handles string ids and invalid timestamps without throwing", () => {
    const groups = parseBotQuestionGroups(
      JSON.stringify({
        version: 1,
        questions: [
          {
            ...makeQuestion(1, { status: "pending", askedAt: "not-a-date" }),
            id: "b-question",
          },
          {
            ...makeQuestion(2, {
              status: "answered",
              askedAt: "not-a-date",
              resolvedAt: "2026-12-20T10:20:00.000Z",
            }),
            id: "a-question",
          },
        ],
      }),
    );

    expect(orderBotQuestionsForTimeline(groups!).map((question) => question.id)).toEqual([
      "a-question",
      "b-question",
    ]);
  });
});
