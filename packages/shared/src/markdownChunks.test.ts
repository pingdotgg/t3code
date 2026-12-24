import { describe, expect, it, vi } from "vite-plus/test";

import { toHtml } from "hast-util-to-html";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import {
  buildMarkdownFootnotesSection,
  findFootnoteRefChunkIndex,
  joinMarkdownChunks,
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  markdownFlowLineLookup,
  prepareMarkdownChunk,
  splitMarkdown,
  withMarkdownDefinitions,
} from "./markdownChunks.ts";
import { taskListMarkerOffset } from "./markdownTaskEdits.ts";

const splitLargeMarkdown = (text: string, targetChars?: number) =>
  splitMarkdown(text, targetChars).chunks;

const starts = (text: string) =>
  splitLargeMarkdown(text, 1).map((chunk) => chunk.text.split("\n")[0]);

describe("splitMarkdown", () => {
  it("cuts only where a new top-level block starts, and keeps every byte", () => {
    const text = [
      "# Title",
      "Intro paragraph",
      "",
      "- item one",
      "",
      "  continued item",
      "- item two",
      "",
      "2. ordered",
      "",
      "```md",
      "# not a heading",
      "",
      "Not a paragraph",
      "```",
      "",
      "> quote",
      "",
      "Closing paragraph",
      "## Next",
      "---",
      "",
      "| a | b |",
    ].join("\n");
    const chunks = splitLargeMarkdown(text, 1);
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
    expect(chunks.reduce((sum, chunk) => sum + chunk.lines, 0)).toBe(text.split("\n").length);
    expect(starts(text)).toEqual([
      "# Title",
      "```md",
      "> quote",
      "Closing paragraph",
      "## Next",
      "| a | b |",
    ]);
  });

  it("keeps a fence open until a matching closer", () => {
    const text = ["````", "```", "", "# inside", "````", "", "after"].join("\n");
    expect(starts(text)).toEqual(["````", "after"]);
  });

  it("treats nonbreaking spaces as content rather than fence suffixes or blank lines", () => {
    const fence = ["```md", "x".repeat(4100), "```\u00a0", "# literal", "```"].join("\n");
    expect(splitLargeMarkdown(fence)).toHaveLength(1);

    const prose = ["*" + "x".repeat(4100), "\u00a0", "more*"].join("\n");
    expect(splitLargeMarkdown(prose)).toHaveLength(1);

    const htmlBlock = ["<div>", "x".repeat(4100), "\u00a0", "# literal", "</div>"].join("\n");
    expect(splitLargeMarkdown(htmlBlock)).toHaveLength(1);

    const rawTag = ["<pre\u00a0>", "", "x".repeat(4100), "", "# heading"].join("\n");
    expect(splitLargeMarkdown(rawTag).map((chunk) => chunk.text.split("\n")[0])).toEqual([
      "<pre\u00a0>",
      "# heading",
    ]);

    const listFence = "- ~~~md\n\u00a0\n\n  [real]: /right\n\n[real]";
    expect(splitMarkdown(listFence, 1).definitions).toBe("[real]: /right");
  });

  it("still closes fences and recognizes blank lines with ASCII spaces, tabs, and CRLF", () => {
    const fence = ["```md", "x".repeat(4100), "``` \t", "# heading"].join("\r\n");
    expect(splitLargeMarkdown(fence).map((chunk) => chunk.text.split("\r\n")[0])).toEqual([
      "```md",
      "# heading",
    ]);

    const prose = ["a".repeat(4100), " \t", "next paragraph"].join("\r\n");
    expect(splitLargeMarkdown(prose).map((chunk) => chunk.text.split("\r\n")[0])).toEqual([
      "a".repeat(4100),
      "next paragraph",
    ]);

    const htmlBlock = ["<div>", "x".repeat(4100), " \t", "# heading"].join("\r\n");
    expect(splitLargeMarkdown(htmlBlock).map((chunk) => chunk.text.split("\r\n")[0])).toEqual([
      "<div>",
      "# heading",
    ]);
  });

  it("splits CR-only Markdown into bounded chunks like LF and preserves line endings", () => {
    const cr = `first\r\r# ${"x\r\r# ".repeat(30_000)}end`;
    const lf = cr.replaceAll("\r", "\n");
    const crResult = splitMarkdown(cr);
    const lfResult = splitMarkdown(lf);

    expect(crResult.chunks.length).toBe(lfResult.chunks.length);
    expect(crResult.chunks.length).toBeGreaterThan(1);
    expect(
      crResult.chunks.every((chunk) => chunk.text.length <= LARGE_MARKDOWN_CHUNK_MAX_CHARS),
    ).toBe(true);
    expect(crResult.chunks.reduce((sum, chunk) => sum + chunk.lines, 0)).toBe(
      lfResult.chunks.reduce((sum, chunk) => sum + chunk.lines, 0),
    );
    expect(joinMarkdownChunks(crResult.chunks)).toBe(cr);
    const rendered = unified().use(remarkParse).use(remarkRehype);
    expect(toHtml(rendered.runSync(rendered.parse(crResult.chunks[1]!.text)))).toContain(
      "<h1>x</h1>",
    );

    const mixed = `---\rtitle: cr\r---\r\r[ref]: /cr-link\r\r- \`\`\`md\r\r  [fake]: /wrong\r  \`\`\`\r\r\`\`\`md\r# inside fence\r\`\`\`\r\r<details>\r\r${"x".repeat(32 * 1024)}\r\r</details>\r\r# After [ref]\r\n\r\n- [ ] task`;
    const mixedResult = splitMarkdown(mixed);
    expect(mixedResult.definitions).toBe("[ref]: /cr-link");
    expect(mixedResult.chunks.map((chunk) => chunk.text.split(/\r\n?|\n/)[0])).toEqual([
      "---",
      "# After [ref]",
    ]);
    expect(joinMarkdownChunks(mixedResult.chunks)).toBe(mixed);
    const secondChunk = withMarkdownDefinitions(
      mixedResult.chunks[1]!.text,
      mixedResult.definitions,
    );
    const list = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(secondChunk)
      .children.find((node) => node.type === "list");
    const marker = taskListMarkerOffset(secondChunk, list!.position!.start.offset!);
    const secondStart = mixedResult.chunks[0]!.text.length + 1;
    expect(secondStart + marker! - (mixedResult.definitions.length + 2)).toBe(mixed.indexOf("[ ]"));
  });

  it("scans prose lines without retrying every block opener", () => {
    const section = [
      "## Section",
      "",
      "Wrapped prose with a [link](https://example.com) and $x^2$ math that",
      "continues over a few lines, like most of a large handbook does.",
      "",
      "- an item",
      "  continued",
      "",
      "```sh",
      "echo hi",
      "```",
      "",
      "> a quote",
      "",
      "| a | b |",
      "| - | - |",
      "| 1 | 2 |",
      "",
    ];
    const text = Array.from({ length: 200 }, () => section)
      .flat()
      .join("\n");
    const exec = vi.spyOn(RegExp.prototype, "exec");
    try {
      splitMarkdown(text, undefined, { math: true, mathHtmlBlocks: true });
      const perLine = exec.mock.calls.length / (section.length * 200);
      expect(perLine, "regex executions per source line").toBeLessThan(16);
    } finally {
      exec.mockRestore();
    }
  });

  it("keeps raw HTML after quoted display math in one chunk when math HTML blocks are on", () => {
    const text = ["Intro", "> $$", "> x", "> $$", "<span>", "# literal", "</span>"].join("\n");
    const split = (mathHtmlBlocks: boolean) =>
      splitMarkdown(text, 1, { mathHtmlBlocks }).chunks.map((chunk) => chunk.text);
    expect(split(true)).toEqual([text]);
    expect(split(false)).toEqual(["Intro\n> $$\n> x\n> $$\n<span>", "# literal\n</span>"]);
  });

  it("does not share a bracket math opener as a definition destination when web math is on", () => {
    const text = "[label]:\n\\[\nx = 1\n\\]\n\n[label] here";
    expect(splitMarkdown(text, 1, { math: true, mathHtmlBlocks: true }).definitions).toBe("");
    expect(splitMarkdown(text, 1).definitions).toBe("[label]:\n\\[");
  });

  it("collects a definition right after display math only where web math ends the block", () => {
    const text = [
      "$$\nx\n$$\n[dollar]: /a",
      "\\[\nx\n\\]\n[bracket]: /b",
      "> $$\n> x\n> $$\n[quoted]: /c",
      "$$x$$\n[inline]: /d",
      "> prose\n> $$\n[lazy]: /e",
      "$$\nx\n\ny\n$$ tail\n[paragraph]: /f",
    ].join("\n\n");
    const definitions = (mathHtmlBlocks: boolean) =>
      splitMarkdown(text, 1, { mathHtmlBlocks }).definitions;
    expect(definitions(true)).toBe("[dollar]: /a\n[bracket]: /b\n[quoted]: /c");
    expect(definitions(false)).toBe("");
    // The renderer still has math open at these definitions.
    for (const unpaired of [
      "$$$\nx\n$$",
      "$$\nx\n\\$$\n$$\n$$",
      "$$\nx\n$$ tail\n$$\n$$",
      "- item\n  $$\n  x\n$$",
      "$$\n> # Heading",
    ]) {
      const { definitions } = splitMarkdown(`${unpaired}\n[a]: /a`, 1, { mathHtmlBlocks: true });
      expect(definitions).toBe("");
    }
    for (const sample of [
      "  $$\ny\n  $$\n\n# Next\n\n$$\nx\n$$\n[a]: /a",
      "- $$\n  y + z$$\n\n# Next\n\n$$\nx\n$$\n[a]: /a",
      // An opener without a closer in its own list item is text.
      "- $$\n  x\n\n# Next\n\n$$\ny\n$$\n[a]: /a",
      "$$$\nx\n$$\n\n[no]: /no\n$$$\n\n# Next\n\n[a]: /a",
    ]) {
      const { chunks, definitions } = splitMarkdown(sample, 1, { mathHtmlBlocks: true });
      expect(chunks.length).toBeGreaterThan(1);
      expect(definitions).toBe("[a]: /a");
    }
  });

  it("keeps HTML blocks and display math open across blank lines", () => {
    const text = [
      "<!--",
      "",
      "# hidden",
      "-->",
      "",
      "$$",
      "",
      "Inside math",
      "$$",
      "",
      "\\[",
      "",
      "\\] stays open",
      "",
      "Inside bracket math",
      "y = 2 \\]",
      "",
      "<pre>",
      "",
      "Preformatted",
      "</pre>",
      "",
      "<!-- one line -->",
      "",
      "<div>",
      "# literal",
      "</div>",
      "",
      '<p class="lead">text',
      "# literal",
      "</p>",
      "",
      '<span class="box">',
      "# literal",
      "</span>",
      "",
      "<details>",
      "<summary>Answer</summary>",
      "",
      "Inside details",
      "",
      "</details>",
      "",
      "<table><tr><td>",
      "",
      "```ts",
      "inside a cell",
      "```",
      "",
      "</td></tr></table>",
      "",
      '<ol start="10">',
      "",
      "<li>one</li>",
      "",
      "<li>two</li>",
      "",
      "</ol>",
      "",
      "```html",
      "<details>",
      "```",
      "",
      "after",
    ].join("\n");
    expect(starts(text)).toEqual(["<!--", "```html", "after"]);
    const multiline = [
      "<details",
      '  class="faq"><!-- </details> -->',
      "",
      "Inside details",
      "",
      "</details>",
      "",
      "after",
    ].join("\n");
    expect(starts(multiline)).toEqual(["<details", "after"]);
    const unclosed = ["<details>", "", "x".repeat(32 * 1024), "", "after"].join("\n");
    expect(starts(unclosed)).toEqual(["<details>", "after"]);
    const head = ["<details>", "", "a".repeat(8 * 1024), "", ""].join("\n");
    const longLine = "x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS - head.length);
    expect(starts(head + longLine)).toEqual(["<details>"]);
    expect(starts(`${head}${longLine}x`)).toEqual(["<details>", `${longLine}x`]);
    expect(starts(`${head}\`\`\`json\n${longLine}\n\`\`\`\n\n</details>`)).toEqual([
      "<details>",
      "```json",
    ]);
    const list = ["- a", "  <details>", "- b", "", "inside", ""];
    // The item's wrapper is gone, the one around the list still holds its cut.
    expect(starts(["<details>", "", ...list, "</details>", "", "after"].join("\n"))).toEqual([
      "<details>",
      "after",
    ]);
    expect(starts([...list, "after"].join("\n"))).toEqual(["- a", "inside", "after"]);
    // On a marker line too, closed after a blank line or left open.
    const marker = ["- <details>", "", "  </details>", "- <details>", "", "inside", ""];
    expect(starts(["<details>", "", ...marker, "</details>", "", "after"].join("\n"))).toEqual([
      "<details>",
      "after",
    ]);
    expect(starts([...marker, "after"].join("\n"))).toEqual(["- <details>", "inside", "after"]);
    const inner = ["- a", "  <div>x</div>", "- <details>", "", "  inner", "", "  </details>", ""];
    const outer = ["<details>", "", ...inner, "x".repeat(5000), "", "inside", "", "</details>"];
    expect(
      splitLargeMarkdown([...outer, "", "after"].join("\n")).map((chunk) => chunk.text.slice(0, 5)),
    ).toEqual(["<deta", "after"]);
  });

  it("treats an autolink or inline HTML line as a paragraph, so a following fence still opens", () => {
    const text = [
      "<https://example.com>",
      "```md",
      "",
      "# literal",
      "```",
      "",
      "<b>bold</b> text",
      "```md",
      "",
      "# literal",
      "```",
      "",
      "after",
    ].join("\n");
    expect(starts(text)).toEqual(["<https://example.com>", "after"]);
  });

  it("waits for the target size before cutting", () => {
    const text = ["# a", "", "b", "", "# c", "", "d"].join("\n");
    expect(splitLargeMarkdown(text, 6).map((chunk) => chunk.text)).toEqual([
      "# a\n\nb\n",
      "# c\n\nd",
    ]);
  });

  it("keeps the complete sample fence before a later oversized source chunk", () => {
    const example = ["```md", "Sample Markdown", "", "# Sample heading", "```"].join("\n");
    const preview = ["x".repeat(4200), "<span>", example, "More prose", "<span>"].join("\n");
    const oversized = "# Appendix\n" + "[link](/example) ".repeat(11_000);
    const { chunks } = splitMarkdown(preview + "\n" + oversized);
    expect(chunks.map((chunk) => chunk.text)).toEqual([preview, oversized]);
  });

  it.each(["===", "---", "***"])(
    "keeps HTML together after a long paragraph and %s",
    (boundary) => {
      const text = ["x".repeat(9000), boundary, "<span>", "# literal"].join("\n");
      expect(splitMarkdown(text).chunks.map((chunk) => chunk.text)).toEqual([text]);
    },
  );

  it.each([
    ["a fence", "```md", "```"],
    ["an HTML comment", "<!--", "-->"],
    ["display math", "$$", "$$"],
  ])("keeps %s intact after an ambiguous standalone tag", (_, open, close) => {
    const block = [open, "Sample Markdown", "", "# Sample heading", close].join("\n");
    const preview = ["x".repeat(9000), "<span>", block].join("\n");
    expect(splitMarkdown(preview).chunks.map((chunk) => chunk.text)).toEqual([preview]);
  });

  it("ends an unclosed HTML block in a list item with the item", () => {
    expect(starts("- Item\n\n  <pre>\n  example\n\n# Heading")).toEqual(["- Item", "# Heading"]);
  });

  it("keeps display math in a list item scoped like top-level math", () => {
    const math = "- $$\n  x\n  $$ trailing\n  [fake]: /wrong\n  $$\n\n[fake]: /right";
    expect(splitMarkdown(math).definitions).toBe("[fake]: /right");
    expect(starts("- Item\n\n  $$\n  a\n$$\n\n# Heading")).toEqual(["- Item", "# Heading"]);
  });

  it("preserves an oversized ambiguous region for source display", () => {
    const oversized = ["x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS), "<span>", "# Heading"].join(
      "\n",
    );
    const next = "# Next";
    const text = oversized + "\n\n" + next;
    expect(splitMarkdown(text).chunks.map((chunk) => chunk.text)).toEqual([oversized + "\n", next]);
  });

  it.each([
    ["multiline math with backticks", ["$$", "```", "$$", " # Heading"]],
    ["single-line display math", ["$$x$$"]],
  ])("keeps standalone HTML intact after %s", (_, math) => {
    const text = ["x".repeat(4200), "<span>", ...math, "<span>", "# literal"].join("\n");
    expect(splitMarkdown(text).chunks.map((chunk) => chunk.text)).toEqual([text]);
  });

  it("can cut at a heading after a tag in a lazy quote continuation", () => {
    const quote = ["> " + "x".repeat(4200), "continued", "<span>"].join("\n");
    const heading = "# Next";
    expect(splitMarkdown(quote + "\n" + heading).chunks.map((chunk) => chunk.text)).toEqual([
      quote,
      heading,
    ]);
  });

  it("keeps leading frontmatter in the first piece", () => {
    const text = ["---", "title: x", "", "# not a heading", "---", "", "# Heading"].join("\n");
    expect(starts(text)).toEqual(["---", "# Heading"]);
  });

  it("cuts after a leading horizontal rule with no frontmatter closer", () => {
    const md =
      "---\n\n" +
      Array.from({ length: 300 }, (_, i) => `## Part ${i}\n${"a".repeat(450)}`).join("\n\n");
    const { chunks } = splitMarkdown(md);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.text.length <= LARGE_MARKDOWN_CHUNK_MAX_CHARS)).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(md);
  });

  it.each([
    ["one space", " # References"],
    ["two spaces", "  ### References"],
    ["three spaces", "   ###### References"],
  ])("collects definitions after headings indented by %s without cutting there", (_, heading) => {
    const intro = "[Release notes][release]\n";
    const definition = "[release]: /releases";
    const appendix = ["## Appendix", heading, definition].join("\n");
    const result = splitMarkdown(`${intro}\n${appendix}`, 1);

    expect(result.definitions).toBe(definition);
    expect(result.chunks.map((chunk) => chunk.text)).toEqual([intro, appendix]);
  });

  it("collects definitions immediately after equals-sign Setext headings", () => {
    const text = `Read [guide]. ${"filler ".repeat(600)}\n\nNotes\n===\n[guide]: https://example.com/guide\n`;
    const result = splitMarkdown(text);

    expect(result.chunks.length).toBeGreaterThan(1);
    expect(result.definitions).toBe("[guide]: https://example.com/guide");
  });

  it("resumes Markdown after a standalone HTML block following a long Setext heading", () => {
    const intro = ["x".repeat(9000), "===", "<span>", "```", ""].join("\n");
    const appendix = "# Appendix\n[guide]: /guide";
    const result = splitMarkdown(`${intro}\n${appendix}`);

    expect(result.chunks.map((chunk) => chunk.text)).toEqual([intro, appendix]);
    expect(result.definitions).toBe("[guide]: /guide");
  });

  it("collects definitions after Setext underlines only when they end a paragraph", () => {
    const cases = [
      "Notes\n=\n[s1]: /single-eq",
      "Line 1\nLine 2\n   ===   \n[s2]: /multiline-eq",
      "Subheading\n--\n[s3]: /double-dash",
      "Heading\n--- | ---\n===\n[s4]: /mismatched-table-header",
      "- item\n\n Notes\n===\n[s5]: /after-list-blank",
      "Notes\n===\n===\n[n1]: /second-eq-is-paragraph",
      "Notes\n    ===\n[n2]: /indented-underline",
      "> quote\nlazy\n===\n[n3]: /in-blockquote",
      "- item\n===\n[n4]: /in-list",
      "- item\n\n  sub\n===\n[n5]: /in-loose-list",
      "    code\n===\n[n6]: /after-indented-code",
      "a | b\n--- | ---\n===\n[n7]: /in-table",
      "<!-- comment -->\n===\n[n8]: /after-html-comment",
    ].join("\n\n");

    expect(splitMarkdown(cases).definitions).toBe(
      [
        "[s1]: /single-eq",
        "[s2]: /multiline-eq",
        "[s3]: /double-dash",
        "[s4]: /mismatched-table-header",
        "[s5]: /after-list-blank",
      ].join("\n"),
    );
  });

  it.each([
    ["an ordered item whose content starts farther right", "10. Item\n\n", ""],
    ["an item padded to the next tab stop", "-\tItem\n\n", ""],
    ["a blockquote that ends the list", "- Item\n> quote\n", ""],
    ["an HTML comment that ends the list", "- Item\n<!-- note -->\n", ""],
    ["an HTML block that ends the list", "- Item\n<div>top level</div>\n\n", ""],
    ["a math block that ends the list", "- Item\n$$\nx\n$$\n", ""],
    ["an indented thematic break", "  - - -\n", ""],
    ["an empty list item", "-\n\n", "  "],
    ["an empty list item with trailing spaces", "-  \n\n", "  "],
    ["an empty list item followed by dedented prose", "-\nfoo\n", "  "],
  ])("collects definitions after a fence following %s", (_, beforeFence, definitionIndent) => {
    const definition = "[ref]: /target";
    const text = beforeFence + "  ```sh\n  example\n  ```\n" + definitionIndent + definition;
    expect(splitMarkdown(text).definitions).toBe(definition);
  });

  it("keeps list sample definitions literal and retains outside definitions", () => {
    for (const listFence of [
      "- ```md\n\n  [fake]: /wrong\n  ```",
      "-\t```md\n\n    [fake]: /wrong\n    ```",
      "* ````md\n  ```\n\n  [fake]: /wrong\n  ````",
      "2. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "1. First\n2. ```md\n\n   [fake]: /wrong\n   ```",
      "1.\tFirst\n2. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "1. First\n\n   continuation\n2. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "1. First\n   - nested\n\n   outer continuation\n2. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "1. First\nlazy continuation\n2. ```md\n\n   [fake]: /wrong\n   ```",
      "1. --\nlazy continuation\n2. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "+\n2. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "1. First\n2.\n3. ~~~md\n\n   [fake]: /wrong\n   ~~~",
      "- ```md\n\tcode\n\n  [fake]: /wrong\n  ```",
      "- item\n> quote\nparagraph\n2. ~~~md\n\n   [real]: /right\n\n[real]",
    ]) {
      expect(splitMarkdown(`${listFence}\n\n[fake]`).definitions).toBe("");
    }
    // "2." cannot interrupt a paragraph, and a less-indented line ends the list item's fence.
    expect(splitMarkdown("Text\n2. ```md\n\n   [real]: /right\n\n[real]").definitions).toBe(
      "[real]: /right",
    );
    expect(splitMarkdown("- item\n  2. ~~~md\n[fake]: /wrong\n\n[fake]").definitions).toBe("");
    for (const text of [
      "- item\n<pre></pre>\nparagraph\n2. ~~~md\n\n   [real]: /right\n\n[real]",
      "- item\n<!-- comment -->\nparagraph\n2. ~~~md\n\n   [real]: /right\n\n[real]",
      "1. First\n\nparagraph\n2. ~~~md\n\n   [real]: /right\n\n[real]",
      "1. First\n   --\nparagraph\n2. ~~~md\n\n   [real]: /right\n\n[real]",
      "paragraph\n+\n2. ~~~md\n\n   [real]: /right\n\n[real]",
      "1. ```md\n   x\n   ```\nparagraph\n2. ~~~md\n\n   [real]: /right\n\n[real]",
      "123. ~~~\n\t\tcode\n     ~~~\n[real]: /right\n\n[real]",
      "1.\t```md\n\t```\n[real]: /right\n\n[real]",
    ]) {
      const result = splitMarkdown(text, 1);
      expect(result.definitions).toBe("[real]: /right");
      expect(result.chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
    }
    expect(splitMarkdown("- ```md\n\n  [fake]: /wrong\n[real]: /right").definitions).toBe(
      "[real]: /right",
    );
    const multilineAfterListFence =
      "- ```md\n\n  [fake]:\n    /wrong\n  ```\n[real]:\n  /right\n\n[fake] [real]";
    expect(splitMarkdown(multilineAfterListFence, 1).definitions).toBe("[real]:\n  /right");
  });

  it.each([
    ["an ordered list", "1. Item", "   ", "```", ""],
    ["a tab-padded list", "-\tItem", "\t", "~~~", ""],
    ["a bullet list with extra fence indentation", "- Item", "     ", "```", ""],
    ["a nested list with markers on the same line", "- - Item", "    ", "```", "  "],
  ])(
    "shares a dedented definition after a continuation fence in %s",
    (_, item, indent, fence, outdent) => {
      const definition = "[real]: /right";
      const text = [
        item,
        `${indent}${fence}md`,
        "",
        `${indent}[fake]: /wrong`,
        outdent + definition,
      ].join("\n");
      expect(splitMarkdown(text).definitions).toBe(definition);
    },
  );

  it.each([
    [
      "an initially empty same-line item",
      "- -\n    ```\n\n  [release]: /right",
      "[release]: /right",
    ],
    ["an empty marker inside a parent item", "- - x\n  2.\n    ```\n  [release]: /wrong", ""],
    [
      "indented code in an initially empty item",
      "1. x\n+\n      ```\n      code\n      ```\n[release]: /right",
      "[release]: /right",
    ],
    ["a bullet item that interrupts prose", "text\n- -\n    ```\n  [release]: /right", ""],
    [
      "indented code after an empty nested item",
      "- - x\n  2.\n\n      ~~~\n[release]: /right",
      "[release]: /right",
    ],
    ["an outdented empty marker", "1. x\n  -\n\n   ```\n\n[release]: /wrong", ""],
    [
      "an intermediate same-line item",
      "- - - x\n    ```\n\n  [release]: /right",
      "[release]: /right",
    ],
    [
      "a deeper marker indented relative to its parent",
      "- outer\n  - inner\n      - deep\n        ```\n        code\n[release]: /right",
      "[release]: /right",
    ],
  ])("shares only real definitions when a fence follows %s", (_, body, definitions) => {
    const split = splitMarkdown(`[Notes][release]\n\n# Sample\n\n${body}`, 1);
    expect(split.definitions).toBe(definitions);
  });

  it.each([
    ["nested markers on one line", "- - ```\n    code\n    ```"],
    ["a line of many nested markers", "- ".repeat(70_000) + "x"],
    ["a heading in a list item", "- # Heading\n  2. Item\n     ```\n     code\n        ```"],
    ["a lazy ordered marker", "- outer\n  - inner\n2. lazy\n    ```\n       ```"],
  ])("collects a list item definition after %s", (_, list) => {
    const definition = "[ref]: /target";
    expect(splitMarkdown(`${list}\n\n  ${definition}`).definitions).toBe(definition);
  });

  it.each([
    ["after a list fence", ["- Item", "  ```", "  code", "```", "[ref]: /fake", "```"]],
    ["after a paragraph", ["Paragraph", "2. continuation", "   ```", "[ref]: /fake", "   ```"]],
    [
      "in a parent item after a nested item",
      ["- outer", "  - inner", "    ```", "  ```", "  [ref]: /fake", "  ```"],
    ],
  ])("keeps definitions inside a top-level fence %s literal", (_, lines) => {
    expect(splitMarkdown(lines.join("\n")).definitions).toBe("");
  });

  it.each(["", " ", "  ", "   "])(
    "collects link definitions outside code with fence indent %j",
    (indent) => {
      const text = [
        "[![badge][b]][site]",
        "",
        "```md",
        "[fake]: /not-a-definition",
        "```",
        "",
        "Paragraph",
        "[inline]: /continues-the-paragraph",
        "",
        "[site]: https://example.com",
        "[b]: https://example.com/badge.svg 'Badge'",
        "[^note]: a footnote",
        "",
        '[x]: /url "title" is paragraph text',
        "",
        "# Heading",
        "[h]: /after-heading",
        "",
        "---",
        "[t]: /after-break",
        "",
        "> # Note",
        "[qh]: /after-a-quoted-heading",
        "",
        "> ```sh",
        "> npm i",
        "> ```",
        "[qf]: /after-a-quoted-fence",
        "",
        "> ```",
        "> $$",
        "> ```",
        "[qfm]: /after-a-quoted-fence-with-dollars",
        "",
        "> ***",
        "[qt]: /after-a-quoted-break",
        "",
        "> Quoted heading",
        "with a lazy line",
        "> ===",
        "[qs]: /after-a-quoted-setext-heading",
        "",
        "> - quoted item",
        "with a lazy line",
        "> continued",
        "> ===",
        "[ql]: /continues-the-quoted-list-item",
        "",
        "> [qd]: /a-quoted-definition",
        "> ===",
        "[qx]: /continues-the-quoted-paragraph",
        "",
        "> Quoted text",
        "[qp]: /continues-the-quoted-paragraph",
        "",
        "> Quoted text",
        ">\t  # not a heading",
        "[qtab]: /continues-the-quoted-paragraph",
        "",
        "$$",
        "> # $$ trailing",
        "[qmath]: /continues-the-math-paragraph",
        "",
        "> $$",
        "> > # Note",
        "[qdollar]: /continues-the-quoted-math-paragraph",
        "",
        "===",
        "[p]: /paragraph-text",
        "",
        `${indent}\`\`\`sh`,
        "npm install",
        `${indent}\`\`\``,
        "[fence]: /after-fence",
        "~~~",
        "~~~",
        "Text after a fence",
        "[q]: /continues-the-paragraph",
        "",
        "$$",
        "x",
        "$$ trailing",
        "[math]: /inside-math",
        "",
        "<!-->",
        "```",
        "-->",
        "```",
        "[comment]: /after-a-closed-comment",
        "```",
        "[code]: /inside-a-fence-after-a-comment",
        "```",
        "",
        `${indent}<!-- Links`,
        `${indent}[hidden]: /inside-a-comment`,
        `${indent}-->`,
        "[html]: /after-an-html-block",
        "",
        `${indent}<!-- Links -->`,
        "[one-line]: /after-a-one-line-comment",
        "",
        `${indent}<pre></pre>`,
        "[pre]: /after-a-one-line-html-block",
        "",
        "- ```md",
        "  ~~~",
        "  ~~~",
        "  [list]: /inside-a-list-fence",
        "  ```",
      ].join("\n");
      expect(splitMarkdown(text).definitions).toBe(
        "[site]: https://example.com\n[b]: https://example.com/badge.svg 'Badge'\n[h]: /after-heading\n[t]: /after-break\n[qh]: /after-a-quoted-heading\n[qf]: /after-a-quoted-fence\n[qfm]: /after-a-quoted-fence-with-dollars\n[qt]: /after-a-quoted-break\n[qs]: /after-a-quoted-setext-heading\n[qd]: </a-quoted-definition>\n[fence]: /after-fence\n[comment]: /after-a-closed-comment\n[html]: /after-an-html-block\n[one-line]: /after-a-one-line-comment\n[pre]: /after-a-one-line-html-block",
      );
      const frontmatter = ["---", "title: x", "...", "[fm]: /after-frontmatter", "", "# A"];
      expect(splitMarkdown(frontmatter.join("\n")).definitions).toBe("[fm]: /after-frontmatter");
      const unclosed = ["---", ...Array<string>(1000).fill("text"), "[u]: /paragraph-text"];
      expect(splitMarkdown(unclosed.join("\n")).definitions).toBe("");
      expect(splitMarkdown("---\n[rule]: /after-leading-rule\n\n# A").definitions).toBe(
        "[rule]: /after-leading-rule",
      );
      const unbalanced = [
        "[x]: /docs/example)",
        "[after]: /continues-paragraph",
        "",
        "[open]: /docs/example(",
        "",
        "[bs]: /docs/example\\\\)",
        "",
        "[balanced]: /docs/example(a(b))",
        "[escaped]: /docs/example\\)",
        "[angle]: </docs/example)>",
      ];
      expect(splitMarkdown(unbalanced.join("\n")).definitions).toBe(
        "[balanced]: /docs/example(a(b))\n[escaped]: /docs/example\\)\n[angle]: </docs/example)>",
      );
    },
  );
});

describe("withMarkdownDefinitions", () => {
  const html = (text: string) => {
    const processor = unified().use(remarkParse).use(remarkRehype);
    return toHtml(processor.runSync(processor.parse(text)));
  };

  it("keeps the first document definition ahead of later chunk definitions", () => {
    const text = "[id]: /first\n\n" + "x".repeat(4100) + "\n\n# Next\n[id]: /later\n\n[id]";
    const { chunks, definitions } = splitMarkdown(text);
    expect(html(text)).toContain('href="/first"');
    expect(chunks).toHaveLength(2);
    expect(html(withMarkdownDefinitions(chunks[1]!.text, definitions))).toContain('href="/first"');
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
  });

  it.each([
    ["a wrapped label with an inline destination", "[release\nnotes]: /first", "/first", ""],
    ["a wrapped label with a next-line destination", "[release\nnotes]:\n  /first", "/first", ""],
    ["an empty list item", "-\n[release notes]: /first", "/first", ""],
    ["HTML after a lazy list item", "- x\n<n>\n[release notes]: /first", "/first", ""],
    ["HTML after a lazy quote", ">x\n</e>\n[release notes]: /first", "/first", ""],
    [
      "a definition after indented code",
      "    [release notes]: /example\n[release notes]: /first",
      "/first",
      "",
    ],
    [
      "a title on the next line of the preceding definition",
      '[other]: /other\n  "Other"\n[release notes]: /first',
      "/first",
      "",
    ],
    [
      "a title starting on the destination line",
      '[release notes]: /first "First\n  release"',
      "/first",
      'title="First\nrelease"',
    ],
    [
      "a destination ending in a nonbreaking space",
      "[release notes]:\n  /first\u00a0",
      "/first%C2%A0",
      "",
    ],
  ])("preserves the first reference with %s", (_, first, href, title) => {
    const text = `${first}\n\n${"x".repeat(4100)}\n\n# Next\n[release notes]: /later\n\n[Release][release notes]`;
    const { chunks, definitions } = splitMarkdown(text);
    expect(chunks).toHaveLength(2);
    const rendered = html(withMarkdownDefinitions(chunks[1]!.text, definitions));
    expect(rendered).toContain(`href="${href}"`);
    if (title) expect(rendered).toContain(title);
  });

  it("ignores definitions after a paragraph continuation and keeps large indented code lookup", () => {
    expect(splitMarkdown("[a]: /u\n    bar\n[b]: /v").definitions).toBe("[a]: /u");
    const largeCode = `\t${"a".repeat(17_000)}\n\t~~~\n\nhttps://example.com/demo.mp4`;
    expect(markdownFlowLineLookup(largeCode)(2)).toBe("indented-code");
  });

  it("shares a wrapped label at the Markdown length limit with an escaped bracket", () => {
    const definition = `[${"a".repeat(995)}\\]\nct]: /first`;
    expect(splitMarkdown(definition).definitions).toBe(definition);
  });

  it("leaves oversized titles with their source definitions", () => {
    const title = "t".repeat(16 * 1024);
    const text = `[id]\n\n[id]:\n  /first\n  "${title}"\n\n# Next\n[ID]: /later\n\n[id]`;
    const { chunks, definitions } = splitMarkdown(text);
    expect(chunks).toHaveLength(2);
    const first = html(withMarkdownDefinitions(chunks[0]!.text, definitions));
    expect(first).toContain('href="/first"');
    expect(first).toContain(`title="${title}"`);
  });

  it.each(["", '" trailing text', '\\"'])(
    "shares a complete definition before a long quote-led paragraph ending in %j",
    (suffix) => {
      const text = `[id]:\n  /first\n  "${"x".repeat(16 * 1024)}${suffix}\n\n# Next\n[id]: /later\n\n[id]`;
      const { chunks, definitions } = splitMarkdown(text);
      expect(chunks).toHaveLength(2);
      const rendered = html(withMarkdownDefinitions(chunks[1]!.text, definitions));
      expect(rendered).toContain('href="/first"');
    },
  );

  it.each([
    ["inline links", "[a](/x)".repeat(2000), "\n\n", 64],
    ["link-like text separated by thematic breaks", "[note] text\n***", "\n", 2000],
    ["invalid definitions separated by thematic breaks", "[note]: /invalid)\n***", "\n", 2000],
  ])("keeps long runs of %s out of shared definitions", (_, block, separator, count) => {
    const text = Array.from({ length: count }, () => block).join(separator);
    const { chunks, definitions } = splitMarkdown(text);
    expect(definitions).toBe("");
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
  });

  it("keeps a display math opener and its contents out of shared definitions", () => {
    const text = "[actual]\n\n[unused]:\n$$\n\n[actual]: /wrong\n\n$$\n\n[actual]: /right";
    const { chunks, definitions } = splitMarkdown(text, 1);
    expect(html(withMarkdownDefinitions(chunks[0]!.text, definitions))).toContain('href="/right"');
    expect(definitions).toBe("[actual]: /right");
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
  });

  it("collects a long run of titled references within the shared definition budget", () => {
    const references = Array.from({ length: 2000 }, (_, index) => `[r${index}]:\n  /url "Title"`);
    const source = references.join("\n");
    const { definitions } = splitMarkdown(source);
    expect(definitions).toBe(source.slice(0, definitions.length));
    expect(definitions).toContain(references[500]);
    expect(definitions.length).toBeLessThanOrEqual(16 * 1024);
    expect(definitions).not.toContain("[r1999]");
  });

  it("keeps frontmatter hidden and task offsets shifted by exactly the prefix", () => {
    const text = "\uFEFF---\r\ntitle: hidden\r\n---\r\n\r\n[ref]: /x\r\n\r\n- [ ] task";
    const { definitions } = splitMarkdown(text);
    const rendered = withMarkdownDefinitions(text, definitions);
    expect(html(rendered)).not.toContain("hidden");
    const list = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(rendered)
      .children.find((node) => node.type === "list");
    const marker = taskListMarkerOffset(rendered, list!.position!.start.offset!);
    expect(marker! - (definitions.length + 2)).toBe(text.indexOf("[ ]"));
  });

  it.each([
    ["a blockquote", "> [release]: /quoted", 'href="/quoted"'],
    ["a list item", "- [release]: /listed", 'href="/listed"'],
    ["a quote in a list item", "1. > [release]:\n   > /nested", 'href="/nested"'],
    [
      "a quote with escapes",
      '> [release]: <a\\<b&amp;c> "T \\"q\\" &amp;"',
      'href="a%3Cb&#x26;c" title="T &#x22;q&#x22; &#x26;"',
    ],
    ["a label wrapped across quoted lines", "> [\n> release]: /wrapped", 'href="/wrapped"'],
    ["a quote indented in a list item", "10. Intro\n\n    > [release]: /item", 'href="/item"'],
    [
      "a list item after its closed fence",
      "100. Example\n     ```text\n     sample\n     ```\n\n     [release]: /item",
      'href="/item"',
    ],
    [
      "a list item directly after its closed fence",
      "100. ```\n     x\n     ```\n     [release]: /item",
      'href="/item"',
    ],
    [
      "a quote after a long list fence",
      `- \`\`\`\n${`  ${"y".repeat(60)}\n`.repeat(1100)}  \`\`\`\n\n> [release]: /quote`,
      'href="/quote"',
    ],
    [
      "a sibling list item after a long list fence",
      `- \`\`\`\n${`  ${"y".repeat(60)}\n`.repeat(1100)}  \`\`\`\n- [release]: /sibling`,
      'href="/sibling"',
    ],
    [
      "a quote directly after a long list fence",
      `- \`\`\`\n${`  ${"y".repeat(60)}\n`.repeat(1100)}  \`\`\`\n> [release]: /quote`,
      'href="/quote"',
    ],
    [
      "a title with encoded line endings",
      '> [release]: /quoted "a&#10;&#10;[release]: /wrong"',
      'href="/quoted" title="a\n\n[release]: /wrong"',
    ],
    [
      "a quote ending in a long line",
      `> [release]: /quoted\n> ${"y".repeat(66_000)}`,
      'href="/quoted"',
    ],
    ["a quoted paragraph", "> Text\n> [release]: /quoted", 'href="/later"'],
    [
      "a quoted fence in a list item",
      "- item\n\n    > ```\n  > [release]: /no\n  > ```",
      'href="/later"',
    ],
    ["a quoted fence", "> ```\n> [release]: /fenced\n> ```", 'href="/later"'],
  ])("resolves references from definitions in %s", (_, sources, expected) => {
    const text = `[Release notes][release]\n\n${"x".repeat(4100)}\n\n## Sources\n\n${sources}\n\n[release]: /later`;
    const { chunks, definitions } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(html(withMarkdownDefinitions(chunks[0]!.text, definitions))).toContain(expected);
    expect(html(text)).toContain(expected);
  });

  it.each(["> [^n]: [release]: /note", "[^n]: Note\n\n    [release]: /note"])(
    "shares a definition inside the footnote %j",
    (footnote) => {
      const text = `[Release notes][release]\n\n${footnote}\n\nSee[^n]\n\n[release]: /later`;
      expect(splitMarkdown(text).definitions).toBe("[release]: </note>");
    },
  );

  it("keeps a quoted definition local when its quote is too long to parse", () => {
    const text = `[Release notes][release]\n\n${"x".repeat(4100)}\n\n> ${"y".repeat(70_000)}\n>\n> [release]: /quoted\n\n[release]: /later`;
    expect(splitMarkdown(text).definitions).toBe("");
  });

  it("spends the shared budget only on the first definition of a label", () => {
    const repeats = Array.from({ length: 10 }, () => `> [dup]: /d "${"t".repeat(1800)}"`);
    const { definitions } = splitMarkdown(`${repeats.join("\n>\n")}\n\n[other]: /other`);
    expect(definitions).toBe(`[dup]: </d> "${"t".repeat(1800)}"\n[other]: /other`);
  });

  it("keeps shared definitions out of a trailing unclosed code fence", () => {
    const text = "[ref]: /dst\n\n```text\nshown";
    const { definitions } = splitMarkdown(text);
    expect(html(withMarkdownDefinitions(text, definitions))).toBe(html(text));
  });
});

describe("chunked Markdown footnotes", () => {
  it.each([
    ["> [^1]: Footnote one\n> $$x = 1$$ continues the note.", false],
    ["> [^1]: Footnote one\n> $$x = 1$$ continues the note.", true],
    ["> [^1]: Footnote one\n$$x = 1$$ continues the note.", false],
    ["> [^1]: Footnote one\n$$x = 1$$ continues the note.", true],
  ] as const)(
    "keeps a quoted footnote line that starts with inline double-dollar math: %j, math %s",
    (note, math) => {
      const filler = "Filler words here. ".repeat(300);
      const { chunks, definitions, footnotes } = splitMarkdown(
        `Body ref[^1].\n\n${filler}\n\n${note}\n`,
        undefined,
        { math },
      );
      expect(chunks.length).toBeGreaterThan(1);
      expect(footnotes!.definitions).toBe(note);
      expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toContain(
        "$$x = 1$$ continues the note.",
      );
    },
  );

  it.each([{ renderedChunkSize: LARGE_MARKDOWN_CHUNK_MAX_CHARS }, { renderedChunkSize: 0 }])(
    "counts only rendered references with a $renderedChunkSize-character sibling",
    ({ renderedChunkSize }) => {
      const ref = "[^note]";
      const rendered = renderedChunkSize
        ? `${"a".repeat(renderedChunkSize - ref.length - 1)}${ref}\n\n`
        : "";
      const oversized = `${"b".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS - ref.length)}${ref}\n\n`;
      const definition = "[^note]: Shared explanation.";
      const { definitions, footnotes } = splitMarkdown(
        `${rendered}${oversized}# Appendix\n\n${definition}`,
        1,
      );
      const section = buildMarkdownFootnotesSection(definitions, footnotes);
      expect(section?.text ?? null).toBe(renderedChunkSize ? `${ref}\n\n${definition}` : null);
    },
  );

  it("keeps footnotes undefined for single-chunk files and unreferenced definitions", () => {
    const small = "A footnote reference.[^1]\n\n[^1]: The footnote text.\n";
    expect(splitMarkdown(small).footnotes).toBeUndefined();

    const unreferenced = [
      "Intro paragraph with <https://example.com/[^unused]>.",
      "",
      ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ${"Lorem ipsum. ".repeat(12)}`),
      "",
      "[^unused]: Never referenced.",
    ].join("\n");
    const split = splitMarkdown(unreferenced);
    expect(split.chunks.length).toBeGreaterThan(1);
    expect(split.footnotes).toBeUndefined();
  });

  it("collects footnote definitions and per-chunk references across pieces", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) =>
        `Paragraph ${i}. ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(2)}`,
    );
    const text = [
      "A footnote reference.[^1] Escaped \\[^1], code `[^1]`, [link](https://example.com/[^1]), HTML <?x [^1] ?><![CDATA[ [^1] ]]><!X [^1]>.",
      `[a](/u "See [^1]") [b](/u 'See [^1]') [c](/u (See [^1])) [d](<a b> "[^1]") [e]( /u#[^1] )`,
      "[f](https://en.wikipedia.org/wiki/Markdown_(markup)#[^1])",
      "",
      ...paragraphs.slice(0, 35).flatMap((p) => [p, ""]),
      'Second [ref[^note]](/u "[^1]") and repeat[^1].',
      "",
      ...paragraphs.slice(35).flatMap((p) => [p, ""]),
      "```md",
      "[^fake]: inside code fence",
      "```",
      "",
      "[^1]: The footnote text.",
      "    Second paragraph of footnote 1.",
      "",
      "[^note]: First note definition.",
      "",
      "[^note]: Duplicate ignored.",
    ].join("\n");

    const { chunks, definitions, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
    expect(footnotes).toBeDefined();
    expect(footnotes!.stubs).toBe("[^1]: .\n[^note]: .");
    expect(footnotes!.definitions).toBe(
      "[^1]: The footnote text.\n    Second paragraph of footnote 1.\n\n[^note]: First note definition.",
    );
    expect(footnotes!.chunkRefs.flat()).toEqual(["1", "note", "1"]);

    const firstRefChunk = footnotes!.chunkRefs.findIndex((refs) => refs.length > 0);
    const secondRefChunk = footnotes!.chunkRefs.findIndex(
      (refs, index) => index > firstRefChunk && refs.length > 0,
    );
    expect(firstRefChunk).toBe(0);
    expect(secondRefChunk).toBeGreaterThan(0);

    const preparedFirst = prepareMarkdownChunk(
      chunks[firstRefChunk]!.text,
      firstRefChunk,
      definitions,
      footnotes,
    );
    expect(preparedFirst.footnotesMode).toBe("omit");

    const preparedSecond = prepareMarkdownChunk(
      chunks[secondRefChunk]!.text,
      secondRefChunk,
      definitions,
      footnotes,
    );
    expect(preparedSecond.footnotesMode).toBe("omit-seeded");
    expect(preparedSecond.text).toContain("[^1]\n\n");

    const section = buildMarkdownFootnotesSection(definitions, footnotes)?.text;
    expect(section).toContain("[^1] [^note] [^1]");
    expect(section).toContain("Second paragraph of footnote 1.");
    expect(section).not.toContain("Duplicate ignored.");

    expect(findFootnoteRefChunkIndex(footnotes!, 1, 1)).toBe(firstRefChunk);
    expect(findFootnoteRefChunkIndex(footnotes!, 2, 1)).toBe(secondRefChunk);
    expect(findFootnoteRefChunkIndex(footnotes!, 1, 2)).toBe(secondRefChunk);
    expect(findFootnoteRefChunkIndex(footnotes!, 1, 3)).toBeNull();
  });

  it.each([
    { firstLabel: "ς", secondLabel: "Σ", definitionLabel: "σ" },
    { firstLabel: "ß", secondLabel: "ẞ", definitionLabel: "ss" },
    { firstLabel: "ı", secondLabel: "I", definitionLabel: "i" },
    { firstLabel: "a\u00a0b", secondLabel: "a\u00a0b", definitionLabel: "a\u00a0b" },
  ])(
    "matches footnote citations $firstLabel and $secondLabel to $definitionLabel across chunks",
    ({ firstLabel, secondLabel, definitionLabel }) => {
      const definition = `[^${definitionLabel}]: Shared note`;
      const source = `First[^${firstLabel}] ${"lead ".repeat(900).trimEnd()}\n\n# Second\n\nAgain[^${secondLabel}].\n\n${definition}\n\n[^${secondLabel}]: Duplicate ignored.`;
      const { chunks, definitions, footnotes } = splitMarkdown(source);
      expect(chunks).toHaveLength(2);
      expect(footnotes?.stubs).toBe(`[^${definitionLabel}]: .`);
      expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toBe(
        `[^${firstLabel}] [^${secondLabel}]\n\n${definition}`,
      );
      expect(findFootnoteRefChunkIndex(footnotes!, 1, 1)).toBe(0);
      expect(findFootnoteRefChunkIndex(footnotes!, 1, 2)).toBe(1);
    },
  );

  it("routes back-links across chunks for escaped space and tab footnote labels", () => {
    const spaceLabel = "a\\ b";
    const tabLabel = "a\\\tb";
    const pad = "lead ".repeat(900);
    const source = `First[^${spaceLabel}] ${pad}\n\n# Two\n\nSecond[^${tabLabel}] ${pad}\n\n# Three\n\nThird[^real].\n\n[^${spaceLabel}]: One\n\n[^${tabLabel}]: Redundant\n\n[^real]: Real`;
    const { footnotes } = splitMarkdown(source);
    expect(footnotes?.chunkRefs).toEqual([[spaceLabel], [tabLabel], ["real"]]);
    expect([
      findFootnoteRefChunkIndex(footnotes!, 1, 2),
      findFootnoteRefChunkIndex(footnotes!, 2, 1),
    ]).toEqual([1, 2]);
  });

  it.each([" \t", "  \t", "   \t"])(
    "keeps a footnote paragraph indented with %j as a continuation",
    (indent) => {
      const definition = `[^b]: First paragraph\n\n${indent}Second paragraph`;
      const { footnotes } = splitMarkdown(
        `Filler ${"x".repeat(4100)}\n\nReal[^b]\n\n${definition}`,
      );
      expect(footnotes?.definitions).toBe(definition);
    },
  );

  it.each([
    ["a quoted line", "> [^b]: Quoted note", "", ""],
    ["a lazy continuation", "> [^b]: Quoted\nnote", "", ""],
    ["a later quote paragraph", "> [^b]: Quoted note", "\n>\n> Other text", ""],
    ["a later definition", "> [^b]: Quoted note", "\n\n[^c]: Plain note", "\n\n[^c]: Plain note"],
    ["a quoted second paragraph", "> [^b]: Quoted\n>\n>     note", "", ""],
    ["a list item in a quote", "> - [^b]: Quoted note", "", ""],
    ["a quote in a list item", "- > [^b]: Quoted note", "", ""],
    ["a list item's second paragraph", "- [^b]: Listed\n\n      note", "", ""],
    ["a quote before a long heading", "> [^b]: Quoted note", `\n# ${"h".repeat(66_000)}`, ""],
  ])("collects a footnote definition from %s", (_name, definition, after, collectedAfter) => {
    const source = `Real[^b] and[^c]\n\n${"lead ".repeat(900).trimEnd()}\n\n# Notes\n\n${definition}${after}`;
    const { chunks, definitions, footnotes } = splitMarkdown(source);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes?.chunkRefs[0]).toEqual(collectedAfter ? ["b", "c"] : ["b"]);
    expect(footnotes?.chunkRefs.flat()).toEqual(footnotes?.chunkRefs[0]);
    const section = buildMarkdownFootnotesSection(definitions, footnotes);
    expect(section?.text).toBe(
      `${collectedAfter ? "[^b] [^c]" : "[^b]"}\n\n${definition}${collectedAfter}`,
    );
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const footnotesHtml = (text: string) =>
      /<section data-footnotes[\s\S]*/.exec(toHtml(parser.runSync(parser.parse(text))))?.[0];
    expect(footnotesHtml(section!.text)).toBe(footnotesHtml(source));
  });

  it.each([
    ["a numbered item", "100. Source details\n\n     [^b]: Numbered\n     note"],
    ["a wide nested item", "- Sources\n\n  100. Details\n\n        [^b]: Nested note"],
    ["a deep item", "- a\n  - b\n    - c\n\n      100. d\n\n           [^b]: Deep note"],
    ["a second paragraph", "100. Sources\n\n     [^b]: First\n\n         Second"],
    ["trailing item text", "100. Sources\n\n     [^b]: Note\n\n     More item text"],
    ["sibling definitions", "100. Sources\n\n     [^b]: First\n     [^c]: Second"],
    ["a tab-indented paragraph", "10. Source details\n\n\t[^b]: Tab\n\tnote"],
    ["a paragraph indented by spaces and a tab", "1. Sources\n\n  \t[^b]: Mixed\n\tnote"],
    ["tab-indented siblings", "10. Sources\n\n\t[^b]: First\n\t[^c]: Second"],
    ["a tab past a narrow item", "1. Sources\n\n\t[^b]: First\n\n       Second"],
    ["spaces past a narrow item", "1. Sources\n\n    [^b]: First\n\n       Second"],
    [
      "a very deep item",
      "- a\n  - b\n    - c\n      - d\n\n        1000. e\n\n\t\t\t   [^b]: Deeper note",
    ],
    ["a nested narrow item", "- a\n\n  1. b\n\n\t  [^b]: First\n\n         Second"],
  ])("collects a footnote definition from a later paragraph of %s", (_name, list) => {
    const source = `Real[^b][^c]\n\n${"lead ".repeat(900).trimEnd()}\n\n# Notes\n\n${list}`;
    const { chunks, definitions, footnotes } = splitMarkdown(source);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes?.chunkRefs.flat()).toEqual(list.includes("[^c]") ? ["b", "c"] : ["b"]);
    const section = buildMarkdownFootnotesSection(definitions, footnotes)!;
    const definitionStart = section.text.indexOf("[^b]:");
    expect(section.fileOffset(definitionStart)).toBe(source.indexOf("[^b]:"));
    const lastWord = section.text.slice(section.text.lastIndexOf(" ") + 1);
    expect(section.fileOffset(section.text.length - lastWord.length)).toBe(
      source.lastIndexOf(lastWord),
    );
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const footnotesHtml = (text: string) =>
      /<section data-footnotes[\s\S]*/.exec(toHtml(parser.runSync(parser.parse(text))))?.[0];
    expect(footnotesHtml(section.text)).toBe(footnotesHtml(source));
  });

  it.each([
    ["indented code", "100. Code\n\n         [^b]: fake"],
    ["an HTML block", "100. Sources\n\n     <div>\n     [^b]: fake\n     </div>"],
    ["display math", "100. Sources\n\n     $$\n     [^b]: fake\n     $$"],
  ])("ignores a footnote-like definition in a list item's %s", (_name, list) => {
    const source = `Real[^b]\n\n${"lead ".repeat(900).trimEnd()}\n\n# Notes\n\n${list}\n\n[^b]: Real`;
    const { definitions, footnotes } = splitMarkdown(source);
    expect(footnotes?.chunkRefs.flat()).toEqual(["b"]);
    expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toBe("[^b]\n\n[^b]: Real");
  });

  it.each([
    ["a fence", "> ```\n> [^b]: fake\n> ```"],
    ["display math block", "> $$\n> [^b]: fake\n> $$"],
  ])("ignores a footnote-like definition in a quoted %s", (_name, quote) => {
    const { footnotes } = splitMarkdown(
      `Real[^b]\n\n${"lead ".repeat(900).trimEnd()}\n\n# Notes\n\n${quote}`,
    );
    expect(footnotes).toBeUndefined();
  });

  it("does not count a quoted definition too long to share as a reference", () => {
    const source = `${"lead ".repeat(900)}\n\n> [^a]: ${"x".repeat(66_000)}\n\n# Next\nReal[^b]\n\n[^a]: A\n[^b]: B`;
    expect(splitMarkdown(source).footnotes?.chunkRefs.flat()).toEqual(["b"]);
  });

  it("keeps every byte when a quoted definition is nested too deeply to parse", () => {
    const source = `Real[^b]\n\n${"lead ".repeat(900).trimEnd()}\n\n# Notes\n\n${"> ".repeat(8000)}[^b]: note`;
    const { chunks, footnotes } = splitMarkdown(source);
    expect(joinMarkdownChunks(chunks)).toBe(source);
    expect(footnotes).toBeUndefined();
  });

  it.each([" \t", "  \t", "   \t"])(
    "keeps a footnote-like reference in indented code after a list dedented with %j literal",
    (indent) => {
      const { footnotes } = splitMarkdown(
        `Filler ${"x".repeat(4100)}\n\n123. item\n\n${indent}code\n\n    code[^a]\n\n[^a]: note`,
      );
      expect(footnotes).toBeUndefined();
    },
  );

  it.each([" \t", "  \t", "   \t"])(
    "does not count a footnote-like reference in code indented with %j",
    (indent) => {
      const { footnotes } = splitMarkdown(
        `Filler ${"x".repeat(4100)}\n\nParagraph\n\n${indent}code[^a]\n\n[^a]: note`,
      );
      expect(footnotes).toBeUndefined();
    },
  );

  it("keeps a footnote line that starts with inline double-dollar math in its definition", () => {
    const filler = "Filler words here. ".repeat(300);
    const text = `Body ref[^1].\n\n${filler}\n\n[^1]: Footnote one\n$$x = 1$$ continues the note.\n`;

    const { chunks, definitions, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes!.definitions).toBe("[^1]: Footnote one\n$$x = 1$$ continues the note.");
    expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toContain(
      "$$x = 1$$ continues the note.",
    );
  });

  it.each(["[^1]: # Heading", "[^1]: Footnote one\n    # Heading"])(
    "leaves an inline double-dollar math paragraph after a footnote ending in a heading in the body: %j",
    (definition) => {
      const filler = "Filler words. ".repeat(500);
      const text = `Body ref[^1].\n\n${filler}\n\n${definition}\n$$x = 1$$ body reference[^2].\n\n[^2]: Second note.\n`;

      const { footnotes } = splitMarkdown(text);
      expect(footnotes!.chunkRefs).toEqual([["1"], ["2"]]);
      expect(footnotes!.definitions).toBe(`${definition}\n\n[^2]: Second note.`);
    },
  );

  it("keeps task list offsets exact when footnote seed prefix is prepended", () => {
    const filler = Array.from({ length: 40 }, (_, i) => `Section ${i} ${"x".repeat(120)}`).join(
      "\n\n",
    );
    const text = [
      "[site]: https://example.com",
      "",
      "Lead[^1] with [site].",
      "",
      filler,
      "",
      "- [ ] task in chunk with seeded ref[^1]",
      "",
      "[^1]: Footnote body.",
    ].join("\n");
    const { chunks, definitions, footnotes } = splitMarkdown(text);
    const taskChunkIndex = chunks.findIndex((chunk) => chunk.text.includes("- [ ] task"));
    expect(taskChunkIndex).toBeGreaterThan(0);
    const prepared = prepareMarkdownChunk(
      chunks[taskChunkIndex]!.text,
      taskChunkIndex,
      definitions,
      footnotes,
    );
    const list = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(prepared.text)
      .children.find((node) => node.type === "list");
    const marker = taskListMarkerOffset(prepared.text, list!.position!.start.offset!);
    let chunkStart = 0;
    for (let i = 0; i < taskChunkIndex; i++) {
      chunkStart += chunks[i]!.text.length + 1;
    }
    expect(chunkStart + marker! - prepared.offsetShift).toBe(text.indexOf("[ ]"));
  });

  it("counts references followed by ':' or '(', skips inline math, and stays linear", () => {
    const filler = Array.from(
      { length: 40 },
      (_, i) => `Paragraph ${i}. ${"word ".repeat(25)}`,
    ).join("\n\n");
    const text = [
      "As noted[^a]: see this. Quote.[^b](emphasis added) and [^c](https://example.com). Math $x[^a]y$.",
      "",
      // Unclosed marks rescanned from each opener took seconds; nested quotes took minutes.
      `${"> ".repeat(40)}x[^b]: t`,
      "",
      `[^c] ${"](( ".repeat(20000)}`,
      "",
      `[^a] ${"$x ".repeat(20000)}`,
      "",
      `[^c] ${"<!-- ](<".repeat(16_000)}`,
      "",
      "Literal ](see[^b]) but [link](x[^a]), [link]([^a]\u00a0), [link](x[^c]\u0000), and [link]([^b]<) are destinations.",
      "",
      "x\n\t[^a]:",
      "",
      "- x\n    [^a]: note",
      "",
      filler,
      "",
      "[^a]: First note.",
      "[^b]: Second note.",
      "[^c]: Third note.",
    ].join("\n");

    const { chunks, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes?.chunkRefs.flat()).toEqual(["a", "b", "c", "b", "c", "a", "c", "b", "a"]);
  });

  it("ignores footnote look-alikes inside inline HTML tags but not between or in malformed tags", () => {
    const text = [
      "Before <span\n title='x > [^fake]'>text[^inside]</span > and <span title=\"[^literal]",
      "",
      "lead ".repeat(900).trimEnd(),
      "",
      "# Real[^real]",
      "",
      "[^fake]: Fake note",
      "[^inside]: Inside note",
      "[^literal]: Literal note",
      "[^real]: Real note",
    ].join("\n");

    expect(splitMarkdown(text).footnotes?.chunkRefs).toEqual([["inside", "literal"], ["real"]]);
  });

  it("falls back when footnote definitions exceed the shared cap", () => {
    const sections = Array.from(
      { length: 400 },
      (_, i) => `Paragraph ${i} referencing [^f${i}].\n\n[^f${i}]: ${"note text ".repeat(20)}`,
    ).join("\n\n");
    const split = splitMarkdown(sections);
    expect(split.chunks.length).toBeGreaterThan(1);
    expect(split.footnotes).toBeUndefined();
  });

  it("separates stub footnote definitions from a chunk starting with indented code", () => {
    const filler = Array.from({ length: 40 }, (_, i) => `Section ${i} ${"x".repeat(120)}`).join(
      "\n\n",
    );
    const text = [
      "    indented()",
      "",
      "Ref[^1].",
      "",
      filler,
      "",
      "    code[^a]",
      "",
      "- item",
      "",
      "    item text[^2]",
      "",
      "[^1]: Footnote body.",
      "",
      "[^a]: Literal in code.",
      "",
      "[^2]: In a list item.",
    ].join("\n");

    const { chunks, definitions, footnotes } = splitMarkdown(text);
    const prepared = prepareMarkdownChunk(chunks[0]!.text, 0, definitions, footnotes);
    expect(prepared.footnotesMode).toBe("omit");
    expect(prepared.text).toContain("<!-- -->\n\n    indented()");
    expect(footnotes?.chunkRefs.flat()).toEqual(["1", "2"]);
    // The unreferenced `[^a]` definition is dropped when the section renders.
    const section = buildMarkdownFootnotesSection(definitions, footnotes)!.text;
    expect(section.startsWith("[^1] [^2]\n\n")).toBe(true);
  });

  it("scans a heading that interrupts a paragraph apart from the surrounding code spans", () => {
    const text = [
      `Filler ${"x".repeat(4100)}`,
      "",
      "`open",
      "# Heading[^a]`",
      "",
      "Real[^b]",
      "",
      "[^a]: Heading note",
      "[^b]: Body note",
    ].join("\n");

    const { chunks, definitions, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes?.chunkRefs.flat()).toEqual(["a", "b"]);
    const section = buildMarkdownFootnotesSection(definitions, footnotes)!.text;
    expect(section.startsWith("[^a] [^b]\n\n")).toBe(true);
  });

  it.each([
    ["across rows", "| a | b |\n| --- | --- |\n| `unclosed | x |\n| [^1] | ` |"],
    ["across header cells", "| ` | [^1] | ` |\n| --- | --- | --- |"],
    ["with an escaped pipe inside code", "| a | b |\n| --- | --- |\n| `a\\|[^2]` | [^1] |"],
  ])("matches GFM table footnotes %s", (_name, table) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${table}\n\n${filler}[^1]: note\n[^2]: hidden\n`;
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const render = (source: string) => toHtml(parser.runSync(parser.parse(source)));
    const reference = 'href="#user-content-fn-1"';
    expect(render(text)).toContain(reference);
    expect(render(text)).not.toContain('href="#user-content-fn-2"');

    const { chunks, definitions, footnotes } = splitMarkdown(text, 100);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes?.chunkRefs.flat()).toEqual(["1"]);
    const tableIndex = chunks.findIndex((chunk) => chunk.text.includes(table));
    const prepared = prepareMarkdownChunk(
      chunks[tableIndex]!.text,
      tableIndex,
      definitions,
      footnotes,
    );
    expect(render(prepared.text)).toContain(reference);
    expect(render(buildMarkdownFootnotesSection(definitions, footnotes)!.text)).toContain(
      "<p>note ",
    );
  });

  it.each([
    ["ordered list starting at two", "| a |\n| --- |\n| x |\n2. item | [^1]", ["1"]],
    ["list item with code", "| a | b |\n| --- | --- |\n| x | y |\n- `unclosed | [^1] | `", []],
    ["lazy quote continuation", "> quote\n`unclosed\n| --- |\n[^1] | `", []],
    ["nonbreaking space in the header", "\u00a0| a |\n| --- |\nx | [^1]", ["1"]],
    ["indented code after a table", "| a |\n| --- |\n    code\nprose | [^1]", ["1"]],
    ["delimiter outside a list item", "- intro\n  | a |\n| --- |\nx | [^1]", ["1"]],
    ["delimiter inside a list item", "- intro\n  | a |\n  | --- |\n  x | [^1]", []],
    ["lazy header inside a list item", "- intro\n| a |\n  | --- |\n  x | [^1]", []],
    ["prose outside a list table", "- intro\n  | a |\n    | --- |\nx | [^1]", ["1"]],
    ["overindented list table header", "- intro\n      | a |\n    | --- |\n  x | [^1]", ["1"]],
  ])("matches GFM footnotes around a table boundary: %s", (_name, block, refs) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${block}\n\n${filler}[^1]: note\n`;
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const html = toHtml(parser.runSync(parser.parse(text)));
    expect(html.includes('href="#user-content-fn-1"')).toBe(refs.length > 0);
    expect(splitMarkdown(text, 100).footnotes?.chunkRefs.flat() ?? []).toEqual(refs);
  });

  it.each([
    ["a price range in a table", "| Price |\n| --- |\n| $5[^1]-$10 |", ["1"]],
    ["a price range before inline math", "Tickets cost $5[^1]-$10 and $x[^2]$.", ["1"]],
    ["a price range before double-dollar math", "$5[^1]-$10 and $$x[^2]$$.", ["1"]],
    ["a dollar before a code span", "Run echo $HOME[^1] and see `$PATH`", ["1"]],
    ["double dollars around a code span", "a $$ `x` [^1] $$", ["1"]],
    ["a comma closer at a line end", "$x[^1],$\nmore", []],
    ["a comma closer at a CRLF line end", "$x[^1],$\r\nmore", []],
    ["multiline double-dollar math before a footnote", "a $$x[^1]\ny$$ z[^2] $$", ["2"]],
    ["double dollars followed by a line ending", "a $$\n[^1]\ny$$ z", ["1"]],
    ["double dollars across a quoted blank line", "> a $$x[^1]\n>\n> y$$ z", ["1"]],
    ["multiline TeX math in prose", "See \\( x\n[^1] \\) and \\[\ny[^1]\n\\] plus[^2].", ["2"]],
    ["escaped backslash before TeX paren", "See \\\\( x[^1] \\) and real[^2].", ["1", "2"]],
    ["inline math pipes in body", "| a | b |\n| --- | --- |\n| $|x|$ | [^1] |", ["1"]],
    ["escaped pipe in body", "| a | b |\n| --- | --- |\n| x \\| y | [^1] |", ["1"]],
    [
      "math after a short HTML comment",
      "| a | b |\n| --- | --- |\n| <!--> $x|y$ --> | [^1] |",
      ["1"],
    ],
    [
      "footnote text inside TeX parens",
      "| a | b |\n| --- | --- |\n| `open | \\(x[^1]\\) | ` |",
      [],
    ],
    [
      "footnote after TeX brackets",
      "| a | b |\n| --- | --- |\n| `open | \\[x[^1]\\] [^1] | ` |",
      ["1"],
    ],
    ["double-dollar math pipes in body", "| a | b |\n| --- | --- |\n| $$|x|$$ | [^1] |", ["1"]],
    ["unclosed dollar before pipes", "| a | b |\n| --- | --- |\n| $|x | [^1] |", []],
    ["math pipes inside code span", "| `$|$` | b |\n| --- | --- |\n| y | z | [^1] |", ["1"]],
    [
      "math pipes inside link destination",
      "| [a](https://example.com/$|$) | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    [
      "footnote after an unclosed angle link destination",
      "| a | b |\n| --- | --- |\n| [a](<x[^1]) | y |",
      ["1"],
    ],
    [
      "footnote after an empty angle destination with trailing characters",
      '| a | b |\n| --- | --- |\n| [a](<>[^1]) [b](<>x "[^1]") [c](<> "[^1]") | y |',
      ["1", "1"],
    ],
    [
      "math pipes inside autolink",
      "| <https://example.com/$|$> | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    [
      "math pipes inside HTML text",
      '| <span data-x="$|$">a</span> | b |\n| --- | --- |\n| y | z | [^1] |',
      ["1"],
    ],
    [
      "numeric closer after single dollar",
      "| $x|y$2 | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    ["URL in single-dollar math", "| $https://x|y$ | b |\n| --- | --- |\n| y | z | [^1] |", ["1"]],
    [
      "comma before single-dollar closer followed by text",
      "| $x|y,$z | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    [
      "comma before closer followed by allowed punctuation",
      "| a | b |\n| --- | --- |\n| $x|y,$. | [^1] |",
      ["1"],
    ],
    [
      "math consuming HTML tag start before second math span",
      '| a | b |\n| --- | --- |\n| $<span title="$ $x|y$"> | [^1] |',
      ["1"],
    ],
    ["triple-dollar math pipes in body", "| a | b |\n| --- | --- |\n| $$$x|y$$$ | [^1] |", ["1"]],
    [
      "triple-dollar math with matching spaces",
      "| a | b |\n| --- | --- |\n| $$$ x|y $$$ | [^1] |",
      ["1"],
    ],
    [
      "triple-dollar math with mismatched spaces",
      "| a | b |\n| --- | --- |\n| $$$ x|y$$$ | [^1] |",
      [],
    ],
    ["image alt text", "![a [^2]](i.png) ![^2](i.png) [![b [^2]](i.png) [^1]](u)", ["1"]],
    [
      "quoted image whose label and destination wrap",
      "> ![a [^2]][my\n> img] ![b [^2]](\n> i.png) [^1]\n\n[my img]: i.png",
      ["1"],
    ],
    ["quoted image cut off by a nested quote", "> ![a [^2]\n> > b](i.png) [^1]", ["2", "1"]],
    ["quoted image cut off by a list item", "> ![a [^2]\n> - b](i.png) [^1]", ["2", "1"]],
    ["list and definition markers inside a paragraph", "text\n2. [^1]: more", ["1"]],
    ["image syntax that stays literal", "![a [^1]][missing] \\![b [^1]](u)", ["1", "1"]],
    ["code span opening in an undefined caret label", "[^x`a](u`[^1])", ["1"]],
    ["list item after an HTML block in the item before", "- a\n  <div>x</div>\n- b [^1]", ["1"]],
    [
      "list item after an image tag in the item before",
      '- a\n\n  <img src="i.png">\n- b [^1]',
      ["1"],
    ],
    [
      "HTML block on the marker line after an HTML block in the item before",
      "- a\n  <div>x</div>\n- <div>\n  hidden [^2]\n  </div>\n\n[^1]",
      ["1"],
    ],
    [
      "HTML block that stays in its list item",
      "- a\n\n  <div>\n  [^2]\n  </div>\n\n  b [^1]",
      ["1"],
    ],
    ["quoted code with a blank line", "> ```md\n> a\n>\n> b [^2]\n> ```\n> c [^1]", ["1"]],
    ["quoted tilde code with a `>` line", "> ~~~md\n> > a [^2]\n> ~~~\n> b [^1]", ["1"]],
    [
      "quoted indented code between fences",
      "> ~~~md\n> ```\n> ~~~\n>     [^2]\n> ```js\n> log()\n> ```\n\nReal [^1]",
      ["1"],
    ],
    ["code opened on a quoted list marker", "> - ```md\n>   a\n>   ```\n> b [^1]", ["1"]],
    ["quoted code opened on a list marker", "- > ~~~\n  > code\n  > ~~~\n  > real [^1]", ["1"]],
  ])("matches inline footnote boundaries: %s", (_name, body, refs) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${body}\n\n${filler}[^1]: note\n[^2]: hidden\n`;
    const parser = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkMath, { singleDollarTextMath: true })
      .use(remarkRehype);
    const html = toHtml(parser.runSync(parser.parse(text)));
    expect(
      Array.from(html.matchAll(/href="#user-content-fn-(\d+)"/g), (match) => match[1]),
    ).toEqual(refs);
    expect(splitMarkdown(text, 100).footnotes?.chunkRefs.flat() ?? []).toEqual(refs);
  });

  // The preview renders these as paragraphs; plain Remark would open display math, so no parity check.
  it("finds footnotes after a double-dollar opener whose closing line carries text", () => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const notes = "[^1]: note\n[^2]: hidden\n";
    const inline = `${filler}$$x[^2]\ny$$ z[^1]\n\n${filler}${notes}`;
    expect(splitMarkdown(inline, 100).footnotes?.chunkRefs.flat()).toEqual(["1"]);
    const code = `${filler}$$x\n\n    [^2]\n\n$$ z\n\nSee[^1].\n\n${filler}${notes}`;
    expect(splitMarkdown(code, 100).footnotes?.chunkRefs.flat()).toEqual(["1"]);
  });

  it.each([
    ["dollar math", "Tickets cost $5[^1]-$10 and $x[^2]+y$.", ["1", "2"]],
    ["TeX math in prose", "See \\( x[^1] \\) and \\[ y[^2] \\].", ["1", "2"]],
    ["TeX math in a table", "| a | b |\n| --- | --- |\n| \\([^1]\\) | $[^2]$ |", ["1", "2"]],
    ["a table pipe inside dollars", "| a | b |\n| --- | --- |\n| $x|y|[^2]z$ |\n\nSee[^1].", ["1"]],
    ["a self-closed double-dollar line", "$$ x[^1] $$\nthen[^2].", ["1", "2"]],
    ["prose after an unclosed double-dollar line", "$$ x\n\nthen[^1] and[^2].", ["1", "2"]],
  ])("matches footnotes in %s when math rendering is off", (_name, body, refs) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${body}\n\n${filler}[^1]: note\n[^2]: other\n`;
    expect(splitMarkdown(text, 100, { math: false }).footnotes?.chunkRefs.flat()).toEqual(refs);
  });

  it.each([
    ["TeX paren math pipes", "| a | b |\n| --- | --- |\n| \\(|x|\\) | [^1] |"],
    ["TeX bracket math pipes", "| a | b |\n| --- | --- |\n| \\[|x|\\] | [^1] |"],
  ])("keeps table footnotes after %s", (_name, table) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${table}\n\n${filler}[^1]: note\n`;
    expect(splitMarkdown(text, 100).footnotes?.chunkRefs.flat()).toEqual(["1"]);
  });

  it.each([
    ["a list item", "- Item[^a]`"],
    ["a quote", "> Quote[^a]`"],
    ["a thematic break", "***\nText[^a]`"],
    ["an equals Setext underline", "===\nText[^a]`"],
    ["a dash Setext underline", "---\nText[^a]`"],
    ["a different list after a list item", "- `[^a]\n2. `"],
    ["a list after a lazy quote continuation", ">x\n`[^a]\n2. `"],
  ])(
    "scans %s that interrupts a paragraph apart from the surrounding code spans",
    (_name, block) => {
      const text = [
        `Filler ${"x".repeat(4100)}`,
        "",
        "`open",
        block,
        "",
        "Real[^b]",
        "",
        "[^a]: First note",
        "[^b]: Second note",
      ].join("\n");

      const { chunks, footnotes } = splitMarkdown(text);
      expect(chunks.length).toBeGreaterThan(1);
      expect(footnotes?.chunkRefs.flat()).toEqual(["a", "b"]);
    },
  );

  it.each([
    ["a continued quote line", "> `open\n> Quote[^a]`"],
    ["a list marker that cannot interrupt", "`open\n2. Item[^a]`"],
    ["a list paragraph after a quote", "> x\n2. `[^a]\n   3. `"],
    ["a list marker after a quote and a definition", "> x\n[^n]: note\n\n`[^a]\n2. `"],
  ])("keeps code spans paired across %s", (_name, block) => {
    const text = [
      `Filler ${"x".repeat(4100)}`,
      "",
      block,
      "",
      "Real[^b]",
      "",
      "[^a]: First note",
      "[^b]: Second note",
    ].join("\n");

    const { chunks, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes?.chunkRefs.flat()).toEqual(["b"]);
  });

  it("keeps a footnote label with an escaped closing bracket across chunks", () => {
    const label = "a\\]";
    const source = `First[^${label}] ${"lead ".repeat(900).trimEnd()}\n\n# Second\n\n[^${label}]: Escaped note`;
    const { chunks, definitions, footnotes } = splitMarkdown(source);
    expect(chunks).toHaveLength(2);
    expect(footnotes?.stubs).toBe(`[^${label}]: .`);
    expect(footnotes?.chunkRefs).toEqual([[label], []]);
    expect(footnotes?.definitions).toBe(`[^${label}]: Escaped note`);
    expect(prepareMarkdownChunk(chunks[0]!.text, 0, definitions, footnotes).text).toContain(
      `[^${label}]: .`,
    );
    expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toBe(
      `[^${label}]\n\n[^${label}]: Escaped note`,
    );
  });

  it("honors backslash parity before a closing bracket in footnote labels", () => {
    const padding = "lead ".repeat(900).trimEnd();
    const oddSlash = `First[^a\\] ${padding}\n\n# Second\n\n[^a\\]: Escaped closing bracket`;
    expect(splitMarkdown(oddSlash).footnotes).toBeUndefined();

    const escapedSpace = `First[^a\\ b] ${padding}\n\n# Second\n\n[^a\\ b]: Escaped space`;
    expect(splitMarkdown(escapedSpace).footnotes?.chunkRefs).toEqual([["a\\ b"], []]);

    const invalidDef = `First[^a\\\\]] ${padding}\n\n# Second\n\n[^a\\\\]]: Not a definition`;
    expect(splitMarkdown(invalidDef).footnotes).toBeUndefined();

    const validWithTrailingBracket = `First[^a\\\\]] ${padding}\n\n# Second\n\n[^a\\\\]: Slash note`;
    const { chunks, footnotes } = splitMarkdown(validWithTrailingBracket);
    expect(chunks).toHaveLength(2);
    expect(footnotes?.stubs).toBe("[^a\\\\]: .");
    expect(footnotes?.chunkRefs).toEqual([["a\\\\"], []]);
    expect(footnotes?.definitions).toBe("[^a\\\\]: Slash note");
  });
});
