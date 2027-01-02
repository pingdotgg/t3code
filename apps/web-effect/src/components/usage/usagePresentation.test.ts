import { expect, it } from "@effect/vitest";

import { tokenTypeSegments } from "./usagePresentation.ts";

const tokens = {
  uncachedInputTokens: 300,
  cachedInputTokens: 200,
  cacheCreationTokens: 100,
  outputTokens: 400,
  reasoningTokens: 150,
};

it("separates recorded thinking from other output tokens, as apps/web (#55115)", () => {
  expect(tokenTypeSegments(tokens).map(({ label, value }) => [label, value])).toEqual([
    ["Input", 300],
    ["Cache read", 200],
    ["Cache write", 100],
    ["Thinking", 150],
    ["Other output", 250],
  ]);
  expect(tokenTypeSegments({ ...tokens, reasoningTokens: 0 }).at(-1)).toMatchObject({
    label: "Output",
    value: 400,
  });
});
