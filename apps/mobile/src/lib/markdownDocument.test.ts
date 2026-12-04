import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  extractMarkdownLinkUrls,
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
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
  const tree = await parseEnrichedMarkdown(render(markdown));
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

describe("extractMarkdownLinkUrls", () => {
  it("extracts inline, angled, reference, autolink, and bare URLs synchronously", () => {
    const markdown = [
      "Visit [Docs](https://example.com/docs) and [File](<file:///tmp/my file.ts>).",
      "Check [ref][id], <https://autolink.example.com>, and https://bare.example.com/path.",
      "Also www.example.org/guide?a=1.",
      "Ignore ![image](https://example.com/img.png) and `https://inline-code.example.com`.",
      "```ts",
      "const ignored = 'https://fenced.example.com';",
      "```",
      "[id]: https://ref.example.com/target",
    ].join("\n");

    expect(extractMarkdownLinkUrls(markdown)).toEqual([
      "https://example.com/docs",
      "file:///tmp/my file.ts",
      "https://ref.example.com/target",
      "https://autolink.example.com",
      "https://bare.example.com/path",
      "http://www.example.org/guide?a=1",
    ]);
  });

  it("matches CommonMark on indented code, multiline code spans, image references, URL labels, multiline destinations, and long trailing parens", () => {
    expect(extractMarkdownLinkUrls("    https://indented.example.com")).toEqual([]);
    expect(extractMarkdownLinkUrls("`\nhttps://code-span.example.com\n`")).toEqual([]);
    expect(
      extractMarkdownLinkUrls("![shot][cdn]\n\n[cdn]: https://img.example.com/shot.png"),
    ).toEqual([]);
    expect(
      extractMarkdownLinkUrls("[https://label.example.com](https://dest.example.org)"),
    ).toEqual(["https://dest.example.org"]);
    expect(extractMarkdownLinkUrls("[open](\n  src/app.ts\n)")).toEqual(["src/app.ts"]);

    const manyParens = `https://example.com/path${")".repeat(20_000)}`;
    expect(extractMarkdownLinkUrls(manyParens)).toEqual(["https://example.com/path"]);
  });

  it.each([
    [
      "a definition-shaped paragraph line",
      "Hello\n[id]: https://x.example.com",
      ["https://x.example.com"],
    ],
    ["a bare URL after punctuation", "see:https://a.example.com", ["https://a.example.com"]],
    ["a bare www URL after a colon", "see:www.a.example.com", ["http://www.a.example.com"]],
    ["a bare email", "mail foo@bar.example.com", ["mailto:foo@bar.example.com"]],
    ["a bare URL in a table cell", "|a|\n|-|\n|https://t.example.com|", ["https://t.example.com"]],
    [
      "a bare URL before an escaped backtick",
      "x https://a.example.com\\` y",
      ["https://a.example.com\\`"],
    ],
  ])("matches the parser on %s", (_name, markdown, expected) => {
    expect(extractMarkdownLinkUrls(markdown)).toEqual(expected);
  });

  it("returns an empty array for plain text without links", () => {
    expect(extractMarkdownLinkUrls("Just plain prose with `src/app.ts` code.")).toEqual([]);
  });
});

describe("fast single-pass inline file link rewriting", () => {
  it("rewrites inline code and prose file paths while keeping fences untouched", () => {
    const markdown = [
      "Updated `src/app.ts:42` and /tmp/output.log.",
      "```ts",
      "const path = `src/ignored.ts:42`; // /tmp/ignored.log",
      "```",
    ].join("\n");
    const rewritten = markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
    expect(rewritten).toContain("[src/app.ts:42](<src/app.ts:42>)");
    expect(rewritten).toContain("[/tmp/output.log](</tmp/output.log>)");
    expect(rewritten).toContain("const path = `src/ignored.ts:42`; // /tmp/ignored.log");
    // Repeat call hits bounded LRU cache and returns identical string.
    expect(markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX)).toBe(rewritten);
  });

  it("sends mixed space-tab indentation and HTML comments with backticks through the AST parser", () => {
    const indented = " \t`/tmp/demo.ts`";
    expect(markdownWithInlineFileLinks(indented, ENRICHED_INLINE_FILE_LINK_REGEX)).toBe(indented);

    const commented = ["<!--", "```", "-->", "See `src/app.ts:42`."].join("\n");
    expect(markdownWithInlineFileLinks(commented, ENRICHED_INLINE_FILE_LINK_REGEX)).toContain(
      "[src/app.ts:42](<src/app.ts:42>)",
    );

    const emphasized = "See /tmp/x.log and **/tmp/y.log**.";
    const rewrittenEmphasized = markdownWithInlineFileLinks(
      emphasized,
      ENRICHED_INLINE_FILE_LINK_REGEX,
    );
    expect(rewrittenEmphasized).toContain("[/tmp/x.log](</tmp/x.log>)");
    expect(rewrittenEmphasized).toContain("[/tmp/y.log](</tmp/y.log>)");
  });

  it("leaves inline code that a bare URL autolink absorbs unchanged, like the AST parser", () => {
    const markdown = "See https://example.com`src/app.ts:42` now";
    expect(markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX)).toBe(markdown);
  });

  it("leaves plain prose with no link candidates completely unchanged", () => {
    const plain = "No file paths or tables here, just regular text.";
    expect(render(plain)).toBe(plain);
  });

  it("preserves exact offsets when Markdown starts with a UTF-8 BOM", () => {
    const markdown = "\uFEFFSee `src/app.ts:42` and /tmp/output.log.";
    const rewritten = markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
    expect(rewritten).toBe(
      "\uFEFFSee [src/app.ts:42](<src/app.ts:42>) and [/tmp/output.log](</tmp/output.log>).",
    );
    expect(extractMarkdownLinkUrls("\uFEFFhttps://example.com/bom")).toEqual([
      "https://example.com/bom",
    ]);
    expect(extractMarkdownLinkUrls("\uFEFF[ref][id]\n[id]: https://ref.example.com/bom")).toEqual([
      "https://ref.example.com/bom",
    ]);
  });
});
