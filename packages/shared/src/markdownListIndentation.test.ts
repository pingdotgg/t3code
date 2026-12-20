import { toHtml } from "hast-util-to-html";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { type PluggableList, unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { remarkCodexDirectives } from "./codexMarkdownDirectives.ts";
import {
  remarkEnableLeadingWhitespace,
  remarkKeepLeadingWhitespace,
} from "./markdownLeadingWhitespace.ts";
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

  it("preserves fenced code blocks within list items", () => {
    const html = renderMarkdown(`- \`\`\`ts
  const value = 1;
  \`\`\``);

    expect(html).toContain('<pre><code class="language-ts">const value = 1;');
  });

  it("dedents continuation blocks in over-indented list items", () => {
    const multi = renderMarkdown(
      "-         **first**\n\n          [second](https://example.com)\n\n          ```ts\n          const value = 1;\n          ```",
    );
    expect(multi).toContain("<strong>first</strong>");
    expect(multi).toContain('<a href="https://example.com">second</a>');
    expect(multi).toContain('<pre><code class="language-ts">const value = 1;');

    const tabbed = renderMarkdown("-\t\t\t**first**\n\n\t\t\t[second](https://example.com)");
    expect(tabbed).not.toContain("<pre>");
    expect(tabbed).toContain('<a href="https://example.com">second</a>');

    expect(renderMarkdown("-         first\n\n              nested")).toContain(
      "<pre><code>nested",
    );
    expect(
      renderMarkdown("-         **first**\r\n\r\n          [second](https://example.com)"),
    ).toContain('<a href="https://example.com">second</a>');
    expect(
      renderMarkdown(
        "-         Read [the guide][guide].\n\n          [guide]: /local\n\n[guide]: /document",
      ),
    ).toContain('<a href="/local">the guide</a>');

    const userProcessor = unified()
      .use(remarkParse)
      .use([
        remarkGfm,
        remarkEnableLeadingWhitespace,
        remarkKeepLeadingWhitespace,
        remarkNormalizeListItemIndentation,
      ] satisfies PluggableList)
      .use(remarkRehype, { allowDangerousHtml: true });
    const renderUser = (markdown: string) =>
      toHtml(userProcessor.runSync(userProcessor.parse(markdown), markdown), {
        allowDangerousHtml: true,
      });
    const userHtml = renderUser("-         first\n\n            second");
    expect(userHtml).not.toContain("<pre>");
    expect(userHtml).toContain('<span data-leading-whitespace="">  </span>second');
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
