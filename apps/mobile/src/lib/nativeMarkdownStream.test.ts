import { describe, expect, it } from "vite-plus/test";

import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "./markdownDocument";
import { prepareNativeMarkdown, type NativeMarkdownOptions } from "./nativeMarkdownStream";

const fileLink = inlineCodeFileLinkRegexFor(true);
const embedLabel = (href: string, standalone: boolean) =>
  standalone && /\.(?:png|jpg|txt)$/.test(href) ? href.split("/").pop()! : null;

function prepareWhole(markdown: string, options: NativeMarkdownOptions) {
  if (!options.fileEmbedLabel) {
    return {
      markdown: markdownWithTextDirection(
        markdownForNativeRendering(markdown, options.fileLink),
        options.math,
      ),
      fileHrefs: new Set<string>(),
    };
  }
  const content = markdownWithInlineFileLinks(markdownForNativeParsing(markdown), options.fileLink);
  const files = markdownWithFileEmbeds(content, options.fileEmbedLabel);
  return {
    markdown: markdownWithTextDirection(markdownWithTableBreaks(files.markdown), options.math),
    fileHrefs: files.fileHrefs,
  };
}

function expectMatchesWhole(markdown: string, options: NativeMarkdownOptions) {
  const expected = prepareWhole(markdown, options);
  const actual = prepareNativeMarkdown(markdown, options);
  expect(actual.markdown).toBe(expected.markdown);
  expect([...actual.fileHrefs].sort()).toEqual([...expected.fileHrefs].sort());
}

const samples: ReadonlyArray<readonly [string, string]> = [
  ["reference exposed by a comment", "![alt][shot]\n\n[shot]<!--note-->: /tmp/a.txt"],
  ["reference exposed by an empty span", "![alt][shot]\n\n[shot]<span></span>: /tmp/a.txt"],
  [
    "paragraphs with links, file paths and windows paths",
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
    "tables, images, embeds and inline html",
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
      "Text with <br> and <span>inline html</span>.",
      "",
    ].join("\n"),
  ],
  [
    "arabic direction and cjk autolinks",
    [
      "Hello world and **bold** text.",
      "",
      "مرحبا بالعالم هذا نص عربي طويل مع English words and `src/app.ts`.",
      "",
      "参考链接：https://github.com/pingdotgg/t3code。",
      "",
      "Another English paragraph with https://example.com/x.",
      "",
    ].join("\n"),
  ],
  [
    "math, references, html blocks and CRLF",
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
    "html details and inline comment",
    [
      "Hello <!-- comment",
      "",
      "still --> world",
      "",
      "<details>",
      "<summary>More</summary>",
      "",
      "Body **text**.",
      "",
      "</details>",
      "",
    ].join("\n"),
  ],
  ["CRLF fallback", "One `src/a.ts`\r\n\r\ntwo https://example.com\r\n"],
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
    "matches whole-doc pipeline at every prefix: $label",
    ({ source, options }) => {
      for (let end = 0; end <= source.length; end += 1) {
        expectMatchesWhole(source.slice(0, end), options);
      }
    },
  );

  it("keeps result identity for unchanged text and fileHrefs identity when embeds do not change", () => {
    const options: NativeMarkdownOptions = { fileLink, math: false, fileEmbedLabel: embedLabel };
    const first = prepareNativeMarkdown("![a](/tmp/a.png)\n\nText", options);
    expect(prepareNativeMarkdown("![a](/tmp/a.png)\n\nText", options)).toBe(first);

    const second = prepareNativeMarkdown("![a](/tmp/a.png)\n\nText more", options);
    expect([...first.fileHrefs]).toEqual(["/tmp/a.png"]);
    expect(second.fileHrefs).toBe(first.fileHrefs);

    const third = prepareNativeMarkdown("![a](/tmp/a.png)\n\n![b](/tmp/b.png)\n\nText", options);
    expect([...third.fileHrefs].sort()).toEqual(["/tmp/a.png", "/tmp/b.png"]);
    expect(third.fileHrefs).not.toBe(first.fileHrefs);
  });

  it("handles option changes without Windows drive paths", () => {
    const options: NativeMarkdownOptions = {
      fileLink: inlineCodeFileLinkRegexFor(false),
      math: false,
    };
    expectMatchesWhole("`C:\\work\\file.ts` and `src/a.ts`\n\nNext", options);
  });
});
