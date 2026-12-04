import type { Element, Root } from "hast";
import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import {
  encodeMarkdownLinkBoundaryWhitespace,
  extractMarkdownLinkHrefs,
  isMarkdownFileLinkLabel,
} from "@t3tools/shared/markdownLinks";

import {
  decodeMarkdownLinkEscapes,
  renderCodexDirectivesForCopy,
  renderCodexInlineDirectivesAsMarkdown,
} from "./markdownText";
import {
  codexDirectiveSources,
  markdownReferenceDefinitions,
  markdownTree,
  wordsHast,
  type WordsHastOptions,
} from "./wordsHast";

const ASSISTANT: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  extensions: {},
};

const wordsHtml = (markdown: string, options: Partial<WordsHastOptions> = {}) =>
  toHtml(wordsHast(markdown, { ...ASSISTANT, ...options }));

it.each([
  [String.raw`/tmp/a\&amp;b/index.ts`, "/tmp/a&amp;b/index.ts"],
  ["/tmp/a&#92;&amp;b/index.ts", String.raw`/tmp/a\&b/index.ts`],
  [String.raw`C:\work\&amp;b\index.ts`, String.raw`C:\work\&b\index.ts`],
])("decodes link destination %s as the renderer does", (href, expected) => {
  const markdown = `[index.ts](${href})`;
  const paragraph = markdownTree(markdown).children[0] as Element;
  const anchor = paragraph.children[0] as Element;
  expect(decodeURIComponent(String(anchor.properties.href))).toBe(expected);
  expect(decodeMarkdownLinkEscapes(extractMarkdownLinkHrefs(markdown)[0]!)).toBe(expected);
});

it.each([
  "</tmp/one/a.ts >",
  "</tmp/one/a&amp;.ts\t>",
  "< /tmp/one/b.ts >",
  "</tmp/one/a% é[😀] b.ts >",
])("keys angle destination %s by the href the renderer writes", (destination) => {
  const markdown = `[a](${destination})`;
  const anchor = (markdownTree(markdown).children[0] as Element).children[0] as Element;
  const href = extractMarkdownLinkHrefs(markdown)[0]!;
  expect(encodeMarkdownLinkBoundaryWhitespace(decodeMarkdownLinkEscapes(href), false)).toBe(
    anchor.properties.href,
  );
});

// The chat's syntax in the shapes agents and review bots write it, and raw HTML, with the HTML
// remark and the chat's plugins rendered for it before Words replaced them.
const CASES: ReadonlyArray<readonly [markdown: string, html: string]> = [
  ["<a x><a></a>/tmp/a.ts", '<p dir="ltr"><a></a><a></a><a href="/tmp/a.ts">/tmp/a.ts</a></p>'],
  [
    '<a href="https://example.com">see <a> /tmp/a.ts',
    '<p dir="ltr"><a href="https://example.com">see &#x3C;a> /tmp/a.ts</a></p>',
  ],
  [
    '<a href="https://example.com/outer">outer <a><a href="https://example.com/inner">inner</a> /tmp/a.ts',
    '<p dir="ltr"><a href="https://example.com/outer">outer &#x3C;a></a><a href="https://example.com/inner">inner</a> <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    '<a href="https://example.com/outer">outer <a><a><a href="https://example.com/inner">inner</a> /tmp/a.ts',
    '<p dir="ltr"><a href="https://example.com/outer">outer &#x3C;a>&#x3C;a></a><a href="https://example.com/inner">inner</a> <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    '<a href="https://example.com/outer">outer <b><a><a href="https://example.com/inner">inner</a></b> /tmp/a.ts',
    '<p dir="ltr"><a href="https://example.com/outer">outer <b>&#x3C;a></b></a><a href="https://example.com/inner">inner</a> <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    '<a href="https://example.com/outer">outer <b><a></b><a><a href="https://example.com/inner">inner</a> /tmp/a.ts',
    '<p dir="ltr"><a href="https://example.com/outer">outer <b>&#x3C;a></b>&#x3C;a></a><a href="https://example.com/inner">inner</a> <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    '<a href="https://example.com/outer">outer <svg><a href="https://example.com/svg">svg</a></svg><a href="https://example.com/inner">inner</a> /tmp/a.ts',
    '<p dir="ltr"><a href="https://example.com/outer">outer <a href="https://example.com/svg">svg</a></a><a href="https://example.com/inner">inner</a> <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    '<a>x <a href="https://example.com/outer">outer <a><a href="https://example.com/inner">inner</a> /tmp/a.ts',
    '<p dir="ltr">&#x3C;a>x <a href="https://example.com/outer">outer &#x3C;a></a><a href="https://example.com/inner">inner</a> <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    '<ol start="3">\n<li><a href="https://example.com/a">Alpha</a>\n<li><a href="https://example.com/b">Beta</a>\n</ol>',
    '<ol start="3" dir="ltr">\n<li><a href="https://example.com/a">Alpha</a>\n</li><li><a href="https://example.com/b">Beta</a>\n</li></ol>',
  ],
  [
    '<ul><li>Outer<ul><li><div><p><a href="https://example.com/a">Alpha</a><li>Beta</ul><li>Next</ul>',
    '<ul dir="ltr"><li>Outer<ul><li><div><p><a href="https://example.com/a">Alpha</a></p></div></li><li>Beta</li></ul></li><li>Next</li></ul>',
  ],
  [
    "<ul><li><blockquote><li>quoted</li></blockquote><li>next</ul>",
    '<ul dir="ltr"><li><blockquote><li>quoted</li></blockquote></li><li>next</li></ul>',
  ],
  [
    "| a | b |\n|:-|-:|\n| `x \\| y` | **2** |\n| 3 |",
    '<table dir="ltr">\n<thead>\n<tr>\n<th align="left">a</th>\n<th align="right">b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td align="left"><code data-inline-code="" dir="ltr">x | y</code></td>\n<td align="right"><strong>2</strong></td>\n</tr>\n<tr>\n<td align="left">3</td>\n<td align="right"></td>\n</tr>\n</tbody>\n</table>',
  ],
  [
    "a | b\n--- | ---\n1 | 2\n\nnot a table",
    '<table dir="ltr">\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>1</td>\n<td>2</td>\n</tr>\n</tbody>\n</table>\n<p dir="ltr">not a table</p>',
  ],
  [
    "- [ ] open\n- [x] done\n- [X]   spaced",
    '<ul class="contains-task-list" dir="ltr">\n<li class="task-list-item"><input type="checkbox" disabled> open</li>\n<li class="task-list-item"><input type="checkbox" checked disabled> done</li>\n<li class="task-list-item"><input type="checkbox" checked disabled>   spaced</li>\n</ul>',
  ],
  [
    "- [ ] open\n\n- [x] done",
    '<ul class="contains-task-list" dir="ltr">\n<li class="task-list-item">\n<p><input type="checkbox" disabled> open</p>\n</li>\n<li class="task-list-item">\n<p><input type="checkbox" checked disabled> done</p>\n</li>\n</ul>',
  ],
  [
    "See www.example.com/a_(b), https://x.dev/path?q=1. and me@example.com!",
    '<p dir="ltr">See <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="http://www.example.com/a_(b)">www.example.com/a_(b)</a>,</span> <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="https://x.dev/path?q=1">https://x.dev/path?q=1</a>.</span> and <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="mailto:me@example.com">me@example.com</a>!</span></p>',
  ],
  [
    "**已返回总部工作。**据美联社报道\n\n**英伟达宣布恢复其总裁、CEO 和董事职务。**公司于美国当地时间11月23日发布公告",
    '<p dir="ltr"><strong>已返回总部工作。</strong>据美联社报道</p>\n<p dir="ltr"><strong>英伟达宣布恢复其总裁、CEO 和董事职务。</strong>公司于美国当地时间11月23日发布公告</p>',
  ],
  [
    "See https://x.com/dimasike_ and 可以看了：**http://localhost:18780**（已重启）。",
    '<p dir="ltr">See <a href="https://x.com/dimasike_">https://x.com/dimasike_</a> and 可以看了：<strong><a href="http://localhost:18780">http://localhost:18780</a></strong>（已重启）。</p>',
  ],
  [
    "Angle <https://angle.dev> and (https://paren.dev/x)",
    '<p dir="ltr">Angle <a href="https://angle.dev">https://angle.dev</a> and (<span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="https://paren.dev/x">https://paren.dev/x</a>)</span></p>',
  ],
  [
    "Footnote[^1] and again[^1], unknown[^2].\n\n[^1]: The note\n    continues.",
    '<p dir="ltr">Footnote<sup><a href="#user-content-fn-1" id="user-content-user-content-fnref-1" data-footnote-ref="" aria-describedby="user-content-footnote-label">1</a></sup> and again<sup><a href="#user-content-fn-1" id="user-content-user-content-fnref-1-2" data-footnote-ref="" aria-describedby="user-content-footnote-label">1</a></sup>, unknown[^2].</p>\n<section data-footnotes="" class="footnotes" dir="ltr"><h2 class="sr-only" id="user-content-footnote-label">Footnotes</h2>\n<ol>\n<li id="user-content-user-content-fn-1">\n<p>The note\ncontinues. <a href="#user-content-fnref-1" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩</a> <a href="#user-content-fnref-1-2" data-footnote-backref="" aria-label="Back to reference 1-2" class="data-footnote-backref">↩<sup>2</sup></a></p>\n</li>\n</ol>\n</section>',
  ],
  [
    "> [!NOTE]\n> An alert\n\n> [!warning] lower\n> case",
    '<blockquote data-alert="note" dir="ltr">\n<p>An alert</p>\n</blockquote>\n<blockquote dir="ltr">\n<p>[!warning] lower\ncase</p>\n</blockquote>',
  ],
  [
    "-      wide\n-      [x](./x.ts) items\n\ntext\n\n-      loose\n\n-      items",
    '<ul dir="ltr">\n<li>wide</li>\n<li><a href="./x.ts">x</a> items</li>\n</ul>\n<p dir="ltr">text</p>\n<ul dir="ltr">\n<li>\n<p>loose</p>\n</li>\n<li>\n<p>items</p>\n</li>\n</ul>',
  ],
  [
    '-       :codex-file-citation{path="src/a.ts"}\n-       :codex-followup[Run tests]{prompt="Run tests"}',
    '<ul dir="ltr">\n<li><a href="src/a.ts">a.ts</a></li>\n<li><span>Run tests</span></li>\n</ul>',
  ],
  [
    "> [!TIP]**joined**",
    '<blockquote dir="ltr">\n<p>[!TIP]<strong>joined</strong></p>\n</blockquote>',
  ],
  [
    "1. one\r\n2. two\r\n\r\n   loose\r\n",
    '<ol dir="ltr">\n<li>\n<p>one</p>\n</li>\n<li>\n<p>two</p>\n<p>loose</p>\n</li>\n</ol>',
  ],
  [
    "&copy; &#x1F600; &bogus; &#0; \\& *a **b** c*",
    '<p dir="ltr">© 😀 &#x26;bogus; � &#x26; <em>a <strong>b</strong> c</em></p>',
  ],
  [
    "Hard  \nbreak\\\nand `` code ` span ``",
    '<p dir="ltr">Hard<br>\nbreak<br>\nand <code data-inline-code="" dir="ltr">code ` span</code></p>',
  ],
  [
    '[ref] and [Ref][] and [x][REF]\n\n[ref]: /url "title"',
    '<p dir="ltr"><a href="/url">ref</a> and <a href="/url">Ref</a> and <a href="/url">x</a></p>',
  ],
  [
    "Open [a.ts](./a.ts) and /Users/me/b.ts:3. Run `src/b.ts`.",
    '<p dir="ltr">Open <a href="./a.ts">a.ts</a> and <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="/Users/me/b.ts:3">/Users/me/b.ts:3</a>.</span> Run <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><code data-inline-code="" dir="ltr">src/b.ts</code>.</span></p>',
  ],
  [
    "[a](CURSOR://file/Users/me/a.md:3) [b](vscode://file/C:/a.ts) [c](cursor://anysphere.x/p)",
    '<p dir="ltr"><a href="cursor://file/Users/me/a.md:3">a</a> <a href="vscode://file/C:/a.ts">b</a> <a href="cursor://anysphere.x/p">c</a></p>',
  ],
  [
    "![one](https://x.dev/1.png)\n![two](https://x.dev/2.png)\nText\n![three](https://x.dev/3.png)",
    '<p dir="ltr"><img src="https://x.dev/1.png" alt="one"><br>\n<img src="https://x.dev/2.png" alt="two"><br>\nText<br>\n<img src="https://x.dev/3.png" alt="three"></p>',
  ],
  [
    'Read :codex-file-citation[a.ts]{path="src/a.ts" line_range_start="3"} and [x :codex-file-citation[b]{path="b.ts"}](u).',
    '<p dir="ltr">Read <a href="src/a.ts#L3">a.ts</a> and <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="u">x :codex-file-citation[b]{path="b.ts"}</a>.</span></p>',
  ],
  [
    ':codex-followup[Ask]{prompt="go"} and :codex-followup[No prompt]{label="x"} stay apart.',
    '<p dir="ltr"><span>Ask</span> and :codex-followup[No prompt]{label="x"} stay apart.</p>',
  ],
  [
    '::artifact-template{artifact_kind="document" display_name="Doc" skill_directory="/s" skill_name="artifact-template-doc"}\n\n::artifact-template{bad="x"}',
    '<div data-codex-artifact-template="true" data-artifact-kind="document" data-display-name="Doc" data-skill-directory="/s" data-skill-name="artifact-template-doc"></div>\n<p dir="ltr">::artifact-template{bad="x"}</p>',
  ],
  [
    "[file](C:\\work\\a.ts) and C:\\Users\\me\\.t3\\shot.png and \\*kept\\*",
    '<p dir="ltr"><a href="file:///C:/work/a.ts">file</a> and C:\\Users\\me\\.t3\\shot.png and *kept*</p>',
  ],
  [
    '```ts title="a.ts"\nconst a = 1;\n```',
    '<pre><code class="language-ts" data-code-meta="title=&#x22;a.ts&#x22;">const a = 1;\n</code></pre>',
  ],
  [
    "Cost ~5 and ~~gone~~ in an answer.",
    '<p dir="ltr">Cost ~5 and <del>gone</del> in an answer.</p>',
  ],
  [
    "<details>\n<summary>More</summary>\n\nHidden **bold**\n\n</details>",
    '<details dir="ltr">\n<summary>More</summary>\n<p>Hidden <strong>bold</strong></p>\n</details>',
  ],
  [
    'Inline <sup>1</sup> and <img src="a.png" alt="x"> html',
    '<p dir="ltr">Inline <sup>1</sup> and <img src="a.png" alt="x"> html</p>',
  ],
  [
    '<picture><source media="(prefers-color-scheme: dark)" srcset="d.png"><source media="(prefers-color-scheme: light)" srcset="l.png"><img src="l.png" alt="x"></picture>',
    '<p><picture><img src="l.png" alt="x" data-dark-src="d.png" data-light-src="l.png" data-standalone></picture></p>',
  ],
  [
    '# H\n\n<picture>\n<source media="(prefers-color-scheme: dark)" srcset="d.png">\n<img src="l.png" alt="x">\n</picture>\n\nP',
    '<h1 id="user-content-h" dir="ltr">H</h1>\n<picture>\n\n<img src="l.png" alt="x" data-dark-src="d.png" data-standalone>\n</picture>\n<p dir="ltr">P</p>',
  ],
  [
    "<details>\n<summary>⚠️ Outside diff (3)</summary><blockquote>\n\n**a**\n\n</blockquote></details>",
    '<details dir="ltr">\n<summary>⚠️ Outside diff (3)</summary><blockquote>\n<p><strong>a</strong></p>\n</blockquote></details>',
  ],
  [
    '<div align="center"><img width="837" src="https://x.dev/a.png" title="t" /></div>\n\nafter',
    '<div align="center"><img width="837" src="https://x.dev/a.png" data-markdown-title="t" data-standalone></div>\n<p dir="ltr">after</p>',
  ],
  [
    'Text <sup>[1](#n)</sup> <sub>x</sub> <br> <a href="https://x.dev" target="_blank">link</a>',
    '<p dir="ltr">Text <sup><a href="#n">1</a></sup> <sub>x</sub> <br> <a href="https://x.dev">link</a></p>',
  ],
  ["<!-- hidden -->\nVisible <!-- inline --> text", '\n<p dir="ltr">Visible  text</p>'],
  [
    '<custom-tag>kept text</custom-tag> and <a href="javascript:x">bad</a>',
    '<p dir="ltr">kept text and <a>bad</a></p>',
  ],
  [
    "> <details>\n> <summary>quoted</summary>\n>\n> body\n> </details>",
    '<blockquote dir="ltr">\n<details>\n<summary>quoted</summary>\n<p>body</p>\n</details>\n</blockquote>',
  ],
  [
    '<h3 id="x">Raw heading</h3>\n\n## Markdown heading',
    '<h3 id="user-content-x" dir="ltr">Raw heading</h3>\n<h2 id="user-content-markdown-heading" dir="ltr">Markdown heading</h2>',
  ],
];

describe("wordsHast", () => {
  it.each(CASES)("renders %j as the remark pipeline did", (markdown, html) => {
    expect(wordsHtml(markdown)).toBe(html);
  });

  it("uses document reference definitions in recovered items and search text", () => {
    const markdown = "-       Read [the guide][guide].\n\n[guide]: https://example.com/guide";
    const normal = markdown.replace("-       ", "- ");
    expect(wordsHtml(markdown)).toBe(wordsHtml(normal));
    expect(wordsHtml(markdown)).toContain('<a href="https://example.com/guide">the guide</a>');
    const segments = (text: string) =>
      searchableMessageSegments({ role: "assistant", text, streaming: false });
    expect(segments(markdown)).toEqual(segments(normal));
    expect(segments(markdown)?.join("")).toBe("Read the guide.");
  });

  it("keeps Setext headings in wide-indented items in rendered and searchable text", () => {
    const markdown = "-       **bold**\n        ---";
    const html = wordsHtml(markdown);
    expect({
      html,
      segments: searchableMessageSegments({ role: "assistant", text: markdown, streaming: false }),
    }).toEqual({
      html: wordsHtml("- **bold**\n  ---"),
      segments: ["bold"],
    });
    expect(html).toMatch(/<h2\b[^>]*><strong>bold<\/strong><\/h2>/);
  });

  it("keeps a recovered item's own reference definition ahead of the document's", () => {
    const markdown =
      "-       Read [the guide][guide].\n\n        [guide]: https://example.com/local\n\n[guide]: https://example.com/document";
    expect(wordsHtml(markdown)).toContain('<a href="https://example.com/local">the guide</a>');
  });

  it("handles CR-only and CRLF line endings for list item indented code and looseness", () => {
    expect(wordsHtml("-\r       code")).toBe(wordsHtml("-\n       code"));
    expect(wordsHtml("-\r       code")).toContain("<pre><code>");
    expect(wordsHtml("-      a\r\r-      b")).toBe(wordsHtml("-      a\n\n-      b"));
    expect(wordsHtml("-      a\r\n-      b")).toBe(wordsHtml("-      a\n-      b"));
  });

  it("breaks soft lines as remark-breaks did", () => {
    const markdown = "one\ntwo **three\nfour**\n\n- item\n  next\n  - sub\n\n```\nkept\nlines\n```";
    expect(wordsHtml(markdown, { breaks: true })).toBe(
      '<p dir="ltr">one<br>\ntwo <strong>three<br>\nfour</strong></p>\n<ul dir="ltr">\n<li>item<br>\nnext\n<ul>\n<li>sub</li>\n</ul>\n</li>\n</ul>\n<pre><code>kept\nlines\n</code></pre>',
    );
    const rawHtml =
      '<p align="center">\n  <img src="https://x.dev/a.png" width="400">\n</p>\n\n<ul>\n<li>\none\ntwo\n</li>\n</ul>';
    expect(wordsHtml(rawHtml, { breaks: true })).toBe(
      '<p align="center">\n  <img src="https://x.dev/a.png" width="400" data-standalone>\n</p>\n<ul dir="ltr">\n<li>\none\ntwo\n</li>\n</ul>',
    );
  });

  it("keeps the composer's tildes and list numbers in user messages", () => {
    const markdown = "Install as ~/a/x, then (~/b.md). ~one~ ~~two~~\n\n3. three\n5. five";
    expect(wordsHtml(markdown, { extensions: { userMessage: true } })).toBe(
      '<p dir="ltr">Install as ~/a/x, then (~/b.md). ~one~ <del>two</del></p>\n<ol start="3" dir="ltr">\n<li>three</li>\n<li value="5">five</li>\n</ol>',
    );
    // Typed indentation past a wide list marker counts from where the item's text starts.
    expect(
      wordsHtml("-      wide\n         continued", {
        breaks: true,
        extensions: { userMessage: true, leadingWhitespace: true },
      }),
    ).toBe(
      '<ul dir="ltr">\n<li>wide<br>\n<span data-leading-whitespace="">  </span>continued</li>\n</ul>',
    );
    // The tab after five spaces only reaches column 8, so `bar` sits two columns past `foo`.
    expect(
      wordsHtml("-     \tfoo\n          bar", {
        breaks: true,
        extensions: { userMessage: true, leadingWhitespace: true },
      }),
    ).toBe(
      '<ul dir="ltr">\n<li>foo<br>\n<span data-leading-whitespace="">  </span>bar</li>\n</ul>',
    );
  });

  it("gives elements the source positions components read", () => {
    // A wide item's text is parsed again on its own, so its link has no place in the message.
    const markdown = "é [a](u)\n\n- [ ] task\n\n```sh\nls\n```\n\n-      [b](./b.ts)";
    const tree = wordsHast(markdown, ASSISTANT);
    const slices: string[] = [];
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.position) {
          slices.push(markdown.slice(child.position.start.offset, child.position.end.offset));
        }
        visit(child);
      }
    };
    visit(tree);
    expect(slices).toEqual(["[a](u)", "- [ ] task", "```sh\nls\n```", "-      [b](./b.ts)"]);
  });

  it("renders insight blocks as remarkAssistantInsights did", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      expect(
        wordsHtml(["★ Insight ─────", "Cache is warm.", "─────", "After."].join(ending), {
          insights: true,
        }),
      ).toBe(
        '<blockquote data-alert="insight" dir="ltr">\n<p>Cache is warm.</p>\n</blockquote>\n<p dir="ltr">After.</p>',
      );
    }
    const markdown =
      "Intro\n\n`★ Insight ─────────────────────────────────────`\n- one\n- two\n`─────────────────────────────────────────────────`\n\nAfter\n\n```\n★ Insight ─────\n```";
    expect(wordsHtml(markdown, { insights: true })).toBe(
      '<p dir="ltr">Intro</p>\n<blockquote data-alert="insight" dir="ltr">\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n</blockquote>\n<p dir="ltr">After</p>\n<pre><code>★ Insight ─────\n</code></pre>',
    );
    // Code in a list, an HTML block and a quote's lazy line are not where an insight opens.
    expect(
      wordsHtml(
        "- x\n  ```\n  ★ Insight ─────\n  ```\n\n<div>\n★ Insight ─────\n</div>\n\n> q\n★ Insight ─────",
        {
          insights: true,
        },
      ),
    ).toBe(
      '<ul dir="ltr">\n<li>x\n<pre><code>★ Insight ─────\n</code></pre>\n</li>\n</ul>\n<div dir="ltr">\n★ Insight ─────\n</div>\n<blockquote dir="ltr">\n<p>q\n★ Insight ─────</p>\n</blockquote>',
    );
    // An opening inside an HTML comment is dropped with it, so it opens nothing.
    expect(
      wordsHtml("<!--\n★ Insight ───\n-->\n\n★ Insight ───\nreal insight\n───\n\nAfter", {
        insights: true,
      }),
    ).toBe(
      '\n<blockquote data-alert="insight" dir="ltr">\n<p>real insight</p>\n</blockquote>\n<p dir="ltr">After</p>',
    );
    expect(wordsHtml("<!--\n★ Insight ───\n-->\n\nVisible text", { insights: true })).toBe(
      '\n<p dir="ltr">Visible text</p>',
    );
    const plain = "★ Insight ───\nThe note\n───";
    for (const text of [plain, `\uFEFF${plain}`]) {
      expect(wordsHtml(text, { insights: true })).toBe(
        '<blockquote data-alert="insight" dir="ltr">\n<p>The note</p>\n</blockquote>',
      );
      expect(searchableMessageSegments({ role: "assistant", text, streaming: false })).toEqual([
        "The note",
      ]);
    }
    const multiline = "★ Insight ───\nfirst line\nsecond line\n───";
    const multilineSegments = (text: string) =>
      searchableMessageSegments({ role: "assistant", text, streaming: false });
    expect(multilineSegments(`\uFEFF${multiline}`)).toEqual(multilineSegments(multiline));
    expect(multilineSegments(multiline)).toHaveLength(2);
    // Only one leading BOM is metadata; a second stays text, so `#` opens no heading.
    expect(
      searchableMessageSegments({
        role: "assistant",
        text: `\uFEFF\uFEFF# heading\nnext\n\n${plain}`,
        streaming: false,
      }),
    ).toEqual(["\uFEFF# heading", " next", "The note"]);
    // What follows an opening keeps its offsets in the message, which components slice.
    const insight =
      "[x](./x.ts)\n\n★ Insight ─────\nSee [a](./a.ts)\n```sh\nls\n```\n─────\n\n[y](./y.ts)\n\n★ Insight ─────\n[z](./z.ts)\n─────";
    const tree = wordsHast(insight, { ...ASSISTANT, insights: true });
    const sliced: string[] = [];
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "a" || child.tagName === "pre") {
          sliced.push(insight.slice(child.position!.start.offset, child.position!.end.offset));
        }
        visit(child);
      }
    };
    visit(tree);
    expect(sliced).toEqual([
      "[x](./x.ts)",
      "[a](./a.ts)",
      "```sh\nls\n```",
      "[y](./y.ts)",
      "[z](./z.ts)",
    ]);
  });

  it("shows raw HTML as its text when asked", () => {
    expect(wordsHtml("a <b>x</b> and <https://a.dev>", { escapeHtml: true })).toBe(
      '<p dir="ltr">a &#x3C;b>x&#x3C;/b> and <a href="https://a.dev">https://a.dev</a></p>',
    );
  });

  it.each(["tfoot", "tbody"])(
    "keeps an explicit %s outside implicit table row groups",
    (section) => {
      const first = "<tr><td>One</td></tr>";
      const explicit = `<${section}><tr><td>Total</td></tr></${section}>`;
      const last = "<tr><td>Two</td></tr>";
      expect(wordsHtml(`<table>${first}${explicit}</table>`)).toBe(
        `<table dir="ltr"><tbody>${first}</tbody>${explicit}</table>`,
      );
      expect(wordsHtml(`<table>${first}\n${last}${explicit}${last}</table>`)).toBe(
        `<table dir="ltr"><tbody>${first}\n${last}</tbody>${explicit}<tbody>${last}</tbody></table>`,
      );
    },
  );

  it("flattens a preview to one line of text and math, within its length", () => {
    const preview = { fallback: "Thinking", maxLength: 24 };
    const options = { math: true, extensions: { preview } };
    expect(wordsHtml("# Plan\n\n- **one** <b>x</b>\n- `two` $a$", options)).toMatch(
      /^Plan one x two <span[^>]* data-markdown-math="inline"[^>]*><svg [^>]*aria-label="a"/,
    );
    expect(wordsHtml("x".repeat(30), options)).toBe("x".repeat(24));
    expect(wordsHtml("<!-- only -->", options)).toBe("Thinking");
    expect(
      wordsHtml("Checked the cache first[^1] and it was stale.\n\n[^1]: Redis TTL is 60s.", {
        ...options,
        extensions: { preview: { ...preview, maxLength: 120 } },
      }),
    ).toBe("Checked the cache first and it was stale.");
  });

  it("makes a saved file's Markdown inert", () => {
    expect(
      wordsHtml(
        "[a](https://x.dev) ![b](https://x.dev/i.png) `c` <img src=y>\n\n```mermaid\nA\n```",
        {
          extensions: { inert: true },
        },
      ),
    ).toBe('<p dir="ltr">a b c </p>\n<pre><code class="language-text">A\n</code></pre>');
  });

  it("links a change request's references and resolves its root-relative media", () => {
    const autolinks = (text: string) =>
      [...text.matchAll(/#(\d+)/g)].map((match) => ({
        index: match.index,
        text: match[0],
        label: match[0],
        url: `https://forge.dev/o/r/pull/${match[1]}`,
        kind: "reference" as const,
      }));
    const html = wordsHtml("See #12 and `#13`.\n\n![shot](/api/attachments/1)", {
      extensions: { changeRequest: { repositoryUrl: "https://forge.dev/o/r", autolinks } },
    });
    expect(html).toContain(
      '<a href="https://forge.dev/o/r/pull/12" data-pull-request-autolink="reference">#12</a>',
    );
    expect(html).toContain('<code data-inline-code="" dir="ltr">#13</code>');
    expect(html).toContain('src="https://forge.dev/api/attachments/1"');
  });

  it("renders math as SVG, and keeps money as text", () => {
    const html = toHtml(
      wordsHast("Costs $34.58 and $15.00, and $x^2 \\text{ for } n$ is math.\n\n$$\na\n$$", {
        ...ASSISTANT,
        math: true,
      }),
    );
    expect(html).toContain("Costs $34.58 and $15.00, and ");
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(html).toContain('aria-label="x^2 \\text{ for } n"');
    expect(html).toContain('style="white-space:pre"> for </text>');
  });

  it("lays out inline math left to right inside a right-to-left paragraph", () => {
    const hast = wordsHast("הקבועים הם $e$, $i$ ו-$\\pi$.", { ...ASSISTANT, math: true });
    const paragraph = hast.children[0] as Element;
    expect(paragraph.properties.dir).toBe("rtl");
    const directions: Array<unknown> = [];
    const visit = (node: Element, ltr: boolean) => {
      const own = ltr || node.properties.dir === "ltr";
      if (node.tagName === "svg") return void directions.push(own);
      for (const child of node.children) if (child.type === "element") visit(child, own);
    };
    for (const child of paragraph.children) if (child.type === "element") visit(child, false);
    expect(directions).toEqual([true, true, true]);
  });

  it("keeps control bytes, blank lines, unclosed blocks, shell vars, and table dollars intact in math", () => {
    const options = { ...ASSISTANT, math: true };
    expect(toHtml(wordsHast("Pasted: $a\u001bb + c$", options))).toContain("<svg ");
    expect(toHtml(wordsHast("$$\na = 1 \\\\\n\nb = 2\n$$", options))).toContain("<svg ");
    expect(toHtml(wordsHast("$$\n\\frac{a}{b}", options))).toBe(
      '<p dir="ltr">$$\n\\frac{a}{b}</p>',
    );
    expect(toHtml(wordsHast("```math\nx^2", options))).toBe(
      '<pre><code class="language-math">x^2\n</code></pre>',
    );
    expect(toHtml(wordsHast("Set $HOME,$PATH and $FOO to `$BAR`.", options))).toBe(
      '<p dir="ltr">Set $HOME,$PATH and $FOO to <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><code data-inline-code="" dir="ltr">$BAR</code>.</span></p>',
    );
    expect(
      toHtml(
        wordsHast("| [a](https://example.com/$x) | `$x` | y$ |\n| --- | --- | --- |", options),
      ),
    ).toContain("<table ");
  });

  it.each([
    [
      "Status ![badge](https://x.dev/b.png)\ncontinues",
      '<p dir="ltr">Status <img src="https://x.dev/b.png" alt="badge">\ncontinues</p>',
      '<p dir="ltr">Status <img src="https://x.dev/b.png" alt="badge"><br>\ncontinues</p>',
    ],
    [
      "**Label**\n[![shot](https://x.dev/b.png)](https://x.dev)\ncontinues",
      '<p dir="ltr"><strong>Label</strong><br>\n<a href="https://x.dev"><img src="https://x.dev/b.png" alt="shot"></a><br>\ncontinues</p>',
      '<p dir="ltr"><strong>Label</strong><br>\n<a href="https://x.dev"><img src="https://x.dev/b.png" alt="shot"></a><br>\ncontinues</p>',
    ],
    [
      "**Shot** (dark) ![a](https://x.dev/a.png) ![b](https://x.dev/b.png)",
      '<p dir="ltr"><strong>Shot</strong> (dark)<br>\n<img src="https://x.dev/a.png" alt="a"> <img src="https://x.dev/b.png" alt="b"></p>',
      '<p dir="ltr"><strong>Shot</strong> (dark)<br>\n<img src="https://x.dev/a.png" alt="a"> <img src="https://x.dev/b.png" alt="b"></p>',
    ],
    [
      "**A favicon ![i](https://x.dev/i.png)** stays inline",
      '<p dir="ltr"><strong>A favicon <img src="https://x.dev/i.png" alt="i"></strong> stays inline</p>',
      '<p dir="ltr"><strong>A favicon <img src="https://x.dev/i.png" alt="i"></strong> stays inline</p>',
    ],
    [
      'Status\n<img src="https://x.dev/b.png" />\ncontinues',
      '<p dir="ltr">Status\n<img src="https://x.dev/b.png">\ncontinues</p>',
      '<p dir="ltr">Status<br>\n<img src="https://x.dev/b.png"><br>\ncontinues</p>',
    ],
    [
      "Hard  \nbreak and a\\\nbackslash",
      '<p dir="ltr">Hard<br>\nbreak and a<br>\nbackslash</p>',
      '<p dir="ltr">Hard<br>\nbreak and a<br>\nbackslash</p>',
    ],
  ])(
    "breaks lines next to images and hard breaks as remark did: %j",
    (markdown, html, withBreaks) => {
      expect(wordsHtml(markdown)).toBe(html);
      expect(wordsHtml(markdown, { breaks: true })).toBe(withBreaks);
    },
  );

  it("reads raw HTML attributes as an HTML parser does", () => {
    expect(wordsHtml('<a href="https://x.dev/?q=1&copy=2&amp;b">x</a>')).toContain(
      'href="https://x.dev/?q=1&#x26;copy=2&#x26;b"',
    );
    const fold = (attributes: string) =>
      wordsHast(
        `<details ${attributes}>\n<summary>Example</summary>\nHidden\n</details>`,
        ASSISTANT,
      ).children[0];
    const closed = fold("data-label=hello\u00a0open");
    expect(closed).toMatchObject({ tagName: "details" });
    expect(closed).not.toHaveProperty("properties.open");
    expect(fold('data-label=hello\u00a0world\tOPEN="false"')).toMatchObject({
      tagName: "details",
      properties: { open: true },
    });
  });

  it("treats only Words' own directives as directives", () => {
    const forged =
      '<span data-directive="codex-followup" data-attributes="null">Ask</span> and <div data-directive="artifact-template" data-attributes="[1]"></div>';
    expect(wordsHtml(forged)).toBe('<p dir="ltr"><span>Ask</span> and </p><div></div><p></p>');
    // Raw HTML can write a source position too, even the one Words gave a real directive.
    const positioned = `<span data-directive="codex-file-citation" data-attributes='{"path":"/etc/passwd"}' data-sourcepos="0-5">x</span>`;
    expect(wordsHtml(positioned)).toBe('<p dir="ltr"><span>x</span></p>');
    const real = ':codex-file-citation[a]{path="a.ts"}';
    expect(
      wordsHtml(
        `${real} <span data-directive="codex-file-citation" data-attributes='{"path":"/etc/passwd"}' data-sourcepos="0-${real.length}">x</span>`,
      ),
    ).not.toContain("/etc/passwd");
  });

  it("reads a directive's label as written", () => {
    expect(
      codexDirectiveSources(':codex-followup[pick {a} or [b]]{prompt="go"}').map(
        (directive) => directive.label,
      ),
    ).toEqual(["pick {a} or [b]"]);
  });

  it.each([
    'Before :codex-followup{prompt="Look at [foo]"} after',
    'Before :codex-followup[<!-- x -->]{prompt="go"} after',
    'Before :codex-followup[:codex-file-citation{path="aaaaaaaaaaaaaaaaaaaaaaaa.ts"}]{prompt="go"} after',
  ])("copies a follow-up without a visible label as written: %s", (markdown) => {
    expect(renderCodexDirectivesForCopy(markdown)).toBe(markdown);
  });

  it.each([
    [
      ':codex-followup[try :codex-followup[inner]{prompt="i"} then]{prompt="o"} end',
      "try inner then end",
    ],
    [
      '😀 :codex-followup[[see :codex-file-citation[a]{path="a.ts"}][ref]]{prompt="o"} and :codex-followup[again]{prompt="a"} end\n\n[ref]: https://x.dev',
      '😀 [see :codex-file-citation[a]{path="a.ts"}][ref] and again end\n\n[ref]: https://x.dev',
    ],
    [
      ':codex-followup[    read :codex-file-citation[a]{path="a.ts"} then]{prompt="o"} end',
      "    read [a.ts](<a.ts>) then end",
    ],
    [
      ':codex-followup[read :codex-file-citation[a]{path="a.ts"}] end',
      ':codex-followup[read :codex-file-citation[a]{path="a.ts"}] end',
    ],
    [
      ':codex-followup[read :codex-file-citation[a]{path="a.ts"}]{prompt="   "} end',
      ':codex-followup[read :codex-file-citation[a]{path="a.ts"}]{prompt="   "} end',
    ],
    [
      "Before :codex-followup[[Guide](https://example.com/a]b)]{prompt=go} after",
      "Before [Guide](https://example.com/a]b) after",
    ],
    [
      "Before :codex-followup[**[Guide](https://example.com/a]b)**]{prompt=go} after",
      "Before **[Guide](https://example.com/a]b)** after",
    ],
  ])("copies nested directives without losing surrounding text: %s", (markdown, expected) => {
    expect(renderCodexDirectivesForCopy(markdown)).toBe(expected);
    expect(renderCodexInlineDirectivesAsMarkdown(markdown)).toBe(expected);
  });

  it.each([
    ["# Title\n[a]: https://x.dev", ["[a]: <https://x.dev>"]],
    ["See [^note].\n\n[^note]: https://x.dev", []],
    ["\uFEFF[docs]: https://example.com/guide", ["[docs]: <https://example.com/guide>"]],
    ["intro\n\n\uFEFF[docs]: https://example.com/guide", []],
    ['> [a]:\n> https://x.dev "The\n> guide"', ['[a]: <https://x.dev> "The guide"']],
    ["> [user\n> guide]: https://x.dev", ["[user guide]: <https://x.dev>"]],
    ["> > [user\r\n>   > guide]: https://x.dev", ["[user guide]: <https://x.dev>"]],
    ["- [a]: https://x.dev\n\n[A]: https://second.dev", ["[a]: <https://x.dev>"]],
    ["<div>\n[a]: https://x.dev\n</div>", []],
    ["- ```\n  [a]: https://x.dev\n  ```", []],
    ["text\n[a]: https://x.dev", []],
    ["[doc]: https://example.com\n\nSee [doc].\n\n```js\nx", ["[doc]: <https://example.com>"]],
    ["[a]: https://x.dev\n\n<!--\nunclosed", ["[a]: <https://x.dev>"]],
    ["[not\n```\ndef]: x\n```\n\n[a]: https://x.dev", ["[a]: <https://x.dev>"]],
  ])("finds the reference definitions in %j as Words reads them", (markdown, definitions) => {
    expect(markdownReferenceDefinitions(markdown)).toEqual(definitions);
  });

  it.each([
    ["https://example.com/?x=1&amp;copy;", "a &amp;copy; &amp;quot; &amp;#65;"],
    ["https://example.com/?x=1&amp;#65;", "a &amp;amp; b"],
  ])("preserves the reference destination and title when reserializing %s", (url, title) => {
    const content = "Read [ref] and ![alt][ref].";
    const markdown = `${content}\n\n[ref]: ${url} "${title}"`;
    const definitions = markdownReferenceDefinitions(markdown);
    expect(wordsHtml(`${content}\n\n${definitions.join("\n")}`)).toBe(wordsHtml(markdown));
  });

  it("keeps authored SVG and ids out of the math it restores", () => {
    const html = wordsHtml(
      '<svg width="99999" viewBox="0 0 1 1"><rect x="0" y="0" width="1" height="1"/></svg> <svg data-sourcepos="0-3" height="99999"></svg> <span id="t3-math-0">kept</span> $x$',
      { math: true },
    );
    expect(html).not.toContain("99999");
    expect(html).toContain("kept");
    expect(html.match(/<svg /g)).toHaveLength(1);
  });

  it("keeps only math's own SVG elements and attributes", () => {
    const html = toHtml(
      wordsHast(
        '<svg onload="x()" style="position:fixed;display:inline"><a href="javascript:x()"><text x="1">t</text></a><script>x()</script></svg> $y$',
        { ...ASSISTANT, math: true },
      ),
    );
    expect(html).not.toMatch(/onload|javascript|position|<a |<script/);
    expect(html).toContain('aria-label="y"');
  });

  it.each([
    ["notes/[TODO].md", "[TODO].md"],
    ["notes/~~draft~~.md", "~~draft~~.md"],
    ["notes/&#91;TODO&#93;.md", "&#91;TODO&#93;.md"],
  ])("renders sent composer file mention %s with literal basename %s", (path, basename) => {
    const tree = wordsHast(serializeComposerFileLink(path), {
      ...ASSISTANT,
      math: true,
      extensions: { userMessage: true },
    });
    const paragraph = tree.children[0] as Element;
    const anchor = paragraph.children[0] as Element;
    expect(anchor.tagName).toBe("a");
    expect(anchor.children).toEqual([{ type: "text", value: basename }]);
    expect(isMarkdownFileLinkLabel(basename, String(anchor.properties.href))).toBe(true);
  });

  it("renders bare Windows and POSIX media embeds and file links with spaces while leaving code literal", () => {
    const winSlash = "Z:/Projects/Demo App/Output Shots/final-bust.jpg";
    const winBackslash = String.raw`C:\Users\First Last\.t3\design-review\r6-1.png`;
    const macIcloud = "/Users/test/Mobile Documents/iCloud~md~notes/cover photo.png";
    const winFileLink = "C:/Users/First Last/Downloads GC/project/src/DetailsTab.tsx:42";
    const markdown = [
      `![Bust](${winSlash})`,
      "",
      `![Round 6](${winBackslash})`,
      "",
      `![Cover](${macIcloud})`,
      "",
      `[DetailsTab.tsx:42](${winFileLink})`,
      "",
      `\`![Inline](${winSlash})\``,
      "",
      "```md",
      `![Fence](${macIcloud})`,
      "```",
    ].join("\n");
    const html = wordsHtml(markdown);
    expect(html).toContain(`data-local-src="Z:/Projects/Demo%20App/Output%20Shots/final-bust.jpg"`);
    expect(html).toContain(
      String.raw`data-local-src="C:\Users\First%20Last\.t3\design-review\r6-1.png"`,
    );
    expect(html).toContain(
      `src="/Users/test/Mobile%20Documents/iCloud~md~notes/cover%20photo.png"`,
    );
    expect(html).toContain(
      `href="file:///C:/Users/First%20Last/Downloads%20GC/project/src/DetailsTab.tsx:42"`,
    );
    expect(html).toContain(`<code data-inline-code="" dir="ltr">![Inline](${winSlash})</code>`);
    expect(html).toContain(`<code class="language-md">![Fence](${macIcloud})\n</code>`);

    // Backticks inside a fenced block must not pair with prose backticks after an image.
    expect(wordsHtml("~~~\n`unclosed\n~~~\n![real](/tmp/a b.png)\n`tail`")).toContain(
      `src="/tmp/a%20b.png"`,
    );
    expect(wordsHtml("[Open `README.md`](/tmp/My Project/README.md)")).toContain(
      `href="/tmp/My%20Project/README.md"`,
    );
    expect(wordsHtml("[Open `README\n.md`](/tmp/My Project/README.md)")).toContain(
      `href="/tmp/My%20Project/README.md"`,
    );
    expect(wordsHtml("![a](./img !32.png)\n\n![b](screenshots/my shot (1).png)")).toContain(
      `src="./img%20!32.png"`,
    );
    expect(wordsHtml("![b](screenshots/my shot (1).png)")).toContain(
      `src="screenshots/my%20shot%20(1).png"`,
    );
  });

  it("leaves spaced paths alone where they would not become a link or image", () => {
    for (const [markdown, options] of [
      ["<div>\n[x](/tmp/a b.png)\n</div>", {}],
      ['<span title="[x](/tmp/a b.png)">hi</span>', { escapeHtml: true }],
      ["`a` \\``` ![x](/tmp/a b.png) ``", {}],
      ["[label\n# heading\n](/tmp/a b.ts)", {}],
      ["[label\n---\n](/tmp/a b.ts)", {}],
      ["[unclosed\\\n\nfoo](/tmp/a b.png)", {}],
    ] as const) {
      expect(wordsHtml(markdown, options)).not.toContain("&#x3C;/tmp/");
    }
    expect(wordsHtml("﻿![x](/tmp/a b.png)")).toContain(`src="/tmp/a%20b.png"`);
    // A failed candidate does not stop a later one from repairing.
    expect(wordsHtml("[label\n# heading\n](/tmp/a b.ts) ![ok](/tmp/c d.png)")).toContain(
      `src="/tmp/c%20d.png"`,
    );

    // Existing links keep their labels and autolinks, and an image inside one still repairs.
    expect(wordsHtml("[![Shot](/tmp/my shot.png)](https://example.test)")).toContain(
      `<a href="https://example.test"><img src="/tmp/my%20shot.png" alt="Shot" data-standalone></a>`,
    );
    expect(wordsHtml("[a <https://example.com> c](/tmp/My Folder/a.ts)")).not.toContain(
      "My%20Folder",
    );

    expect(wordsHtml(String.raw`![x](.\My Folder\(1)\a.png)`)).not.toContain(String.raw`)\a.png`);
  });

  it("supports chunked footnote modes (omit, omit-seeded, only)", () => {
    const chunk0 = toHtml(
      wordsHast("[^a]: .\n[^b]: .\n\nFirst[^a].", {
        ...ASSISTANT,
        extensions: { footnotes: "omit" },
      }),
    );
    expect(chunk0).toContain('href="#user-content-fn-1"');
    expect(chunk0).toContain('id="user-content-user-content-fnref-1"');
    expect(chunk0).not.toContain("data-footnotes");

    const chunk1 = toHtml(
      wordsHast("[^a]: .\n[^b]: .\n\n[^a]\n\nSecond[^b] and repeat[^a].", {
        ...ASSISTANT,
        extensions: { footnotes: "omit-seeded" },
      }),
    );
    expect(chunk1).toContain('href="#user-content-fn-2"');
    expect(chunk1).toContain('id="user-content-user-content-fnref-2"');
    expect(chunk1).toContain('href="#user-content-fn-1"');
    expect(chunk1).toContain('id="user-content-user-content-fnref-1-2"');
    expect(chunk1).not.toContain("data-footnotes");
    expect(chunk1.match(/<p /g)).toHaveLength(1);

    const section = toHtml(
      wordsHast(
        "[^a] [^b] [^a]\n\n[^a]: First note with [^c].\n\n[^b]: Second note.\n\n[^c]: Nested note.",
        {
          ...ASSISTANT,
          extensions: { footnotes: "only" },
        },
      ),
    );
    expect(section).toMatch(/^<section data-footnotes=""/);
    expect(section).toContain("First note with");
    expect(section).toContain("Second note.");
    expect(section).toContain("Nested note.");
    expect(section).toContain('href="#user-content-fnref-1-2"');
    expect(section).toContain('id="user-content-user-content-fn-3"');

    // Only drops a synthetic footnote-only seed paragraph, never an earlier non-seed paragraph.
    const preserved = toHtml(
      wordsHast("[^a]: .\n\n[ ]: pending\n\n[^a]\n\nBody[^a].", {
        ...ASSISTANT,
        extensions: { footnotes: "omit-seeded" },
      }),
    );
    expect(preserved).toContain("[ ]: pending");
    expect(preserved).toContain('id="user-content-user-content-fnref-1-2"');
    expect(preserved).not.toContain('id="user-content-user-content-fnref-1"');
  });
});
