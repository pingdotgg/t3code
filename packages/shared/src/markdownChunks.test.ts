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
    for (const unpaired of ["$$$\nx\n$$", "$$\nx\n\\$$\n$$\n$$", "$$\nx\n$$ tail\n$$\n$$"]) {
      const { definitions } = splitMarkdown(`${unpaired}\n[a]: /a`, 1, { mathHtmlBlocks: true });
      expect(definitions).toBe("");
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

  it.each(["\n", "\r\n"])("cuts a long table between rows (%j)", (eol) => {
    const head = ["| Issue[^n] | Problem |", "| --- | --- |", ""].join(eol);
    const rows = Array.from(
      { length: 1000 },
      (_, i) => `| #${i} | ${"long ".repeat(20)}a\\|b[^n] |`,
    );
    rows[700] = "| #700 | averyveryverylongwordthatwidensthecolumn |";
    const source = head + rows.join(eol) + eol;
    const text = ["## Tier A", "", `${source}${eol}After`, "", "[^n]: Note"].join(eol);
    const { chunks, definitions, footnotes } = splitMarkdown(text, undefined, {
      tablePieceChars: 16 * 1024,
    });
    expect(joinMarkdownChunks(chunks)).toBe(text);
    const parts = chunks.filter((chunk) => chunk.table);
    expect(parts.map((chunk) => chunk.tablePart)).toEqual([
      "first",
      ...Array.from({ length: parts.length - 2 }, () => "middle"),
      "last",
    ]);
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    let bodyRows = 0;
    for (const [index, chunk] of parts.entries()) {
      expect(chunk.text.length).toBeLessThan(17 * 1024);
      expect(chunk.table).toMatchObject({ source, head });
      expect(chunk.table!.ruler.join()).toContain("averyveryverylongword");
      const prepared = prepareMarkdownChunk(chunk, index, definitions, footnotes);
      expect(prepared.text.slice(prepared.offsetShift).startsWith(chunk.text)).toBe(true);
      const html = toHtml(processor.runSync(processor.parse(prepared.text)));
      expect(html.match(/<table>/g)).toHaveLength(1);
      bodyRows += html.match(/<tr>/g)!.length - 1 - chunk.table!.ruler.length;
      expect(footnotes?.chunkRefs[index]).toHaveLength(chunk.text.match(/\[\^n\]/g)!.length);
    }
    expect(bodyRows).toBe(rows.length);
    // Unmatched brackets must not hide a link's or autolink's width from the ruler.
    const linked = `${head}| < [ <https://example.com/averyverylongpath> | b |\n${rows.join("\n")}`;
    const [linkedPart] = splitMarkdown(linked, undefined, { tablePieceChars: 16 * 1024 }).chunks;
    expect(linkedPart!.table!.ruler.join()).toContain("averyverylongpath");

    // Without the option, and inside a wrapper, a table stays whole until it is too large to render.
    expect(splitMarkdown(text.slice(0, 100 * 1024)).chunks).toHaveLength(1);
    const wrapped = `<details>\n\n${head}${rows.slice(0, 600).join(eol)}\n\n</details>`;
    expect(splitMarkdown(wrapped, undefined, { tablePieceChars: 16 * 1024 }).chunks).toHaveLength(
      1,
    );
  });

  it("waits for the target size before cutting", () => {
    const text = ["# a", "", "b", "", "# c", "", "d"].join("\n");
    expect(splitLargeMarkdown(text, 6).map((chunk) => chunk.text)).toEqual([
      "# a\n\nb\n",
      "# c\n\nd",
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

  it.each([""])("collects link definitions outside code with fence indent %j", (indent) => {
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
  });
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
      chunks[firstRefChunk]!,
      firstRefChunk,
      definitions,
      footnotes,
    );
    expect(preparedFirst.footnotesMode).toBe("omit");

    const preparedSecond = prepareMarkdownChunk(
      chunks[secondRefChunk]!,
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
      chunks[taskChunkIndex]!,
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
});
