import { unified } from "unified";
import { describe, expect, it, vi } from "vite-plus/test";
import { markdownWithInertLinkLabels } from "@t3tools/shared/markdownNativeAutolinks";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
} from "./markdownDocument";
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

it("checks decoded destinations and preserves the source of supported links", async () => {
  const guide = "[Guide](https&#58;//example.com/?a=1&amp;b=2)";
  const url = "https://example.com/?a=1&b=2";
  const markdown = render(
    `[A](obsidian&#58;//open) [B](obsidian&colon;//open) [C](obsidian\\://open) [D](obs&#x69;dian://open) ${guide}`,
  );
  const result = markdownWithInertLinkLabels(markdown, (href) => href === url);
  expect(result).toBe(`A B C D ${guide}`);
  const tree = await parseEnrichedMarkdown(result);
  expect(tree.children?.[0]?.children).toMatchObject([
    { type: "Text", content: "A B C D " },
    { type: "Link", attributes: { url } },
  ]);
});

it("keeps math and authored autolinks around inactive URL labels", async () => {
  const markdown = render(
    "$[0,1]()$ $[0,1]() \\text{https://example.com}$ [https://example.com]() [www.example.org $\\text{https://example.com}$](obsidian://open) https://example.net",
  );
  const tree = await parseEnrichedMarkdown(
    markdownWithInertLinkLabels(markdown, () => false, true),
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

describe("bare URLs", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
    [
      "Preview: https://demo--app.example.xyz/path.",
      "Preview: <https://demo--app.example.xyz/path>.",
    ],
    [
      "| Link | Status |\n| --- | --- |\n| https://demo--app.example.xyz|live|",
      "| Link | Status |\n| --- | --- |\n| <https://demo--app.example.xyz>|live|",
    ],
    ["Siehe https://de.example.org/wiki/Straße.", "Siehe <https://de.example.org/wiki/Straße>."],
    [
      "Log in at https://example.xyz/login?next=/repos/3 now",
      "Log in at <https://example.xyz/login?next=/repos/3> now",
    ],
    ["See **https://example.xyz/glob/*.ts**", "See **<https://example.xyz/glob/*.ts>**"],
    ["See https://example.xyz/price/$5 now", "See <https://example.xyz/price/$5> now"],
    ["参考链接：https://example.xyz/price/$5 。", "参考链接：<https://example.xyz/price/$5> 。"],
    [
      "Costs $5 to $10, see https://example.xyz/price/$5 now",
      "Costs $5 to $10, see <https://example.xyz/price/$5> now",
    ],
    [
      'Use URL="https://demo--app.example.xyz/path"',
      'Use URL="<https://demo--app.example.xyz/path>"',
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "参考：<https://example.com>",
    "[demo](https://demo--app.example.xyz) and `https://demo--app.example.xyz`",
    '<img src="https://example.xyz/a.png?a=',
    "Between $a$ and https://example.xyz/$b$",
  ])("are left alone in links, code, HTML attributes and math: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});

it.each([
  ["finished paragraphs", "", (n: number) => `See https://a.dev/${n}\n\n`, 2],
  // A preprocessing pass already parses the growing paragraph; reuse its tree.
  [
    "one growing paragraph",
    "See <https://example.com> and https://a.dev",
    () => " for details",
    10,
  ],
])("parses each streamed snapshot at most once: %s", (_, head, chunk, budget) => {
  const reply = [head, ...Array.from({ length: 12 }, (_, n) => chunk(n))];
  using parse = vi.spyOn(Object.getPrototypeOf(unified()) as ReturnType<typeof unified>, "parse");
  for (let end = 1; end <= reply.length; end++) {
    const text = reply.slice(0, end).join("");
    render(text);
    markdownWithInlineFileLinks(markdownForNativeParsing(text), ENRICHED_INLINE_FILE_LINK_REGEX);
  }
  const parsed = parse.mock.calls.reduce((sum, [file]) => sum + String(file).length, 0);
  expect(parsed, "characters reparsed while streaming").toBeLessThan(
    reply.join("").length * budget,
  );
});

describe("ruby annotations", () => {
  it("keep readings apart from their base text when the markup has no rp", () => {
    expect(render("お<ruby>茶<rt>ちゃ</rt></ruby>を<ruby>飲<rt>の</rt></ruby>みます")).toBe(
      "お茶 (ちゃ) を飲 (の) みます",
    );
  });
});

describe("ruby annotations inside emphasis", () => {
  it.each([
    ["**<ruby>茶<rt>ちゃ</rt></ruby>**を", "**茶 (ちゃ)​**を"],
    ["~~<ruby>茶<rt>ちゃ</rt></ruby>~~", "~~茶 (ちゃ)​~~"],
  ])("keep the closing delimiter able to close: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });
});
