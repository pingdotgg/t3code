import { expect, it } from "vite-plus/test";

import { openRouterHintOptions } from "./openRouterHints.ts";

it("omits provider options when there are no words to hint", () => {
  expect(openRouterHintOptions([])).toBeUndefined();
});

it("keeps prompts and Azure phrase lists within their character budgets", () => {
  const words = Array.from({ length: 100 }, (_, index) => `word${index}`.padEnd(50, "x"));
  const options = openRouterHintOptions(words)!;
  for (const provider of ["openai", "groq", "together"] as const) {
    const prompt = options[provider].prompt;
    expect(prompt.length).toBeLessThanOrEqual(800);
    expect(prompt.startsWith("Expected vocabulary: word0")).toBe(true);
  }
  const phrases = options.azure.phraseList.phrases;
  expect(phrases.reduce((total, phrase) => total + phrase.length, 0)).toBeLessThanOrEqual(3_200);
  expect(phrases[0]).toBe(words[0]);
});
