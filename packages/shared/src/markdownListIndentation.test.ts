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
import { markdownWithWideListItems } from "./markdownWideListItems.ts";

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
    expect(multi).toContain("<p><strong>first</strong></p>");
    expect(multi).toContain('<p><a href="https://example.com">second</a></p>');
    expect(multi).toContain('<pre><code class="language-ts">const value = 1;');

    const tabbed = renderMarkdown("-\t\t\t**first**\n\n\t\t\t[second](https://example.com)");
    expect(tabbed).not.toContain("<pre>");
    expect(tabbed).toContain('<a href="https://example.com">second</a>');

    expect(renderMarkdown("-         first\n\n              nested")).toContain(
      "<pre><code>nested",
    );
    expect(renderMarkdown("-         first\n          second")).toBe(
      "<ul>\n<li>first\nsecond</li>\n</ul>",
    );

    const userProcessor = unified()
      .use(remarkParse)
      .use([
        remarkGfm,
        remarkEnableLeadingWhitespace,
        remarkKeepLeadingWhitespace,
        remarkNormalizeListItemIndentation,
      ] satisfies PluggableList)
      .use(remarkRehype);
    const userMarkdown = "-         first\n\n            second";
    expect(
      toHtml(userProcessor.runSync(userProcessor.parse(userMarkdown), userMarkdown)),
    ).toContain('<span data-leading-whitespace="">  </span>second');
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

describe("markdownWithWideListItems", () => {
  it.each([
    [
      "-         **first**\n\n          [second](/b)\n\n              nested",
      "- **first**\n\n  [second](/b)\n\n      nested",
    ],
    ["1.        first\r\n2.        second", "1. first\r\n2. second"],
    ["\uFEFF-         first\r          second", "\uFEFF- first\r  second"],
    ["1. a\n   -      b\n   - c\n2. d", "1. a\n   - b\n   - c\n2. d"],
    ["> -         first\n>   - nested", "> - first\n>   - nested"],
    ["-         <https://example.com>\n  - nested", "- <https://example.com>\n  - nested"],
  ])("gives %j as its text", (markdown, expected) => {
    expect(markdownWithWideListItems(markdown)).toBe(expected);
  });

  it.each([
    ["only five spaces", "-     five"],
    ["a first line that would start a block", "-         # heading"],
    [
      "a definition, which would win over the document's own",
      "-         see\n\n          [guide]: /local\n\n[guide]: /document",
    ],
    [
      "an open fence that would take in its nested list",
      "-         first\n          ```\n  - [ ] Same\n\n- [ ] Same",
    ],
    ["a tab in its indentation", "-      \t# head"],
    [
      "a task, which would shift the task indexes",
      "-         first\n\n          - [ ] Same\n- [ ] Same",
    ],
    ["HTML, which the phones do not draw", "-         a\n\n          <div>Important</div>"],
    ["a next line that would join its paragraph", "-         first\nsecond line"],
    ["a next line that would join it outside the quote", "> -         first\noutside"],
    ["a next line that would underline it", "-         first\n  -"],
    ["a next number that would join its paragraph", "1.        first\n   2. x"],
    ["a next line indented too far to be a list", "   -         first\n    - x"],
  ])("leaves an item with %s as code", (_name, markdown) => {
    expect(markdownWithWideListItems(markdown)).toBe(markdown);
  });
});
