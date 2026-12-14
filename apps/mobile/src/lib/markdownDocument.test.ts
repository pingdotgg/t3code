import { describe, expect, it } from "vite-plus/test";
import { markdownWithInertLinkLabels } from "@t3tools/shared/markdownLinks";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import { markdownForNativeRendering } from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

it.each(["# Heading", "> Quote", "- Task", "1. Chapter", "---", "~~~", "/tmp/notes.md"])(
  "keeps the inert link label %j in a paragraph",
  async (label) => {
    const markdown = render(`[${label}](obsidian://open)`);
    const tree = await parseEnrichedMarkdown(markdownWithInertLinkLabels(markdown, () => false));
    expect(tree.children).toMatchObject([
      { type: "Paragraph", children: [{ type: "Text", content: label }] },
    ]);
  },
);

it("keeps math and authored autolinks around inactive URL labels", async () => {
  const markdown = render(
    "$[0,1]()$ $[0,1]() \\text{https://example.com}$ [https://example.com]() [www.example.org $\\text{https://example.com}$](obsidian://open) https://example.net",
  );
  const tree = await parseEnrichedMarkdown(
    markdownWithInertLinkLabels(markdown, () => false, markdownMathRanges),
    { latexMath: true, permissiveAutolinks: true },
  );
  expect(tree.children?.[0]?.children).toMatchObject([
    { type: "LatexMathInline", children: [{ content: "[0,1]()" }] },
    { type: "Text", content: " " },
    { type: "LatexMathInline", children: [{ content: "[0,1]() \\text{https://example.com}" }] },
    { type: "Text", content: " https://example.com www.example.org " },
    { type: "LatexMathInline", children: [{ content: "\\text{https://example.com}" }] },
    { type: "Text", content: " " },
    { type: "Link", attributes: { url: "https://example.net" } },
  ]);
});

it("keeps the link after an inert exclamation mark", async () => {
  const markdown = render("[Ready!]()[Read](README.md)");
  const tree = await parseEnrichedMarkdown(markdownWithInertLinkLabels(markdown, () => false));
  expect(tree.children?.[0]?.children).toMatchObject([
    { type: "Text", content: "Ready!" },
    { type: "Link", attributes: { url: "README.md" } },
  ]);
});

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each(["Control: see https://github.com/pingdotgg/t3code here", "参考：<https://example.com>"])(
    "are left alone when md4c already decides them: %s",
    (markdown) => {
      expect(render(markdown)).toBe(markdown);
    },
  );
});
