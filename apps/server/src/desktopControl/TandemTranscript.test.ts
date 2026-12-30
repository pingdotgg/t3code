import { describe, expect, it } from "@effect/vitest";

import {
  EMPTY_TRANSCRIPT,
  cutAt,
  groundOf,
  hear,
  heardOf,
  recentWords,
  wordCount,
} from "./TandemTranscript.ts";

const say = (
  transcript: typeof EMPTY_TRANSCRIPT,
  text: string,
  at: number,
  extra: { readonly id?: string; readonly final?: boolean } = {},
) => hear(transcript, { id: extra.id ?? "u1", text, final: extra.final ?? false, at });

const NO_STOP = { at: -Infinity, cuts: new Map() };

describe("TandemTranscript", () => {
  it("reports where a rewrite begins, so earlier decisions know their words changed", () => {
    const first = say(EMPTY_TRANSCRIPT, "check the strip payments", 0);
    expect(first.changedFrom).toBe(0);
    const longer = say(first.transcript, "check the strip payments please", 100);
    expect(longer.changedFrom).toBe(4);
    const rewritten = say(longer.transcript, "check the Stripe payments please", 200);
    expect(rewritten.changedFrom).toBe(2);
    expect(say(rewritten.transcript, "Check the stripe payments, please.", 300).changedFrom).toBe(
      null,
    );
  });

  it("asks at once only for a correction word that is new", () => {
    const first = say(EMPTY_TRANSCRIPT, "open Stripe", 0);
    expect(first.correction).toBe(false);
    const corrected = say(first.transcript, "open Stripe no, Shopify", 100);
    expect(corrected.correction).toBe(true);
    expect(say(corrected.transcript, "open Stripe no, Shopify please", 200).correction).toBe(false);
  });

  it("settles words that stop changing and keeps the rest tentative", () => {
    let current = say(EMPTY_TRANSCRIPT, "open Stripe", 0).transcript;
    current = say(current, "open Stripe and", 100).transcript;
    current = say(current, "open Stripe and check", 200).transcript;
    expect(recentWords(current, 200, { stop: NO_STOP })).toMatchObject({
      settled: "open Stripe",
      tentative: "and check",
    });
    expect(heardOf(current, 0)).toMatchObject({ settled: 2, tentative: true });
    const done = say(current, "open Stripe and check it", 300, { final: true }).transcript;
    expect(recentWords(done, 300, { stop: NO_STOP })).toMatchObject({
      settled: "open Stripe and check it",
      tentative: "",
    });
  });

  it("lets go of words older than half a minute without losing count", () => {
    const old = say(EMPTY_TRANSCRIPT, "open Stripe", 0, { final: true }).transcript;
    const next = say(old, "now Shopify", 31_000, { id: "u2" });
    expect(next.changedFrom).toBe(2);
    expect(next.transcript.words).toHaveLength(2);
    expect(wordCount(next.transcript)).toBe(4);
  });

  it("rests an approval on words said after a moment, whenever they were heard differently", () => {
    let current = say(EMPTY_TRANSCRIPT, "send it to Sam", 100, { final: true }).transcript;
    current = say(current, "schick es nochmal", 300, { id: "u2" }).transcript;
    current = say(current, "schick es noch mal", 500, { id: "u2", final: true }).transcript;
    const ground = (quote: string | undefined, after: number, within = 8, lostAt?: number) =>
      groundOf(current, quote, within, after, [], 600, lostAt);
    const again = { from: 4, words: 8, said: 300, at: 500, by: ["u2", "schick es noch mal"] };
    expect(ground("Schick es noch mal.", 200)).toEqual(again);
    expect(ground("Schick es noch mal.", 400)).toBeUndefined();
    expect(ground("send it to Sam", 200)).toBeUndefined();
    expect(ground("send it again", 200)).toBeUndefined();
    expect(ground(undefined, 200)).toBeUndefined();
    // Nothing older is left that could be meant, but a quote of what is gone is an old yes.
    expect(ground(undefined, 50)).toEqual({ words: 8, said: 500, at: 500 });
    expect(ground("send it again", 50)).toBeUndefined();
    // Before any Stop there is no old yes, so a first request may be misquoted.
    expect(ground("send it again", -Infinity)).toEqual({ words: 8, said: 500, at: 500 });
    expect(ground("send it again", -Infinity, 8, 50)).toEqual({ words: 8, said: 500, at: 500 });
    expect(ground("send it again", -Infinity, 8, 200)).toBeUndefined();
    expect(ground("noch mal", -Infinity, 4)).toEqual({ words: 4, said: 100, at: 100 });
    // Its step was done after both: only the words that approved it are used up.
    const after = (by: ReadonlyArray<string> | undefined, quote?: string) =>
      groundOf(current, quote, 8, -Infinity, [{ at: 550, by }], 600);
    expect(after(["u1", "send it to sam"], "Schick es noch mal")).toEqual(again);
    expect(after(["u1", "send it to sam"], "send it to Sam")).toBeUndefined();
    expect(after(["c1:4", "schick es noch mal"], "Schick es noch mal")).toBeUndefined();
    expect(after(["u1", "send it to sam"])).toBeUndefined();
    expect(after(undefined, "Schick es noch mal")).toBeUndefined();
  });

  it("finds a quote typed with one apostrophe and heard with the other", () => {
    const old = say(EMPTY_TRANSCRIPT, "good morning", 0, { final: true }).transcript;
    const { transcript } = say(old, "tell Sam I’m late", 100, { id: "u2", final: true });
    expect(groundOf(transcript, "tell Sam I'm late", 6, 50, [], 200)).toMatchObject({ said: 100 });
  });

  it("approves nothing with words that recognition moved past a Stop", () => {
    const heard = say(EMPTY_TRANSCRIPT, "email Kim at five thirty", 100).transcript;
    const ground = (text: string, since: number) =>
      groundOf(
        cutAt(say(heard, text, 300, { final: true }).transcript, {
          at: 200,
          cuts: new Map([["u1", { before: "email Kim at five thirty", since }]]),
        }),
        "delete the report",
        20,
        200,
        [],
        400,
      );
    expect(ground("Email Kim at 5:30 don't delete the report", 0)).toBeUndefined();
    expect(ground("Email Kim at five thirty, delete the report", 3)).toMatchObject({ said: 300 });
  });
});
