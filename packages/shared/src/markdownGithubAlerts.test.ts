import { toHtml } from "hast-util-to-html";
import type { Nodes, Text } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { type PluggableList, unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { remarkGithubAlerts } from "./markdownGithubAlerts.ts";

const mdastProcessor = unified()
  .use(remarkParse)
  .use([remarkGfm, remarkGithubAlerts] satisfies PluggableList);

const processor = unified()
  .use(remarkParse)
  .use([remarkGfm, remarkGithubAlerts] satisfies PluggableList)
  .use(remarkRehype, { allowDangerousHtml: true });

function renderMarkdown(markdown: string): string {
  return toHtml(processor.runSync(processor.parse(markdown), markdown), {
    allowDangerousHtml: true,
  });
}

function alertBodyText(markdown: string, passFile = true): Text {
  const parser = unified().use(remarkParse).use(remarkGfm);
  const tree = parser.parse(markdown);
  if (passFile) {
    mdastProcessor.runSync(tree, markdown);
  } else {
    remarkGithubAlerts()(tree);
  }
  const findAlert = (node: Nodes): Text | undefined => {
    if (
      node.type === "blockquote" &&
      node.data?.hProperties &&
      "dataAlert" in node.data.hProperties
    ) {
      const paragraph = node.children[0];
      if (paragraph?.type === "paragraph" && paragraph.children[0]?.type === "text") {
        return paragraph.children[0];
      }
    }
    if ("children" in node) {
      for (const child of node.children) {
        const found = findAlert(child);
        if (found) return found;
      }
    }
    return undefined;
  };
  const found = findAlert(tree);
  if (!found) throw new Error(`No alert body text found in: ${markdown}`);
  return found;
}

describe("remarkGithubAlerts", () => {
  it("keeps content that follows a marker-only paragraph", () => {
    const html = renderMarkdown("> [!WARNING]\n>\n> ### A heading\n>\n> And a paragraph.");

    expect(html).toContain('data-alert="warning"');
    expect(html).not.toContain("[!WARNING]");
    expect(html).toContain("A heading");
    expect(html).toContain("And a paragraph.");
  });

  it("tags a quote whose next line opens with an inline node rather than text", () => {
    const html = renderMarkdown("> [!NOTE]\n> **Medium Risk** Changes live transcript routing.");

    expect(html).toContain('data-alert="note"');
    expect(html).not.toContain("[!NOTE]");
    expect(html).toContain("<strong>Medium Risk</strong>");
    expect(html).toContain("Changes live transcript routing.");
  });

  it("tags an alert whose marker line ends with a hard break", () => {
    const html = renderMarkdown("> [!NOTE]  \n> Trailing spaces.");

    expect(html).toContain('data-alert="note"');
    expect(html).not.toContain("[!NOTE]");
    expect(html).not.toContain("<br>");
  });

  it("places body text start at the real continuation offset and column", () => {
    const cases: ReadonlyArray<[string, string, number, number]> = [
      ["standard", "> [!NOTE]\n> Hi $x$", 2, 3],
      ["nested", "> > [!NOTE]\n> > Hi $x$", 2, 5],
      ["list", "- item\n\n  > [!NOTE]\n  > Hi $x$", 4, 5],
      ["lazy", "> [!NOTE]\nHi $x$", 2, 1],
      ["crlf", "> [!NOTE]\r\n> Hi $x$", 2, 3],
      ["cr", "> [!NOTE]\r> Hi $x$", 2, 3],
      ["bom", "\uFEFF> [!NOTE]\n> Hi $x$", 2, 3],
      ["multispace", "> [!NOTE]\n>   Hi $x$", 2, 5],
      ["tab", "> [!NOTE]\n>\tHi $x$", 2, 3],
      ["marker trailing space", "> [!NOTE] \n> Hi $x$", 2, 3],
    ];
    for (const [label, markdown, line, column] of cases) {
      const source = markdown.replace(/^\uFEFF/, "");
      const text = alertBodyText(markdown);
      expect(text.position?.start, label).toEqual({
        line,
        column,
        offset: source.indexOf("Hi"),
      });
    }
    const fallback = alertBodyText("> [!NOTE]\n> Hi $x$", false);
    expect(fallback.position?.start).toEqual({ line: 2, column: 1, offset: 10 });
  });
});
