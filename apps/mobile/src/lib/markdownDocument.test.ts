import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithTextDirection,
  parseMarkdownDocument,
} from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const BOM = "\uFEFF";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
const embed = (markdown: string) =>
  markdownWithFileEmbeds(markdown, (href) => (href.endsWith(".pdf") ? "report.pdf" : null))
    .markdown;

it.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])("links an inline file path split by %s", async (_name, separator) => {
  const markdown = "`/home/alice/my" + separator + "report.pdf`";
  const inlineCodeHrefs = new Set<string>();
  const rendered = markdownForNativeRendering(
    markdown,
    ENRICHED_INLINE_FILE_LINK_REGEX,
    inlineCodeHrefs,
  );
  const tree = await parseEnrichedMarkdown(rendered);
  expect([...inlineCodeHrefs]).toEqual(["/home/alice/my report.pdf"]);
  expect(tree.children?.[0]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

it("links an inline file path after an unmatched backtick", async () => {
  const tree = await parseEnrichedMarkdown(render("a ` b\n\n`/home/alice/my\nreport.pdf`"));
  expect(tree.children?.[1]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

it("links an inline file path split across blockquote lines", async () => {
  const tree = await parseEnrichedMarkdown(render("> `/home/alice/my\n> report.pdf`"));
  expect(tree.children?.[0]?.children?.[0]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

describe("a leading byte-order mark", () => {
  it.each([
    ["HTML links", render, 'Hello <a href="https://example.com">world</a>!'],
    ["HTML link labels", render, '<a href="https://example.com">a[b]</a>'],
    ["HTML links after a bang", render, '!<a href="https://example.com">world</a>'],
    ["inline file links", render, "See `src/app.ts` now"],
    ["prose file paths", render, "See /tmp/notes.md"],
    ["table breaks", render, "Intro\n| a | b |\n| - | - |\n| 1 | 2 |"],
    ["Windows path destinations", render, "Open [app](C:\\work\\app.ts) now"],
    ["angled Windows path destinations", render, "Open [app](<C:\\work\\app.ts>) now"],
    ["image paragraphs", render, "Caption\n![shot](https://example.com/a.png)"],
    ["file embeds", embed, "See ![doc](files/report.pdf) now"],
    ["CJK-bounded autolinks", render, "参考链接：https://example.com/a"],
    ["text direction", markdownWithTextDirection, "Hello مرحبا بالعالم كيف حالك\n\nOK مرحبا بكم"],
  ])("leaves %s where they are", (_name, transform, markdown) => {
    expect(transform(markdown)).not.toBe(markdown);
    expect(transform(`${BOM}${markdown}`)).toBe(`${BOM}${transform(markdown)}`);
  });

  it("is kept when the rewrite ends in a second table-break pass", () => {
    const markdown = "Intro text\n| a | c |\n|---|---|\n| `./a\\|b.ts` | b |";
    const rendered = render(markdown);
    expect(rendered).toContain("Intro text\n\n| a | c |");
    const table = parseMarkdownDocument(rendered).children[1];
    expect(table?.type === "table" && table.children[1]?.children).toMatchObject([
      { children: [{ type: "link", url: "./a|b.ts", children: [{ value: "./a|b.ts" }] }] },
      { children: [{ type: "text", value: "b" }] },
    ]);
    expect(render(`${BOM}${markdown}`)).toBe(`${BOM}${rendered}`);
  });
});

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    ["（https://github.com/pingdotgg/t3code）", "（<https://github.com/pingdotgg/t3code>）"],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
    ["见https://example.com/a?b=1。", "见<https://example.com/a?b=1>。"],
    [
      "**https://example.com**，和 https://a.com，https://b.com",
      "**https://example.com**，和 <https://a.com>，<https://b.com>",
    ],
    [
      "| 链接 |\n| - |\n| 见：https://example.com |",
      "| 链接 |\n| - |\n| 见：<https://example.com> |",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "Control: see https://github.com/pingdotgg/t3code here",
    "中文 https://example.com 中文",
    "参考：<https://example.com>",
    "参考：[link](https://example.com)",
    "参考：`https://example.com`",
    "参考：www.example.com",
    "$参考：https://example.com$",
    "$$\n参考：https://example.com\n$$",
    "| 价格 |\n| - |\n| $参考：https://example.com$ |",
    "\\(\\text{参考：https://example.com } + x\\)",
    "\\[\\text{参考：https://example.com } + x\\]",
    "\\[\n\\text{参考：https://example.com } + x\n\\]",
  ])("are left alone when md4c already decides them: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});
