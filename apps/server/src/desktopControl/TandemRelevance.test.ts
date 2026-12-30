import { describe, expect, it } from "@effect/vitest";

import * as TandemRelevance from "./TandemRelevance.ts";

const REPLY = "Sam wrote back, he is not free on Friday.";

/** `fresh` counts the words at the end that are new. */
const skips = (
  text: string,
  input: { said?: string; fresh?: number; at?: number; approvalWaits?: boolean } = {},
) => {
  const words = text.split(" ");
  const said =
    input.said === undefined
      ? TandemRelevance.NOTHING_TOLD
      : TandemRelevance.tell(input.said, { aloud: true, at: 0 });
  return TandemRelevance.skips(said, {
    utterance: words,
    fresh: words.slice(-(input.fresh ?? 1)),
    startedAt: input.at ?? 0,
    approvalWaits: input.approvalWaits ?? false,
  });
};

// The same cases as TruSphere's ml/tandem-call/tests/test_parts.py, so both paths judge alike.
describe("TandemRelevance", () => {
  it.each(["um", "Okay.", "mm-hm", "um yeah", "open it um"])("skips %s", (text) => {
    expect(skips(text)).toBe(true);
  });

  it("keeps an acknowledgement that is part of a sentence", () => {
    expect(skips("is that okay")).toBe(false);
    expect(skips("okay open", { fresh: 2 })).toBe(false);
  });

  it.each(["yes", "ok", "mm-hm", "um yeah"])("takes %s as an answer", (text) => {
    expect(skips(text, { said: "Shall I look for Sam?" })).toBe(false);
    expect(skips(text, { approvalWaits: true })).toBe(false);
    expect(skips(text, { said: "Sam wrote back." })).toBe(true);
  });

  it("skips a hesitation even when something was asked", () => {
    expect(skips("um", { approvalWaits: true })).toBe(true);
  });

  it("takes a yes to a question that was only written", () => {
    const written = TandemRelevance.tell("Which Sam?", { aloud: false, at: 0 });
    const heard = { utterance: ["yes"], fresh: ["yes"], startedAt: 0, approvalWaits: false };
    expect(TandemRelevance.skips(written, heard)).toBe(false);
  });

  it("skips Tandem's own words, though one was misheard", () => {
    expect(skips("Sam wrote back he is not", { said: REPLY })).toBe(true);
    expect(skips("some wrote back he is", { said: REPLY })).toBe(true);
  });

  it.each([
    { why: "too short to tell", text: "wrote back" },
    { why: "more than an echo", text: "Sam wrote back he is not free stop" },
    { why: "long after it", text: "Sam wrote back", at: 60_000 },
  ])("keeps what is $why", ({ text, at = 0 }) => {
    expect(skips(text, { said: REPLY, at })).toBe(false);
  });

  it("tells an answer in the question's own words from its echo", () => {
    const said = "Shall I send it to Sam?";
    expect(skips("shall I send it", { said })).toBe(true);
    expect(skips("send it to Sam", { said })).toBe(false);
    // Answered at once, both are one utterance.
    expect(skips("Shall I send it to Sam? Send", { said })).toBe(false);
  });
});
