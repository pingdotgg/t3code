import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import { assert, it } from "vite-plus/test";
import { makeAssistantStreamingFilter } from "./assistantStreaming.ts";

type Step =
  // A snapshot at `at` ms, and the text it delivers at once (null when held back).
  | { readonly at: number; readonly text: string; readonly shows: string | null }
  | { readonly at: number; readonly final: string; readonly hidden?: true }
  | { readonly id: string; readonly at: number; readonly text: string; readonly shows: string }
  // Held snapshots due by `idle` ms, delivered whole.
  | { readonly idle: number; readonly shows: ReadonlyArray<string> }
  | { readonly dueAt: number | null };

const createdAt = DateTime.makeUnsafe(0);
const snapshot = (id: string, text: string, streaming: boolean) =>
  ({
    type: "message.updated",
    driver: ProviderDriverKind.make("codex"),
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt,
      updatedAt: createdAt,
    },
  }) satisfies ProviderAdapter.ProviderAdapterEvent;
const reasoning = (id: string, text: string, streaming: boolean) =>
  ({
    type: "turn_item.updated",
    driver: ProviderDriverKind.make("codex"),
    turnItem: {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: streaming ? "running" : "completed",
      title: null,
      startedAt: createdAt,
      completedAt: null,
      updatedAt: createdAt,
      type: "reasoning",
      text,
      streaming,
    },
  }) satisfies ProviderAdapter.ProviderAdapterEvent;
const shown = (event: ProviderAdapter.ProviderAdapterEvent | null) =>
  event?.type === "message.updated"
    ? event.message.text
    : event?.type === "turn_item.updated" && event.turnItem.type === "reasoning"
      ? event.turnItem.text
      : null;

const paragraphCases: ReadonlyArray<{
  readonly name: string;
  readonly mode?: "turn";
  readonly reasoning?: true;
  readonly steps: ReadonlyArray<Step>;
}> = [
  {
    name: "an unfinished code fence",
    steps: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      { dueAt: 800 },
      { idle: 799, shows: [] },
      { idle: 800, shows: ["A\n\n```ts\nx()"] },
      { dueAt: null },
      { at: 1_300, text: "A\n\n```ts\nx()\n```\n\nB", shows: "A\n\n```ts\nx()\n```\n\n" },
    ],
  },
  {
    name: "a code fence that keeps growing line by line",
    steps: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      // Completed line `x()\n` streams at once while partial `y()` stays held.
      { at: 500, text: "A\n\n```ts\nx()\ny()", shows: "A\n\n```ts\nx()\n" },
      { idle: 800, shows: [] },
      { dueAt: 1_300 },
      // Partial closing fence `` stays held until terminated.
      { at: 900, text: "A\n\n```ts\nx()\ny()\n``", shows: "A\n\n```ts\nx()\ny()\n" },
      { idle: 1_699, shows: [] },
      { idle: 1_700, shows: ["A\n\n```ts\nx()\ny()\n``"] },
    ],
  },
  {
    name: "a code fence with a single growing line",
    steps: [
      { at: 0, text: "A\n\n```ts\nx", shows: "A\n\n" },
      { at: 500, text: "A\n\n```ts\nx + y", shows: null },
      { idle: 800, shows: ["A\n\n```ts\nx + y"] },
      { at: 900, text: "A\n\n```ts\nx + y + z", shows: null },
      { dueAt: 1_700 },
    ],
  },
  {
    name: "a list's partial last item",
    steps: [
      { at: 0, text: "Steps:\n\n- one\n- tw", shows: "Steps:\n\n- one\n" },
      { idle: 800, shows: ["Steps:\n\n- one\n- tw"] },
      { at: 1_300, text: "Steps:\n\n- one\n- two\n- th", shows: "Steps:\n\n- one\n- two\n" },
    ],
  },
  {
    name: "an incomplete table row",
    steps: [
      { at: 0, text: "Intro.\n\n| a | b |\n|---|---|\n| 1 |", shows: "Intro.\n\n" },
      { idle: 800, shows: ["Intro.\n\n| a | b |\n|---|---|\n| 1 |"] },
      {
        at: 1_300,
        text: "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter",
        shows: "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n",
      },
    ],
  },
  {
    name: "a growing table delivers completed rows without half-rows",
    steps: [
      {
        at: 0,
        text: "## Summary\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 |",
        shows: "## Summary\n\n| a | b |\n|---|---|\n| 1 | 2 |\n",
      },
      {
        at: 400,
        text: "## Summary\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 |",
        shows: "## Summary\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n",
      },
      { idle: 1_200, shows: ["## Summary\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 |"] },
    ],
  },
  {
    name: "long single-paragraph prose that keeps growing without a boundary",
    steps: [
      { at: 0, text: "First sentence", shows: null },
      { at: 500, text: "First sentence keeps growing", shows: null },
      { idle: 799, shows: [] },
      { idle: 800, shows: ["First sentence keeps growing"] },
      { at: 900, text: "First sentence keeps growing more", shows: null },
      { dueAt: 1_700 },
    ],
  },
  {
    name: "blockquotes and alert headers",
    steps: [
      { at: 0, text: "> [!NOTE]\n> ", shows: null },
      { at: 400, text: "> [!NOTE]\n> First line.\n> Second", shows: "> [!NOTE]\n> First line.\n" },
      { idle: 800, shows: [] },
      { dueAt: 1_200 },
    ],
  },
  {
    name: "more of the same paragraph after an idle delivery",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { idle: 800, shows: ["A\n\nB"] },
      { at: 900, text: "A\n\nB more", shows: null },
      { idle: 1_699, shows: [] },
      { idle: 1_700, shows: ["A\n\nB more"] },
      { idle: 5_000, shows: [] },
      // Its only boundary is behind what the idle delivery showed.
      { at: 5_100, text: "A\n\nB more and", shows: null },
      { at: 5_200, text: "A\n\nB more and.\n\nC", shows: "A\n\nB more and.\n\n" },
      { at: 5_300, final: "A\n\nB more and.\n\nC." },
      { idle: 10_000, shows: [] },
    ],
  },
  {
    name: "completion at the idle deadline",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { at: 800, final: "A\n\nB." },
      { idle: 800, shows: [] },
    ],
  },
  {
    name: "completion right after an idle delivery at the same instant",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { idle: 800, shows: ["A\n\nB"] },
      { at: 800, final: "A\n\nB." },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    name: "several fast paragraphs inside the throttle",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { at: 100, text: "A\n\nB\n\nC", shows: null },
      { at: 200, text: "A\n\nB\n\nC\n\nD", shows: null },
      { at: 300, text: "A\n\nB\n\nC\n\nD\n\nE", shows: null },
      { idle: 799, shows: [] },
      { idle: 800, shows: ["A\n\nB\n\nC\n\nD\n\nE"] },
    ],
  },
  {
    name: "two messages due at different times",
    steps: [
      { id: "a", at: 0, text: "A\n\nx", shows: "A\n\n" },
      { id: "b", at: 300, text: "B\n\ny", shows: "B\n\n" },
      { dueAt: 800 },
      { idle: 800, shows: ["A\n\nx"] },
      { dueAt: 1_100 },
      { idle: 1_100, shows: ["B\n\ny"] },
    ],
  },
  {
    name: "empty text",
    steps: [{ at: 0, text: "", shows: null }, { dueAt: null }],
  },
  {
    name: "whitespace-only text",
    steps: [
      { at: 0, text: " \n", shows: null },
      { idle: 800, shows: [" \n"] },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    // Rewrites replace delivered text: shorter at once, same length after the throttle.
    name: "provider rewrites and truncation",
    steps: [
      { at: 0, text: "Original long paragraph.\n\n", shows: "Original long paragraph.\n\n" },
      { at: 1_000, text: "New.\n\n", shows: "New.\n\n" },
      { at: 1_100, text: "Old.\n\n", shows: null },
      { idle: 1_900, shows: ["Old.\n\n"] },
      { at: 2_500, text: "Old", shows: null },
      { idle: 3_300, shows: ["Old"] },
      { at: 4_000, text: "", shows: null },
      { idle: 4_800, shows: [""] },
    ],
  },
  {
    name: "a rewrite that drops an open code fence",
    steps: [
      { at: 0, text: "Intro\n\n```ts\nx()\n", shows: "Intro\n\n```ts\nx()\n" },
      { at: 400, text: "Retry\n\n- a\n- b", shows: "Retry\n\n- a\n" },
    ],
  },
  {
    name: "paragraphs separated by carriage-return line endings",
    steps: [
      { at: 0, text: "Intro\r\rBody", shows: "Intro\r\r" },
      { dueAt: 800 },
      { idle: 800, shows: ["Intro\r\rBody"] },
      { at: 1_200, text: "Intro\r\rBody\r\rNext", shows: "Intro\r\rBody\r\r" },
    ],
  },
  {
    name: "CRLF split across snapshots",
    steps: [
      { at: 0, text: "Intro\r", shows: null },
      { at: 400, text: "Intro\r\nBody", shows: null },
      { at: 800, text: "Intro\r\nBody\r\n\r", shows: "Intro\r\nBody\r\n\r" },
      { at: 1_200, text: "Intro\r\nBody\r\n\r\nNext", shows: "Intro\r\nBody\r\n\r\n" },
      { idle: 2_000, shows: ["Intro\r\nBody\r\n\r\nNext"] },
    ],
  },
  {
    name: "reasoning that keeps growing without a boundary",
    reasoning: true,
    steps: [
      { at: 0, text: "Checking", shows: null },
      { at: 500, text: "Checking the diff", shows: null },
      { idle: 800, shows: ["Checking the diff"] },
      { at: 900, text: "Checking the diff again", shows: null },
      { dueAt: 1_700 },
    ],
  },
  {
    name: "rewrites before delivery reset the idle deadline while post-rewrite appends keep it",
    reasoning: true,
    steps: [
      { at: 0, text: "Original draft", shows: null },
      { at: 500, text: "Replacement draft", shows: null },
      { idle: 800, shows: [] },
      { dueAt: 1_300 },
      { idle: 1_300, shows: ["Replacement draft"] },
      { at: 1_400, text: "Fresh rewrite", shows: null },
      { at: 1_700, text: "Fresh rewrite grows", shows: null },
      { at: 2_000, text: "Fresh rewrite grows continuously", shows: null },
      { idle: 2_200, shows: ["Fresh rewrite grows continuously"] },
    ],
  },
  {
    name: "headings, alerts, and list items with pipes interrupt a GFM table",
    steps: [
      {
        at: 0,
        text: "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\npartial",
        shows: "| A | B |\n|---|---|\n| 1 | 2 |\n",
      },
      {
        at: 400,
        text: "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\nBody\n\n| X | Y |\n|---|---|\n| 3 | 4 |\n> [!NOTE]\n",
        shows:
          "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\nBody\n\n| X | Y |\n|---|---|\n| 3 | 4 |\n",
      },
      {
        at: 800,
        text: "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\nBody\n\n| X | Y |\n|---|---|\n| 3 | 4 |\n> [!NOTE]\n> Callout\n",
        shows:
          "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\nBody\n\n| X | Y |\n|---|---|\n| 3 | 4 |\n> [!NOTE]\n> Callout\n",
      },
      {
        at: 1_200,
        text: "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\nBody\n\n| X | Y |\n|---|---|\n| 3 | 4 |\n> [!NOTE]\n> Callout\n| P | Q |\n|---|---|\n| 5 | 6 |\n- item | pipe\n",
        shows:
          "| A | B |\n|---|---|\n| 1 | 2 |\n# Next | section\nBody\n\n| X | Y |\n|---|---|\n| 3 | 4 |\n> [!NOTE]\n> Callout\n| P | Q |\n|---|---|\n| 5 | 6 |\n",
      },
    ],
  },
  {
    name: "blockquoted tables hold until the first body row instead of flashing raw pipes",
    steps: [
      { at: 0, text: "> | A | B |\n", shows: null },
      { at: 400, text: "> | A | B |\n> |---|---|\n", shows: null },
      {
        at: 800,
        text: "> | A | B |\n> |---|---|\n> | 1 | 2 |\n",
        shows: "> | A | B |\n> |---|---|\n> | 1 | 2 |\n",
      },
    ],
  },
  {
    name: "nothing of a browser-complete marker",
    steps: [
      { at: 0, text: "::browser-", shows: null },
      { at: 100, text: '::browser-complete{title="Checked {a} and', shows: null },
      { idle: 900, shows: [] },
      { at: 1_000, final: '::browser-complete{title="Checked {a} and {b}"}\n', hidden: true },
      { at: 1_300, text: '::browser-complete{title="A"} is', shows: null },
      { idle: 2_100, shows: ['::browser-complete{title="A"} is'] },
      { at: 2_200, final: '::browser-complete{title="A"} is like ::browser-complete{title="B"}' },
    ],
  },
  {
    name: "turn mode",
    mode: "turn",
    steps: [{ at: 0, text: "A\n\nB", shows: null }, { dueAt: null }],
  },
];
it.each(paragraphCases)(
  "paragraph streaming holds and idle-delivers $name",
  ({ mode, reasoning: isReasoning, steps }) => {
    const filter = makeAssistantStreamingFilter(mode ?? "paragraph", 800, 400);
    const item = isReasoning ? reasoning : snapshot;
    for (const step of steps) {
      if ("dueAt" in step) assert.equal(filter.nextIdleFlushAt(), step.dueAt);
      else if ("idle" in step)
        assert.deepEqual(filter.takeIdleFlushes(step.idle).map(shown), [...step.shows]);
      else if ("final" in step)
        assert.equal(
          shown(filter.filter(item("m", step.final, false), step.at)),
          step.hidden ? null : step.final,
        );
      else
        assert.equal(
          shown(filter.filter(item("id" in step ? step.id : "m", step.text, true), step.at)),
          step.shows,
        );
    }
  },
);

it("paragraph streaming defaults to 200ms throttle and 400ms idle flush", () => {
  const filter = makeAssistantStreamingFilter("paragraph");
  assert.equal(shown(filter.filter(snapshot("m", "A\n\nB", true), 0)), "A\n\n");
  assert.equal(shown(filter.filter(snapshot("m", "A\n\nB\n\nC", true), 199)), null);
  assert.equal(shown(filter.filter(snapshot("m", "A\n\nB\n\nC", true), 200)), "A\n\nB\n\n");
  assert.deepEqual(filter.takeIdleFlushes(599).map(shown), []);
  assert.deepEqual(filter.takeIdleFlushes(600).map(shown), ["A\n\nB\n\nC"]);
});

it("table separator detection rejects malformed and wide-whitespace delimiter lines", () => {
  const filter = makeAssistantStreamingFilter("paragraph");
  const pathological = `| a | b |\n|---${" ".repeat(64_000)}x\n| 1 | 2 |\n`;
  assert.equal(shown(filter.filter(snapshot("m1", pathological, true), 0)), null);
  assert.equal(
    shown(filter.filter(snapshot("m2", "| a | b |\n    |---|---|\n| 1 | 2 |\n", true), 0)),
    null,
  );
  assert.equal(
    shown(filter.filter(snapshot("m3", "| a | b |\n| --- | |\n| 1 | 2 |\n", true), 0)),
    null,
  );
  assert.equal(
    shown(filter.filter(snapshot("m4", "| a | b |\n| :--- | ---: |\n| 1 | 2 |\n", true), 0)),
    "| a | b |\n| :--- | ---: |\n| 1 | 2 |\n",
  );
});
