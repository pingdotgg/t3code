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
import { markdownTaskMarkerOffset } from "./markdownTaskList.ts";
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
    expect(renderMarkdown("-         first\n\n          second")).toBe(
      "<ul>\n<li>\n<p>first</p>\n<p>second</p>\n</li>\n</ul>",
    );
    expect(renderMarkdown("-         first\n          second")).toBe(
      "<ul>\n<li>first\nsecond</li>\n</ul>",
    );
    expect(
      renderMarkdown("-         first\r\n          ```ts\r\n          a\r\n          ```"),
    ).toBe('<ul>\n<li>first\n<pre><code class="language-ts">a\n</code></pre>\n</li>\n</ul>');
    expect(
      renderMarkdown("-         first\r\n          ```ts\r\n          a\r\n          ```"),
    ).toBe(renderMarkdown("-         first\n          ```ts\n          a\n          ```"));
    expect(
      renderMarkdown("-         first\r\n\r\n          ```ts\r\n          a\r\n          ```"),
    ).toBe(
      '<ul>\n<li>\n<p>first</p>\n<pre><code class="language-ts">a\n</code></pre>\n</li>\n</ul>',
    );
    expect(renderMarkdown("-         first\n\n          second\n- third")).toBe(
      "<ul>\n<li>\n<p>first</p>\n<p>second</p>\n</li>\n<li>\n<p>third</p>\n</li>\n</ul>",
    );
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
  it("handles a leading BOM, CR-only line endings, and leaves 5-space items untouched", () => {
    expect(markdownWithWideListItems("\uFEFF-         **first**")).toBe("\uFEFF- **first**");
    expect(markdownWithWideListItems("-         first\r          second")).toBe(
      "- first\r  second",
    );
    expect(markdownWithWideListItems("- ok\r-         first")).toBe("- ok\r- first");
    expect(markdownWithWideListItems("-     five")).toBe("-     five");
    expect(markdownWithWideListItems("\uFEFF-     five")).toBe("\uFEFF-     five");
    expect(markdownWithWideListItems("- -      **inner**")).toBe("- - **inner**");
    expect(markdownWithWideListItems("1. -      **inner**")).toBe("1. - **inner**");
    expect(markdownWithWideListItems("-\t-      **inner**")).toBe("-\t- **inner**");
    expect(markdownWithWideListItems("- > -      **x**")).toBe("- > - **x**");
    expect(markdownWithWideListItems("- -     **inner**")).toBe("- -     **inner**");
    expect(markdownWithWideListItems("- >      **x**")).toBe("- >      **x**");
  });

  it("keeps block-looking first lines literal and avoids shifting task checkbox indexes", () => {
    expect(markdownWithWideListItems("-         # heading")).toBe("- \\# heading");
    expect(markdownWithWideListItems("-         [guide]: /local")).toBe("- \\[guide]: /local");
    expect(markdownWithWideListItems("-         > quote")).toBe("- \\> quote");
    expect(markdownWithWideListItems("-         - nested")).toBe("- \\- nested");
    expect(markdownWithWideListItems("-         1. nested")).toBe("- 1\\. nested");
    expect(markdownWithWideListItems("-         ```ts")).toBe("- \\`\\`\\`ts");
    expect(markdownWithWideListItems("-         ~~~ts")).toBe("- \\~\\~\\~ts");
    expect(markdownWithWideListItems("-         ***")).toBe("- \\***");
    expect(markdownWithWideListItems("-         ```inline```")).toBe("- ```inline```");
    expect(markdownWithWideListItems("-         [link](https://example.com)")).toBe(
      "- [link](https://example.com)",
    );
    expect(markdownWithWideListItems("-         <b>bold</b> rest")).toBe("- <b>bold</b> rest");
    expect(markdownWithWideListItems('-         <img src="x.png">')).toBe('- <img src="x.png">');

    const pipeTable = "-         a | b\n          --- | ---\n          1 | 2";
    expect(markdownWithWideListItems(pipeTable)).toBe(pipeTable);
    const outerPipeTable = "-         | a | b |\n          | --- | --- |\n          | 1 | 2 |";
    expect(markdownWithWideListItems(outerPipeTable)).toBe(outerPipeTable);
    const setextH2 = "-         title\n          -----";
    expect(markdownWithWideListItems(setextH2)).toBe(setextH2);
    const setextH1 = "-         title\n          =====";
    expect(markdownWithWideListItems(setextH1)).toBe(setextH1);
    const fenced = "-         ```ts\n          code\n          ```";
    expect(markdownWithWideListItems(fenced)).toBe(fenced);
    const tildeFenced = "-         ~~~ts\n          code\n          ~~~";
    expect(markdownWithWideListItems(tildeFenced)).toBe(tildeFenced);

    const taskDoc = "-         [ ] Same\n- [ ] Same";
    expect(markdownWithWideListItems(taskDoc)).toBe("- \\[ ] Same\n- [ ] Same");
    expect(markdownTaskMarkerOffset(taskDoc, 0, "Same", true)).toBe(taskDoc.lastIndexOf("[ ]"));

    const continuationTask = "-         first\n\n          - [ ] Same\n- [ ] Same";
    expect(markdownWithWideListItems(continuationTask)).toBe(continuationTask);

    for (const lazy of [
      "-         # h\n[x] t\n    - [ ] Same\n- [ ] Same",
      "1.        x\nlazy\n2. [ ] Same\n\n- [ ] Same",
      "-         first\nsecond line",
      "-         first\rsecond line",
      "-         first\r\nsecond line",
      "> -         first\n> second line",
      "> -         first\noutside",
      "-         first\n  -",
      "1.        first\n   2. x",
      "1)        first\n   2) x",
      "-\t\tfirst",
    ]) {
      expect(markdownWithWideListItems(lazy)).toBe(lazy);
    }
    const lazyTask1 = "-         # h\n[x] t\n    - [ ] Same\n- [ ] Same";
    expect(markdownTaskMarkerOffset(lazyTask1, 0, "Same", true)).toBe(lazyTask1.lastIndexOf("[ ]"));
    const lazyTask2 = "1.        x\nlazy\n2. [ ] Same\n\n- [ ] Same";
    expect(markdownTaskMarkerOffset(lazyTask2, 0, "Same", true)).toBe(lazyTask2.lastIndexOf("[ ]"));

    expect(markdownWithWideListItems("-         first\n- second")).toBe("- first\n- second");
    expect(markdownWithWideListItems("1.        first\n2. second")).toBe("1. first\n2. second");
    expect(markdownWithWideListItems("-         first\n\nsecond line")).toBe(
      "- first\n\nsecond line",
    );
    expect(markdownWithWideListItems("> -         first\n> - second")).toBe(
      "> - first\n> - second",
    );
    expect(markdownWithWideListItems("-         first\n# Heading")).toBe("- first\n# Heading");
    expect(markdownWithWideListItems("-         first\n> quote")).toBe("- first\n> quote");
    expect(markdownWithWideListItems("-         first\n---")).toBe("- first\n---");
    expect(
      markdownWithWideListItems("<!DOCTYPE html\n-         in-decl\n>\n-         after-decl"),
    ).toBe("<!DOCTYPE html\n-         in-decl\n>\n- after-decl");
    expect(markdownWithWideListItems("> para\n2.        after-quote")).toBe(
      "> para\n2. after-quote",
    );
    expect(
      markdownWithWideListItems('[a]: /url "title\n-         in-ref-title"\n\n-         after-ref'),
    ).toBe('[a]: /url "title\n- in-ref-title"\n\n- after-ref');

    expect(
      markdownWithWideListItems(
        "1.      Run:\n   ```\nnpm i\n   ```\n-       next\n          more",
      ),
    ).toBe("1. Run:\n   ```\nnpm i\n   ```\n-       next\n          more");
    expect(
      markdownWithWideListItems("-       foo\n\n    ```\n  -       x\n          y\n    ```"),
    ).toBe("- foo\n\n    ```\n  -       x\n          y\n    ```");
    for (const skipped of [
      "-      \t# head",
      "-       \t> quote",
      "1)      \t---",
      "-      \t[guide]: /local",
      "> 1)      [ref]: /url\n   \t\t***",
      "-       <div>\n          more **bold**",
    ]) {
      expect(markdownWithWideListItems(skipped)).toBe(skipped);
    }
    expect(markdownWithWideListItems("-       <kbd>Ctrl</kbd> + C")).toBe("- <kbd>Ctrl</kbd> + C");
  });
});
