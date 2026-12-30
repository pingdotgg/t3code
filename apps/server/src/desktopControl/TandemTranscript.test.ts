import { describe, expect, it } from "@effect/vitest";

import { EMPTY_TRANSCRIPT, hear, heardOf, recentWords, wordCount } from "./TandemTranscript.ts";

const say = (
  transcript: typeof EMPTY_TRANSCRIPT,
  text: string,
  at: number,
  extra: { readonly id?: string; readonly final?: boolean } = {},
) => hear(transcript, { id: extra.id ?? "u1", text, final: extra.final ?? false, at });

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
    expect(recentWords(current, 200, { since: 0 })).toEqual({
      settled: "open Stripe",
      tentative: "and check",
    });
    expect(heardOf(current, 0)).toMatchObject({ settled: 2, tentative: true });
    const done = say(current, "open Stripe and check it", 300, { final: true }).transcript;
    expect(recentWords(done, 300, { since: 0 })).toEqual({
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
});
