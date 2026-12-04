import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";

import { markdownTree, wordsHast } from "./markdown/wordsHast";
import {
  chatMarkdownClipboardPayload,
  restorePastedMarkdownLinks,
  serializeRenderedMarkdownFragment,
  serializeTableElementToCsv,
  serializeTableElementToMarkdown,
} from "@t3tools/shared/markdownClipboard";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "line breaks within a link",
      plain: "First\nSecond",
      html: '<a href="https://example.com/">First<br>Second</a>',
      expected: "[First](https://example.com/)\n[Second](https://example.com/)",
    },
    {
      case: "a backslash immediately before a link",
      plain: "\\Guide",
      html: '\\<a href="https://example.com/">Guide</a>',
      expected: "\\\\[Guide](https://example.com/)",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [\\[the guide\\]](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "visible labels surrounded by hidden content",
      plain: "Read the guide.",
      html: '<span hidden>Skip</span>Read <a href="https://example.com/guide">the <span style="display: none">hidden </span>guide</a>.',
      expected: "Read [the guide](https://example.com/guide).",
    },
    {
      case: "visible link overrides inside a hidden ancestor",
      plain: "Guide",
      html: '<span style="visibility:hidden">Skip <a style="visibility:visible" href="https://example.com/"><span style="display:none;visibility:visible">Skip </span>Guide</a></span>',
      expected: "[Guide](https://example.com/)",
    },
    {
      case: "destinations without an external link scheme and anchors with no label",
      plain: "Local, unavailable, and !Guide",
      html: '<a href="/local">Local</a>, <a>unavailable</a>, and !<a href="https://example.com/guide">Guide</a><a href="https://example.com/empty"></a>',
      expected: "Local, unavailable, and \\![Guide](https://example.com/guide)",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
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
      case: "URL-shaped labels whose destination differs or cannot autolink bare",
      plain:
        "Check https://t3.codes, https://t3.codes/docs, http://t3.codes, https://T3.CODES/docs., and https://t3.codes/a b.",
      html: '<p>Check <a href="https://example.org/other">https://t3.codes</a>, <a href="https://t3.codes/docs/">https://t3.codes/docs</a>, <a href="https://t3.codes/">http://t3.codes</a>, <a href="https://t3.codes/docs.">https://T3.CODES/docs.</a>, and <a href="https://t3.codes/a%20b">https://t3.codes/a b</a>.</p>',
      expected:
        "Check [https://t3.codes](https://example.org/other), [https://t3.codes/docs](https://t3.codes/docs/), [http://t3.codes](https://t3.codes/), [https://T3.CODES/docs.](https://t3.codes/docs.), and [https://t3.codes/a b](https://t3.codes/a%20b).",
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

describe("copying rendered inline code boundaries", () => {
  it.each([
    { edge: "before", nativeText: "before " },
    { edge: "after", nativeText: " after" },
  ])("copies prose $edge inline code without stray backticks", ({ edge, nativeText }) => {
    const container = document.createElement("div");
    container.innerHTML = "<p>before <code>middle</code> after</p>";
    const paragraph = container.querySelector("p")!;
    const code = paragraph.querySelector("code")!.firstChild!;
    const range = document.createRange();
    if (edge === "before") {
      range.setStart(paragraph.firstChild!, 0);
      range.setEnd(code, 0);
    } else {
      range.setStart(code, 6);
      range.setEnd(paragraph.lastChild!, 6);
    }
    const selection = window.getSelection()!;
    document.body.append(container);
    try {
      selection.removeAllRanges();
      selection.addRange(range);
      expect(selection.toString()).toBe(nativeText);
      expect(chatMarkdownClipboardPayload(selection)?.text).toBe(edge);
    } finally {
      selection.removeAllRanges();
      container.remove();
    }
  });
});

describe("copying rendered Markdown tables", () => {
  it("copies footer rows last, as the table draws them, when tfoot precedes tbody", () => {
    const table = document.createElement("table");
    table.innerHTML =
      "<thead><tr><th>Item</th><th>Cost</th></tr></thead><tfoot><tr><td>Total</td><td>3</td></tr></tfoot><tbody><tr><td>a</td><td>1</td></tr><tr><td>b</td><td>2</td></tr></tbody>";

    expect(serializeTableElementToCsv(table)).toBe("Item,Cost\na,1\nb,2\nTotal,3");
    expect(serializeTableElementToMarkdown(table)).toBe(
      "| Item | Cost |\n| --- | --- |\n| a | 1 |\n| b | 2 |\n| Total | 3 |",
    );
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
