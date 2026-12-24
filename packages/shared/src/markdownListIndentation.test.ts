import { toHtml } from "hast-util-to-html";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { type PluggableList, unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { remarkCodexDirectives } from "./codexMarkdownDirectives.ts";
import {
  expandIndentedCodeTabs,
  remarkNormalizeListItemIndentation,
} from "./markdownListIndentation.ts";

const processor = unified()
  .use(remarkParse)
  .use([
    remarkGfm,
    remarkNormalizeListItemIndentation,
    remarkCodexDirectives,
  ] satisfies PluggableList)
  .use(remarkRehype, { allowDangerousHtml: true });

function renderMarkdown(markdown: string): string {
  return toHtml(processor.runSync(processor.parse(markdown), markdown), {
    allowDangerousHtml: true,
  });
}

describe("remarkNormalizeListItemIndentation", () => {
  it("renders same-line over-indented list content as list text", () => {
    const html = renderMarkdown(`why did you do this?

-       for (const step of rest.steps) {
-           if (step.request.body) {
-               step.request.body = "<redacted>";
-           }
-       }`);

    expect(html).not.toContain("<pre>");
    expect(html).toContain("<li>for (const step of rest.steps) {</li>");
    expect(html).toContain("<li>if (step.request.body) {</li>");
    expect(html).toContain('<li>step.request.body = "<redacted>";</li>');
  });

  it("preserves every recovered block separated by blank lines", () => {
    const html = renderMarkdown(`-       **first block**

        [second block](https://example.com)`);

    expect(html).toContain("<strong>first block</strong>");
    expect(html).toContain('<a href="https://example.com">second block</a>');
    expect(
      renderMarkdown(
        "-       Read [the guide][guide].\n\n        [guide]: /local\n\n[guide]: /document",
      ),
    ).toContain('<a href="/local">the guide</a>');
    expect(renderMarkdown("-       first\n\n        ```\n        \tcode\n        ```")).toContain(
      "<pre><code>\tcode\n</code></pre>",
    );
  });

  it("reads later lines of an item indented nine or more columns as it reads the first", () => {
    const item = (pad: string) =>
      [
        `-${pad}**first**`,
        `${pad} [second](https://example.com)`,
        `${pad} \`\`\`ts\n${pad} const value = 1;\n${pad} \`\`\``,
        `${pad}   deeper`,
      ].join("\n\n");
    const html = renderMarkdown(item(" ".repeat(9)));

    expect(html).toBe(renderMarkdown(item(" ".repeat(7))));
    expect(html).toContain('<a href="https://example.com">second</a>');
    expect(html).toContain('<pre><code class="language-ts">const value = 1;');
    expect(renderMarkdown("-\t\t\tfirst\n\n\t\t\t[second](https://example.com)")).toContain(
      '<a href="https://example.com">second</a>',
    );
    // The first line stays inline text, so a definition there is not hidden.
    expect(renderMarkdown("-         [label]: https://example.org\n\n          next")).toContain(
      "[label]: ",
    );
    expect(
      renderMarkdown(
        "-         [label]: https://example.org\n\n      Read [docs][label].\n\n[label]: https://correct.example",
      ),
    ).toContain('<a href="https://correct.example">docs</a>');
  });

  it("preserves fenced code blocks within list items", () => {
    const html = renderMarkdown(`- \`\`\`ts
  const value = 1;
  \`\`\``);

    expect(html).toContain('<pre><code class="language-ts">const value = 1;');
  });
});

describe("expandIndentedCodeTabs", () => {
  it("measures tab stops from the start of the marker's own line", () => {
    for (const source of ["ab\r -    \tfoo", "ab\n -    \tfoo", "ab\r\n -    \tfoo"]) {
      expect(expandIndentedCodeTabs("\tfoo\n\tbar", source, source.indexOf("-"))).toBe(
        " foo\n bar",
      );
    }
  });
});
