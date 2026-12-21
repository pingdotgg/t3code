import type { Element, Root } from "hast";
import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { extractMarkdownLinkHrefs, isMarkdownFileLinkLabel } from "@t3tools/shared/markdownLinks";

import {
  decodeMarkdownLinkEscapes,
  renderCodexDirectivesForCopy,
  renderCodexInlineDirectivesAsMarkdown,
} from "./markdownText";
import {
  codexDirectiveSources,
  markdownMathRanges,
  escapeAsterisksOutsideMath,
  markdownReferenceDefinitions,
  markdownTree,
  wordsHast,
  type WordsHastOptions,
} from "./wordsHast";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";

const ASSISTANT: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  questions: true,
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

// The chat's syntax in the shapes agents and review bots write it, and raw HTML, with the HTML
// remark and the chat's plugins rendered for it before Words replaced them.
const CASES: ReadonlyArray<readonly [markdown: string, html: string]> = [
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
    "Wrap each cell in a <td> element.\n\nThen add **rows**.\n\n- one\n- two",
    '<p dir="ltr">Wrap each cell in a  element.</p>\n<p dir="ltr">Then add <strong>rows</strong>.</p>\n<ul dir="ltr">\n<li>one</li>\n<li>two</li>\n</ul>',
  ],
  [
    "Footnote[^1] and again[^1], unknown[^2].\n\n[^1]: The note\n    continues.",
    '<p dir="ltr">Footnote<sup><a href="#user-content-fn-1" id="user-content-user-content-fnref-1" data-footnote-ref="" aria-describedby="user-content-footnote-label">1</a></sup> and again<sup><a href="#user-content-fn-1" id="user-content-user-content-fnref-1-2" data-footnote-ref="" aria-describedby="user-content-footnote-label">1</a></sup>, unknown[^2].</p>\n<section data-footnotes="" class="footnotes" dir="ltr"><h2 class="sr-only" id="user-content-footnote-label">Footnotes</h2>\n<ol>\n<li id="user-content-user-content-fn-1">\n<p>The note\ncontinues. <a href="#user-content-fnref-1" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩</a> <a href="#user-content-fnref-1-2" data-footnote-backref="" aria-label="Back to reference 1-2" class="data-footnote-backref">↩<sup>2</sup></a></p>\n</li>\n</ol>\n</section>',
  ],
  [
    "> [!NOTE]\n> An alert\n\n> [!NOTE]  \n> **Hard** break\n\n> [!NOTE]<br>Raw inline\n\n> [!NOTE]<br />\n> Raw newline\n\n> [!warning] lower\n> case",
    '<blockquote data-alert="note" dir="ltr">\n<p>An alert</p>\n</blockquote>\n<blockquote data-alert="note" dir="ltr">\n<p><strong>Hard</strong> break</p>\n</blockquote>\n<blockquote dir="ltr">\n<p>[!NOTE]<br>Raw inline</p>\n</blockquote>\n<blockquote dir="ltr">\n<p>[!NOTE]<br>\nRaw newline</p>\n</blockquote>\n<blockquote dir="ltr">\n<p>[!warning] lower\ncase</p>\n</blockquote>',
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
    "[.gitignore](.gitignore:3) and [README.md](README.md:3) and [report](file:2026/report.md)",
    '<p dir="ltr"><a href="./.gitignore:3">.gitignore</a> and <a href="./README.md:3">README.md</a> and <a href="file:2026/report.md">report</a></p>',
  ],
  [
    "[a.ts](src\\a.ts:3) and [notes](~\\work\\notes.md:3) and [share](\\\\\\\\host\\share\\a.ts:3) and [n](notes%5C100%.md:3)",
    '<p dir="ltr"><a href="src/a.ts:3">a.ts</a> and <a href="~/work/notes.md:3">notes</a> and <a href="./%5C%5Chost%5Cshare%5Ca.ts:3">share</a> and <a href="./notes%5C100%.md:3">n</a></p>',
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
    '<p dir="ltr"><a href="file:///C:/work/a.ts">file</a> and <a href="file:///C:/Users/me/.t3/shot.png" data-bare-drive-path="">C:\\Users\\me\\.t3\\shot.png</a> and *kept*</p>',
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
    '<p><picture><img src="l.png" alt="x" data-dark-src="d.png" data-light-src="l.png"></picture></p>',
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
  [
    "Changed **`a.ts`**: and *[b.ts](/b.ts)*, done",
    '<p dir="ltr">Changed <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><strong><code data-inline-code="" dir="ltr">a.ts</code></strong>:</span> and <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><em><a href="/b.ts">b.ts</a></em>,</span> done</p>',
  ],
  [
    "**Moved it into `src/retry.ts`**.",
    '<p dir="ltr"><strong>Moved it into <code data-inline-code="" dir="ltr">src/retry.ts</code></strong>.</p>',
  ],
  [
    "See „`a.ts`“ and «`b.ts`» now",
    '<p dir="ltr">See „<span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><code data-inline-code="" dir="ltr">a.ts</code>“</span> and «<span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><code data-inline-code="" dir="ltr">b.ts</code>»</span> now</p>',
  ],
  [
    "From <A> to <A> keeps /tmp/a.ts",
    '<p dir="ltr">From &#x3C;A> to &#x3C;A> keeps <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
  [
    'Open <a href="docs/safe.md" HREF="/etc/passwd">the guide</a>',
    '<p dir="ltr">Open <a href="docs/safe.md">the guide</a></p>',
  ],
  [
    "<dl><dt>Name</dt><dt>الاسم</dt><dt>العمر</dt><dd>ID</dd><dd>السن</dd><dd>المدينة</dd></dl>",
    '<dl dir="rtl"><dt>Name</dt><dt>الاسم</dt><dt>العمر</dt><dd>ID</dd><dd>السن</dd><dd>المدينة</dd></dl>',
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

  it("keeps IPv6 host brackets in Markdown links and autolinks without decoding the path or query", () => {
    expect(wordsHtml("[Preview](http://[::1]:5173/)")).toContain('href="http://[::1]:5173/"');
    expect(wordsHtml("<https://[2001:db8::1]/a[b]?q=%5Bx%5D>")).toContain(
      'href="https://[2001:db8::1]/a%5Bb%5D?q=%5Bx%5D"',
    );
    expect(wordsHtml("[other](https://[::1]@example.test/)")).toContain(
      'href="https://%5B::1%5D@example.test/"',
    );
    expect(wordsHtml("[invalid](http://[dead:beef]/)")).toContain('href="http://%5Bdead:beef%5D/"');
  });

  it("keeps an escaped warning marker literal and ordinary warnings tagged", () => {
    expect(wordsHtml("> \\[!WARNING\\]\n> Body text.")).toBe(
      '<blockquote dir="ltr">\n<p>[!WARNING]\nBody text.</p>\n</blockquote>',
    );
    expect(wordsHtml("> [!WARNING]\n> Body text.")).toBe(
      '<blockquote data-alert="warning" dir="ltr">\n<p>Body text.</p>\n</blockquote>',
    );
    // An escaped example in a list's code, or a quote earlier in the list, shifts no other quote.
    expect(wordsHtml("- ```md\n  > \\[!WARNING\\]\n  ```\n\n> [!WARNING]\n> Real")).toContain(
      'data-alert="warning"',
    );
    expect(wordsHtml("- > ordinary\n- > &#91;!WARNING&#93;\n  > Literal")).not.toContain(
      "data-alert",
    );
  });

  it.each([
    [
      "<dl><dt>T1<dd>D1<dt>T2<dd>D2</dl>",
      '<dl dir="ltr"><dt>T1</dt><dd>D1</dd><dt>T2</dt><dd>D2</dd></dl>',
    ],
    [
      "<dl><dt>Outer<dd><dl><dt>Inner<dd>InnerDef</dl><dt>Next<dd>NextDef</dl>",
      '<dl dir="ltr"><dt>Outer</dt><dd><dl><dt>Inner</dt><dd>InnerDef</dd></dl></dd><dt>Next</dt><dd>NextDef</dd></dl>',
    ],
  ])("closes list items at the next item in %j", (markdown, html) => {
    expect(wordsHtml(markdown)).toBe(html);
  });

  it.each([
    [
      "<table><tr><td>a<td>b<tr><td>c<td>d</table>",
      '<table dir="ltr"><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>',
    ],
    [
      "<table><tr><th>Name<th>Role<tr><td><table><tr><td>x<td>y</table><td>Lead</table>",
      '<table dir="ltr"><tbody><tr><th>Name</th><th>Role</th></tr><tr><td><table><tbody><tr><td>x</td><td>y</td></tr></tbody></table></td><td>Lead</td></tr></tbody></table>',
    ],
    [
      "<table><thead><tr><th>a<th>b<tbody><tr><td>1<td>2<tfoot><tr><td>3<td>4</table>",
      '<table dir="ltr"><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody><tfoot><tr><td>3</td><td>4</td></tr></tfoot></table>',
    ],
    [
      "<table><tr><th>a<th>b<tbody><tr><td>1<td>2</table>",
      '<table dir="ltr"><tbody><tr><th>a</th><th>b</th></tr></tbody><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
    ],
    [
      "<table><caption><b>Title<tr><td>1<td>2</table>",
      '<table dir="ltr"><b>Title</b><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
    ],
    [
      "<table><tr><td>1<caption>Title</caption></table>",
      '<table dir="ltr"><tbody><tr><td>1</td></tr></tbody>Title</table>',
    ],
  ])("closes table cells, rows and sections at the next one in %j", (markdown, html) => {
    expect(wordsHtml(markdown)).toBe(html);
  });

  it.each([
    [
      "<ruby>漢<rp>(<rt>kan<rp>)</ruby>",
      '<p dir="ltr"><ruby>漢<rp>(</rp><rt>kan</rt><rp>)</rp></ruby></p>',
    ],
    [
      "<ruby>東<rt>とう<rb>京<rt>きょう</ruby>",
      '<p dir="ltr"><ruby>東<rt>とう</rt>京<rt>きょう</rt></ruby></p>',
    ],
  ])("closes ruby readings and brackets at the next one in %j", (markdown, html) => {
    expect(wordsHtml(markdown)).toBe(html);
  });

  it.each([
    '<SVG width="16"><circle r="4"/></SVG> Status\n\n- [x] done\n- [ ] open\n\n<ul><li>one<li>two</ul>',
    '<p align="center"><Svg height="20"></Svg></p>\n\n<table><tr><td>a<td>b<tr><td>c<td>d</table>',
  ])("reads an svg tag name in any case, as an HTML parser does: %j", (markdown) => {
    expect(wordsHtml(markdown)).toBe(wordsHtml(markdown.replace(/svg/gi, "svg")));
  });

  it.each([
    [
      "<p align=center><img src=https://img.shields.io/badge/ci-passing-green?style=flat alt=CI></p>",
      '<p align="center"><img src="https://img.shields.io/badge/ci-passing-green?style=flat" alt="CI"></p>',
    ],
    [
      "<div><a href=https://example.com/runs?status=failed>Failed runs</a></div>",
      '<div><a href="https://example.com/runs?status=failed">Failed runs</a></div>',
    ],
  ])(
    "reads an unquoted attribute value with = as an HTML parser does in %j",
    (unquoted, quoted) => {
      expect(wordsHtml(unquoted)).toBe(wordsHtml(quoted));
    },
  );

  it.each([
    [
      '<p align="center">\n<img src="https://x.dev/logo.png" width="120" / >\n</p>',
      '<p align="center">\n<img src="https://x.dev/logo.png" width="120">\n</p>',
    ],
    [
      '<p align="center"><img src="https://x.dev/logo.png"width="120"></p>',
      '<p align="center"><img src="https://x.dev/logo.png" width="120"></p>',
    ],
  ])("reads the attributes of %j as an HTML parser does", (markdown, spaced) => {
    expect(wordsHtml(markdown)).toBe(wordsHtml(spaced));
  });

  it.each([
    ["<h2>Install</h3>\n\nRun the script.", "<h2>Install</h2>\n\nRun the script."],
    [
      '<div><h1 align="center">Project</h2>\n<p>Fast notes.</p></div>',
      '<div><h1 align="center">Project</h1>\n<p>Fast notes.</p></div>',
    ],
  ])(
    "closes a heading at any heading end tag in %j, as an HTML parser does",
    (markdown, closed) => {
      expect(wordsHtml(markdown)).toBe(wordsHtml(closed));
    },
  );

  it.each([
    [
      "<h1>Project<h2>Install</h2>\n\nRun the script.",
      "<h1>Project</h1><h2>Install</h2>\n\nRun the script.",
    ],
    [
      '<div><h2 align="center">Notes<h3>Fast</h3></div>\n\nBody.',
      '<div><h2 align="center">Notes</h2><h3>Fast</h3></div>\n\nBody.',
    ],
  ])(
    "closes an open heading at the next heading start tag in %j, as an HTML parser does",
    (markdown, closed) => {
      expect(wordsHtml(markdown)).toBe(wordsHtml(closed));
    },
  );

  it.each([
    ["Line one</br>line two", "Line one<br>line two"],
    ['<p>Fast</br class="x">notes</p>', "<p>Fast<br>notes</p>"],
  ])("reads a </br> end tag in %j as a line break, as an HTML parser does", (markdown, opened) => {
    expect(wordsHtml(markdown)).toBe(wordsHtml(opened));
  });

  it("breaks soft lines as remark-breaks did", () => {
    const markdown = "one\ntwo **three\nfour**\n\n- item\n  next\n  - sub\n\n```\nkept\nlines\n```";
    expect(wordsHtml(markdown, { breaks: true })).toBe(
      '<p dir="ltr">one<br>\ntwo <strong>three<br>\nfour</strong></p>\n<ul dir="ltr">\n<li>item<br>\nnext\n<ul>\n<li>sub</li>\n</ul>\n</li>\n</ul>\n<pre><code>kept\nlines\n</code></pre>',
    );
    // An underlined heading written over two lines keeps both, as remark-breaks broke them.
    expect(wordsHtml("Plan for today\nthen tomorrow\n===", { breaks: true })).toBe(
      '<h1 id="user-content-plan-for-todaythen-tomorrow" dir="ltr">Plan for today<br>\nthen tomorrow</h1>',
    );
    // A heading tag named in code leaves the heading Markdown, raw HTML escaped or not.
    for (const escapeHtml of [false, true]) {
      expect(
        wordsHtml("Plan for today\nthen tomorrow\n===\n\nUse `<h2>` here.", {
          breaks: true,
          escapeHtml,
        }),
      ).toContain("Plan for today<br>");
    }
    // Without breaks a heading keeps main's lines, images included.
    expect(wordsHtml("Caption\n![x](u)\n===")).not.toContain("<br>");
    // A raw HTML heading keeps its lines as written.
    expect(wordsHtml("<div>\n<h2>\n  Summary\n</h2>\n</div>", { breaks: true })).toBe(
      '<div dir="ltr">\n<h2 id="user-content-summary">\n  Summary\n</h2>\n</div>',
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
    const markdown =
      "é [a](u)\n\n- [ ] task <input type=checkbox> QA\n\n```sh\nls\n```\n\n-      [b](./b.ts)";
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
    expect(slices).toEqual([
      "[a](u)",
      "- [ ] task <input type=checkbox> QA",
      "[ ]",
      "```sh\nls\n```",
      "-      [b](./b.ts)",
    ]);

    const withInsight =
      "★ Insight ─────\nInside $x^2$ and\n\n$$\ny = 1\n$$\n─────\n\nAfter [a/$b.ts](/r/a/$b.ts) and $z$.";
    const mathSlices: string[] = [];
    const visitMath = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "svg" && child.position) {
          mathSlices.push(
            withInsight.slice(child.position.start.offset, child.position.end.offset),
          );
        }
        visitMath(child);
      }
    };
    visitMath(wordsHast(withInsight, { ...ASSISTANT, math: true, insights: true }));
    expect(mathSlices).toEqual(["$x^2$", "$$\ny = 1\n$$", "$z$"]);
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

  it("drops the line ending right after a raw HTML <pre>, as an HTML parser does", () => {
    const preText = (markdown: string) => {
      const pre = wordsHast(markdown, ASSISTANT).children.find(
        (node): node is Element => node.type === "element" && node.tagName === "pre",
      );
      return pre?.children.map((node) => (node.type === "text" ? node.value : "")).join("");
    };
    expect(preText("<pre>\n$ npm install\n</pre>")).toBe("$ npm install\n");
    expect(preText("<pre>\r\n$ npm install\r\n</pre>")).toBe("$ npm install\n");
    expect(preText("<pre>\n\nafter a blank line\n</pre>")).toBe("\nafter a blank line\n");
    expect(preText("<pre>  kept indent\n</pre>")).toBe("  kept indent\n");
  });

  it("shows raw HTML as its text when asked", () => {
    expect(wordsHtml("a <b>x</b> and <https://a.dev>", { escapeHtml: true })).toBe(
      '<p dir="ltr">a &#x3C;b>x&#x3C;/b> and <a href="https://a.dev">https://a.dev</a></p>',
    );
  });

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

  it("flattens a subagent result to one line without losing literal text", () => {
    const preview = (markdown: string) =>
      wordsHtml(markdown, {
        extensions: { preview: { fallback: "fallback", maxLength: 2_048, html: "text" } },
      });
    expect(preview("## Done\n**Result:** fixed _all_ of `snake_case`\n- one\n- two")).toBe(
      "Done Result: fixed all of snake_case one two",
    );
    expect(preview("The parser treats # as a comment marker.")).toBe(
      "The parser treats # as a comment marker.",
    );
    expect(preview("**Added** `__init__.py` under `src/**/*.ts`, see issue #12")).toBe(
      "Added __init__.py under src/**/*.ts, see issue #12",
    );
    expect(preview("Fixed <Button> in <div>x</div>")).toBe(
      "Fixed &#x3C;Button> in &#x3C;div>x&#x3C;/div>",
    );
    expect(preview("---")).toBe("fallback");
  });

  it("keeps escaped asterisks literal in a preview without touching formulas", () => {
    const options = {
      math: true,
      extensions: { preview: { fallback: "Thinking", maxLength: 120 } },
    };
    const plain = "Compare **/foo/**, build\\** and 2**3 * 4.";
    expect(wordsHtml(plain, options)).not.toBe(plain);
    expect(wordsHtml(escapeAsterisksOutsideMath(plain), options)).toBe(plain);
    for (const text of ["Compare build\\** and dist\\** now.", "path\\\\*glob"]) {
      expect(wordsHtml(escapeAsterisksOutsideMath(text), options)).toBe(text);
    }
    expect(wordsHtml(escapeAsterisksOutsideMath("**x** $a*b$"), options)).toMatch(
      /^\*\*x\*\* <span[^>]* data-markdown-math="inline"[^>]*><svg [^>]*aria-label="a\*b"/,
    );
  });

  it("makes a saved file's Markdown inert", () => {
    expect(
      wordsHtml(
        "[a](https://x.dev) ![b](https://x.dev/i.png) `c` <img src=y> [**d** e](f)\n\n```mermaid\nA\n```",
        {
          extensions: { inert: true },
        },
      ),
    ).toBe(
      '<p dir="ltr">a b c  <strong>d</strong> e</p>\n<pre><code class="language-text">A\n</code></pre>',
    );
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
    const html = wordsHtml(
      "See #12 and `#13`.\n\n![shot](/api/attachments/1) [log](/api/attachments/2)",
      {
        extensions: {
          changeRequest: { provider: "github", url: "https://forge.dev/o/r/pull/1", autolinks },
        },
      },
    );
    expect(html).toContain(
      '<a href="https://forge.dev/o/r/pull/12" data-pull-request-autolink="reference">#12</a>',
    );
    expect(html).toContain('<code data-inline-code="" dir="ltr">#13</code>');
    expect(html).toContain('src="https://forge.dev/api/attachments/1"');
    expect(html).toContain('href="https://forge.dev/api/attachments/2"');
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
    // A heading slugs math from its TeX, so links GitHub would write still reach it.
    expect(wordsHtml("## Energy $E=mc^2$", { math: true })).toContain(
      'id="user-content-energy-emc2"',
    );
    for (const [source, expected] of [
      ["$x^2$", '<p dir="ltr">$x^2$</p>'],
      ["$$\n\\frac{a}{b}\n$$", '<p dir="ltr">$$\n\\frac{a}{b}\n$$</p>'],
      ["\\(x^2\\)", '<p dir="ltr">(x^2)</p>'],
      ["\\[x^2\\]", '<p dir="ltr">[x^2]</p>'],
      ["```math\nx^2\n```", '<pre><code class="language-math">x^2\n</code></pre>'],
    ] as const) {
      expect(wordsHtml(source, { math: true })).toContain("<svg ");
      const userHtml = wordsHtml(source, { math: true, extensions: { userMessage: true } });
      expect(userHtml).toBe(expected);
      expect(userHtml).toBe(wordsHtml(source, { extensions: { userMessage: true } }));
    }
  });

  it("keeps a change request's backslash-escaped brackets as text, as its forge does", () => {
    const changeRequest = {
      provider: "github",
      url: "https://github.com/o/r/pull/1",
      autolinks: null,
    } as const;
    const html = wordsHtml("- [T-1](https://x.dev/T-1) - \\[Endpoint MFE\\] text, \\(foo bar\\)", {
      math: true,
      extensions: { changeRequest },
    });
    expect(html).not.toContain("<svg ");
    expect(html).toContain("[Endpoint MFE] text, (foo bar)");
    expect(wordsHtml("$x^2$", { math: true, extensions: { changeRequest } })).toContain("<svg ");
  });

  it("resolves an issue's GitLab uploads on its project and still typesets its math", () => {
    const upload = `/uploads/${"0".repeat(32)}/shot.png`;
    const html = wordsHtml(`![shot](${upload}) \\(x^2\\)`, {
      math: true,
      extensions: {
        mediaPage: { provider: "gitlab", url: "https://gitlab.example.com/group/app/-/issues/3" },
      },
    });
    expect(html).toContain(`src="https://gitlab.example.com/group/app${upload}"`);
    expect(html).toContain("<svg ");
  });

  it.each([
    "Edit [$verify-pr](/skills/verify-pr/SKILL.md:6) and [$fixup-external](/skills/fixup-external/SKILL.md:6).",
    "Pay $5 for [page.ts](src/(app)/$id/page.ts).",
    "Pay $5 for [\\_app.$id.tsx](/repo/_app.%24id.tsx).",
    "Open [route.$org.{-$tab}.tsx](/repo/route.$org.{-$tab}.tsx).",
    "Open [$org-$repo.ts](/repo/%24org-%24repo.ts:6).",
    "| Skill | Route |\n| --- | --- |\n| [$deploy](/deploy/SKILL.md) | [page.ts](/r/$id/page.ts) |",
  ])("keeps links identical with math on or off in %s", (source) => {
    const plain = wordsHtml(source);
    expect(plain).toContain("<a href=");
    expect(wordsHtml(source, { math: true })).toBe(plain);
    expect(markdownMathRanges(source)).toEqual([]);
  });

  it.each([
    [
      "Pay $5 for [routes/$id/[slug].tsx](/r/routes/$id/[slug].tsx).",
      '<a href="/r/routes/$id/%5Bslug%5D.tsx">routes/$id/[slug].tsx</a>',
    ],
    [
      "Pay $5 for [src/$org/[draft(v2].md](<src/$org/[draft(v2].md>).",
      '<a href="src/$org/%5Bdraft(v2%5D.md">src/$org/[draft(v2].md</a>',
    ],
  ])("preserves the nested file link in %s", (source, link) => {
    const html = wordsHtml(source, { math: true });
    expect(html).toContain(link);
    expect(html).toBe(wordsHtml(source));
    expect(markdownMathRanges(source)).toEqual([]);
  });

  it("keeps a long inline file link after a price", () => {
    const path = `src/$org/${"segment/".repeat(150)}page.ts`;
    const source = `Pay $5 for [${path}](${path})`;
    expect(wordsHtml(source, { math: true })).toContain(`Pay $5 for <a href="${path}">${path}</a>`);
    expect(markdownMathRanges(source)).toEqual([]);
  });

  it("still renders math after a paragraph of unclosed TeX delimiters", () => {
    const unclosed = Array.from({ length: 2000 }, (_, index) => `\\(${index}`).join(" ");
    const source = `${unclosed}\n\nLater \\(x\\) and \\[y\\] math.`;
    const html = wordsHtml(source, { math: true });
    expect(html.slice(html.lastIndexOf("<p"))).toMatch(
      /Later <span [^>]*data-markdown-math="inline"/,
    );
    expect(html.match(/<svg /g)).toHaveLength(2);
  });

  it("preserves linked and adjacent formulas after a price and a file link", () => {
    const source =
      "Pay $5 for [$org-$repo.ts](/r/$org-$repo.ts), then see [$[0,1)$](/r/$id.ts) and $[a,b](x)$.";
    const html = wordsHtml(source, { math: true });
    expect(html).toContain('<a href="/r/$org-$repo.ts">$org-$repo.ts</a>');
    expect(html).toContain('<a href="/r/$id.ts">');
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(markdownMathRanges(source).map(({ start, end }) => source.slice(start, end))).toEqual([
      "$[0,1)$",
      "$[a,b](x)$",
    ]);
  });

  it("keeps prose direction separate from inline math", () => {
    const dir = (source: string) =>
      /^<\w+[^>]* dir="(\w+)"/.exec(wordsHtml(source, { math: true }))?.[1];
    expect(dir("المتغيرات $a$، $b$، $c$")).toBe("rtl");
    expect(dir("- المتغيرات: $a$، $b$، $c$\n- القيم: $x$، $y$، $z$")).toBe("rtl");
    expect(dir("> الصيغة:\n>\n> $$\\text{total cost} = \\text{base price}$$")).toBe("ltr");
    expect(dir("$x$")).toBe("ltr");
    expect(dir("١٠ - $x$ = ٧؟")).toBe("ltr");
  });

  it.each([
    ["> مرحبا بالعالم\n>\n> $$\\sqrt{x+1} + \\frac{a}{b}$$", "rtl"],
    ["$$\n\\text{שלום} + x\n$$", "ltr"],
  ])("isolates display math left to right in %j", (source, blockDir) => {
    const hast = wordsHast(source, { ...ASSISTANT, math: true });
    const block = hast.children.find((node): node is Element => node.type === "element")!;
    expect(block.properties.dir).toBe(blockDir);
    const mathDirs: Array<unknown> = [];
    const visit = (node: Element) => {
      if (node.properties.dataMarkdownMath === "display") mathDirs.push(node.properties.dir);
      for (const child of node.children) if (child.type === "element") visit(child);
    };
    visit(block);
    expect(mathDirs).toEqual(["ltr"]);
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
    [
      "First<br>Second\nThird",
      '<p dir="ltr">First<br>Second\nThird</p>',
      '<p dir="ltr">First<br>Second<br>\nThird</p>',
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

  it("renders a Codex question block without its delimiters", () => {
    const html = wordsHtml(
      ":::question_for_user{recommend=1}\n\n### How often?\n\n1. **Weekly**\n   _Every Friday._\n\n2. **Monthly**\n   _At the end of each month._\n\n:::",
    );
    expect(html).toContain("How often?</h3>");
    expect(html).toContain("<strong>Weekly</strong>");
    expect(html).not.toContain(":::");
  });

  it("keeps a Codex question block as written outside an agent's reply", () => {
    const comment = ":::question_for_user{recommend=1}\n\nHow often?\n\n:::";
    const { questions: _, ...options } = ASSISTANT;
    expect(toHtml(wordsHast(comment, options))).toContain(":::question_for_user{recommend=1}");
    expect(wordsHtml(comment, { questions: false })).toContain(":::question_for_user");
  });

  it("loosens a list for the wide items after a directive becomes a paragraph", () => {
    expect(wordsHtml("-      one\n-      two\n- ::artifact-template{}\n-      three")).toBe(
      '<ul dir="ltr">\n<li>one</li>\n<li>two</li>\n<li>\n<p>::artifact-template{}</p>\n</li>\n<li>\n<p>three</p>\n</li>\n</ul>',
    );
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
      ":codex-followup[read [a.ts](<a.ts>)] end",
    ],
  ])("copies nested directives without losing surrounding text: %s", (markdown, expected) => {
    expect(renderCodexDirectivesForCopy(markdown)).toBe(expected);
    expect(renderCodexInlineDirectivesAsMarkdown(markdown)).toBe(expected);
  });

  it.each([
    ["# Title\n[a]: https://x.dev", ["[a]: <https://x.dev>"]],
    ["\uFEFF[docs]: https://example.com/guide", ["[docs]: <https://example.com/guide>"]],
    ["intro\n\n\uFEFF[docs]: https://example.com/guide", []],
    ['> [a]:\n> https://x.dev "The\n> guide"', ['[a]: <https://x.dev> "The guide"']],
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

// The chunked file preview collects footnote references itself; they must match what Words links.
describe("chunked footnote references", () => {
  it.each([
    ["a newline-opened $$ whose closer carries text", "$$\nx [^hidden]\n$$ text [^note]"],
    ["multiline $$ math whose closer carries text", "$$x [^hidden]\ny$$ text [^note]"],
  ])("match the rendered document: %s", (_name, body) => {
    const text = `${body}\n\n${"filler paragraph text.\n\n".repeat(200)}See[^note].\n\n[^hidden]: hidden\n[^note]: note\n`;
    const html = wordsHtml(text, { math: true });
    const labels = new Map(
      Array.from(html.matchAll(/id="user-content-user-content-fn-(\d+)">\s*<p>(\w+)/g), (m) => [
        m[1],
        m[2],
      ]),
    );
    const rendered = Array.from(html.matchAll(/href="#user-content-fn-(\d+)"/g), (m) =>
      labels.get(m[1]),
    );
    expect(splitMarkdown(text).footnotes?.chunkRefs.flat()).toEqual(rendered);
  });
});
