import { describe, expect, it } from "vite-plus/test";

import { forkQuestionsPrompt } from "./ForkQuestionsButton";

describe("forkQuestionsPrompt", () => {
  it("starts a session in a bot's thread, and works through questions anywhere else", () => {
    expect(forkQuestionsPrompt("cfo")).toBe("/here");
    expect(forkQuestionsPrompt(null)).toBe("/q");
    expect(forkQuestionsPrompt(undefined)).toBe("/q");
  });
});
