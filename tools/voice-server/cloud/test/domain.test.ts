import { describe, expect, it } from "vitest";
import { fits, parseCap, shortfall, utcDay, validSeconds } from "../src/domain/budget.ts";
import { toRecognition } from "../src/domain/recognition.ts";
import { parseVocabulary } from "../src/domain/vocabulary.ts";

describe("budget", () => {
  it("counts UTC days, when Workers AI resets its free neurons", () => {
    expect(utcDay(Date.UTC(2026, 10, 28, 23, 59))).toBe("2026-11-28");
    expect(utcDay(Date.UTC(2026, 10, 29, 0, 0))).toBe("2026-11-29");
  });
  it("fails closed on a missing or broken cap", () => {
    expect(parseCap(undefined)).toBe(0);
    expect(parseCap("abc")).toBe(0);
    expect(parseCap("-5")).toBe(0);
    expect(parseCap("6000")).toBe(6000);
    expect(fits(0, 1, parseCap(undefined))).toBe(false);
  });
  it("admits up to the cap and not beyond", () => {
    expect(fits(5990, 10, 6000)).toBe(true);
    expect(fits(5990, 10.5, 6000)).toBe(false);
  });
  it("refuses lengths no recording has", () => {
    expect(validSeconds(0)).toBe(false);
    expect(validSeconds(Number.NaN)).toBe(false);
    expect(validSeconds("30")).toBe(false);
    expect(validSeconds(30)).toBe(true);
    expect(validSeconds(4000)).toBe(false);
  });
  it("books only a longer measured length on top", () => {
    expect(shortfall(30, 32.5)).toBe(2.5);
    expect(shortfall(30, 28)).toBe(0);
    expect(shortfall(30, undefined)).toBe(0);
  });
});

describe("vocabulary", () => {
  it("accepts a prompt with corrections", () => {
    expect(
      parseVocabulary({ prompt: "Über Pidohr.", corrections: { Pidohr: ["Pidor"] }, extra: 1 }),
    ).toEqual({
      prompt: "Über Pidohr.",
      corrections: { Pidohr: ["Pidor"] },
    });
  });
  it("refuses broken shapes with a reason", () => {
    expect(parseVocabulary(null)).toBeTypeOf("string");
    expect(parseVocabulary({ prompt: 1, corrections: {} })).toBeTypeOf("string");
    expect(parseVocabulary({ prompt: "", corrections: [] })).toBeTypeOf("string");
    expect(parseVocabulary({ prompt: "", corrections: { Pidohr: "Pidor" } })).toBeTypeOf("string");
    expect(parseVocabulary({ prompt: "", corrections: { Pidohr: ["a\nb"] } })).toBeTypeOf("string");
    expect(parseVocabulary({ prompt: "x".repeat(2000), corrections: {} })).toBeTypeOf("string");
  });
});

describe("recognition", () => {
  it("keeps what the hosts gate on and drops the rest", () => {
    const result = toRecognition({
      text: " Hallo Welt",
      segments: [
        {
          start: 0,
          end: 1.5,
          text: " Hallo Welt",
          avg_logprob: -0.2,
          no_speech_prob: 0.01,
          words: [],
          temperature: 0,
        },
        { start: "x", end: 2, text: "broken" },
      ],
      transcription_info: { duration: 1.6, duration_after_vad: 1.4, language: "de" },
      vtt: "WEBVTT",
    });
    expect(result).toEqual({
      text: " Hallo Welt",
      segments: [
        { start: 0, end: 1.5, text: " Hallo Welt", avg_logprob: -0.2, no_speech_prob: 0.01 },
      ],
      duration: 1.6,
      durationAfterVad: 1.4,
      language: "de",
    });
  });
  it("survives an answer without segments", () => {
    expect(toRecognition({ text: "x" })).toEqual({
      text: "x",
      segments: [],
      duration: null,
      durationAfterVad: null,
      language: null,
    });
  });
});
