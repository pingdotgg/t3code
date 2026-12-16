import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { describe, expect, it } from "vite-plus/test";

import { mentionsAsText } from "./roomComposerTokens";

describe("the room composer's mentions", () => {
  it("leave @docs as text, not a file chip, in the bots room", () => {
    const tokens = collectComposerInlineTokens("@docs check the README's setup steps ");
    // The shared composer reads it as a file mention, which the native editor draws as a file chip.
    expect(tokens.map((token) => [token.type, token.value])).toEqual([["mention", "docs"]]);
    expect(mentionsAsText(tokens, true)).toEqual([]);
  });

  it("keep everything else, skills included, and change nothing in any other composer", () => {
    const tokens = collectComposerInlineTokens("@all $review then @ship go ");
    expect(mentionsAsText(tokens, true).map((token) => token.type)).toEqual(["skill"]);
    expect(mentionsAsText(tokens, false)).toBe(tokens);
    expect(mentionsAsText(tokens, undefined)).toBe(tokens);
  });
});
