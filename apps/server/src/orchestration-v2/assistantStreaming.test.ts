import { MessageId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import {
  makeProviderTextDeltaCoalescer,
  providerTextAppended,
} from "./Adapters/ProviderTextDeltaCoalescer.ts";
import { makeAssistantStreamingFilter, splitBufferedAssistantText } from "./assistantStreaming.ts";
import { snapshotCharactersRead } from "./assistantStreaming.testkit.ts";

describe("V2 assistant streaming", () => {
  it("keeps code fences intact", () => {
    expect(splitBufferedAssistantText("Intro\n\n```ts\nx()\n\n")).toEqual({
      ready: "Intro\n\n",
      rest: "```ts\nx()\n\n",
    });
    expect(splitBufferedAssistantText("```ts\nx()\n```\nrest")).toEqual({
      ready: "```ts\nx()\n```\n",
      rest: "rest",
    });
    expect(splitBufferedAssistantText("```a``` is inline.\n\n```\ncode\n\nmore\n")).toEqual({
      ready: "```a``` is inline.\n\n",
      rest: "```\ncode\n\nmore\n",
    });
    expect(splitBufferedAssistantText("Intro\n\n- ```ts\n  x()\n\n  y()")).toEqual({
      ready: "Intro\n\n",
      rest: "- ```ts\n  x()\n\n  y()",
    });
    expect(splitBufferedAssistantText("Intro\n\n- ```ts\n  x()\n\n  ```\nrest")).toEqual({
      ready: "Intro\n\n- ```ts\n  x()\n\n  ```\n",
      rest: "rest",
    });
    expect(splitBufferedAssistantText("Intro\n\n1. ~~~ts\n   x()\n\n   y()")).toEqual({
      ready: "Intro\n\n",
      rest: "1. ~~~ts\n   x()\n\n   y()",
    });
    expect(splitBufferedAssistantText("Intro\n\n-\t```ts\n    x()\n\n\t```\nrest")).toEqual({
      ready: "Intro\n\n-\t```ts\n    x()\n\n\t```\n",
      rest: "rest",
    });
    expect(splitBufferedAssistantText("- ```\n  x\n```\n\nbody\n```\nafter")).toEqual({
      ready: "- ```\n  x\n```\n\nbody\n```\n",
      rest: "after",
    });
    expect(splitBufferedAssistantText("Intro\n\n    - ```\n    output\n\nAfter\n\n")).toEqual({
      ready: "Intro\n\n    - ```\n    output\n\nAfter\n\n",
      rest: "",
    });
  });
});

it("holds a streamed section heading until its content has a boundary", () => {
  expect(splitBufferedAssistantText("Intro\n\n## Results\n\n")).toEqual({
    ready: "Intro\n\n",
    rest: "## Results\n\n",
  });
  expect(splitBufferedAssistantText("**Results**\n\nBody\n\nNext")).toEqual({
    ready: "**Results**\n\nBody\n\n",
    rest: "Next",
  });
});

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

it.each<{ readonly name: string; readonly mode?: "turn"; readonly steps: ReadonlyArray<Step> }>([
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
      { idle: 1_099, shows: [] },
      { idle: 1_100, shows: ["A\n\nB\n\nC\n\nD\n\nE"] },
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
      { at: 0, text: "Intro\n\n```ts\nx()\n", shows: "Intro\n\n" },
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
    name: "turn mode",
    mode: "turn",
    steps: [{ at: 0, text: "A\n\nB", shows: null }, { dueAt: null }],
  },
])("paragraph streaming holds and idle-delivers $name", ({ mode, steps }) => {
  const filter = makeAssistantStreamingFilter(mode ?? "paragraph", 800);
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
});

it("scans each streamed line once while a long code fence is still open", () => {
  const filter = makeAssistantStreamingFilter("paragraph", 800);
  const lineCount = 400;
  let text = "Intro\n\n```ts\n";
  const indexOf = vi.spyOn(String.prototype, "indexOf");
  try {
    for (let line = 0; line < lineCount; line++) {
      text += `const value${line} = ${line};\n`;
      filter.filter(snapshot("m", text, true), line * 400);
    }
    const newlineSearches = indexOf.mock.calls.filter(([search]) => search === "\n").length;
    expect(newlineSearches).toBeLessThan(lineCount * 4);
  } finally {
    indexOf.mockRestore();
  }
  text += "```\n";
  assert.equal(shown(filter.filter(snapshot("m", text, true), lineCount * 400)), text);
});

// What the adapters emit: `appendedText` on a snapshot that only extends the one before it.
const streamOf = (texts: ReadonlyArray<string>, marked: boolean) =>
  texts.map((text, index) => {
    const previous = texts[index - 1] ?? "";
    return {
      ...snapshot("m", text, true),
      ...(marked && text.startsWith(previous) ? { appendedText: text.slice(previous.length) } : {}),
    };
  });

it("reads only the new text of a long reply whose snapshots say what they appended", () => {
  const texts = ["Intro\n\n"];
  for (let chunk = 1; chunk < 2_000; chunk++) texts.push(texts[chunk - 1] + "a".repeat(64));
  const answer = texts.at(-1)!.length;
  const read = (marked: boolean) => {
    const events = streamOf(texts, marked);
    const filter = makeAssistantStreamingFilter("paragraph", 800);
    return snapshotCharactersRead(events, () => {
      for (const [index, event] of events.entries()) {
        assert.equal(shown(filter.filter(event, index * 50)), index === 0 ? "Intro\n\n" : null);
      }
    });
  };
  // Without the appended text every update past the 400 ms pacing reads the whole text so far.
  expect(read(false)).toBeGreaterThan(100 * answer);
  expect(read(true)).toBeLessThan(answer);
});

effectIt.effect("reads a long Codex or Claude item once from its coalescer to delivery", () =>
  Effect.gen(function* () {
    // The adapters put a flush's whole text and its appended text on the event, like this.
    const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    const coalescer = yield* makeProviderTextDeltaCoalescer({
      flushIntervalMs: 50,
      emit: (update) =>
        Effect.sync(() => {
          events.push({
            ...snapshot("m", update.snapshot, !update.completed),
            ...providerTextAppended(update),
          });
        }),
    });
    const delta = "a".repeat(64);
    const chunks = 1_000;
    yield* coalescer.append({ turnId: "turn", itemId: "item", delta: "Intro\n\n" });
    yield* TestClock.adjust("50 millis");
    for (let index = 0; index < chunks; index += 1) {
      yield* coalescer.append({ turnId: "turn", itemId: "item", delta });
      yield* TestClock.adjust("50 millis");
    }
    yield* coalescer.complete({ turnId: "turn", itemId: "item" });
    assert.equal(events.length, chunks + 2);

    const filter = makeAssistantStreamingFilter("paragraph", 800);
    const delivered: Array<string | null> = [];
    const read = snapshotCharactersRead(events, () => {
      for (const [index, event] of events.entries()) {
        delivered.push(shown(filter.filter(event, index * 50)));
      }
    });
    const answer = `Intro\n\n${delta.repeat(chunks)}`;
    assert.deepEqual(
      delivered.filter((text) => text !== null),
      ["Intro\n\n", answer],
    );
    // The first paragraph is read to deliver it; no held update reads the text behind it.
    assert.isBelow(read, answer.length);
  }),
);

it.each([
  ["- x", "A\nB\n"],
  ["- ", ""],
  ["-x", ""],
  ["12. x", "A\nB\n"],
  ["12.x", ""],
  ["123456789) y", "A\nB\n"],
  ["1234567890. x", ""],
  ["  *\tz", "A\nB\n"],
  ["\t+  ", ""],
  ["a - x", ""],
])("ends the text before a partial line %j only when it starts a list item", (partial, ready) => {
  assert.equal(splitBufferedAssistantText(`A\nB\n${partial}`).ready, ready);
  // The same line arriving one character at a time.
  const text = `A\nB\n${partial}`;
  const filter = makeAssistantStreamingFilter("paragraph", 800);
  const events = streamOf(
    Array.from(text, (_, index) => text.slice(0, index + 1)),
    true,
  );
  const last = events
    .map((event, index) => shown(filter.filter(event, index * 500)))
    .findLast(Boolean);
  assert.equal(last ?? "", ready);
});

it.each([
  {
    name: "paragraphs, a list and a fence",
    texts: [
      "Intro",
      "Intro\n\n- one\n- tw",
      "Intro\n\n- one\n- two\n\n```ts\nx()",
      "Intro\n\n- one\n- two\n\n```ts\nx()\n```\n\nEnd",
    ],
  },
  {
    name: "a rewrite and a truncation",
    texts: [
      "One\n\nTwo",
      "One\n\nTwo\n\nThree",
      "Uno\n\nDos\n\nTres",
      "Uno\n\nDos\n\nTres\n\nCuatro",
      "Uno\n\n",
      "Uno\n\nDos\n\n",
    ],
  },
  {
    name: "a list item arriving a character at a time",
    texts: Array.from("A\nB\n  12. item\nmore\n\n- x", (_, index) =>
      "A\nB\n  12. item\nmore\n\n- x".slice(0, index + 1),
    ),
  },
  {
    name: "a line ending split across snapshots",
    texts: [
      "Intro\r\nBody\r\n\r",
      "Intro\r\nBody\r\n\r\nNext",
      "Intro\r\nBody\r\n\r\nNext\r\n\r\nLast",
    ],
  },
])("delivers marked and unmarked snapshots alike across $name", ({ texts }) => {
  // Snapshots 500 ms apart reach a boundary check each time; 300 ms apart, idle delivery too.
  for (const gap of [500, 300, 900]) {
    const run = (marked: boolean) => {
      const filter = makeAssistantStreamingFilter("paragraph", 800);
      return streamOf(texts, marked).flatMap((event, index) => [
        ...filter.takeIdleFlushes(index * gap).map(shown),
        shown(filter.filter(event, index * gap)),
      ]);
    };
    assert.deepEqual(run(true), run(false));
  }
});
