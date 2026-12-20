import { describe, expect, it } from "vite-plus/test";

import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import {
  prepareNativeMarkdown,
  prepareWholeNativeMarkdown,
  type NativeMarkdownOptions,
} from "./nativeMarkdownStream";

const fileLink = inlineCodeFileLinkRegexFor(true);
const embedLabel = (href: string, standalone: boolean) =>
  standalone && /\.(?:png|jpg|txt)$/.test(href) ? href.split("/").pop()! : null;

const samples: ReadonlyArray<readonly [string, string]> = [
  [
    "reference exposed by an html comment between unpaired backticks",
    "A `\n\n![alt][shot]\n\n[shot]<!--note-->: /tmp/a.txt\n\nB `",
  ],
  [
    "paragraphs with links and file paths",
    [
      "Here is a change in `apps/mobile/src/features/threads/ThreadFeed.tsx` that streams.",
      "",
      "See https://github.com/pingdotgg/t3code/pull/1 or `src/index.ts:42` for **details**.",
      "",
      "A bare path /Users/me/project/src/app.ts and a Windows one `C:\\work\\file.ts` too.",
      "",
      "### Heading",
      "",
      "Final paragraph with `inline code` and a [link](https://example.com/a).",
      "",
    ].join("\n"),
  ],
  [
    "lists, fences and quotes",
    [
      "1. First item with `src/a.ts`",
      "2. Second item with **bold**",
      "",
      "   Loose paragraph inside item two.",
      "",
      "> Quote with https://example.com/x and",
      "> a second line.",
      "",
      "```tsx",
      "export function App() {",
      "  return <View>hi</View>;",
      "",
      "  // blank line inside fence",
      "}",
      "```",
      "",
      "After the fence.",
      "",
    ].join("\n"),
  ],
  [
    "tables, images and embeds",
    [
      "Intro paragraph with https://example.com/a.",
      "| Name | Link |",
      "| --- | --- |",
      "| one | https://example.com/1 |",
      "",
      "![diagram](/tmp/assets/diagram.png)",
      "",
      "Caption line",
      "![embed](/tmp/assets/shot.png)",
      "",
    ].join("\n"),
  ],
  [
    "mixed text direction",
    [
      "Hello world and **bold** text.",
      "",
      "مرحبا بالعالم هذا نص عربي طويل مع English words and `src/app.ts`.",
      "",
      "参考链接：https://github.com/pingdotgg/t3code。",
      "",
    ].join("\n"),
  ],
  [
    "math and reference definitions",
    [
      "Inline math $a+b$ and https://example.com/price/$5.",
      "",
      "See [docs][ref].",
      "",
      "[ref]: https://example.com/docs",
      "",
    ].join("\n"),
  ],
  [
    "angle brackets in code and an html comment around a blank line",
    [
      "Run `git checkout <branch>` first.",
      "",
      "```ts",
      "const m = new Map<string, number>();",
      "```",
      "",
      "Hello <!-- comment",
      "",
      "still --> world",
      "",
    ].join("\n"),
  ],
  ["CRLF", "One `src/a.ts`\r\n\r\ntwo https://example.com\r\n"],
];

const prefixCases = samples.flatMap(([name, source]) =>
  [false, true].flatMap((math) =>
    [undefined, embedLabel].map((label) => ({
      label: `${name} (math=${math}, embeds=${label !== undefined})`,
      source,
      options: { fileLink, math, fileEmbedLabel: label } as NativeMarkdownOptions,
    })),
  ),
);

describe("prepareNativeMarkdown", () => {
  it.each(prefixCases)(
    "matches the whole-document transform at every streamed prefix: $label",
    ({ source, options }) => {
      for (let end = 0; end <= source.length; end += 1) {
        const markdown = source.slice(0, end);
        const expected = prepareWholeNativeMarkdown(markdown, options);
        const actual = prepareNativeMarkdown(markdown, options);
        expect(actual.markdown).toBe(expected.markdown);
        expect([...actual.fileHrefs].sort()).toEqual([...expected.fileHrefs].sort());
      }
    },
  );

  it("keeps fileHrefs identity while the embeds do not change", () => {
    const options: NativeMarkdownOptions = { fileLink, math: false, fileEmbedLabel: embedLabel };
    const first = prepareNativeMarkdown("![a](/tmp/a.png)\n\nText", options);
    expect(prepareNativeMarkdown("![a](/tmp/a.png)\n\nText", options)).toBe(first);
    expect(prepareNativeMarkdown("![a](/tmp/a.png)\n\nText more", options).fileHrefs).toBe(
      first.fileHrefs,
    );

    const added = prepareNativeMarkdown("![a](/tmp/a.png)\n\n![b](/tmp/b.png)\n\nText", options);
    expect([...added.fileHrefs].sort()).toEqual(["/tmp/a.png", "/tmp/b.png"]);
  });
});
