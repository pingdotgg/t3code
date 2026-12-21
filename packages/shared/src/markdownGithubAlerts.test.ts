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

function alertBodyText(markdown: string): Text {
  const tree = mdastProcessor.parse(markdown);
  mdastProcessor.runSync(tree, markdown);
  const findAlert = (node: Nodes): Text | undefined => {
    const first = node.type === "blockquote" ? node.children[0] : undefined;
    if (first?.type === "paragraph" && first.children[0]?.type === "text") {
      return first.children[0];
    }
    if (!("children" in node)) return undefined;
    for (const child of node.children) {
      const found = findAlert(child);
      if (found) return found;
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

  it("starts the alert body where its text is in the source", () => {
    const cases: ReadonlyArray<[string, string, number, number, string?]> = [
      ["standard", "> [!NOTE]\n> Hi $x$", 2, 3],
      ["nested", "> > [!NOTE]\n> > Hi $x$", 2, 5],
      ["list", "- item\n\n  > [!NOTE]\n  > Hi $x$", 4, 5],
      ["lazy", "> [!NOTE]\nHi $x$", 2, 1],
      ["crlf", "> [!NOTE]\r\n> Hi $x$", 2, 3],
      ["bom", "\uFEFF> [!NOTE]\n> Hi $x$", 2, 3],
      ["indented literal >", "> [!NOTE]\n    > Hi $x$", 2, 5, "> Hi"],
      ["indented literal >>", "> [!NOTE]\n    >> Hi", 2, 5, ">> Hi"],
      ["indented literal > >", "> [!NOTE]\n    > > Hi", 2, 5, "> > Hi"],
      ["blockquote then 5 spaces >>", "> [!NOTE]\n>     >> Hi", 2, 7, ">> Hi"],
      ["tab indented >>", "> [!NOTE]\n\t>> Hi", 2, 2, ">> Hi"],
      ["indented literal > then escaped >", "> [!NOTE]\n    >\\> Hi", 2, 5, ">\\> Hi"],
      ["escaped >", "> [!NOTE]\n> \\> Hi", 2, 3, "\\> Hi"],
      ["entity >", "> [!NOTE]\n> &gt; Hi", 2, 3, "&gt; Hi"],
      ["hex entity >", "> [!NOTE]\n> &#x3E; Hi", 2, 3, "&#x3E; Hi"],
      ["literal > then backslash >", "> [!NOTE]\n    > \\\\> Hi", 2, 5, "> \\\\> Hi"],
    ];
    for (const [label, markdown, line, column, body = "Hi"] of cases) {
      expect(alertBodyText(markdown).position?.start, label).toEqual({
        line,
        column,
        offset: markdown.replace(/^\uFEFF/, "").indexOf(body),
      });
    }
  });

  it("leaves escaped markers literal and still tags an ordinary alert", () => {
    for (const markdown of [
      "> \\[!WARNING\\]\n> Body text.",
      "> &#91;!WARNING&#93;\n> Body text.",
    ]) {
      const html = renderMarkdown(markdown);

      expect(html).not.toContain("data-alert");
      expect(html).toContain("[!WARNING]");
    }
    expect(renderMarkdown("> [!CAUTION]\n> Body text.")).toContain('data-alert="caution"');
    expect(renderMarkdown("- ```md\n  > \\[!WARNING\\]\n  ```\n\n> [!WARNING]\n> Real")).toContain(
      'data-alert="warning"',
    );
    expect(renderMarkdown("- > ordinary\n- > &#91;!WARNING&#93;\n  > Literal")).not.toContain(
      "data-alert",
    );
  });
});
