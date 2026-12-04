import { expect, it } from "vite-plus/test";
import { type PluggableList, unified } from "unified";
import rehypeRaw from "rehype-raw";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import type { Link, Root, RootContent } from "mdast";
import { markdownWithSpacedFilePaths } from "./markdownSpacedFilePaths.ts";
import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  CHAT_USER_MARKDOWN_REMARK_PLUGINS,
  chatMarkdownImageSources,
  remarkAssistantInsights,
  remarkEnableOrderedListNumbers,
} from "./markdownPipeline.ts";

it.each([
  ["default", CHAT_MARKDOWN_REMARK_PLUGINS],
  ["with breaks", CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS],
] as const)("preserves bare URL boundaries (%s)", (_, plugins) => {
  const processor = unified().use(remarkParse).use(plugins);
  const shape = (node: Root | RootContent): string => {
    if (node.type === "text") return node.value;
    if (node.type === "inlineCode") return `\`${node.value}\``;
    if (node.type === "code") return `\`\`\`${node.value}\`\`\``;
    const children = "children" in node ? node.children.map(shape).join("") : "";
    if (node.type === "link") return `[${children}](${node.url})`;
    if (node.type === "linkReference") return `[${children}][${node.identifier}]`;
    if (node.type === "emphasis") return `*${children}*`;
    if (node.type === "strong") return `**${children}**`;
    if (node.type === "delete") return `~~${children}~~`;
    return children;
  };
  const link = (url: string) => `[${url}](${/^www\./i.test(url) ? `http://${url}` : url})`;
  for (const url of [
    "https://x.com/dimasike_",
    "http://example.com/name__",
    "HTTPS://example.com/name_",
    "https://example.com/a_(b)_",
    "https://example.com/?name=value_",
    "https://example.com/#section_",
    "https://example.com/a_?name=value_#section_",
    "https://example.com/name~",
    "https://example.com/name~~",
    "https://example.com/name_~",
    "https://example.com/name~_",
    "https://example.com/name__~~_",
    "https://example.com/?name=value~",
    "https://example.com/#section~",
    "www.example.com/name_",
    "www.example.com/name~_",
    "WWW.example.com/name~~",
    "https://example.com/name-",
    "https://example.com/name/",
    "https://example.com/name%5F",
    "https://example.com/name%7E",
  ]) {
    for (const punctuation of ["", ".", ",", "!", "?", ":", ";", ")", "]", '"']) {
      const markdown = `See ${url}${punctuation} next`;
      expect(shape(processor.runSync(processor.parse(markdown), markdown) as Root), markdown).toBe(
        `See ${link(url)}${punctuation} next`,
      );
    }
  }
  for (const [markdown, expected] of [
    ["*https://x.com/dimasike_*", `*${link("https://x.com/dimasike_")}*`],
    ["**https://x.com/dimasike_**", `**${link("https://x.com/dimasike_")}**`],
    ["_https://x.com/dimasike_", `*${link("https://x.com/dimasike")}*`],
    ["__https://x.com/dimasike__", `**${link("https://x.com/dimasike")}**`],
    ["~~https://example.com/name_~~", `~~${link("https://example.com/name_")}~~`],
    ["~~https://example.com/name~~", `~~${link("https://example.com/name")}~~`],
    ["~https://example.com/name~", `~~${link("https://example.com/name")}~~`],
    ["*https://example.com/name~*", `*${link("https://example.com/name~")}*`],
    ["_https://example.com/name~_", `*${link("https://example.com/name~")}*`],
    ["[test](https://example.com/name~)", "[test](https://example.com/name~)"],
    ["[https://x.com/a](https://x.com/a)~_", `${link("https://x.com/a")}~_`],
    ["<https://x.com/a>~_", `${link("https://x.com/a")}~_`],
    ["[test][ref]~_\n\n[ref]: https://x.com/a~_", "[test][ref]~_"],
    ["`https://example.com/name~_`", "`https://example.com/name~_`"],
    ["```\nhttps://example.com/name~_\n```", "```https://example.com/name~_```"],
    ["https\\://example.com/name~_", link("https://example.com/name~_")],
    ["https://example.com/name. _~", `${link("https://example.com/name")}. _~`],
    ["Mail person@example.com_", "Mail person@example.com_"],
    ["Mail person@example.com ~_", "Mail [person@example.com](mailto:person@example.com) ~_"],
    ["[test](https://x.com/dimasike_)", "[test](https://x.com/dimasike_)"],
    ["[https://x.com/a](https://x.com/a)_", `${link("https://x.com/a")}_`],
    ["<https://x.com/a>_", `${link("https://x.com/a")}_`],
    ["[test][ref]_\n\n[ref]: https://x.com/a_", "[test][ref]_"],
    ["`https://x.com/dimasike_`", "`https://x.com/dimasike_`"],
    ["```\nhttps://x.com/dimasike_\n```", "```https://x.com/dimasike_```"],
    ["https://x.com/a. _", `${link("https://x.com/a")}. _`],
    ["https\\://x.com/dimasike_", link("https://x.com/dimasike_")],
    ["https://x.com/a\\_", link("https://x.com/a\\_")],
    ["https://x.com/a&#95;", `${link("https://x.com/a&#95")};`],
    [
      "可以看了：**http://localhost:18780**（已重启）。",
      `可以看了：**${link("http://localhost:18780")}**（已重启）。`,
    ],
    ["打开 http://localhost:18780，然后刷新", `打开 ${link("http://localhost:18780")}，然后刷新`],
    ["URL：https://example.com/a。下一句", `URL：${link("https://example.com/a")}。下一句`],
    ["（预览：http://localhost:18780）", `（预览：${link("http://localhost:18780")}）`],
    [
      "能打开 http://localhost:3000？见 http://localhost:3001；「www.example.com」",
      `能打开 ${link("http://localhost:3000")}？见 ${link("http://localhost:3001")}；「${link("www.example.com")}」`,
    ],
    [
      "__http://localhost:18780__，*http://localhost:3000*，~~http://localhost:3001~~。",
      `**${link("http://localhost:18780")}**，*${link("http://localhost:3000")}*，~~${link("http://localhost:3001")}~~。`,
    ],
    [
      "foo**http://localhost:18780**（bar）***http://localhost:3000***。",
      `foo**${link("http://localhost:18780")}**（bar）***${link("http://localhost:3000")}***。`,
    ],
    [
      "http://a.com。http://b.com，www.c.com、person@example.com。",
      `${link("http://a.com")}。${link("http://b.com")}，${link("www.c.com")}、[person@example.com](mailto:person@example.com)。`,
    ],
    [
      "**http://localhost:18780**（重启）。 https://example.com/a。结束",
      `**${link("http://localhost:18780")}**（重启）。 ${link("https://example.com/a")}。结束`,
    ],
    ["# **http://localhost:3000**，刷新", `**${link("http://localhost:3000")}**，刷新`],
    [
      "| a |\n| - |\n| **http://localhost:3000**，刷新 |",
      `a**${link("http://localhost:3000")}**，刷新`,
    ],
    ["www.example.com/preview。下一句", `${link("www.example.com/preview")}。下一句`],
    ["https://example.com/a_。下一句", `${link("https://example.com/a_")}。下一句`],
    ["https://example.com/a.，下一句", `${link("https://example.com/a")}.，下一句`],
    [
      "https://example.com/search?q=hello，world",
      `${link("https://example.com/search?q=hello")}，world`,
    ],
    ["https://example.com/日本語，続き", link("https://example.com/日本語，続き")],
    [
      "https://zh.wikipedia.org/wiki/北京（城市）",
      link("https://zh.wikipedia.org/wiki/北京（城市）"),
    ],
    ["https://example.com/a%EF%BC%8Cb", link("https://example.com/a%EF%BC%8Cb")],
    ["<https://example.com/日本語，続き>", link("https://example.com/日本語，続き")],
    ["[記事](https://example.com/a，b)", "[記事](https://example.com/a，b)"],
    ["[http://example.com/a，b](http://example.com/a，b)", link("http://example.com/a，b")],
    ["`https://example.com/a。次`", "`https://example.com/a。次`"],
    [
      "منشور على https://example.com/report، ونسخته",
      `منشور على ${link("https://example.com/report")}، ونسخته`,
    ],
    [
      "هل يعمل **http://localhost:3000**؟ نعم؛ www.example.com۔",
      `هل يعمل **${link("http://localhost:3000")}**؟ نعم؛ ${link("www.example.com")}۔`,
    ],
    [
      "https://x.com/a_ https://x.com/b_",
      `${link("https://x.com/a_")} ${link("https://x.com/b_")}`,
    ],
  ] as const) {
    expect(shape(processor.runSync(processor.parse(markdown), markdown) as Root), markdown).toBe(
      expected,
    );
  }
  for (const url of ["https://x.com/dimasike_", "www.example.com/name~_"]) {
    const markdown = `${url}, next`;
    const boundary = { line: 1, column: url.length + 1, offset: url.length };
    expect(processor.runSync(processor.parse(markdown), markdown)).toMatchObject({
      children: [
        {
          children: [
            {
              type: "link",
              url: /^www\./i.test(url) ? `http://${url}` : url,
              position: { end: boundary },
              children: [{ type: "text", value: url, position: { end: boundary } }],
            },
            { type: "text", value: ", next", position: { start: boundary } },
          ],
        },
      ],
    });
  }
});

it("ends bare URLs at CJK and Arabic punctuation with source positions", () => {
  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const parse = (markdown: string) => processor.runSync(processor.parse(markdown), markdown);
  const at = (line: number, column: number, offset: number) => ({ line, column, offset });
  const url = "http://localhost:18780";
  expect(parse(`第一行\n可以看了：**${url}**（已重启）。`)).toMatchObject({
    children: [
      {
        children: [
          { type: "text", value: "第一行\n可以看了：", position: { end: at(2, 6, 9) } },
          {
            type: "strong",
            position: { start: at(2, 6, 9), end: at(2, 32, 35) },
            children: [
              {
                type: "link",
                url,
                position: { start: at(2, 8, 11), end: at(2, 30, 33) },
                children: [{ type: "text", value: url, position: { end: at(2, 30, 33) } }],
              },
            ],
          },
          {
            type: "text",
            value: "（已重启）。",
            position: { start: at(2, 32, 35), end: at(2, 38, 41) },
          },
        ],
      },
    ],
  });
  // Markup the URL swallowed comes back once the URL ends.
  expect(parse(`打开 ${url}，然后运行\`pnpm dev\``)).toMatchObject({
    children: [
      {
        children: [
          { type: "text", value: "打开 " },
          { type: "link", url },
          { type: "text", value: "，然后运行" },
          { type: "inlineCode", value: "pnpm dev" },
        ],
      },
    ],
  });
  // Every URL in one paragraph ends at its mark, with positions on its own line.
  const lines = Array.from({ length: 300 }, (_, index) => `接口：http://localhost:${index}，`);
  const [paragraph] = (parse(lines.join("\n")) as Root).children;
  const links =
    paragraph?.type === "paragraph"
      ? paragraph.children.filter((node): node is Link => node.type === "link")
      : [];
  expect(links.map((node) => node.url)).toEqual(
    lines.map((_, index) => `http://localhost:${index}`),
  );
  const lastLine = lines.slice(0, -1).join("\n").length + 1;
  expect(links.at(-1)).toMatchObject({
    position: { start: at(300, 4, lastLine + 3), end: at(300, 24, lastLine + 23) },
  });
  // Only a table unescapes `\|` in code, so that cell keeps its parse and the URL is cut.
  const descendants = (node: Root | RootContent): RootContent[] =>
    "children" in node
      ? (node.children as RootContent[]).flatMap((child) => [child, ...descendants(child)])
      : [];
  const cell = descendants(parse("| a |\n| - |\n| http://example.com， `a\\|b` |") as Root);
  expect(cell.flatMap((node) => (node.type === "link" ? [node.url] : []))).toEqual([
    "http://example.com",
  ]);
  expect(cell.flatMap((node) => (node.type === "inlineCode" ? [node.value] : []))).toEqual(["a|b"]);
  // A task item's checkbox is not part of its paragraph's text.
  const task = descendants(parse("- [x] http://example.com，刷新") as Root);
  expect(task.flatMap((node) => (node.type === "text" ? [node.value] : []))).toEqual([
    "http://example.com",
    "，刷新",
  ]);
  // A list item's indentation stays out of a code span that crosses lines.
  const code = descendants(parse("- `echo\n  hello` http://example.com，结束") as Root);
  expect(code.flatMap((node) => (node.type === "link" ? [node.url] : []))).toEqual([
    "http://example.com",
  ]);
  expect(code.flatMap((node) => (node.type === "inlineCode" ? [node.value] : []))).toEqual([
    "echo\nhello",
  ]);
  // A list item's continuation line parses the same on its own.
  expect(parse(`- 第一行\n  **${url}**（已重启）`)).toMatchObject({
    children: [
      {
        children: [
          {
            children: [
              {
                children: [
                  { type: "text", value: "第一行\n" },
                  { type: "strong", children: [{ type: "link", url }] },
                  { type: "text", value: "（已重启）" },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  // A quote's continuation line does not, so the URL ends and the asterisks stay as text.
  expect(parse(`> 第一行\n> **${url}**（已重启）`)).toMatchObject({
    children: [
      {
        children: [
          {
            children: [
              { type: "text", value: "第一行\n**" },
              { type: "link", url, position: { end: at(2, 27, 32) } },
              { type: "text", value: "**（已重启）", position: { start: at(2, 27, 32) } },
            ],
          },
        ],
      },
    ],
  });
});

const insightRule = "─".repeat(20);
const insightFence = (body: string, wrap = "") =>
  [`${wrap}★ Insight ${insightRule}${wrap}`, body, `${wrap}${insightRule}${wrap}`].join("\n");

it.each(["", "`"])("groups %j insight fences while preserving surrounding markdown", (wrap) => {
  const markdown = [
    "Before **bold** and [reference][src].",
    "",
    insightFence("- Also [reference][src].", wrap),
    "",
    "After.",
    "",
    '[src]:\n  https://example.com\n  "Source"',
  ].join("\n");
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkAssistantInsights)
    .use(remarkRehype)
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(processor.parse(markdown), markdown);
  expect(
    tree.children.filter((node) => node.type === "element").map((node) => node.tagName),
  ).toEqual(["p", "blockquote", "p"]);
  expect(
    tree.children.find((node) => node.type === "element" && node.tagName === "blockquote"),
  ).toMatchObject({ properties: { dataAlert: "insight" } });
  expect(JSON.stringify(tree).match(/"href":"https:\/\/example.com"/g)).toHaveLength(2);
  expect(JSON.stringify(tree)).toContain('"tagName":"strong"');
  expect(JSON.stringify(tree)).not.toContain(insightRule);
});

it.each([
  ["```text", "★ Insight " + insightRule, "literal", insightRule, "```"].join("\n"),
  ["- ```text", "  ★ Insight " + insightRule, "  literal", "  " + insightRule, "  ```"].join("\n"),
  ["    ★ Insight " + insightRule, "    literal", "    " + insightRule].join("\n"),
  ["Paragraph.", "    ★ Insight " + insightRule, "    literal", "    " + insightRule].join("\n"),
  ["`example", "★ Insight " + insightRule, "literal", insightRule, "`"].join("\n"),
  insightFence("quoted")
    .split("\n")
    .map((line) => "> " + line)
    .join("\n"),
])("leaves literal and nested insight examples unchanged: %s", (markdown) => {
  const processor = unified().use(remarkParse).use(remarkAssistantInsights);
  const tree = processor.parse(markdown);
  expect(processor.runSync(structuredClone(tree), markdown)).toEqual(tree);
});

it("groups streaming bodies and several insights without losing code or headings", () => {
  const markdown = [
    "## Setup",
    "",
    insightFence("```text\n" + insightRule + "\n```"),
    "",
    "## Setup",
    "",
    "★ Insight " + insightRule,
    "Still **streaming**",
  ].join("\n");
  const processor = unified().use(remarkParse).use(remarkAssistantInsights);
  const tree = processor.parse(markdown);
  processor.runSync(tree, markdown);
  expect(tree.children.map((node) => node.type)).toEqual([
    "heading",
    "blockquote",
    "heading",
    "blockquote",
  ]);
  expect(tree.children[1]).toMatchObject({ children: [{ type: "code", value: insightRule }] });
  expect(tree.children[3]).toMatchObject({
    children: [
      { type: "paragraph", children: [{ type: "text", value: "Still " }, { type: "strong" }] },
    ],
  });
});

it("keeps reference definitions out of unfinished streaming code", () => {
  const markdown = `[src]: https://example.com\n\n★ Insight ${insightRule}\n\`\`\`ts\nconst value = 1`;
  const processor = unified().use(remarkParse).use(remarkAssistantInsights);
  const tree = processor.parse(markdown);
  processor.runSync(tree, markdown);
  expect(tree.children.find((node) => node.type === "blockquote")).toMatchObject({
    children: [{ type: "code", value: "const value = 1" }],
  });
});

it("preserves footnotes and original code positions across a callout", () => {
  const code = "```sh\necho hello\n```";
  const markdown = ["Before[^n].", "", insightFence(code), "", "[^n]: Footnote."].join("\n");
  const processor = unified()
    .use(remarkParse)
    .use(remarkAssistantInsights)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const tree = processor.parse(markdown);
  processor.runSync(tree, markdown);
  expect(tree.children[0]).toMatchObject({
    children: [
      { type: "text", value: "Before" },
      { type: "footnoteReference", identifier: "n" },
      { type: "text", value: "." },
    ],
  });
  expect(tree.children.at(-1)).toMatchObject({ type: "footnoteDefinition", identifier: "n" });
  const note = tree.children.find((node) => node.type === "blockquote");
  const block = note?.children[0];
  expect(markdown.slice(block?.position?.start.offset, block?.position?.end.offset)).toBe(code);
});

it("preserves in-app thread links through the shared Markdown sanitizer", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(
    processor.parse(
      '[Open thread](t3-thread://v1/thread)\n\n<t3-thread://v2/environment/thread:a%3A1>\n\n<a href="javascript:alert(1)">Unsafe</a>',
    ),
  );
  expect(tree.children[0]).toMatchObject({
    tagName: "p",
    children: [
      {
        tagName: "a",
        properties: { href: "t3-thread://v1/thread" },
        children: [{ type: "text", value: "Open thread" }],
      },
    ],
  });
  expect(tree.children[2]).toMatchObject({
    tagName: "p",
    children: [
      {
        tagName: "a",
        properties: { href: "t3-thread://v2/environment/thread:a%3A1" },
        children: [{ type: "text", value: "t3-thread://v2/environment/thread:a%3A1" }],
      },
    ],
  });
  expect(JSON.stringify(tree)).not.toContain("javascript:");
});

it("builds the tree rehype-raw builds for markdown without HTML", () => {
  type Node = {
    type: string;
    tagName?: string;
    value?: string;
    position?: unknown;
    data?: unknown;
    children?: Node[];
  };
  // What the round trip changes that renders the same; see `needsHtmlParser`.
  const comparable = (node: Node): Node => {
    const { position, children, data, ...rest } = node;
    const result: Node =
      node.type === "text" || node.type === "root" ? rest : { ...rest, position, data };
    if (!children) return result;
    const merged: Node[] = [];
    for (const child of children.map(comparable)) {
      const last = merged.at(-1);
      if (child.type === "text" && last?.type === "text") last.value += child.value ?? "";
      else merged.push(child);
    }
    // Blank text inside a table moves in front of it; the JSX runtime drops it in tables.
    const inTable = /^(?:table|thead|tbody|tfoot|tr)$/.test(node.tagName ?? "");
    result.children = merged.filter(
      (child, index) =>
        child.type !== "text" ||
        child.value?.trim() ||
        !(inTable || merged[index + 1]?.tagName === "table"),
    );
    return result;
  };
  const tree = (rehypePlugins: typeof CHAT_MARKDOWN_REHYPE_PLUGINS, markdown: string) => {
    const processor = unified()
      .use(remarkParse)
      .use(CHAT_MARKDOWN_REMARK_PLUGINS)
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypePlugins);
    return comparable(processor.runSync(processor.parse(markdown)) as Node);
  };
  const [first, , ...rest] = CHAT_MARKDOWN_REHYPE_PLUGINS;
  const withRaw = [first!, rehypeRaw, ...rest];
  for (const markdown of [
    "- [ ] open\n- [x] done\n\nNote[^1]\n\n[^1]: The note.",
    "| a | b |\n| :- | -: |\n| `c` | ![d](./d.png) |\n\n```ts title=x\nconst a = 1;\n```",
    // The HTML parser moves the footnote's link out of the label's link.
    "[note[^x]](https://example.com)\n\n[^x]: text",
    "**a** **b**\r\n> - | a |\r\n>   | - |\r\n>   | b |\r\n\n-\tx\n\n  y",
  ]) {
    expect(tree(CHAT_MARKDOWN_REHYPE_PLUGINS, markdown)).toEqual(tree(withRaw, markdown));
  }
});

it("keeps local editor file links but not other schemes through the shared Markdown sanitizer", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(
    processor.parse(
      [
        "[cursor](cursor://file/Users/me/repo/file.md:3)",
        "[code](vscode://file/Users/me/repo/file.md:3:7)",
        "[insiders](vscode-insiders://file/Users/me/repo/file.md)",
        "[unknown](foo://file/Users/me/repo/file.md)",
        "[zed](zed://file/Users/me/repo/file.md)",
      ].join(" "),
    ),
  );
  type Node = { tagName?: string; properties?: { href?: string }; children?: Node[] };
  const hrefs = ((tree.children[0] as Node).children ?? [])
    .filter((node) => node.tagName === "a")
    .map((node) => node.properties?.href);
  expect(hrefs).toEqual([
    "cursor://file/Users/me/repo/file.md:3",
    "vscode://file/Users/me/repo/file.md:3:7",
    "vscode-insiders://file/Users/me/repo/file.md",
    undefined,
    undefined,
  ]);
});

it("keeps mixed-case local editor file links by lowercasing the scheme before sanitizing", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(
    processor.parse(
      [
        "[upper](VSCODE://file/Users/me/repo/file.md:3:7)",
        "[mixed](Cursor://file/Users/me/repo/file.md:3)",
        "[other](FOO://file/Users/me/repo/file.md)",
      ].join(" "),
    ),
  );
  type Node = { tagName?: string; properties?: { href?: string }; children?: Node[] };
  const hrefs = ((tree.children[0] as Node).children ?? [])
    .filter((node) => node.tagName === "a")
    .map((node) => node.properties?.href);
  expect(hrefs).toEqual([
    "vscode://file/Users/me/repo/file.md:3:7",
    "cursor://file/Users/me/repo/file.md:3",
    undefined,
  ]);
});

it("keeps uppercase HTTP(S) and mailto link and image URLs by lowercasing approved schemes before sanitizing", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { tagName?: string; properties?: object; children?: Node[] };
  const elements = (node: Node): Node[] => [
    ...(node.tagName === "a" || node.tagName === "img" ? [node] : []),
    ...(node.children ?? []).flatMap(elements),
  ];
  const tree = processor.runSync(
    processor.parse(
      [
        "[upper](HTTPS://Example.com/A?Key=Value#Part) [mixed](hTtP://Example.com/B) [mail](MAILTO:Hello@Example.com) [js](JAVASCRIPT:alert(1))",
        "",
        "![shot](HTTPS://Example.com/Shot.png)",
        "",
        '<picture><source media="(prefers-color-scheme: dark)" srcset="HTTPS://Example.com/Dark.png"><img src="HTTP://Example.com/Light.png"></picture>',
      ].join("\n"),
    ),
  ) as Node;
  expect(elements(tree).map((node) => node.properties)).toEqual([
    { href: "https://Example.com/A?Key=Value#Part" },
    { href: "http://Example.com/B" },
    { href: "mailto:Hello@Example.com" },
    {},
    { src: "https://Example.com/Shot.png", alt: "shot", dataStandalone: true },
    {
      src: "http://Example.com/Light.png",
      dataDarkSrc: "https://Example.com/Dark.png",
      dataStandalone: true,
    },
  ]);
});

it("keeps uppercase FILE link and image URLs by lowercasing the scheme before sanitizing", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { tagName?: string; properties?: object; children?: Node[] };
  const elements = (node: Node): Node[] => [
    ...(node.tagName === "a" || node.tagName === "img" ? [node] : []),
    ...(node.children ?? []).flatMap(elements),
  ];
  const markdown = [
    '[upper](FILE:///tmp/A.md) <a href="FiLe:///C:/Demo%20A.md">raw</a>',
    "",
    "![shot](FILE:///tmp/Shot.png)",
    "",
    '<picture><source media="(prefers-color-scheme: dark)" srcset="FILE:///tmp/Dark.png"><source media="(prefers-color-scheme: light)" srcset="FILE:///tmp/Light.png"><img src="FILE://host/tmp/Fallback.png"></picture>',
  ].join("\n");
  const tree = processor.runSync(processor.parse(markdown)) as Node;
  expect(elements(tree).map((node) => node.properties)).toEqual([
    { href: "file:///tmp/A.md" },
    { href: "file:///C:/Demo%20A.md" },
    { src: "file:///tmp/Shot.png", alt: "shot", dataStandalone: true },
    {
      src: "file://host/tmp/Fallback.png",
      dataDarkSrc: "file:///tmp/Dark.png",
      dataLightSrc: "file:///tmp/Light.png",
      dataStandalone: true,
    },
  ]);
  expect(chatMarkdownImageSources(markdown)).toHaveLength(4);
});

it("keeps raw and percent-encoded Windows drive file links through the shared Markdown sanitizer", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { tagName?: string; properties?: { href?: string }; children?: Node[] };
  const hrefs = (node: Node): Array<string | undefined> => [
    ...(node.tagName === "a" ? [node.properties?.href] : []),
    ...(node.children ?? []).flatMap(hrefs),
  ];
  const tree = processor.runSync(
    processor.parse(
      [
        "[report.md](<C:%5CUsers%5Ctest%5Creport.md#L7>)",
        "[lower](c:%5cUsers/test%5creport.md)",
        "[raw](C:\\Users\\test\\report.md)",
        "[ref][win]",
        "",
        "[win]: <D:%5Cwork%5Creport.md#L12>",
      ].join("\n"),
    ),
  ) as Node;
  expect(hrefs(tree)).toEqual([
    "file:///C:/Users/test/report.md#L7",
    "file:///c:/Users/test/report.md",
    "file:///C:/Users/test/report.md",
    "file:///D:/work/report.md#L12",
  ]);
});

it("keeps backslashes that CommonMark would read as escapes in prose Windows paths", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { type: string; value?: string; tagName?: string; children?: Node[] };
  const text = (node: Node): string =>
    node.type === "text"
      ? (node.value ?? "")
      : node.tagName === "code"
        ? `<code>${(node.children ?? []).map(text).join("")}</code>`
        : (node.children ?? []).map(text).join("");
  const render = (markdown: string) => text(processor.runSync(processor.parse(markdown)) as Node);

  expect(
    render(String.raw`Saved to C:\Users\me\.t3\_build and (C:\.scratch) and C:/work\.config.`),
  ).toBe(String.raw`Saved to C:\Users\me\.t3\_build and (C:\.scratch) and C:/work\.config.`);
  expect(render(String.raw`Escaped C:\\Users\\me`)).toBe(String.raw`Escaped C:\\Users\\me`);
  expect(render(String.raw`See C:\x and \*this\* and Note:\*that\*.`)).toBe(
    String.raw`See C:\x and *this* and Note:*that*.`,
  );
  expect(render(String.raw`${"`"}C:\me\.t3${"`"} and C:\me\.t3`)).toBe(
    String.raw`<code>C:\me\.t3</code> and C:\me\.t3`,
  );
});

it("keeps an image on its own line under a label but leaves inline images inline", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { type: string; value?: string; tagName?: string; children?: Node[] };
  const shape = (node: Node): string =>
    node.type === "text"
      ? (node.value ?? "")
      : node.tagName === "br" || node.tagName === "img"
        ? `<${node.tagName}>`
        : (node.children ?? []).map(shape).join("");
  const render = (markdown: string) => shape(processor.runSync(processor.parse(markdown)) as Node);

  expect(
    render("**Palette**\n![Palette](/tmp/palette.png)\n**Hero** (dark)\n![Hero](/tmp/hero.png)"),
  ).toBe("Palette<br>\n<img><br>\nHero (dark)<br>\n<img>");
  expect(render("Built [![CI](/ci.svg)](/ci)\nand wrapped")).toBe("Built <img>\nand wrapped");
  expect(render("**Dialog** (native) ![a](/a.png) ![b](/b.png)")).toBe(
    "Dialog (native)<br>\n<img> <img>",
  );
  expect(render("Hard-wrapped\nprose")).toBe("Hard-wrapped\nprose");
});

it("keeps the number written on each ordered list item only when enabled", () => {
  type Node = { tagName?: string; properties?: { value?: unknown }; children?: Node[] };
  const values = (node: Node): unknown[] => [
    ...(node.tagName === "li" ? [node.properties?.value] : []),
    ...(node.children ?? []).flatMap(values),
  ];
  const renderer = (plugins: PluggableList) => {
    const processor = unified()
      .use(remarkParse)
      .use(plugins)
      .use(remarkRehype, { allowDangerousHtml: true });
    return (markdown: string) =>
      values(processor.runSync(processor.parse(markdown), markdown) as Node);
  };
  const render = renderer([
    ...CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
    remarkEnableOrderedListNumbers,
  ]);

  expect(render("3. first\n5. second\n6. third")).toEqual([undefined, "5", undefined]);
  expect(render("1. one\n1. one again")).toEqual([undefined, "1"]);
  expect(render("> 1. quoted\n> 4. skipped")).toEqual([undefined, "4"]);
  expect(render("1. outer\n   1. nested\n   7. jump\n9. back")).toEqual([
    undefined,
    undefined,
    "7",
    "9",
  ]);
  expect(render("1. one\n2. two\n- bullet")).toEqual([undefined, undefined, undefined]);
  expect(render("-       first block\n\n        3. first\n        5. second")).toEqual([
    undefined,
    undefined,
    "5",
  ]);
  expect(
    renderer(CHAT_MARKDOWN_REMARK_PLUGINS)(
      "3. first\n5. second\n\n-       first block\n\n        3. first\n        5. second",
    ),
  ).toEqual([undefined, undefined, undefined, undefined, undefined]);
});

type ShownNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: ShownNode[];
};
const SHOWN_BLOCKS = new Set([
  "p",
  "li",
  "blockquote",
  "ul",
  "ol",
  "pre",
  "h1",
  "h2",
  "table",
  "tr",
]);

/** The text a browser shows, by line: whitespace collapses except in `pre` and kept whitespace. */
function shownText(tree: ShownNode): string {
  let out = "";
  const visit = (node: ShownNode, keep: boolean) => {
    if (node.type === "text") {
      const value = node.value ?? "";
      // Only spaces, tabs and line endings collapse; a no-break space shows.
      out += keep
        ? value.replace(/ /g, "\u0001").replace(/\t/g, "\u0002")
        : value.replace(/[ \t\r\n]/g, " ");
    }
    // An image shows as something, which its alt text stands in for.
    if (node.properties?.alt !== undefined) out += String(node.properties.alt);
    if (node.tagName === "br" || SHOWN_BLOCKS.has(node.tagName ?? "")) out += "\n";
    const inner =
      keep || node.tagName === "pre" || node.properties?.dataLeadingWhitespace !== undefined;
    node.children?.forEach((child) => visit(child, inner));
    if (SHOWN_BLOCKS.has(node.tagName ?? "")) out += "\n";
  };
  visit(tree, false);
  return out
    .split("\n")
    .map((line) => line.replace(/ +/g, " ").replace(/^ | $/g, ""))
    .filter(Boolean)
    .join("\n")
    .replace(/\u0001/g, " ")
    .replace(/\u0002/g, "\t");
}

const hastRenderer = (plugins: PluggableList) => {
  const processor = unified()
    .use(remarkParse)
    .use(plugins)
    .use(remarkRehype, { allowDangerousHtml: true });
  return (markdown: string) => processor.runSync(processor.parse(markdown), markdown) as ShownNode;
};
const userMessage = hastRenderer([
  ...CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  ...CHAT_USER_MARKDOWN_REMARK_PLUGINS,
]);
// The user pipeline as it was before leading whitespace was kept.
const commonMarkUserMessage = hastRenderer([
  ...CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  [remarkGfm, { singleTilde: false }],
]);
/** The tree with the restored indentation taken out, with the empty texts and positions it leaves. */
const withoutRestoredWhitespace = ({
  position: _position,
  ...node
}: ShownNode & { position?: unknown }): ShownNode => ({
  ...node,
  ...(node.children && {
    children: node.children
      .filter(
        (child) =>
          child.properties?.dataLeadingWhitespace === undefined &&
          !(child.type === "text" && child.value === ""),
      )
      .map(withoutRestoredWhitespace),
  }),
});
/** Each link's text and where it goes. */
const linkTargets = (node: ShownNode): [string, unknown][] =>
  node.properties?.href === undefined
    ? (node.children ?? []).flatMap(linkTargets)
    : [[shownText(node), node.properties.href]];

it("shows the spaces and tabs typed at the start of each line of a user message", () => {
  const shown = (markdown: string) => shownText(userMessage(markdown));
  const outline = "Plan\n   Step one\n   Step two\n        Detail a\n        Detail b";
  expect(shown(outline)).toBe(outline);
  expect(shown(outline.replaceAll("\n", "\r\n"))).toBe(outline);
  expect(shown("   First line\nnext\n\n  New paragraph")).toBe(
    "   First line\nnext\n  New paragraph",
  );
  expect(shown("Plan\n\tTabbed\n \t Mixed")).toBe("Plan\n\tTabbed\n \t Mixed");
  expect(shown("Plan  \n   After a hard break\\\n   and an escaped one")).toBe(
    "Plan\n   After a hard break\n   and an escaped one",
  );
  // In a container, only whitespace past its own structure counts.
  expect(shown("- item\n  continued")).toBe("item\ncontinued");
  expect(shown("- item\n    more")).toBe("item\n  more");
  expect(shown("- item\ncontinued")).toBe("item\ncontinued");
  expect(shown("- item\n continued")).toBe("item\ncontinued");
  expect(shown("1. one\n      two")).toBe("one\n   two");
  expect(shown("- item\n\tsplit tab")).toBe("item\n  split tab");
  expect(shown("- item\n\n     second paragraph")).toBe("item\n   second paragraph");
  // An item's content starts after its marker and the marker's spacing. A task's checkbox is
  // content, so it does not move where continuation lines start, however the task begins.
  expect(shown("- [ ] task\n      under the task")).toBe("task\n    under the task");
  for (const task of ["task", "**task**", "[task](https://example.com)", "`task`"]) {
    expect(shown(`- [ ] ${task}\n    detail`), task).toBe("task\n  detail");
  }
  expect(shown("-   x\n     y")).toBe("x\n y");
  expect(shown("-    x\n         y")).toBe("x\n    y");
  expect(shown("-\tx\n\t  y")).toBe("x\n  y");
  expect(shown("10.  x\n       y")).toBe("x\n  y");
  expect(shown("> a\n>    b")).toBe("a\n   b");
  expect(shown(">    first")).toBe("   first");
  expect(shown("> a\n   lazy")).toBe("a\nlazy");
  expect(shown("> - item\n>     more")).toBe("item\n  more");
  expect(shown("- > a\n  >    b")).toBe("a\n   b");
  expect(shown("- a\n  - b\n      c")).toBe("a\nb\n  c");
  // List recovery reparses over-indented content; its first line sets the indentation.
  expect(shown("-       first block\n        continued\n          deeper")).toBe(
    "first block\ncontinued\n  deeper",
  );

  // A space or tab written as a character reference after the indentation is dropped, as it is
  // without the indentation; only the typed indentation is added.
  for (const reference of ["&#32;", "&#x20;", "&#9;", "&Tab;"]) {
    expect(shown(`a\n ${reference}b`), reference).toBe("a\n b");
    expect(shown(`a  \n\t${reference}b`), reference).toBe("a\n\tb");
    expect(shown(`a\\\r\n  ${reference}${reference}b`), reference).toBe("a\n  b");
  }
  // Converting to HTML also drops the spaces that start code or a link's text after a line break.
  expect(shown("a\n   ` npm i`")).toBe("a\n   npm i");
  expect(shown("a\n  [ docs](https://example.com)")).toBe("a\n  docs");
  // A line whose text starts with whitespace the browser hides keeps no indentation, as without it.
  expect(shown("  &#32;b")).toBe("b");
  expect(shown("a\n   ***&#32;b***")).toBe("a\nb");

  // Only the indentation is added: formatting, code, links and alerts render as without it.
  const inline = "Plan\n   **bold** [link](https://example.com) `code` ~/a and ~~gone~~ /tmp/a.ts";
  const alert = ">  [!NOTE]\n>    indented body";
  expect(shown(inline)).toBe("Plan\n   bold link code ~/a and gone /tmp/a.ts");
  expect(shown(alert)).toBe("   indented body");
  for (const markdown of [inline, alert]) {
    expect(withoutRestoredWhitespace(userMessage(markdown)), markdown).toEqual(
      withoutRestoredWhitespace(commonMarkUserMessage(markdown)),
    );
  }
  expect(linkTargets(userMessage(inline))).toEqual(linkTargets(commonMarkUserMessage(inline)));
  expect(linkTargets(userMessage(inline)).map(([label]) => label)).toEqual(["link", "/tmp/a.ts"]);

  // A line ending written as a character reference is not a source line: it never takes a typed
  // line's indentation, and no typed line's indentation moves onto it.
  const decoded = shown("a &#10; b\n  c").split("\n");
  expect(decoded.slice(0, 2)).toEqual(["a", "b"]);
  expect(["c", "  c"]).toContain(decoded[2]);

  // Code, and agent replies, keep CommonMark's reading.
  for (const markdown of [
    "```\n   code\n  more\n```",
    "Plan\n\n    code\n      deeper",
    "- item\n\n      code",
  ]) {
    expect(userMessage(markdown), markdown).toEqual(commonMarkUserMessage(markdown));
  }
  for (const plugins of [CHAT_MARKDOWN_REMARK_PLUGINS, CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS]) {
    expect(shownText(hastRenderer(plugins)(outline)).replaceAll("\n", " ")).toBe(
      "Plan Step one Step two Detail a Detail b",
    );
  }
});

it("adds only the typed indentation, and renders what follows it as without it", () => {
  const starts = [
    "b",
    "*b*",
    "`b`",
    "~~b~~",
    "[b](https://example.com)",
    "![b](https://example.com/b.png)",
    "https://example.com/b",
    "/tmp/b.ts",
    "~/b",
    "@b",
    "$b",
    "&amp;b",
    "&nbsp;b",
    // Spaces and tabs written as character references, which a line start drops.
    "&#32;b",
    "&#x20;b",
    "&#9;b",
    "&Tab;b",
    "&#32;&#9;b",
    "&#32;* b",
    "&#32;`b`",
    "&#32;**b**",
    // Content whose first character is a space.
    "` b`",
    "[ b](https://example.com)",
    "**&#32;b**",
    "***&#32;b***",
    "[ b]",
  ];
  const lines = [
    (indent: string, start: string, join: string) => `a${join}${indent}${start}`,
    (indent: string, start: string, join: string) => `> a${join}> ${indent}${start}`,
    (indent: string, start: string, join: string) => `- a${join}  ${indent}${start}`,
  ];
  for (const indent of ["", " ", "   ", "\t", " \t"]) {
    for (const start of starts) {
      const joins = ["\n", "\r\n", "  \n", "\\\n"];
      const markdowns = [
        ...joins.flatMap((join) => lines.map((line) => line(indent, start, join))),
        // A paragraph's first line takes at most three spaces before it reads as code.
        ...(indent.includes("\t") ? [] : [`${indent}${start}`, `> ${indent}${start}`]),
      ];
      for (const markdown of markdowns) {
        const label = JSON.stringify(markdown);
        expect(withoutRestoredWhitespace(userMessage(markdown)), label).toEqual(
          withoutRestoredWhitespace(commonMarkUserMessage(markdown)),
        );
        const shown = shownText(userMessage(markdown)).split("\n");
        const before = shownText(commonMarkUserMessage(markdown)).split("\n");
        expect(shown.length, label).toBe(before.length);
        shown.forEach((line, index) =>
          expect([before[index], `${indent}${before[index]}`], label).toContain(line),
        );
      }
    }
  }
});

it("moves a <picture>'s color-scheme sources onto its <img>, which the renderer resolves", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { type: string; tagName?: string; properties?: object; children?: Node[] };
  const tags = (node: Node): string[] => [
    ...(node.tagName ? [node.tagName] : []),
    ...(node.children ?? []).flatMap(tags),
  ];
  const images = (node: Node): Node[] =>
    node.tagName === "img" ? [node] : (node.children ?? []).flatMap(images);
  const tree = processor.runSync(
    processor.parse(
      [
        "<picture>",
        '  <source media="(prefers-color-scheme: dark)" srcset="docs/dark.webp 1x, docs/dark@2x.webp 2x">',
        '  <source media="(prefers-color-scheme: dark)" srcset="docs/dark-unused.webp">',
        '  <source media="(min-width: 600px)" srcset="docs/wide.webp">',
        '  <img src="docs/light.webp" alt="Studio">',
        "</picture>",
        "",
        '<picture><source media="(prefers-color-scheme: light)" srcset="javascript:alert(1)"><img src="docs/dark.webp"></picture>',
        "",
        String.raw`<picture><source media="(prefers-color-scheme: dark)" srcset="C:\shots\dark.png"><img src="C:\shots\light.png"></picture>`,
        "",
        '<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/a\u00a0b.png 2x"><img src="https://example.com/light.png"></picture>',
        "",
        '<picture><source media="(prefers-color-scheme: light)" srcset=" \thttps://example.com/\u00a0light\u00a0v2.png,\thttps://example.com/2x.png 2x"><img src="https://example.com/dark.png"></picture>',
        "",
        '<picture><source media=" \t(prefers-color-scheme: dark) " srcset="/dark.png"><img src="/base.png"></picture>',
      ].join("\n"),
    ),
  ) as Node;

  expect(tags(tree)).toEqual([
    "picture",
    "img",
    "p",
    "picture",
    "img",
    "p",
    "picture",
    "img",
    "p",
    "picture",
    "img",
    "p",
    "picture",
    "img",
    "p",
    "picture",
    "img",
  ]);
  expect(images(tree).map((image) => image.properties)).toEqual([
    { src: "docs/light.webp", alt: "Studio", dataDarkSrc: "docs/dark.webp", dataStandalone: true },
    { src: "docs/dark.webp", dataStandalone: true },
    {
      dataLocalSrc: String.raw`C:\shots\light.png`,
      dataDarkSrc: "file:///C:/shots/dark.png",
      dataStandalone: true,
    },
    {
      src: "https://example.com/light.png",
      dataDarkSrc: "https://example.com/a\u00a0b.png",
      dataStandalone: true,
    },
    {
      src: "https://example.com/dark.png",
      dataLightSrc: "https://example.com/\u00a0light\u00a0v2.png",
      dataStandalone: true,
    },
    { src: "/base.png", dataDarkSrc: "/dark.png", dataStandalone: true },
  ]);
});

it("marks a <picture> image standalone exactly where a bare <img> would be", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { tagName?: string; properties?: Record<string, unknown>; children?: Node[] };
  const images = (node: Node): Node[] =>
    node.tagName === "img" ? [node] : (node.children ?? []).flatMap(images);
  const standalone = (markdown: string) =>
    images(processor.runSync(processor.parse(markdown)) as Node).map(
      (image) => image.properties?.dataStandalone === true,
    );
  const image = '<img src="https://example.com/light.png" alt="Logo">';
  const picture = `<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.png">${image}</picture>`;

  for (const wrap of [
    (img: string) => `<p align="center">${img}</p>`,
    (img: string) => `<div align="center"><a href="https://example.com">${img}</a></div>`,
    (img: string) => `Inline ${img} icon`,
    (img: string) => `<p>${img}${img}</p>`,
  ]) {
    expect(standalone(wrap(picture))).toEqual(standalone(wrap(image)));
  }
  // Raw-HTML blocks between other blocks, as an agent's README-style reply writes them.
  const multilinePicture = `<picture>\n${image}\n</picture>`;
  for (const [block, expected] of [
    [multilinePicture, [true]],
    [image, [true]],
    [`${multilinePicture} caption`, [false]],
    [`${multilinePicture}${multilinePicture}`, [false, false]],
  ] as const) {
    expect(standalone(`# Heading\n\n${block}\n\nParagraph`)).toEqual(expected);
  }
  expect(standalone(`<p align="center">${picture}</p>`)).toEqual([true]);
  expect(standalone(`Inline ${picture} icon`)).toEqual([false]);
});

it.each([
  ["default", CHAT_MARKDOWN_REMARK_PLUGINS],
  ["with breaks", CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS],
] as const)(
  "links complete absolute paths in prose and skips shortened ones (%s)",
  (_, plugins) => {
    const path =
      "/tmp/claude-1000/-home-user--t3-worktrees-app-t3-abc123/session/scratchpad/notes.md";
    const processor = unified().use(remarkParse).use(plugins);
    const links = (markdown: string) => {
      const urls: string[] = [];
      const visit = (node: Root | RootContent) => {
        if (node.type === "link") urls.push(node.url);
        if ("children" in node) node.children.forEach(visit);
      };
      visit(processor.runSync(processor.parse(markdown), markdown) as Root);
      return urls;
    };
    expect(links(`Saved to ${path} and /tmp/other.txt.`)).toEqual([path, "/tmp/other.txt"]);
    expect(links("-       /Users/me/app.ts:42")).toEqual(["/Users/me/app.ts:42"]);
    expect(links("-       `/Users/me/app.ts:42`")).toEqual([]);
    expect(links("    /Users/me/code.ts:42")).toEqual([]);
    expect(links(`See (${path}:12).`)).toEqual([`${path}:12`]);
    expect(links("See /tmp/report(1).txt. and /tmp/app/[id]/page.tsx.")).toEqual([
      "/tmp/report(1).txt",
      "/tmp/app/[id]/page.tsx",
    ]);
    expect(links("(see /tmp/claude-1000/...). and /tmp/claude-1000/….")).toEqual([]);
    expect(links("Served at /index.html; GET /api/users.json; see /tmp/x.md:3.")).toEqual([
      "/tmp/x.md:3",
    ]);
    expect(
      links("See /Users/me/app/foo.ts#L10-L20. and /Users/me/app/Makefile#L10 or /tmp/a.ts#L4C2"),
    ).toEqual(["/Users/me/app/foo.ts#L10-L20", "/Users/me/app/Makefile#L10", "/tmp/a.ts#L4C2"]);
    expect(
      links("/Users/me/a.ts#intro /Users/me/#L10 /tmp/a#b.ts#L1 /tmp/a?b.ts#L1 /tmp/a.ts#L0"),
    ).toEqual([]);
    expect(links("已保存到 /tmp/report.md。然后打开 /Users/me/app.ts:42，再刷新")).toEqual([
      "/tmp/report.md",
      "/Users/me/app.ts:42",
    ]);
    expect(
      links(
        '<a title="</a>" href="https://example.com">/tmp/notes.md</a> and **<a href="x">/tmp/a.md</a>**',
      ),
    ).toEqual([]);
    expect(links("Use <a> for links.\n\nSee /Users/me/app.ts:42")).toEqual(["/Users/me/app.ts:42"]);
    expect(
      links(
        'Use <a> for /Users/me/a.ts and <a href="https://example.com">/Users/me/b.ts</a> then /Users/me/c.ts',
      ),
    ).toEqual(["/Users/me/a.ts", "/Users/me/c.ts"]);
    expect(
      links("<a>/Users/me/closed.ts</a> <a/>/Users/me/also-closed.ts</a> /Users/me/after.ts"),
    ).toEqual(["/Users/me/after.ts"]);
    expect(links("<a x>one<a y>two</a> /tmp/a.ts <a x><a></a> /tmp/b.ts")).toEqual([
      "/tmp/a.ts",
      "/tmp/b.ts",
    ]);
    expect(links("<a x>see <a> /tmp/a.ts")).toEqual([]);
    expect(links("Use <textarea><a></textarea> and /Users/me/app.ts:42")).toEqual([
      "/Users/me/app.ts:42",
    ]);
    expect(links('[<a href="x">label](https://example.com) /Users/me/app.ts:42')).toEqual([
      "https://example.com",
      "/Users/me/app.ts:42",
    ]);
    expect(
      links("Config lives in /Users/me/Library/Application Support/T3 Code/settings.json now."),
    ).toEqual([]);
    expect(links(`/chat/settings and https://example.com${path}`)).toEqual([
      `https://example.com${path}`,
    ]);
    expect(links(`[notes](${path}) and \`${path}\``)).toEqual([path]);
    expect(links(`\`\`\`\n${path}\n\`\`\``)).toEqual([]);
  },
);

it("repairs bare local media embeds and file links with spaces across Windows, POSIX, and relative paths", () => {
  const winSlash = "Z:/Projects/Demo App/Output Shots/final-bust.jpg";
  const winBackslash = String.raw`C:\Users\First Last\.t3\design-review\r6-1.png`;
  const winFileLink = "C:/Users/First Last/Downloads GC/project/src/DetailsTab.tsx:42";
  const macIcloud = "/Users/test/Mobile Documents/iCloud~md~notes/cover photo.png";
  const wslParens = "/mnt/c/Project (demo)/screen shot.webp";
  const homePath = "~/My Documents/notes.md";
  const relBang = "./img !32.png";
  const relParens = "screenshots/my shot (1).png";
  const relDoc = "../my docs/spec.md:12";
  const wrapped = "/work/Already wrapped.png";
  const authored = [
    `**Compare** ![Bust](${winSlash}) ![Round 6](${winBackslash})`,
    `![Cover](${macIcloud}) ![Screenshot](${wslParens})`,
    `![Bang](${relBang}) ![RelParens](${relParens})`,
    `![Wrapped](<${wrapped}> "Title")`,
    `Files: [DetailsTab.tsx:42](${winFileLink}), [notes.md](${homePath}), [spec](${relDoc})`,
    "",
    `\`![Inline code](${winSlash})\``,
    "",
    "```md",
    `![Fence](${macIcloud})`,
    "```",
    "",
    String.raw`\![Escaped](${wslParens})`,
    "[Prose](see section 1/2)",
    "![Network](//example.test/a b.png)",
    "![External](https://example.test/a b.png)",
    "![Partial](/work/a b.png",
  ].join("\n");

  expect(chatMarkdownImageSources(authored).map(decodeURI)).toEqual([
    winSlash,
    winBackslash,
    macIcloud,
    wslParens,
    relBang,
    relParens,
    wrapped,
  ]);

  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const linkUrlsOf = (markdown: string) => {
    const urls: string[] = [];
    const visit = (node: Root | RootContent) => {
      if (node.type === "link") urls.push(decodeURI(node.url));
      if ("children" in node) node.children.forEach(visit);
    };
    visit(processor.runSync(processor.parse(markdown), markdown) as Root);
    return urls;
  };
  const linkUrls = linkUrlsOf(authored);
  expect(linkUrls).toContain(`file:///${winFileLink}`);
  expect(linkUrls).toContain(homePath);
  expect(linkUrls).toContain(relDoc);
  expect(linkUrls).not.toContain("see section 1/2");

  const codeSpan = "![`label](/work/c d.png)`";
  expect(
    markdownWithSpacedFilePaths(codeSpan, (markdown) => unified().use(remarkParse).parse(markdown)),
  ).toBe(codeSpan);

  // Backticks inside a fenced code block must not pair with later prose backticks.
  const fencedBacktick = "~~~\n`unclosed\n~~~\n![real](/tmp/a b.png)\n`tail`";
  expect(chatMarkdownImageSources(fencedBacktick).map(decodeURI)).toEqual(["/tmp/a b.png"]);

  // A spaced link inside an existing link label must not break the outer link, while a linked image still repairs.
  const nestedLink = "[outer [inner](/tmp/a b.ts)](https://example.test)";
  expect(linkUrlsOf(nestedLink)).toEqual(["https://example.test"]);

  const linkedImage = "[![Shot](/tmp/my shot.png)](https://example.test)";
  expect(chatMarkdownImageSources(linkedImage).map(decodeURI)).toEqual(["/tmp/my shot.png"]);

  // Inline code (including multiline) inside a link label must not block spaced-path repair.
  for (const codeLabelLink of [
    "[Open `README.md`](/tmp/My Project/README.md)",
    "[Open `README\n.md`](/tmp/My Project/README.md)",
  ]) {
    expect(linkUrlsOf(codeLabelLink)).toEqual(["/tmp/My Project/README.md"]);
  }

  // A spaced image inside a link label must not stop the enclosing spaced file link from repairing.
  const linkedSpacedImage = "[![Shot](/tmp/my shot.png)](/tmp/my report.pdf)";
  expect(linkUrlsOf(linkedSpacedImage)).toEqual(["/tmp/my report.pdf"]);
  expect(chatMarkdownImageSources(linkedSpacedImage).map(decodeURI)).toEqual(["/tmp/my shot.png"]);

  // An escaped `)` before the first space must not hide the destination from the quick pre-check.
  expect(chatMarkdownImageSources(String.raw`![x](./a\) b.png)`).map(decodeURI)).toEqual([
    "./a) b.png",
  ]);

  // A quoted title after a spaced path stays the link's title, even when it contains `)`.
  const titled = `[Report](/tmp/My Project/report.pdf "Revision )") ![Shot](C:/My Shots/a.png 'Shot')`;
  expect(linkUrlsOf(titled)).toEqual(["/tmp/My Project/report.pdf"]);
  expect(chatMarkdownImageSources(titled).map(decodeURI)).toEqual(["C:/My Shots/a.png"]);
  expect(
    markdownWithSpacedFilePaths(titled, (markdown) => unified().use(remarkParse).parse(markdown)),
  ).toBe(`[Report](</tmp/My Project/report.pdf> "Revision )") ![Shot](<C:/My Shots/a.png> 'Shot')`);

  // A label broken by a block never becomes a link, so its destination keeps its authored text.
  const parseMarkdown = (markdown: string) => unified().use(remarkParse).parse(markdown);
  for (const broken of [
    "[label\n# heading\n](/tmp/a b.ts)",
    "[label\n---\n](/tmp/a b.ts)",
    "[unclosed\\\n\nfoo](/tmp/a b.png)",
  ]) {
    expect(markdownWithSpacedFilePaths(broken, parseMarkdown)).toBe(broken);
  }
  expect(
    markdownWithSpacedFilePaths(
      "[label\n# heading\n](/tmp/a b.ts) ![ok](/tmp/c d.png)",
      parseMarkdown,
    ),
  ).toBe("[label\n# heading\n](/tmp/a b.ts) ![ok](</tmp/c d.png>)");

  expect(chatMarkdownImageSources("﻿![x](/tmp/a b.png)").map(decodeURI)).toEqual(["/tmp/a b.png"]);

  // Backslashes in a relative Windows path are separators, so `\(` does not end the path early.
  expect(markdownWithSpacedFilePaths(String.raw`![x](.\My Folder\(1)\a.png)`, parseMarkdown)).toBe(
    String.raw`![x](<.\My Folder\(1)\a.png>)`,
  );
});

it("keeps authored offsets after repairing multiple spaced file paths", () => {
  const markdown =
    "![One](Z:/Demo Dir/one a.png)\t[Two](/tmp/two b.ts) [link](https://example.test)\n\nNext.";
  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const [paragraph, next] = processor.parse(markdown).children;
  if (paragraph?.type !== "paragraph") throw new Error("Expected a paragraph");

  const sources = paragraph.children
    .filter((node) => node.type === "image" || node.type === "link")
    .map((node) => {
      const { start, end } = node.position!;
      expect(start.column).toBe(start.offset! + 1);
      expect(end.column).toBe(end.offset! + 1);
      return markdown.slice(start.offset, end.offset);
    });
  expect(sources).toEqual([
    "![One](Z:/Demo Dir/one a.png)",
    "[Two](/tmp/two b.ts)",
    "[link](https://example.test)",
  ]);
  expect(next?.position?.start).toEqual({ line: 3, column: 1, offset: markdown.indexOf("Next.") });
});
