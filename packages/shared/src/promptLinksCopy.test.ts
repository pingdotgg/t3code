import { describe, expect, it } from "vite-plus/test";

import { PROMPT_LINK_MAX_PROMPT_LENGTH } from "./promptLinks.ts";
import { parseThreadLinkPrompt } from "./promptLinksCopy.ts";

describe("prompt-too-long message", () => {
  const search = `?prompt=${"a".repeat(PROMPT_LINK_MAX_PROMPT_LENGTH + 1)}`;

  it("formats the limit in the given locale", () => {
    expect(parseThreadLinkPrompt(search, undefined, { locale: "de" })).toEqual({
      ok: false,
      error: "This prompt is longer than 8.000 characters, so T3 Code did not open it.",
    });
  });

  it("keeps en-US formatting when no locale options are given", () => {
    expect(parseThreadLinkPrompt(search)).toEqual({
      ok: false,
      error: "This prompt is longer than 8,000 characters, so T3 Code did not open it.",
    });
  });
});
