import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  nativeMarkdown,
  wholeNativeMarkdown,
  type NativeMarkdownOptions,
} from "./nativeMarkdownStream";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const fileLink = inlineCodeFileLinkRegexFor(true);
const fileEmbedLabel = (href: string, standalone: boolean) =>
  standalone && /\.(?:png|txt)$/.test(href) ? href.split("/").pop()! : null;

const replies = {
  "single and paired tildes in separate blocks": [
    "Wait ~10ms.",
    "Wait ~20ms.",
    "Compare 10~20ms and 80~90%.",
    "See ~https://example.com/~ and $a~b~c$. Drop ~~old~~.",
  ].join("\n\n"),
  "file links, URLs and a heading": [
    "Here is a change in `apps/mobile/src/features/threads/ThreadFeed.tsx` that streams.",
    "See https://github.com/pingdotgg/t3code/pull/1 or `src/index.ts:42` for **details**.",
    "A bare path /Users/me/project/src/app.ts and a Windows one `C:\\work\\file.ts` too.",
    "### Heading",
    "Final paragraph with `inline code` and a [link](<C:\\work\\.t3\\a.ts>).",
  ].join("\n\n"),
  "lists, quotes and fences": [
    "1. First item with `src/a.ts`\n2. Second item\n\n   Loose paragraph inside item two.",
    "> Quote with https://example.com/x and\n> a second line.",
    "```tsx\nconst m = new Map<string, number>();\n\nreturn <View>hi</View>;\n```",
    "Run `git checkout <branch>` when i<n holds.",
  ].join("\n\n"),
  "tables, images and embeds": [
    "Intro paragraph with https://example.com/a.\n| Name | Link |\n| --- | --- |\n| one | b |",
    "![diagram](/tmp/assets/diagram.png)",
    "Caption line\n![embed](/tmp/assets/shot.png)",
    "Closing ![inline](/tmp/a.txt) text.",
  ].join("\n\n"),
  "right-to-left text and script punctuation": [
    "Hello world and **bold** text.",
    "مرحبا بالعالم هذا نص عربي طويل مع English words and `src/app.ts`.",
    "参考链接：https://github.com/pingdotgg/t3code。",
  ].join("\n\n"),
  "math and a link definition": [
    "Inline math $a+b$ and https://example.com/price/$5.",
    "See [docs][ref].",
    "[ref]: https://example.com/docs",
    "$$\nx^2\n$$",
  ].join("\n\n"),
  "raw HTML that reaches other blocks": [
    "A `",
    "![alt][shot]",
    "[shot]<!--note-->: /tmp/a.txt",
    "B ` and <details><summary>More</summary>",
    "hidden https://example.com/b</details>",
  ].join("\n\n"),
  "a URL in a tag left open by an earlier block": [
    "Look at <img alt=x",
    'src="https://example.com/a.png"> and https://example.com/b.',
    "Then https://example.com/c.",
  ].join("\n\n"),
  "a path that only the whole reply's check finds": [
    "See /Users/me/x.ts[docs](https://x.dev/a).",
    "And /tmp/b.ts too.",
  ].join("\n\n"),
  "CRLF line endings": "One `src/a.ts`\r\n\r\ntwo https://example.com\r\n",
};

const cases = Object.entries(replies).flatMap(([name, reply]) =>
  [false, true].flatMap((math) =>
    [undefined, fileEmbedLabel].map((label) => ({
      name: `${name} (math ${math}, embeds ${label !== undefined})`,
      reply,
      options: { fileLink, math, fileEmbedLabel: label } satisfies NativeMarkdownOptions,
    })),
  ),
);

describe("nativeMarkdown", () => {
  it.each(cases)("prepares a streaming reply as it would whole: $name", ({ reply, options }) => {
    for (let end = 0; end <= reply.length; end += 1) {
      const streamed = nativeMarkdown(reply.slice(0, end), options);
      const whole = wholeNativeMarkdown(reply.slice(0, end), options);
      expect(streamed.markdown).toBe(whole.markdown);
      expect([...streamed.fileHrefs]).toEqual([...whole.fileHrefs]);
    }
  });

  it("prepares a finished block once while the reply grows", () => {
    let labelled = 0;
    const options: NativeMarkdownOptions = {
      fileLink,
      math: false,
      fileEmbedLabel: (href) => {
        labelled += 1;
        return href;
      },
    };
    const reply = "![shot](/tmp/shot.png)\n\nThe next paragraph is still being written";
    for (let end = reply.indexOf("The") + 1; end <= reply.length; end += 1) {
      nativeMarkdown(reply.slice(0, end), options);
    }
    expect(labelled).toBe(1);
  });
});

describe("single tildes", () => {
  const drawn = async (markdown: string, singleTilde = false) => {
    const native = nativeMarkdown(markdown, { fileLink, math: true, singleTilde, fileEmbedLabel });
    return parseEnrichedMarkdown(native.markdown, { preserveWindowsPaths: true, latexMath: true });
  };
  const text = (content: string) => ({ type: "Text", content });
  const struck = (content: string) => ({ type: "Strikethrough", children: [text(content)] });

  it("strikes only double tildes in chat", async () => {
    const prose = "About 10~20ms (80~90% faster) in com~apple~CloudDocs, see ~/a/x or (~/b). ";
    expect((await drawn(`${prose}Drop ~~old~~.`)).children?.[0]?.children).toEqual([
      text(prose + "Drop "),
      struck("old"),
      text("."),
    ]);
  });

  it("leaves code, formulas and link targets as written", async () => {
    const markdown = "~1 `a~b~c` $a~b~c$ [x~y~z](https://example.com/~u/a~b) ~2";
    expect((await drawn(markdown)).children?.[0]?.children).toEqual([
      text("~1 "),
      { type: "Code", children: [text("a~b~c")] },
      text(" "),
      { type: "LatexMathInline", children: [text("a~b~c")] },
      text(" "),
      {
        type: "Link",
        attributes: { url: "https://example.com/~u/a~b" },
        children: [text("x~y~z")],
      },
      text(" ~2"),
    ]);
  });

  it("strikes nothing while code and formulas stream in", async () => {
    const reply =
      "It`s 10~20ms (about 80~90% faster) when `useCache` is set in `a~b~c.ts`, for \\(x~y\\).\n\n" +
      "- See ~/a/x or (~/b) in `config.ts`.\n- Then 1~2 or 3~4 with `x`.";
    for (let end = 1; end <= reply.length; end += 1)
      expect(JSON.stringify(await drawn(reply.slice(0, end)))).not.toMatch(/Strikethrough|&#126;/);
  });

  it("leaves a formula alone around another delimiter", async () => {
    const tex = String.raw`\text{Let \(x\) be in A~or~B}`;
    expect(JSON.stringify(await drawn(`$${tex}$`))).toContain(JSON.stringify(tex));
  });

  it("leaves code alone in rows only the native parser reads as a table", async () => {
    const markdown = "A | B\n---|---|---\nstray ` | x\n`com~apple~CloudDocs` | y";
    expect(JSON.stringify(await drawn(markdown))).toContain('"content":"com~apple~CloudDocs"');
  });

  it("strikes a pair in Markdown written for GitHub", async () => {
    expect((await drawn("~old~ new", true)).children?.[0]?.children).toEqual([
      struck("old"),
      text(" new"),
    ]);
  });
});
