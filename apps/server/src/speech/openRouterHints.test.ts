import { expect, it } from "vite-plus/test";

import { openRouterHintOptions } from "./openRouterHints.ts";

it("omits provider options when there are no words to hint", () => {
  expect(openRouterHintOptions([])).toBeUndefined();
});

it("sends words in each supported provider's own vocabulary field", () => {
  expect(openRouterHintOptions(["Vite", "T3 Code"])).toEqual({
    azure: { phraseList: { phrases: ["Vite", "T3 Code"] } },
    "google-vertex": { custom_vocabulary: ["Vite", "T3 Code"] },
    assemblyai: { keyterms_prompt: ["Vite", "T3 Code"] },
    openai: { prompt: "Expected vocabulary: Vite, T3 Code" },
    groq: { prompt: "Expected vocabulary: Vite, T3 Code" },
    together: { prompt: "Expected vocabulary: Vite, T3 Code" },
  });
});

it("keeps prompt vocabularies within the character budget", () => {
  const words = Array.from({ length: 100 }, (_, index) => `word${index}`.padEnd(50, "x"));
  const options = openRouterHintOptions(words)!;
  for (const provider of ["openai", "groq", "together"] as const) {
    const prompt = options[provider].prompt;
    expect(prompt.length).toBeLessThanOrEqual(800);
    expect(prompt.startsWith("Expected vocabulary: word0")).toBe(true);
    expect(prompt).not.toContain("word99");
  }
});

it("keeps Azure phrase lists inside its character budget", () => {
  const words = Array.from({ length: 100 }, (_, index) => `word${index}`.padEnd(50, "x"));
  const options = openRouterHintOptions(words)!;
  const phrases = options.azure.phraseList.phrases;
  expect(phrases.reduce((total, phrase) => total + phrase.length, 0)).toBeLessThanOrEqual(3_200);
  expect(phrases[0]).toBe(words[0]);
  expect(phrases).not.toContain(words[99]);
});
