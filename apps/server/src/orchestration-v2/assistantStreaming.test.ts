import { MessageId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import { assert, it } from "vite-plus/test";
import {
  ASSISTANT_VIEWED_PARAGRAPH_THROTTLE_MS,
  type AssistantStreamingOptions,
  makeAssistantStreamingFilter,
} from "./assistantStreaming.ts";

type Step =
  // A snapshot at `at` ms, and the text it delivers at once (null when held back).
  | { readonly at: number; readonly text: string; readonly shows: string | null }
  | { readonly at: number; readonly final: string }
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
  }) satisfies ProviderAdapter.ProviderAdapterV2Event;
const shown = (event: ProviderAdapter.ProviderAdapterV2Event | null) =>
  event?.type === "message.updated" ? event.message.text : null;

// What RunExecutionService passes for a viewed thread.
const production: AssistantStreamingOptions = {
  throttleMs: ASSISTANT_VIEWED_PARAGRAPH_THROTTLE_MS,
  paragraphBoundariesAfterFirst: true,
};

const paragraphCases: ReadonlyArray<{
  readonly name: string;
  readonly mode?: "turn";
  readonly options?: AssistantStreamingOptions;
  readonly steps: ReadonlyArray<Step>;
  // The same inputs under the production options, where those deliver differently.
  readonly withProduction?: ReadonlyArray<Step>;
}> = [
  {
    name: "an unfinished code fence",
    steps: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      { dueAt: 800 },
      { idle: 799, shows: [] },
      { idle: 800, shows: ["A\n\n```ts\nx()"] },
      { dueAt: null },
      { at: 1_300, text: "A\n\n```ts\nx()\n```\n\nB", shows: "A\n\n```ts\nx()\n```\n\nB" },
    ],
    withProduction: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      { dueAt: 800 },
      { idle: 799, shows: [] },
      { idle: 800, shows: ["A\n\n```ts\nx()"] },
      { dueAt: null },
      { at: 1_300, text: "A\n\n```ts\nx()\n```\n\nB", shows: "A\n\n```ts\nx()\n```\n\n" },
    ],
  },
  {
    name: "a leading-edge first word and throttled follow-ups",
    steps: [
      { at: 0, text: "Hello", shows: "Hello" },
      { dueAt: null },
      { at: 20, text: "Hello, world", shows: null },
      { dueAt: 75 },
      { idle: 74, shows: [] },
      { idle: 75, shows: ["Hello, world"] },
      { at: 150, text: "Hello, world!", shows: "Hello, world!" },
    ],
    withProduction: [
      { at: 0, text: "Hello", shows: "Hello" },
      { dueAt: null },
      { at: 20, text: "Hello, world", shows: null },
      { dueAt: 820 },
      { idle: 75, shows: [] },
      { at: 150, text: "Hello, world!", shows: null },
      { idle: 950, shows: ["Hello, world!"] },
    ],
  },
  {
    name: "a list's partial last item",
    options: production,
    steps: [
      { at: 0, text: "Steps:", shows: "Steps:" },
      { at: 399, text: "Steps:\n\n- one\n- tw", shows: null },
      { at: 400, text: "Steps:\n\n- one\n- tw", shows: "Steps:\n\n- one\n" },
      { idle: 1_200, shows: ["Steps:\n\n- one\n- tw"] },
      { at: 1_700, text: "Steps:\n\n- one\n- two\n- th", shows: "Steps:\n\n- one\n- two\n" },
    ],
  },
  {
    name: "an incomplete table row",
    options: production,
    steps: [
      { at: 0, text: "Intro.", shows: "Intro." },
      { at: 400, text: "Intro.\n\n| a | b |\n|---|---|\n| 1 |", shows: "Intro.\n\n" },
      { idle: 1_200, shows: ["Intro.\n\n| a | b |\n|---|---|\n| 1 |"] },
      {
        at: 1_700,
        text: "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter",
        shows: "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n",
      },
    ],
  },
  {
    name: "more of the same paragraph after an idle delivery",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\nB" },
      { at: 20, text: "A\n\nB more", shows: null },
      { idle: 74, shows: [] },
      { idle: 75, shows: ["A\n\nB more"] },
      { idle: 5_000, shows: [] },
      { at: 5_100, text: "A\n\nB more and", shows: "A\n\nB more and" },
      { at: 5_120, text: "A\n\nB more and.\n\nC", shows: null },
      { at: 5_300, final: "A\n\nB more and.\n\nC." },
      { idle: 10_000, shows: [] },
    ],
    withProduction: [
      { at: 0, text: "A\n\nB", shows: "A\n\nB" },
      { at: 20, text: "A\n\nB more", shows: null },
      { idle: 75, shows: [] },
      { idle: 5_000, shows: ["A\n\nB more"] },
      { at: 5_100, text: "A\n\nB more and", shows: null },
      { at: 5_120, text: "A\n\nB more and.\n\nC", shows: null },
      { at: 5_300, final: "A\n\nB more and.\n\nC." },
      { idle: 10_000, shows: [] },
    ],
  },
  {
    name: "completion at the idle deadline",
    steps: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      { at: 800, final: "A\n\n```ts\nx()\n```" },
      { idle: 800, shows: [] },
    ],
  },
  {
    name: "completion right after an idle delivery at the same instant",
    steps: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      { idle: 800, shows: ["A\n\n```ts\nx()"] },
      { at: 800, final: "A\n\n```ts\nx()\n```" },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    name: "several fast paragraphs inside the throttle",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\nB" },
      { at: 20, text: "A\n\nB\n\nC", shows: null },
      { at: 40, text: "A\n\nB\n\nC\n\nD", shows: null },
      { at: 60, text: "A\n\nB\n\nC\n\nD\n\nE", shows: null },
      { idle: 74, shows: [] },
      { idle: 75, shows: ["A\n\nB\n\nC\n\nD\n\nE"] },
    ],
    withProduction: [
      { at: 0, text: "A\n\nB", shows: "A\n\nB" },
      { at: 20, text: "A\n\nB\n\nC", shows: null },
      { at: 40, text: "A\n\nB\n\nC\n\nD", shows: null },
      { at: 60, text: "A\n\nB\n\nC\n\nD\n\nE", shows: null },
      { idle: 75, shows: [] },
      { dueAt: 860 },
      { idle: 860, shows: ["A\n\nB\n\nC\n\nD\n\nE"] },
    ],
  },
  {
    name: "two messages due at different times",
    steps: [
      { id: "a", at: 0, text: "A\n\n```ts\nx", shows: "A\n\n" },
      { id: "b", at: 300, text: "B\n\n```ts\ny", shows: "B\n\n" },
      { dueAt: 800 },
      { idle: 800, shows: ["A\n\n```ts\nx"] },
      { dueAt: 1_100 },
      { idle: 1_100, shows: ["B\n\n```ts\ny"] },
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
    // Rewrites replace delivered text after the throttle; empty truncation waits for idle.
    name: "provider rewrites and truncation",
    steps: [
      { at: 0, text: "Original long paragraph.\n\n", shows: "Original long paragraph.\n\n" },
      { at: 1_000, text: "New.\n\n", shows: "New.\n\n" },
      { at: 1_020, text: "Old.\n\n", shows: null },
      { idle: 1_075, shows: ["Old.\n\n"] },
      { at: 2_500, text: "Old", shows: "Old" },
      { at: 4_000, text: "", shows: null },
      { idle: 4_800, shows: [""] },
    ],
    // A rewrite with no finished paragraph waits for the idle flush like any other partial one.
    withProduction: [
      { at: 0, text: "Original long paragraph.\n\n", shows: "Original long paragraph.\n\n" },
      { at: 1_000, text: "New.\n\n", shows: "New.\n\n" },
      { at: 1_020, text: "Old.\n\n", shows: null },
      { idle: 1_075, shows: [] },
      { at: 2_500, text: "Old", shows: null },
      { at: 4_000, text: "", shows: null },
      { idle: 4_800, shows: [""] },
    ],
  },
  {
    name: "a rewrite that drops an open code fence",
    steps: [
      { at: 0, text: "Intro\n\n```ts\nx()\n", shows: "Intro\n\n" },
      { at: 400, text: "Retry\n\n- a\n- b", shows: "Retry\n\n- a\n- b" },
    ],
    withProduction: [
      { at: 0, text: "Intro\n\n```ts\nx()\n", shows: "Intro\n\n" },
      { at: 400, text: "Retry\n\n- a\n- b", shows: "Retry\n\n- a\n" },
    ],
  },
  {
    name: "paragraphs separated by carriage-return line endings",
    steps: [
      { at: 0, text: "Intro\r\rBody", shows: "Intro\r\rBody" },
      { dueAt: null },
      { at: 1_200, text: "Intro\r\rBody\r\rNext", shows: "Intro\r\rBody\r\rNext" },
    ],
    withProduction: [
      { at: 0, text: "Intro\r\rBody", shows: "Intro\r\rBody" },
      { dueAt: null },
      { at: 1_200, text: "Intro\r\rBody\r\rNext", shows: "Intro\r\rBody\r\r" },
    ],
  },
  {
    name: "CRLF split across snapshots",
    steps: [
      { at: 0, text: "Intro\r", shows: "Intro\r" },
      { at: 400, text: "Intro\r\nBody", shows: "Intro\r\nBody" },
      { at: 800, text: "Intro\r\nBody\r\n\r", shows: "Intro\r\nBody\r\n\r" },
      { at: 1_200, text: "Intro\r\nBody\r\n\r\nNext", shows: "Intro\r\nBody\r\n\r\nNext" },
    ],
    withProduction: [
      { at: 0, text: "Intro\r", shows: "Intro\r" },
      { at: 400, text: "Intro\r\nBody", shows: null },
      { at: 800, text: "Intro\r\nBody\r\n\r", shows: "Intro\r\nBody\r\n\r" },
      { at: 1_200, text: "Intro\r\nBody\r\n\r\nNext", shows: "Intro\r\nBody\r\n\r\n" },
    ],
  },
  {
    name: "turn mode",
    mode: "turn",
    steps: [{ at: 0, text: "A\n\nB", shows: null }, { dueAt: null }],
  },
];
const runSteps = (
  filter: ReturnType<typeof makeAssistantStreamingFilter>,
  steps: ReadonlyArray<Step>,
) => {
  for (const step of steps) {
    if ("dueAt" in step) assert.equal(filter.nextIdleFlushAt(), step.dueAt);
    else if ("idle" in step)
      assert.deepEqual(filter.takeIdleFlushes(step.idle).map(shown), [...step.shows]);
    else if ("final" in step)
      assert.equal(shown(filter.filter(snapshot("m", step.final, false), step.at)), step.final);
    else
      assert.equal(
        shown(filter.filter(snapshot("id" in step ? step.id : "m", step.text, true), step.at)),
        step.shows,
      );
  }
};
it.each(paragraphCases)(
  "paragraph streaming holds and idle-delivers $name",
  ({ mode, options, steps }) =>
    runSteps(makeAssistantStreamingFilter(mode ?? "paragraph", 800, options), steps),
);
it.each(paragraphCases.filter((testCase) => testCase.options === undefined))(
  "paragraph streaming with production options holds and idle-delivers $name",
  ({ mode, steps, withProduction }) =>
    runSteps(
      makeAssistantStreamingFilter(mode ?? "paragraph", 800, production),
      withProduction ?? steps,
    ),
);
