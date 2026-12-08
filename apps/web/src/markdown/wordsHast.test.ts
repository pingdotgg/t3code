import type { Element, Root } from "hast";
import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";
import {
  escapeAsterisksOutsideMath,
  markdownReferenceDefinitions,
  wordsHast,
  type WordsHastOptions,
} from "./wordsHast";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";

const ASSISTANT: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  extensions: {},
};

const wordsHtml = (markdown: string, options: Partial<WordsHastOptions> = {}) =>
  toHtml(wordsHast(markdown, { ...ASSISTANT, ...options }));

// The chat's syntax in the shapes agents and review bots write it, and raw HTML, with the HTML
// remark and the chat's plugins rendered for it before Words replaced them.
const CASES: ReadonlyArray<readonly [markdown: string, html: string]> = [
  [
    "| a | b |\n|:-|-:|\n| `x \\| y` | **2** |\n| 3 |",
    '<table dir="ltr">\n<thead>\n<tr>\n<th align="left">a</th>\n<th align="right">b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td align="left"><code data-inline-code="" dir="ltr">x | y</code></td>\n<td align="right"><strong>2</strong></td>\n</tr>\n<tr>\n<td align="left">3</td>\n<td align="right"></td>\n</tr>\n</tbody>\n</table>',
  ],
  [
    "- [ ] open\n- [x] done\n- [X]   spaced",
    '<ul class="contains-task-list" dir="ltr">\n<li class="task-list-item"><input type="checkbox" disabled> open</li>\n<li class="task-list-item"><input type="checkbox" checked disabled> done</li>\n<li class="task-list-item"><input type="checkbox" checked disabled>   spaced</li>\n</ul>',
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
    "Footnote[^1] and again[^1], unknown[^2].\n\n[^1]: The note\n    continues.",
    '<p dir="ltr">Footnote<sup><a href="#user-content-fn-1" id="user-content-user-content-fnref-1" data-footnote-ref="" aria-describedby="user-content-footnote-label">1</a></sup> and again<sup><a href="#user-content-fn-1" id="user-content-user-content-fnref-1-2" data-footnote-ref="" aria-describedby="user-content-footnote-label">1</a></sup>, unknown[^2].</p>\n<section data-footnotes="" class="footnotes" dir="ltr"><h2 class="sr-only" id="user-content-footnote-label">Footnotes</h2>\n<ol>\n<li id="user-content-user-content-fn-1">\n<p>The note\ncontinues. <a href="#user-content-fnref-1" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩</a> <a href="#user-content-fnref-1-2" data-footnote-backref="" aria-label="Back to reference 1-2" class="data-footnote-backref">↩<sup>2</sup></a></p>\n</li>\n</ol>\n</section>',
  ],
  [
    "> [!NOTE]\n> An alert\n\n> [!warning] lower\n> case",
    '<blockquote data-alert="note" dir="ltr">\n<p>An alert</p>\n</blockquote>\n<blockquote dir="ltr">\n<p>[!warning] lower\ncase</p>\n</blockquote>',
  ],
  [
    "&copy; &#x1F600; &bogus; &#0; \\& *a **b** c*",
    '<p dir="ltr">© 😀 &#x26;bogus; � &#x26; <em>a <strong>b</strong> c</em></p>',
  ],
  [
    "Open [a.ts](./a.ts) and /Users/me/b.ts:3. Run `src/b.ts`.",
    '<p dir="ltr">Open <a href="./a.ts">a.ts</a> and <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="/Users/me/b.ts:3">/Users/me/b.ts:3</a>.</span> Run <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><code data-inline-code="" dir="ltr">src/b.ts</code>.</span></p>',
  ],
  [
    'Read :codex-file-citation[a.ts]{path="src/a.ts" line_range_start="3"} and [x :codex-file-citation[b]{path="b.ts"}](u).',
    '<p dir="ltr">Read <a href="src/a.ts#L3">a.ts</a> and <span class="has-[[data-slot=context-chip-label]]:whitespace-nowrap"><a href="u">x :codex-file-citation[b]{path="b.ts"}</a>.</span></p>',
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
  ["<!-- hidden -->\nVisible <!-- inline --> text", '\n<p dir="ltr">Visible  text</p>'],
  [
    '<custom-tag>kept text</custom-tag> and <a href="javascript:x">bad</a>',
    '<p dir="ltr">kept text and <a>bad</a></p>',
  ],
  [
    "From <A> to <A> keeps /tmp/a.ts",
    '<p dir="ltr">From &#x3C;A> to &#x3C;A> keeps <a href="/tmp/a.ts">/tmp/a.ts</a></p>',
  ],
];

describe("wordsHast", () => {
  it.each(CASES)("renders %j as the remark pipeline did", (markdown, html) => {
    expect(wordsHtml(markdown)).toBe(html);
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

  it("wraps long table tokens so they cannot hold a column open", () => {
    const table = (value: string, label = "name", header = "value") =>
      `| label | ${header} |\n| --- | --- |\n| ${label} | ${value} |`;

    // Long inline code tokens in body and header cells, plus mixed short/long spans.
    expect(wordsHtml(table("`contract_number_sequences`"))).toContain(
      '<code data-inline-code="" dir="ltr"><span data-markdown-wrap-anywhere="">contract_number_sequences</span></code>',
    );
    expect(wordsHtml(table("x", "name", "`contract_number_sequences`"))).toContain(
      '<th><code data-inline-code="" dir="ltr"><span data-markdown-wrap-anywhere="">contract_number_sequences</span></code></th>',
    );
    expect(wordsHtml(table("`fix/table contract_number_sequences`"))).toContain(
      '<code data-inline-code="" dir="ltr">fix/table <span data-markdown-wrap-anywhere="">contract_number_sequences</span></code>',
    );
    // Exact 16-character threshold and long whitespace runs inside inline code.
    expect(wordsHtml(table("`1234567890123456`"))).not.toContain("data-markdown-wrap-anywhere");
    expect(wordsHtml(table("`12345678901234567`"))).toContain(
      '<span data-markdown-wrap-anywhere="">12345678901234567</span>',
    );
    expect(wordsHtml(table("`a                    b`"))).not.toContain(
      "data-markdown-wrap-anywhere",
    );

    // Long path-like and opaque plain-text tokens (POSIX, Windows, Rust ::, dotted, hex hash, >48-char, CJK-adjacent).
    expect(wordsHtml(table("src/components/chat/markdownTableTokens.ts"))).toContain(
      '<span data-markdown-wrap-anywhere="">src/components/chat/markdownTableTokens.ts</span>',
    );
    expect(wordsHtml(table(String.raw`C:\Users\dev\contract_number_sequences\file.ts`))).toContain(
      String.raw`<span data-markdown-wrap-anywhere="">C:\Users\dev\contract_number_sequences\file.ts</span>`,
    );
    expect(wordsHtml(table("crate::orchestration::services::Engine"))).toContain(
      '<span data-markdown-wrap-anywhere="">crate::orchestration::services::Engine</span>',
    );
    expect(wordsHtml(table("org.example.services.ContractNumberSequences"))).toContain(
      '<span data-markdown-wrap-anywhere="">org.example.services.ContractNumberSequences</span>',
    );
    expect(wordsHtml(table("0efff52d0b4c8a324e8f55d99909ab083e3ca929"))).toContain(
      '<span data-markdown-wrap-anywhere="">0efff52d0b4c8a324e8f55d99909ab083e3ca929</span>',
    );
    const opaque = "a".repeat(60);
    expect(wordsHtml(table(opaque))).toContain(
      `<span data-markdown-wrap-anywhere="">${opaque}</span>`,
    );
    expect(
      wordsHtml(table("请查看apps/web/src/components/chat/MarkdownTable.tsx，然后重试")),
    ).toContain(
      '请查看<span data-markdown-wrap-anywhere="">apps/web/src/components/chat/MarkdownTable.tsx</span>，然后重试',
    );
    // Non-external links (mailto, #anchor) wrap long tokens; external web links stay intact for MarkdownExternalLinkContent.
    expect(wordsHtml(table("very.long.email.address@example.com"))).toContain(
      '<a href="mailto:very.long.email.address@example.com"><span data-markdown-wrap-anywhere="">very.long.email.address@example.com</span></a>',
    );
    expect(wordsHtml(table("[contract_number_sequences](#section)"))).toContain(
      '<a href="#section"><span data-markdown-wrap-anywhere="">contract_number_sequences</span></a>',
    );
    expect(wordsHtml(table("[`abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN`](#section)"))).toContain(
      '<a href="#section"><code dir="ltr"><span data-markdown-wrap-anywhere="">abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN</span></code></a>',
    );

    // Short code, CJK/German prose, trailing sentence periods, external links, math, pre, and non-tables stay untouched.
    for (const markdown of [
      table("`fix/table`"),
      table("x", "合同编号序列用于按年份和业务线生成全局唯一单号，并发写入时需要加锁避免冲突。"),
      table("x", "这个A/B测试在v1.2版本发布后用来描述这一行的含义。"),
      table("x", "Donaudampfschifffahrtsgesellschaftskapitän"),
      table("x", "This improves internationalization. Benutzerfreundlichkeit."),
      table(
        "[https://example.com/a/very/long/path/that/keeps/going](https://example.com/a/very/long/path/that/keeps/going)",
      ),
      "Outside tables `contract_number_sequences` and src/components/chat/markdownTableTokens.ts stay untouched.",
    ]) {
      expect(wordsHtml(markdown)).not.toContain("data-markdown-wrap-anywhere");
    }
    expect(
      wordsHtml(table("$x_{contract\\_number\\_sequences} + y = 0$"), { math: true }),
    ).not.toContain("data-markdown-wrap-anywhere");
    expect(
      wordsHtml(
        "<table><tbody><tr><td><pre><code>contract_number_sequences</code></pre></td></tr></tbody></table>",
      ),
    ).not.toContain("data-markdown-wrap-anywhere");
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

    const withInsight = "★ Insight ─────\nInside $x^2$ and\n\n$$\ny = 1\n$$\n─────\n\nAfter $z$.";
    const mathSlices: string[] = [];
    const visitMath = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        const { dataMathStart, dataMathEnd } = child.properties;
        if (typeof dataMathStart === "number" && typeof dataMathEnd === "number") {
          mathSlices.push(withInsight.slice(dataMathStart, dataMathEnd));
        }
        visitMath(child);
      }
    };
    visitMath(wordsHast(withInsight, { ...ASSISTANT, math: true, insights: true }));
    expect(mathSlices).toEqual(["$x^2$", "$$\ny = 1\n$$", "$z$"]);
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

  it.each([["# Title\n[a]: https://x.dev", ["[a]: <https://x.dev>"]]])(
    "finds the reference definitions in %j as Words reads them",
    (markdown, definitions) => {
      expect(markdownReferenceDefinitions(markdown)).toEqual(definitions);
    },
  );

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
