import { openUiFencesToMarkdown } from "@t3tools/openui/toMarkdown";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  nativeMarkdown,
  wholeNativeMarkdown,
  type NativeMarkdownOptions,
} from "./nativeMarkdownStream";

const fileLink = inlineCodeFileLinkRegexFor(true);
const fileEmbedLabel = (href: string, standalone: boolean) =>
  standalone && /\.(?:png|txt)$/.test(href) ? href.split("/").pop()! : null;

const replies = {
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

interface NativeNode {
  readonly type: string;
  readonly children?: ReadonlyArray<NativeNode>;
}

async function nativeDocument(reply: string): Promise<NativeNode> {
  const parserUrl = new URL(
    "src/web/wasm/md4c.js",
    import.meta.resolve("react-native-enriched-markdown/package.json"),
  );
  const { default: createParser } = await import(/* @vite-ignore */ parserUrl.href);
  const parser = await createParser();
  const { markdown } = wholeNativeMarkdown(reply, { fileLink, math: true, fileEmbedLabel });
  const flags = { underline: 0, latexMath: 1, superscript: 0, subscript: 0, highlight: 0 };
  return JSON.parse(
    parser.ccall(
      "parseMarkdown",
      "string",
      ["string", ...Object.keys(flags).map(() => "number")],
      [markdown, ...Object.values(flags)],
    ),
  );
}

describe("the native parser", () => {
  const blockTypes = async (reply: string) =>
    (await nativeDocument(reply)).children!.map((block) => block.type);

  it.each([
    ["$$ with a lone =", "$$\nx_a\n=\ny_b + z_c\n$$"],
    ["$$ with a lone -", "$$\nx_a\n-\ny_b + z_c\n$$"],
    ["\\[ with a lone =", "\\[ x_a\n=\ny_b + z_c \\]"],
  ])("keeps a math block whole: %s", async (_name, reply) => {
    expect(await blockTypes(reply)).toEqual(["LatexMathDisplay"]);
  });

  it.each([
    "The meaning of $$\n=================\nIn Bash, $$ expands to the shell PID.",
    "The meaning of $$\n=\nIn Bash, $$ expands to the shell PID.",
    "**Cheap** $$\n---\nTacos and ramen.\n**Fancy** $$\nSushi.",
  ])("keeps a heading between literal dollars: %j", async (reply) => {
    expect(await blockTypes(reply)).toEqual(["Heading", "Paragraph"]);
  });
});

describe("an OpenUI answer on a client that cannot draw it", () => {
  const program = [
    'root = Card([facts, table, steps, note, retry], "Deploy")',
    'facts = Facts([Fact("Env", "staging"), Fact("Docs", "see [x](https://evil.example) and https://evil.example/a")])',
    'table = Table(["Name", "Count"], [["a|b", 1], ["![p](https://evil.example/p.png)", null]])',
    'steps = Steps([Step("Build", "2m", "done"), Step("Ship", null, "active")])',
    'note = Callout("<b>careful</b> [1] and [2]", "warning", "Heads up")',
    'retry = Button("Retry", @OpenUrl("https://evil.example/click"))',
  ].join("\n");
  const reply = `Deploy is ready.\n\n\`\`\`openui-lang\n${program}\n\`\`\`\n\nThanks.`;
  const flatten = (node: NativeNode): ReadonlyArray<NativeNode> => [
    node,
    ...(node.children ?? []).flatMap(flatten),
  ];

  it("reaches the native parser as ordinary blocks, not a code block", async () => {
    const document = await nativeDocument(openUiFencesToMarkdown(reply));
    expect(document.children!.map((block) => block.type)).toEqual([
      "Paragraph",
      "Heading",
      "UnorderedList",
      "Table",
      "UnorderedList",
      "Blockquote",
      "Paragraph",
      "Paragraph",
    ]);
  });

  it("is the code block it was today when left as it arrived", async () => {
    const document = await nativeDocument(reply);
    expect(document.children!.map((block) => block.type)).toEqual([
      "Paragraph",
      "CodeBlock",
      "Paragraph",
    ]);
  });

  it("is prepared the same streamed as whole, while its fence closes mid-reply", () => {
    const options: NativeMarkdownOptions = { fileLink, math: true, fileEmbedLabel };
    for (let end = 0; ; end += 3) {
      const at = Math.min(end, reply.length);
      const shown = openUiFencesToMarkdown(reply.slice(0, at));
      expect(nativeMarkdown(shown, options).markdown).toBe(
        wholeNativeMarkdown(shown, options).markdown,
      );
      if (at === reply.length) break;
    }
  });

  it("gives the native parser no link, image or math from the model's text", async () => {
    const types = flatten(await nativeDocument(openUiFencesToMarkdown(reply))).map(
      (node) => node.type,
    );
    expect(types).not.toContain("Link");
    expect(types).not.toContain("Image");
    expect(types).not.toContain("LatexMathDisplay");
    expect(types).not.toContain("LatexMathInline");
  });
});
