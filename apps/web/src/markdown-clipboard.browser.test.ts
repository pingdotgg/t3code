import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";
import {
  chatMarkdownClipboardPayload,
  restorePastedMarkdownLinks,
  serializeRenderedMarkdownFragment,
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "@t3tools/shared/markdownClipboard";
import { markdownTree, wordsHast } from "./markdown/wordsHast";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [\\[the guide\\]](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
    },
    {
      case: "mailto links whose address has spaces",
      plain: "Email Jane today",
      html: '<p><a href="mailto:Jane Doe &lt;jane@example.com&gt;">Email Jane</a> today</p>',
      expected: "[Email Jane](mailto:Jane%20Doe%20<jane@example.com>) today",
    },
    {
      case: "query-like text outside a pasted link",
      plain: "See https://example.com/api/?view=full",
      html: '<p>See <a href="https://example.com/api/">https://example.com/api/</a>?view=full</p>',
      expected: "See [https://example.com/api/](https://example.com/api/)?view=full",
    },
    {
      case: "bare web addresses that URL normalization rewrites",
      plain:
        "See https://t3.codes, https://de.wikipedia.org/wiki/Straße, https://T3.CODES/docs, https://t3.codes:443/docs, http://t3.codes:80/docs, https://t3.codes?q=1, and https://t3.codes#top.",
      html: '<p>See <a href="https://t3.codes/">https://t3.codes</a>, <a href="https://de.wikipedia.org/wiki/Stra%C3%9Fe">https://de.wikipedia.org/wiki/Straße</a>, <a href="https://t3.codes/docs">https://T3.CODES/docs</a>, <a href="https://t3.codes/docs">https://t3.codes:443/docs</a>, <a href="http://t3.codes/docs">http://t3.codes:80/docs</a>, <a href="https://t3.codes/?q=1">https://t3.codes?q=1</a>, and <a href="https://t3.codes/#top">https://t3.codes#top</a>.</p>',
      expected:
        "See https://t3.codes, https://de.wikipedia.org/wiki/Straße, https://T3.CODES/docs, https://t3.codes:443/docs, http://t3.codes:80/docs, https://t3.codes?q=1, and https://t3.codes#top.",
    },
    {
      case: "links inside a numbered list whose plain text writes the numbers",
      plain: "1. Docs\n2. Site",
      html: '<ol><li><a href="https://example.com/docs">Docs</a></li><li><a href="https://example.com/site">Site</a></li></ol>',
      expected: "1. [Docs](https://example.com/docs)\n2. [Site](https://example.com/site)",
    },
    {
      case: "links inside a bulleted list whose plain text writes the bullets",
      plain: "• Docs\n• Site",
      html: '<ul><li><a href="https://example.com/docs">Docs</a></li><li><a href="https://example.com/site">Site</a></li></ul>',
      expected: "• [Docs](https://example.com/docs)\n• [Site](https://example.com/site)",
    },
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });
});

describe("copying tables with raised and lowered numbers", () => {
  it("keeps 10<sup>9</sup> and H<sub>2</sub>O apart from plain digits in every table copy", () => {
    const root = document.createElement("div");
    const markdown = "| Value | Formula |\n| --- | --- |\n| 10<sup>9</sup> | H<sub>2</sub>O |";
    root.innerHTML = toHtml(
      wordsHast(markdown, {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: {},
      }),
    );
    const table = root.querySelector("table")!;
    expect(serializeTableElementToMarkdown(table)).toContain("| 10⁹ | H₂O |");
    expect(serializeTableElementToCsv(table)).toBe("Value,Formula\n10⁹,H₂O");
    expect(serializeTableElementForChat(table).text).toContain("10⁹    H₂O");
    expect(serializeTableElementToHtml(table)).toContain(">10⁹</td>");
  });
});

describe("copying tables with adjacent inline spans", () => {
  it.each([
    { cell: "<code>src/</code><code>index.ts</code>", text: "src/index.ts" },
    { cell: "**12**__34__", text: "1234" },
    { cell: "<code>src/</code> <code>index.ts</code>", text: "src/ index.ts" },
    { cell: "**12** __34__", text: "12 34" },
  ])("keeps the value of $cell after a Markdown round trip", ({ cell, text }) => {
    const root = document.createElement("div");
    const render = (markdown: string) => {
      root.innerHTML = toHtml(
        wordsHast(markdown, {
          math: false,
          breaks: false,
          escapeHtml: false,
          insights: false,
          extensions: {},
        }),
      );
    };
    render(`| Value |\n| --- |\n| ${cell} |`);
    expect(root.querySelector("td")?.textContent).toBe(text);
    render(serializeTableElementToMarkdown(root.querySelector("table")!));
    expect(root.querySelector("td")?.textContent).toBe(text);
  });
});

describe("copying rendered links", () => {
  it.each([
    { cell: "<ops@example.com>+<admin@example.com>", text: "ops@example.com+admin@example.com" },
    { cell: "<ops@example.com><admin@example.com>", text: "ops@example.comadmin@example.com" },
    {
      cell: "<ops@example.com> + <admin@example.com>",
      text: "ops@example.com + admin@example.com",
    },
    { cell: "<admin@example.com>.team", text: "admin@example.com.team" },
  ])("keeps email destinations in a copied table cell $cell", ({ cell, text }) => {
    const root = document.createElement("div");
    const render = (markdown: string) => {
      root.innerHTML = toHtml(markdownTree(markdown, { singleTilde: false }));
    };
    render(`| Team |\n| --- |\n| ${cell} |`);
    const hrefs = () => [...root.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    const expected = hrefs();
    render(serializeTableElementToMarkdown(root.querySelector("table")!));
    expect(root.querySelector("td")?.textContent).toBe(text);
    expect(hrefs()).toEqual(expected);
  });

  it("keeps query-like text after chat's link wrapper outside the URL", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<p>See <span><a href="https://example.com/api/">https://example.com/api/</a></span>?view=full</p>';
    expect(serializeRenderedMarkdownFragment(container)).toBe(
      "See [https://example.com/api/](https://example.com/api/)?view=full",
    );
  });

  it.each([
    ['<a href="https://example.com/docs">docs</a>', "[docs](https://example.com/docs)"],
    ["<strong>(beta)</strong>", "**(beta)**"],
  ])("keeps adjacent %s outside a copied URL", (html, markdown) => {
    const url = "https://example.com/";
    const container = document.createElement("div");
    container.innerHTML = `<p><a href="${url}">${url}</a>${html}</p>`;
    expect(serializeRenderedMarkdownFragment(container)).toBe(`[${url}](${url})${markdown}`);
  });
});

describe("copying a selection with a diagram at its edge", () => {
  const diagramSource = "```mermaid\ngraph TD\n```";
  it.each([
    ["ends after", "Intro\n\n" + diagramSource],
    ["starts at", diagramSource + "\n\nAfter"],
  ])("keeps the source of a diagram it %s", (edge, expected) => {
    const root = document.createElement("div");
    root.innerHTML = `<p>Intro</p><div data-language="mermaid"><div class="select-none"><button type="button">Copy</button></div><div data-markdown-mermaid="" data-markdown-copy="${diagramSource}"><button type="button"><span><svg></svg></span></button></div></div><p>After</p>`;
    document.body.append(root);
    const diagram = root.querySelector("[data-markdown-mermaid]")!;
    const [intro, after] = root.querySelectorAll("p");
    const range = document.createRange();
    if (edge === "ends after") {
      range.setStart(intro!.firstChild!, 0);
      range.setEnd(diagram, diagram.childNodes.length);
    } else {
      range.setStart(diagram, 0);
      range.setEnd(after!.firstChild!, 5);
    }
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(expected);
    root.remove();
  });
});
