import { expect, it } from "vite-plus/test";
import { type PluggableList, unified } from "unified";
import rehypeRaw from "rehype-raw";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import type { Root, RootContent } from "mdast";
import { markdownWithSpacedFilePaths } from "./markdownSpacedFilePaths.ts";
import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  CHAT_USER_MARKDOWN_REMARK_PLUGINS,
  chatMarkdownImageSources,
  remarkAssistantInsights,
} from "./markdownPipeline.ts";
import { markdownImageSizeKey } from "./markdownLinks.ts";

it.each([["default", CHAT_MARKDOWN_REMARK_PLUGINS]] as const)(
  "preserves bare URL boundaries (%s)",
  (_, plugins) => {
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
        expect(
          shape(processor.runSync(processor.parse(markdown), markdown) as Root),
          markdown,
        ).toBe(`See ${link(url)}${punctuation} next`);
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
        "> 见\n> (https://example.com/a_(b))，下一句",
        `见\n(${link("https://example.com/a_(b)")})，下一句`,
      ],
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
      [
        "\uFEFFSee https://example.com/a_ and www.example.com/b~",
        `See ${link("https://example.com/a_")} and ${link("www.example.com/b~")}`,
      ],
      ["\uFEFF\uFEFFSee https://example.com/a_", `\uFEFFSee ${link("https://example.com/a_")}`],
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
  },
);

const insightRule = "─".repeat(20);
const insightFence = (body: string, wrap = "") =>
  [`${wrap}★ Insight ${insightRule}${wrap}`, body, `${wrap}${insightRule}${wrap}`].join("\n");

it.each(["`"])("groups %j insight fences while preserving surrounding markdown", (wrap) => {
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
  expect(shown(">   [!TIP]`code`")).toBe("  [!TIP]code");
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

it.each([["default", CHAT_MARKDOWN_REMARK_PLUGINS]] as const)(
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
      links(
        "See /Users/me/app/foo.ts#L10-L20. and /Users/me/app/Makefile#L10 or /tmp/a.ts#L4C2 /tmp/b.ts#L4C2-L6C1",
      ),
    ).toEqual([
      "/Users/me/app/foo.ts#L10-L20",
      "/Users/me/app/Makefile#L10",
      "/tmp/a.ts#L4C2",
      "/tmp/b.ts#L4C2-L6C1",
    ]);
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
    expect(links('<a href="x">outer [inner](https://other.com) /Users/me/app.ts:42')).toEqual([
      "https://other.com",
      "/Users/me/app.ts:42",
    ]);
    expect(links('<a href="x">outer[^1] /Users/me/app.ts:42\n\n[^1]: note')).toEqual([
      "/Users/me/app.ts:42",
    ]);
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

it.each([
  ["/tmp/plan.v2（中文）.md:12，说明", "/tmp/plan.v2（中文）.md:12", "，说明"],
  ["/tmp/plan（附（中文））.md", "/tmp/plan（附（中文））.md", ""],
  ["/tmp/plan.md（已更新）", "/tmp/plan.md", "（已更新）"],
  ["/tmp/plan.md（未闭合.md:12", "/tmp/plan.md", "（未闭合.md:12"],
  ["/tmp/plan（中文）.md—the latest", "/tmp/plan（中文）.md", "—the latest"],
  ["/tmp/plan（中文）.v2（草稿）.md:3，说明", "/tmp/plan（中文）.v2（草稿）.md:3", "，说明"],
] as const)("links the file and leaves ordinary prose for %s", (source, url, suffix) => {
  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const root = processor.runSync(processor.parse(source), source) as Root;
  const paragraph = root.children[0];
  if (paragraph?.type !== "paragraph") throw new Error("Expected a paragraph");
  const [first, ...rest] = paragraph.children;
  expect(first).toMatchObject({ type: "link", url });
  expect(rest).toEqual(suffix ? [expect.objectContaining({ type: "text", value: suffix })] : []);
});

it("links each of two absolute paths joined by punctuation without a space", () => {
  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const links = (markdown: string) => {
    const urls: string[] = [];
    const visit = (node: Root | RootContent) => {
      if (node.type === "link") urls.push(node.url);
      if ("children" in node) node.children.forEach(visit);
    };
    visit(processor.runSync(processor.parse(markdown), markdown) as Root);
    return urls;
  };
  for (const [first, separator, second] of [
    ["/Users/me/Documents/文件一.md", "，", "/Users/me/Documents/文件二.md"],
    ["/Users/me/Documents/a.md", ",", "/Users/me/Documents/b.md"],
    ["/Users/me/Documents/a.md", ";", "/Users/me/Documents/b.md"],
    ["/Users/me/Documents/a.md", "，", "/Users/me/Documents/b.md"],
  ]) {
    expect(links(`${first}${separator}${second}`)).toEqual([first, second]);
  }
  expect(links("C:\\Users\\me\\a.md,C:\\Users\\me\\b.md")).toEqual([
    "file:///C:/Users/me/a.md",
    "file:///C:/Users/me/b.md",
  ]);
  expect(links("C:/Users/me/a.md;D:/work/b.md")).toEqual([
    "file:///C:/Users/me/a.md",
    "file:///D:/work/b.md",
  ]);
  expect(links("/tmp/notes,a:/x.md")).toEqual(["/tmp/notes,a:/x.md"]);
});

it.each(["see file:///home/u/a.md", "file:///home/u/a.md"])(
  "links a bare file URL in prose: %s",
  (markdown) => {
    const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
    const root = processor.runSync(processor.parse(markdown), markdown) as Root;
    const paragraph = root.children[0];
    if (paragraph?.type !== "paragraph") throw new Error("Expected a paragraph");
    expect(paragraph.children.at(-1)?.type).toBe("link");
  },
);

// Stored media sizes are keyed on the server from this parse and read back by each client's renderer.
it("keys image sources by the host path the renderer loads", () => {
  const markdown = [
    "![one](./shots/one.png)",
    '![two](</tmp/my shot.png> "Title")',
    "![three](./shots/screen\\(1\\).png)",
    "![four](/tmp/a&amp;b.png)",
    '<img src="/abs/five&amp;six.webp" width="10">',
  ].join("\n\n");
  expect(chatMarkdownImageSources(markdown).map(markdownImageSizeKey)).toEqual([
    "./shots/one.png",
    "/tmp/my shot.png",
    "./shots/screen(1).png",
    "/tmp/a&b.png",
    "/abs/five&six.webp",
  ]);
});

it("keeps fence meta on code blocks nested in block containers", () => {
  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const markdown = [
    "- item",
    "",
    "  ```ts title=a.ts",
    "  a",
    "  ```",
    "",
    "> ```ts title=b.ts",
    "> b",
    "> ```",
  ].join("\n");
  const metas: unknown[] = [];
  const visit = (node: Root | RootContent) => {
    if (node.type === "code") metas.push(node.data?.hProperties?.dataCodeMeta);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(processor.runSync(processor.parse(markdown), markdown) as Root);
  expect(metas).toEqual(["title=a.ts", "title=b.ts"]);
});

it("repairs bare local media embeds and file links with spaces, leaving code and URLs alone", () => {
  const winSlash = "Z:/Projects/Demo App/Output Shots/final-bust.jpg";
  const winBackslash = String.raw`C:\Users\First Last\.t3\design-review\r6-1.png`;
  const winFileLink = "C:/Users/First Last/Downloads GC/project/src/DetailsTab.tsx:42";
  const posix = "/Users/test/Mobile Documents/cover photo.png";
  const homePath = "~/My Documents/notes.md";
  const relParens = "screenshots/my shot (1).png";
  const relDoc = "../my docs/spec.md:12";
  const authored = [
    `![Bust](${winSlash}) ![Round 6](${winBackslash}) ![Cover](${posix}) ![Rel](${relParens})`,
    `Files: [DetailsTab.tsx:42](${winFileLink}), [notes.md](${homePath}), [spec](${relDoc})`,
    "[Open `README.md`](/tmp/My Project/README.md)",
    "",
    `\`![Inline code](${winSlash})\``,
    "",
    "```md",
    `![Fence](${posix})`,
    "```",
    "",
    "[Prose](see section 1/2)",
    "![External](https://example.test/a b.png)",
  ].join("\n");

  expect(chatMarkdownImageSources(authored).map(decodeURI)).toEqual([
    winSlash,
    winBackslash,
    posix,
    relParens,
  ]);

  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);
  const linkUrls: string[] = [];
  const visit = (node: Root | RootContent) => {
    if (node.type === "link") linkUrls.push(decodeURI(node.url));
    if ("children" in node) node.children.forEach(visit);
  };
  visit(processor.runSync(processor.parse(authored), authored) as Root);
  expect(linkUrls).toEqual([
    `file:///${winFileLink}`,
    homePath,
    relDoc,
    "/tmp/My Project/README.md",
    // GFM autolinks the external URL up to its space; it is not repaired into a local path.
    "https://example.test/a",
  ]);

  // A wrap that would not render a link keeps its authored text, without blocking later repairs.
  const parseMarkdown = (markdown: string) => unified().use(remarkParse).parse(markdown);
  expect(
    markdownWithSpacedFilePaths(
      "[label\n# heading\n](/tmp/a b.ts) ![ok](/tmp/c d.png)",
      parseMarkdown,
    ),
  ).toBe("[label\n# heading\n](/tmp/a b.ts) ![ok](</tmp/c d.png>)");
  // Multi-path and prose-after-file destinations stay literal so their existing file links keep working.
  expect(
    markdownWithSpacedFilePaths(
      "[both](/tmp/x.ts and /tmp/y.ts) [x](/tmp/a.ts then b/c.md) [ok](/Users/me/Next.js App/page.tsx)",
      parseMarkdown,
    ),
  ).toBe(
    "[both](/tmp/x.ts and /tmp/y.ts) [x](/tmp/a.ts then b/c.md) [ok](</Users/me/Next.js App/page.tsx>)",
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
