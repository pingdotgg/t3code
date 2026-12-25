import { describe, expect, it } from "vite-plus/test";

import { insertMarkdownBlock, markdownBlocks, replaceMarkdownBlock } from "./markdownBlocks.ts";

const SOURCE = `---
title: Offer
---

# Offer

Hi **Sam**,
two lines.

| Item | Cost |
| --- | ---: |
| Window | $1 |

- one
  wrapped
- two


Bye
`;

describe("markdown blocks", () => {
  it("covers every block and no frontmatter", () => {
    expect(markdownBlocks(SOURCE).map((block) => block.text.split("\n")[0])).toEqual([
      "# Offer",
      "Hi **Sam**,",
      "| Item | Cost |",
      "- one",
      "Bye",
    ]);
  });

  it("replaces one block and leaves the rest byte for byte", () => {
    const [, greeting] = markdownBlocks(SOURCE);
    expect(replaceMarkdownBlock(SOURCE, greeting!, "Hi Ana,\n\nNew line.\n")).toBe(
      SOURCE.replace("Hi **Sam**,\ntwo lines.", "Hi Ana,\n\nNew line."),
    );
  });

  it("deletes a block with the gap after it, and adds one after another", () => {
    const blocks = markdownBlocks(SOURCE);
    expect(replaceMarkdownBlock(SOURCE, blocks[3]!, "")).toContain("| Window | $1 |\n\nBye");
    expect(insertMarkdownBlock(SOURCE, blocks[0], "Intro")).toContain(
      "# Offer\n\nIntro\n\nHi **Sam**",
    );
    expect(insertMarkdownBlock("", undefined, "First")).toBe("First\n");
  });
});
