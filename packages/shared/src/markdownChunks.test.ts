import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  markdownFlowLineLookup,
  type MarkdownSplit,
  splitMarkdown,
  withMarkdownDefinitions,
} from "./markdownChunks.ts";

const SECTION = [
  "# Title",
  "Intro paragraph",
  "",
  "- item one",
  "",
  "  continued item",
  "- item two",
  "  ```sh",
  "",
  "  # nested code",
  "  ```",
  "",
  "````md",
  "```",
  "",
  "# not a heading",
  "````",
  "> quote",
  "lazy line",
  "",
  "<!--",
  "",
  "# hidden",
  "-->",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "Setext",
  "heading",
  "---",
  "",
].join("\n");

describe("splitMarkdown", () => {
  it.each(["\n", "\r\n"])(
    "cuts only between top-level blocks, and keeps every byte (%j)",
    (eol) => {
      const text = `\uFEFF${SECTION.repeat(60)}End`.replaceAll("\n", eol);
      const { pieces, tooLarge } = splitMarkdown(text);
      expect(tooLarge).toBe(false);
      expect(pieces.length).toBeGreaterThan(3);
      expect(pieces.map((piece) => piece.text).join("")).toBe(text);
      const blocks = unified().use(remarkParse).use(remarkGfm).parse(text).children;
      const blockLines = new Set(blocks.map((block) => block.position!.start.line));
      let line = 1;
      for (const piece of pieces) {
        expect(blockLines).toContain(line);
        line += piece.lines;
      }
    },
  );

  it("keeps a list whole when a blank line in it has spaces", () => {
    const item = "- one\n  \n  two\n";
    const { pieces } = splitMarkdown(`Intro\n\n${item.repeat(1_000)}\nEnd\n`);
    expect(pieces.map((piece) => piece.text)).toEqual([
      "Intro\n\n",
      `${item.repeat(1_000)}\nEnd\n`,
    ]);
  });

  it("goes on from an earlier split, to the same pieces", () => {
    const text = `${SECTION.repeat(40)}[a]: /one\n\n${SECTION.repeat(40)}[b]: /two`;
    let split: MarkdownSplit = splitMarkdown(text, { budgetMs: 0 });
    expect(split.end).toBeLessThan(text.length);
    while (split.end < text.length) split = splitMarkdown(text, { previous: split, budgetMs: 0 });
    expect(split).toEqual(splitMarkdown(text));
  });

  it("shares link definitions, one line each, with the first of a label ahead", () => {
    const text = `See [a] and [b].\n\n> [a]: /first\n>   "A title"\n\n${SECTION.repeat(40)}\n[a]: /second\n[b]: <https://example.com/b>\n[^note]: word\n`;
    const { pieces, definitions } = splitMarkdown(text);
    expect(definitions).toBe('[a]: /first "A title"\n[a]: /second\n[b]: <https://example.com/b>\n');
    expect(withMarkdownDefinitions(pieces[0]!.text, definitions)).toBe(
      `${definitions}\n${pieces[0]!.text}`,
    );
  });

  it("stops at a block too large or too deep to render", () => {
    const fence = splitMarkdown(`Intro\n\n~~~\n${"x\n\n".repeat(50_000)}~~~\n`);
    expect(fence.tooLarge).toBe(true);
    expect(fence.pieces.map((piece) => piece.text)).toEqual(["Intro\n\n"]);
    const deep = ">".repeat(10_000);
    expect(() => splitMarkdown(deep)).not.toThrow();
    expect(markdownFlowLineLookup(deep)(1)).toBeUndefined();
  });

  it("does not end nested code at the parse budget when the code goes on past it", () => {
    const kindOf = markdownFlowLineLookup(`- item\n\n  ~~~\n${"      ```\n".repeat(4_000)}  ~~~\n`);
    const kinds = Array.from({ length: 4_004 }, (_, index) => kindOf(index + 1));
    expect(kinds[3]).toBe("indented-code");
    expect(kinds).not.toContain("code-end");
  });
});
