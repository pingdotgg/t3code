import type { Root } from "mdast";
import { describe, expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
} from "./markdownPipeline.ts";

interface HastNode {
  readonly type: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: ReadonlyArray<HastNode>;
}

const processor = unified()
  .use(remarkParse)
  .use(CHAT_MARKDOWN_REMARK_PLUGINS)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(CHAT_MARKDOWN_REHYPE_PLUGINS);

const breaksProcessor = unified()
  .use(remarkParse)
  .use(CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(CHAT_MARKDOWN_REHYPE_PLUGINS);

const mdastProcessor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS);

function renderHast(markdown: string, withBreaks = false): HastNode {
  const active = withBreaks ? breaksProcessor : processor;
  return active.runSync(active.parse(markdown), { value: markdown }) as HastNode;
}

function elementChildren(node: HastNode): ReadonlyArray<HastNode> {
  return (node.children ?? []).filter((child) => child.type === "element");
}

function plainText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(plainText).join("");
}

describe("remarkOrderedListInterruption", () => {
  it("parses non-1 ordered lists after bold labels without collapsing into a paragraph", () => {
    const markdown = [
      "**Top 3 Must-Wins**",
      "1. **Ship sidebar redesign** - product craft",
      "2. **Ship Design Studio** - flagship vertical",
      "3. **Ship founder drop** - distribution",
      "",
      "**7 Quick Wins**",
      "4. **Ship Daily 10 board** - already done",
      "5. **Ship docked Read Aloud** - already done",
      "6. **Investigate CPU steal** - infrastructure",
      "7. **Fix slow loading** - client pain",
      "8. **Upgrade voice workflow** - dictation",
      "9. **Close booking PRs** - calendar",
      "10. **Ship project logos** - polish",
    ].join("\n");

    for (const withBreaks of [false, true]) {
      const blocks = elementChildren(renderHast(markdown, withBreaks));
      expect(blocks.map((block) => block.tagName)).toEqual(["p", "ol", "p", "ol"]);
      expect(plainText(blocks[2]!)).toBe("7 Quick Wins");
      expect(blocks[3]?.properties?.start).toBe(4);
      const quickWinItems = elementChildren(blocks[3]!);
      expect(quickWinItems).toHaveLength(7);
      expect(plainText(quickWinItems[0]!)).toBe("Ship Daily 10 board - already done");
      expect(plainText(quickWinItems[6]!)).toBe("Ship project logos - polish");
    }
  });

  it("supports single-item continuations, lead-in labels, and consecutive non-1 sequences", () => {
    const cases: ReadonlyArray<{
      readonly markdown: string;
      readonly start: number;
      readonly items: ReadonlyArray<string>;
    }> = [
      { markdown: "**Next**\n2. Do X", start: 2, items: ["Do X"] },
      { markdown: "__Next:__\n3. Do Y", start: 3, items: ["Do Y"] },
      { markdown: "Next steps:\n2. Do X", start: 2, items: ["Do X"] },
      {
        markdown: "**7 Quick Wins**\n4. Streaming first item",
        start: 4,
        items: ["Streaming first item"],
      },
      {
        markdown: "**7 Quick Wins**\n4) Paren four\n5) Paren five",
        start: 4,
        items: ["Paren four", "Paren five"],
      },
      { markdown: "Remaining tasks\n4. Four\n5. Five", start: 4, items: ["Four", "Five"] },
      {
        markdown: "Remaining tasks\n4. Four wraps\n   onto line two\n5. Five",
        start: 4,
        items: ["Four wraps\nonto line two", "Five"],
      },
      { markdown: "Remaining tasks\n4. Four\n\n5. Five", start: 4, items: ["Four", "Five"] },
      { markdown: "Items\n0. Zero\n1. One", start: 0, items: ["Zero", "One"] },
      {
        markdown: "Milestones\n2026. Launch\n2027. Scale",
        start: 2026,
        items: ["Launch", "Scale"],
      },
      {
        markdown: "**7 Quick Wins**\r\n4. CRLF four\r\n5. CRLF five",
        start: 4,
        items: ["CRLF four", "CRLF five"],
      },
    ];

    for (const testCase of cases) {
      const blocks = elementChildren(renderHast(testCase.markdown));
      expect(
        blocks.map((block) => block.tagName),
        testCase.markdown,
      ).toEqual(["p", "ol"]);
      expect(blocks[1]?.properties?.start, testCase.markdown).toBe(testCase.start);
      expect(
        elementChildren(blocks[1]!).map((item) => plainText(item).trim()),
        testCase.markdown,
      ).toEqual(testCase.items);
    }
  });

  it("preserves nested lists, blockquotes, over-indented items, and exact task offsets", () => {
    const nested = elementChildren(renderHast("- **Parent**\n  4. Four\n  5. Five"));
    expect(nested.map((block) => block.tagName)).toEqual(["ul"]);
    const nestedLiChildren = elementChildren(elementChildren(nested[0]!)[0]!);
    expect(nestedLiChildren.map((block) => block.tagName)).toEqual(["strong", "ol"]);
    expect(nestedLiChildren[1]?.properties?.start).toBe(4);

    const quoted = elementChildren(renderHast("> **7 Quick Wins**\n> 4. Four\n> 5. Five"));
    expect(quoted.map((block) => block.tagName)).toEqual(["blockquote"]);
    const quotedChildren = elementChildren(quoted[0]!);
    expect(quotedChildren.map((block) => block.tagName)).toEqual(["p", "ol"]);
    expect(quotedChildren[1]?.properties?.start).toBe(4);

    const tasksMarkdown = "**Tasks**\n4. [ ] First\n5. [x] Second";
    const taskTree = mdastProcessor.runSync(mdastProcessor.parse(tasksMarkdown), {
      value: tasksMarkdown,
    }) as Root;
    const taskList = taskTree.children[1];
    expect(taskList?.type).toBe("list");
    if (taskList?.type !== "list") return;
    expect(taskList.start).toBe(4);
    const [firstTask, secondTask] = taskList.children;
    expect(firstTask?.checked).toBe(false);
    expect(secondTask?.checked).toBe(true);
    expect(
      tasksMarkdown.slice(firstTask?.position?.start.offset, firstTask?.position?.end.offset),
    ).toBe("4. [ ] First");
    expect(
      tasksMarkdown.slice(secondTask?.position?.start.offset, secondTask?.position?.end.offset),
    ).toBe("5. [x] Second");
  });

  it("does not misparse code blocks, tables, wrapped sentences, or prose years", () => {
    const fenced = elementChildren(renderHast("```md\n**7 Quick Wins**\n4. Four\n5. Five\n```"));
    expect(fenced.map((block) => block.tagName)).toEqual(["pre"]);
    expect(plainText(fenced[0]!)).toContain("4. Four\n5. Five");

    const tildeFenced = elementChildren(renderHast("~~~\n**7 Quick Wins**\n4. Four\n~~~"));
    expect(tildeFenced.map((block) => block.tagName)).toEqual(["pre"]);

    const indentedCode = elementChildren(
      renderHast("    **7 Quick Wins**\n    4. Four\n    5. Five"),
    );
    expect(indentedCode.map((block) => block.tagName)).toEqual(["pre"]);

    const table = elementChildren(
      renderHast("| Step | Detail |\n| --- | --- |\n| 4. Item | Value |"),
    );
    expect(table.map((block) => block.tagName)).toEqual(["table"]);

    for (const prose of [
      "The conference happened in\n2026. That was a great year.",
      "**We launched the product in**\n2026. That was a great year.",
      "The year was:\n2026. That was a great year.",
      "We reached version\n4. The release was smooth.",
      "**Note** that we reached version\n4. The release was smooth.",
      "**Label**\n4.5 percent increase",
      "**Label**\n4.",
      "**Label**\n`4. inline code`",
      "**Label**\n1234567890. Too many digits",
    ]) {
      const blocks = elementChildren(renderHast(prose));
      expect(
        blocks.map((block) => block.tagName),
        prose,
      ).toEqual(["p"]);
    }

    const splitYears = elementChildren(
      renderHast("We launched in\n2026. Great year.\n\nUnrelated topic.\n2027. Also great."),
    );
    expect(splitYears.map((block) => block.tagName)).toEqual(["p", "p"]);
  });
});
