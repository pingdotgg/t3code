import { unified } from "unified";
import { describe, expect, it, vi } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
  parseMarkdownDocument,
} from "./markdownDocument";
import { markdownTaskMarkerOffset } from "@t3tools/shared/markdownTaskList";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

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

describe("wide-indented list items", () => {
  it("parse natively as the item's text, keeping extra indentation as code", async () => {
    const tree = await parseEnrichedMarkdown(
      render(
        "-         **first**\r\n\r\n          [second](https://example.com)\n\n              nested",
      ),
    );
    expect(tree.children?.[0]?.children?.[0]?.children).toMatchObject([
      { type: "Paragraph", children: [{ type: "Strong" }] },
      {
        type: "Paragraph",
        children: [{ type: "Link", attributes: { url: "https://example.com" } }],
      },
      { type: "CodeBlock", children: [{ content: "nested\n" }] },
    ]);

    for (const [input, expectedText] of [
      ["-         # heading", "# heading"],
      ["-         [guide]: /local", "[guide]: /local"],
      ["-         > quote", "> quote"],
      ["-         - nested", "- nested"],
      ["-         ```ts", "```ts"],
    ] as const) {
      expect(parseMarkdownDocument(input).children[0]).toMatchObject({
        type: "list",
        children: [
          {
            type: "listItem",
            children: [{ type: "paragraph", children: [{ type: "text", value: expectedText }] }],
          },
        ],
      });
      const native = await parseEnrichedMarkdown(render(input));
      expect(native.children?.[0]?.children?.[0]?.children).toMatchObject([
        { type: "Paragraph", children: [{ type: "Text", content: expectedText }] },
      ]);
    }

    for (const [wide, normal] of [
      ["-         <b>bold</b> rest", "- <b>bold</b> rest"],
      ['-         <img src="x.png">', '- <img src="x.png">'],
    ] as const) {
      expect(render(wide)).toBe(render(normal));
      expect(await parseEnrichedMarkdown(render(wide))).toEqual(
        await parseEnrichedMarkdown(render(normal)),
      );
    }

    for (const unrecovered of [
      "-         a | b\n          --- | ---\n          1 | 2",
      "-         title\n          -----",
      "-         ```ts\n          code\n          ```",
    ]) {
      const native = await parseEnrichedMarkdown(render(unrecovered));
      expect(native.children?.[0]?.children?.[0]?.children).toMatchObject([{ type: "CodeBlock" }]);
    }

    const tasks = "-         [ ] Same\n- [ ] Same";
    const taskTree = await parseEnrichedMarkdown(render(tasks));
    expect(taskTree.children?.[0]?.children).toMatchObject([
      {
        type: "ListItem",
        children: [{ type: "Paragraph", children: [{ type: "Text", content: "[ ] Same" }] }],
      },
      { type: "ListItem", attributes: { isTask: "true", taskChecked: "false" } },
    ]);
    expect(markdownTaskMarkerOffset(tasks, 0, "Same", true)).toBe(tasks.lastIndexOf("[ ]"));

    const continuationTask = "-         first\n\n          - [ ] Same\n- [ ] Same";
    const continuationTree = await parseEnrichedMarkdown(render(continuationTask));
    expect(continuationTree.children?.[0]?.children).toMatchObject([
      { type: "ListItem", children: [{ type: "CodeBlock" }] },
      { type: "ListItem", attributes: { isTask: "true", taskChecked: "false" } },
    ]);
    expect(markdownTaskMarkerOffset(continuationTask, 0, "Same", true)).toBe(
      continuationTask.lastIndexOf("[ ]"),
    );

    for (const [lazyTask, nativeListType] of [
      ["-         # h\n[x] t\n    - [ ] Same\n- [ ] Same", "UnorderedList"],
      ["1.        x\nlazy\n2. [ ] Same\n\n- [ ] Same", "OrderedList"],
    ] as const) {
      expect(render(lazyTask)).toBe(lazyTask);
      expect(parseMarkdownDocument(lazyTask).children).toMatchObject([
        { type: "list", children: [{ type: "listItem", children: [{ type: "code" }] }] },
        { type: "paragraph" },
        { type: "list", children: [{ type: "listItem", checked: false }] },
      ]);
      const lazyTree = await parseEnrichedMarkdown(render(lazyTask));
      expect(lazyTree.children).toMatchObject([
        {
          type: nativeListType,
          children: [{ type: "ListItem", children: [{ type: "CodeBlock" }] }],
        },
        { type: "Paragraph" },
        {
          type: "UnorderedList",
          children: [{ type: "ListItem", attributes: { isTask: "true", taskChecked: "false" } }],
        },
      ]);
      expect(markdownTaskMarkerOffset(lazyTask, 0, "Same", true)).toBe(lazyTask.lastIndexOf("[ ]"));
    }

    const lazyPlain = "-         first\nsecond line";
    expect(render(lazyPlain)).toBe(lazyPlain);
    expect(parseMarkdownDocument(lazyPlain).children).toMatchObject([
      { type: "list", children: [{ type: "listItem", children: [{ type: "code" }] }] },
      { type: "paragraph" },
    ]);
    expect((await parseEnrichedMarkdown(render(lazyPlain))).children).toMatchObject([
      {
        type: "UnorderedList",
        children: [{ type: "ListItem", children: [{ type: "CodeBlock" }] }],
      },
      { type: "Paragraph" },
    ]);

    const bqExit = "> -         first\noutside";
    expect(render(bqExit)).toBe(bqExit);
    expect((await parseEnrichedMarkdown(render(bqExit))).children).toMatchObject([
      { type: "Blockquote" },
      { type: "Paragraph" },
    ]);

    const adjacentBullet = "-         first\n- second";
    expect(
      (await parseEnrichedMarkdown(render(adjacentBullet))).children?.[0]?.children,
    ).toMatchObject([
      {
        type: "ListItem",
        children: [{ type: "Paragraph", children: [{ type: "Text", content: "first" }] }],
      },
      {
        type: "ListItem",
        children: [{ type: "Paragraph", children: [{ type: "Text", content: "second" }] }],
      },
    ]);

    const tabbed = "-\t\tfirst";
    expect(render(tabbed)).toBe(tabbed);
    expect(parseMarkdownDocument(tabbed).children).toMatchObject([
      { type: "list", children: [{ type: "listItem", children: [{ type: "code" }] }] },
    ]);
    expect((await parseEnrichedMarkdown(render(tabbed))).children?.[0]?.children).toMatchObject([
      { type: "ListItem", children: [{ type: "CodeBlock" }] },
    ]);

    const loose = "-         first\n\n          second";
    expect((await parseEnrichedMarkdown(render(loose))).children?.[0]?.children).toMatchObject([
      {
        type: "ListItem",
        children: [
          { type: "Paragraph", children: [{ type: "Text", content: "first" }] },
          { type: "Paragraph", children: [{ type: "Text", content: "second" }] },
        ],
      },
    ]);
  });
});
