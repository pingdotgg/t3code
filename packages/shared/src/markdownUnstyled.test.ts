import { describe, expect, it } from "vite-plus/test";

import { unstyledMarkdown } from "./markdownUnstyled.ts";

describe("unstyledMarkdown", () => {
  it.each([
    ["# Release notes", "Release notes"],
    [
      "## Heading\n\nsome **bold**, *slanted* and ~~struck~~ text",
      "Heading\n\nsome bold, slanted and struck text",
    ],
    // Everything that is not styling stays byte for byte.
    ["- a\n  - **b**\n1. c", "a\nb\n1. c"],
    ["- [x] **Deploy**\n- [ ] Verify", "- [x] Deploy\n- [ ] Verify"],
    [
      "See ![chart](docs/chart.png) and [**docs**](https://example.com) or `**code**`",
      "See ![chart](docs/chart.png) and [docs](https://example.com) or `**code**`",
    ],
    ["```md\n# not a heading\n**kept**\n```", "```md\n# not a heading\n**kept**\n```"],
    ["$a*b*c$ and \\*literal\\* ~5 min~", "$a*b*c$ and \\*literal\\* ~5 min~"],
    // Text a cut leaves at the start of a line must not become a block of its own.
    ["# 1. First steps", "1\\. First steps"],
    ["intro\n**-** item", "intro\n\\- item"],
    ["- **1.** x", "1\\. x"],
    ["# Release notes\nSome **bold** text", "Release notes\n\nSome bold text"],
    ["- item\n  # Tight heading\n  more", "- item\n\n  Tight heading\n\n  more"],
  ])("%j", (markdown, expected) => {
    expect(unstyledMarkdown(markdown)).toBe(expected);
  });
});
