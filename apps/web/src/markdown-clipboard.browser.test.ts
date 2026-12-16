import { describe, expect, it } from "vite-plus/test";
import { toHtml } from "hast-util-to-html";
import { markdownTree, wordsHast } from "./markdown/wordsHast";
import {
  chatMarkdownClipboardPayload,
  restorePastedMarkdownLinks,
  serializeRenderedMarkdownFragment,
  serializeTableElementToCsv,
  serializeTableElementToMarkdown,
} from "./markdown-clipboard";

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
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });

  it("round trips literal entity names in the destination", () => {
    const text = restorePastedMarkdownLinks(
      "Guide",
      '<a href="https://example.com/?q=&amp;copy;">Guide</a>',
    );
    expect(markdownTree(text)).toMatchObject({
      children: [
        {
          tagName: "p",
          children: [{ tagName: "a", properties: { href: "https://example.com/?q=&copy;" } }],
        },
      ],
    });
  });
});

describe("copying rendered Markdown links", () => {
  it.each(["Guide", "https://example.com/?q=&amp;copy;"])(
    "round trips literal entity names in the destination of %s",
    (label) => {
      const container = document.createElement("div");
      container.innerHTML = `<p>See <a href="https://example.com/?q=&amp;copy;">${label}</a> now</p>`;
      const range = document.createRange();
      range.selectNodeContents(container.firstChild!);
      const paragraph = markdownTree(serializeRenderedMarkdownFragment(range.cloneContents()))
        .children[0];
      expect(paragraph).toMatchObject({
        tagName: "p",
        children: [
          { type: "text", value: "See " },
          {
            tagName: "a",
            properties: { href: "https://example.com/?q=&copy;" },
            children: [{ type: "text", value: container.querySelector("a")!.textContent }],
          },
          { type: "text", value: " now" },
        ],
      });
    },
  );

  it("keeps a trailing period in a destination its label repeats exactly", () => {
    const url = "https://example.com/end.";
    const container = document.createElement("div");
    container.innerHTML = `<p><a href="${url}">${url}</a></p>`;
    const range = document.createRange();
    range.selectNodeContents(container.firstChild!);
    const copied = serializeRenderedMarkdownFragment(range.cloneContents());
    const pasted = restorePastedMarkdownLinks(url, container.innerHTML);
    for (const markdown of [copied, pasted]) {
      expect(markdownTree(markdown).children[0]).toMatchObject({
        tagName: "p",
        children: [{ tagName: "a", properties: { href: url } }],
      });
    }
  });

  it.each([
    {
      source: 'abc<a href="https://example.com/"> there </a>friend',
      text: "abc there friend",
      links: [["https://example.com/", " there "]],
    },
    {
      source: "[ label ](https://example.com/)!",
      text: "label !",
      links: [["https://example.com/", " label "]],
    },
    {
      source:
        "Visit[ https://example.com/](https://example.com/)now or[ hi@example.com ](mailto:hi@example.com)today.",
      text: "Visit https://example.com/now or hi@example.com today.",
      links: [
        ["https://example.com/", " https://example.com/"],
        ["mailto:hi@example.com", " hi@example.com "],
      ],
    },
  ])("keeps link edge spaces when copying $source", ({ source, text, links }) => {
    const container = document.createElement("div");
    const renderMarkdown = (markdown: string) => {
      container.innerHTML = toHtml(
        wordsHast(markdown, {
          math: false,
          breaks: false,
          escapeHtml: false,
          insights: false,
          extensions: {},
        }),
      );
      return container.querySelector("p")!;
    };
    const selection = window.getSelection()!;
    document.body.append(container);
    try {
      const paragraph = renderMarkdown(source);
      expect(paragraph.innerText).toBe(text);
      selection.selectAllChildren(paragraph);
      const copied = chatMarkdownClipboardPayload(selection);
      const pasted = renderMarkdown(copied!.text);
      expect(pasted.innerText).toBe(text);
      expect(
        [...pasted.querySelectorAll("a")].map((anchor) => [
          anchor.getAttribute("href"),
          anchor.textContent,
        ]),
      ).toEqual(links);
    } finally {
      selection.removeAllRanges();
      container.remove();
    }
  });
});

describe("copying rendered Markdown tables", () => {
  it("copies footer rows last and preserves columns after a spanning footer cell", () => {
    const table = document.createElement("table");
    table.innerHTML =
      '<thead><tr><th>Item</th><th>Qty</th><th>Cost</th></tr></thead><tfoot><tr><td colspan="2">Total</td><td>9</td></tr></tfoot><tbody><tr><td>a</td><td>2</td><td>4</td></tr><tr><td>b</td><td>1</td><td>5</td></tr></tbody>';

    expect(serializeTableElementToCsv(table)).toBe("Item,Qty,Cost\na,2,4\nb,1,5\nTotal,,9");
    expect(serializeTableElementToMarkdown(table)).toBe(
      "| Item | Qty | Cost |\n| --- | --- | --- |\n| a | 2 | 4 |\n| b | 1 | 5 |\n| Total |  | 9 |",
    );
  });

  it("keeps values past the original header width when Markdown is rendered again", () => {
    const table = document.createElement("table");
    table.innerHTML =
      '<thead><tr><th>Item</th><th>Cost</th></tr></thead><tfoot><tr><td colspan="2">Total</td><td>9</td></tr></tfoot><tbody><tr><td>a</td><td>9</td></tr></tbody>';
    const pasted = document.createElement("div");
    pasted.innerHTML = toHtml(markdownTree(serializeTableElementToMarkdown(table)));
    expect(
      Array.from(pasted.querySelectorAll("tbody tr:last-child td"), (cell) => cell.textContent),
    ).toEqual(["Total", "", "9"]);
  });
});

describe("copying rendered Markdown details", () => {
  it("keeps literal tags in a summary as text", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<div data-markdown-details="" data-markdown-details-open="true"><button data-markdown-details-summary=""><span>Literal &lt;em&gt;example&lt;/em&gt; &amp; more</span></button><div><div data-markdown-details-content=""><p>Body</p></div></div></div>';
    const details = markdownTree(serializeRenderedMarkdownFragment(container)).children.find(
      (node) => node.type === "element",
    );
    const summary =
      details?.type === "element"
        ? details.children.find((node) => node.type === "element")
        : undefined;
    expect(summary?.type === "element" && summary.tagName).toBe("summary");
    expect(summary?.type === "element" && summary.children).toEqual([
      expect.objectContaining({ type: "text", value: "Literal <em>example</em> & more" }),
    ]);
  });
});

describe("copying rendered links", () => {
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
