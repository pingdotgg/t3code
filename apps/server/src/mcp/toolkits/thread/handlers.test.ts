import { expect, it } from "@effect/vitest";
import { MessageId, type OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";

import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps double-quoted non-identifier question ids", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow the backend change" }, new Set(["0"]))).toEqual({
    "0": "Allow the backend change",
  });

  const claudeQuestion = "To test the fix live, I need to restart Helium. Should I restart Helium?";
  expect(
    normalizeAnswerKeys({ [`"${claudeQuestion}"`]: "Continue" }, new Set([claudeQuestion])),
  ).toEqual({
    [claudeQuestion]: "Continue",
  });

  const questionWithQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys(
      { [JSON.stringify(questionWithQuotes)]: "Yes" },
      new Set([questionWithQuotes]),
    ),
  ).toEqual({
    [questionWithQuotes]: "Yes",
  });
  expect(
    normalizeAnswerKeys({ [`"${questionWithQuotes}"`]: "Yes" }, new Set([questionWithQuotes])),
  ).toEqual({
    [questionWithQuotes]: "Yes",
  });
});

it("normalizeAnswerKeys preserves exact keys, rejects ambiguity, and leaves unknown keys intact", () => {
  const exact = { "0": "Direct" };
  expect(normalizeAnswerKeys(exact, new Set(["0"]))).toBe(exact);

  const literalQuotedId = { '"0"': "Quoted id" };
  expect(normalizeAnswerKeys(literalQuotedId, new Set(['"0"']))).toBe(literalQuotedId);

  const bothExactAndQuoted = { "0": "Direct", '"0"': "Quoted" };
  expect(normalizeAnswerKeys(bothExactAndQuoted, new Set(["0"]))).toBe(bothExactAndQuoted);

  const collidingQuoted = { '"a\\"b"': "First", '"a"b"': "Second" };
  expect(normalizeAnswerKeys(collidingQuoted, new Set(['a"b']))).toBe(collidingQuoted);

  const unknown = { '"99"': "Nope" };
  expect(normalizeAnswerKeys(unknown, new Set(["0"]))).toBe(unknown);
});
