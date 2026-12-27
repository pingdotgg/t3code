import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeLivePreview } from "./livePreview.ts";
import { speechParts } from "./spokenRepairs.ts";

const filler = (count: number) =>
  `${Array.from({ length: count }, (_, i) => `word${i}`).join(" ")}.`;

/** Dictates a text one word at a time and returns the last live text and the final text. */
const dictate = (text: string, missed: (call: number) => boolean = () => false) =>
  Effect.gen(function* () {
    let calls = 0;
    const cleanAll = (part: string) =>
      speechParts(part.replace(/\b(?:um|uh) /g, ""), [])
        .map((piece) => piece.text)
        .join(" ");
    const preview = makeLivePreview((part) =>
      Effect.sync(() =>
        missed(calls++)
          ? { text: part, complete: false }
          : { text: cleanAll(part), complete: true },
      ),
    );
    const spoken = text.split(" ");
    let shown = "";
    for (let i = 1; i <= spoken.length; i++) {
      const update = yield* preview.update({
        committed: spoken.slice(0, i).join(" "),
        tentative: "",
      });
      shown = update.committed + update.tentative;
    }
    return { shown, final: yield* preview.finish(text), whole: cleanAll(text) };
  });

it.effect("cleans a long dictation the same way in pieces as in one go", () =>
  Effect.gen(function* () {
    // Every length moves the point where older sentences settle.
    for (let count = 28; count <= 56; count++)
      for (const text of [
        `Intro ${filler(count)} Tell Bob the wrong plan. Scratch that. Then ${filler(60)}`,
        `Send the report to Bob. Scratch that. Then ${filler(count + 20)} More ${filler(count)}`,
        `Open it. Then ${filler(20)} And ${filler(20)} After that ${filler(count)} Scratch that.`,
        `${filler(20)} ${filler(count)} Check the last commit. Actually no. The last five commits, not just one. Then ${filler(60)}`,
        `Meet on Monday. ${filler(count)} Ship it to Alice, sorry, to Bob. ${filler(70)}`,
      ]) {
        const { shown, final, whole } = yield* dictate(text);
        expect(final).toBe(whole);
        expect(shown).toBe(whole);
      }
  }),
);

it.effect("cleans words again after the cleaner missed an update", () =>
  Effect.gen(function* () {
    const text = `${filler(20)} um ${filler(30)} um ${filler(40)} um ${filler(40)}`;
    const { final } = yield* dictate(text, (call) => call % 3 !== 0 && call < 120);
    expect(final).not.toMatch(/\bum\b/);
  }),
);

it.effect("keeps settled words settled when a filler is dropped from the moving ones", () =>
  Effect.gen(function* () {
    const preview = makeLivePreview((text) =>
      Effect.succeed({ text: text.replace(/\bum /g, ""), complete: true }),
    );
    yield* preview.update({ committed: "Hi there.", tentative: "" });
    expect(yield* preview.update({ committed: "Hi there. ", tentative: "um so" })).toEqual({
      committed: "Hi there. ",
      tentative: "so",
    });
  }),
);

it.effect("a run of cancels reaches a sentence that had already settled", () =>
  Effect.gen(function* () {
    const kept = `${filler(20)} ${filler(20)}`;
    const { shown, final } = yield* dictate(
      `${kept} First ${filler(35)} Second ${filler(20)} Third ${filler(20)} Scratch that. Scratch that. Scratch that.`,
    );
    expect(final).toBe(kept);
    expect(shown).toBe(kept);
  }),
);
