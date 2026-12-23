import { unified } from "unified";
import { describe, expect, it, vi } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
  parseMarkdownDocument,
} from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const render = (markdown: string, latexMath = false) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX, undefined, latexMath);

describe("literal tildes in native Markdown", () => {
  const text = (content: string) => ({ type: "Text", content });
  const blocks = async (markdown: string, latexMath = false) =>
    (
      await parseEnrichedMarkdown(render(markdown, latexMath), {
        preserveWindowsPaths: true,
        latexMath,
      })
    ).children;

  it("keeps ranges, paths and escapes literal while double tildes still strike", async () => {
    const stats =
      "Latency is around 10~20ms (about 80~90% faster), saved under com~apple~CloudDocs.";
    const guide =
      "Install the skill as ~/folder-a/skills/x, then follow the guide (~/folder-a/guide.md).";
    const escapes = String.raw`\~10, \\~20 and \~~mixed\~~`;
    expect(parseMarkdownDocument(stats).children[0]).toMatchObject({
      children: [{ type: "text", value: stats }],
    });
    const parsed = await blocks([stats, guide + " Drop ~~old~~.", escapes].join("\n\n"));
    expect(parsed?.map((block) => block.children)).toEqual([
      [text(stats)],
      [text(guide + " Drop "), { type: "Strikethrough", children: [text("old")] }, text(".")],
      [text(String.raw`~10, \~20 and ~~mixed~~`)],
    ]);
  });

  it("keeps link targets and reference lookups intact when labels contain tildes", async () => {
    const drive = String.raw`C:\docs\~old~new~more`;
    const path = String.raw`C:\work\~dir\notes.md`;
    const url = "https://example.com/~user/a~b";
    const alt = "\uFEFFa~b~c";
    const parsed = await blocks(
      `${drive} [x~y~z](${path}) [a~b~c] ![${alt}](${url}).\n\n[a~b~c]: ${url}`,
    );
    expect(parsed?.[0]?.children).toEqual([
      text(drive + " "),
      { type: "Link", attributes: { url: path }, children: [text("x~y~z")] },
      text(" "),
      { type: "Link", attributes: { url }, children: [text("a~b~c")] },
      text(" "),
      { type: "Image", attributes: { url }, children: [text(alt)] },
      text("."),
    ]);
    const bare = await blocks(
      "~https://example.com/~ and https://example.com/a~ and ~b www.example.com/a~b~c",
    );
    expect(bare?.[0]?.children).toMatchObject([
      text("~"),
      { type: "Link", attributes: { url: "https://example.com/~" } },
      text(" and "),
      { type: "Link", attributes: { url: "https://example.com/a~" } },
      text(" and ~b "),
      { type: "Link", attributes: { url: "http://www.example.com/a~b~c" } },
    ]);
  });

  it("leaves code and math literal even when a pipe crosses a table cell", async () => {
    const ticks = "`".repeat(33);
    const long = `${ticks}a~b~c${ticks}`;
    const parsed = await blocks(
      [
        "Use `a~b~c` for <span>10~20 and 30~40</span> in $a~b~c$.",
        "~~~sh\na~b~c\n~~~",
        "    a~b~c",
        [
          "| Value | Note |",
          "|---|---|",
          "| `a~b|c~d` | ok |",
          String.raw`| \(P(A|B)~+~1\) | ok |`,
          `| ${long} | ok |`,
        ].join("\n"),
      ].join("\n\n"),
      true,
    );
    expect(parsed?.[0]?.children).toEqual([
      text("Use "),
      { type: "Code", children: [text("a~b~c")] },
      text(" for 10~20 and 30~40 in "),
      { type: "LatexMathInline", children: [text("a~b~c")] },
      text("."),
    ]);
    expect(parsed?.slice(1, 3)).toMatchObject([
      { type: "CodeBlock", children: [text("a~b~c\n")] },
      { type: "CodeBlock", children: [text("a~b~c\n")] },
    ]);
    const rows = parsed?.[3]?.children?.find((node) => node.type === "TableBody")?.children;
    expect(rows?.map((row) => row.children?.[0]?.children)).toEqual([
      [{ type: "Code", children: [text("a~b|c~d")] }],
      [{ type: "LatexMathInline", children: [text("P(A|B)~+~1")] }],
      [text(long)],
    ]);
  });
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
