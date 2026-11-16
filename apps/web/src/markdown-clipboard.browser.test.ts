import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";
import { chatMarkdownClipboardPayload, restorePastedMarkdownLinks, serializeRenderedMarkdownFragment, serializeTableElementForChat, serializeTableElementToCsv, serializeTableElementToHtml, serializeTableElementToMarkdown } from "@t2code/shared/markdownClipboard";
import { markdownTree, wordsHast } from "./markdown/wordsHast";
import { serializeTableElementToCsv, serializeTableElementToMarkdown } from "./markdown-clipboard";

it("keeps checkbox states as text in the rich copy", () => {
  const root = document.createElement("div");
  root.innerHTML = `<ul><li><input type="checkbox" checked disabled> Ship</li><li><p><input type="checkbox"> Test</p></li></ul>
    <table><tbody><tr><td><input type="checkbox"></td></tr></tbody></table>
    <input type="checkbox" aria-hidden="true"><input type="text">`;
  document.body.append(root);
  try {
    const selection = window.getSelection()!;
    const copied = () => {
      const payload = chatMarkdownClipboardPayload(selection)!;
      const { body } = new DOMParser().parseFromString(payload.html, "text/html");
      expect(body.querySelector("input")).toBeNull();
      return {
        text: payload.text,
        items: [...body.querySelectorAll("li")].map((item) => item.textContent),
        markers: body.textContent?.match(/\[[x ]\]/g),
      };
    };
    selection.selectAllChildren(root);
    const whole = copied();
    expect(whole.items).toEqual(["[x] Ship", "[ ] Test"]);
    expect(whole.markers).toEqual(["[x]", "[ ]", "[ ]"]);

    // Starting after a checkbox restores it in front of the item's text.
    const [ship, test] = root.querySelectorAll("li");
    selection.setBaseAndExtent(ship!.lastChild!, 1, test!.querySelector("p")!.lastChild!, 5);
    const partial = copied();
    expect(partial.text).toBe("- [x] Ship\n- [ ] Test");
    expect(partial.items).toEqual(["[x] Ship", "[ ] Test"]);
  } finally {
    root.remove();
  }
});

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
        "See https://t2.codes, https://de.wikipedia.org/wiki/Straße, https://T2.CODES/docs, https://t2.codes:443/docs, http://t2.codes:80/docs, https://t2.codes?q=1, and https://t2.codes#top.",
      html: '<p>See <a href="https://t2.codes/">https://t2.codes</a>, <a href="https://de.wikipedia.org/wiki/Stra%C3%9Fe">https://de.wikipedia.org/wiki/Straße</a>, <a href="https://t2.codes/docs">https://T2.CODES/docs</a>, <a href="https://t2.codes/docs">https://t2.codes:443/docs</a>, <a href="http://t2.codes/docs">http://t2.codes:80/docs</a>, <a href="https://t2.codes/?q=1">https://t2.codes?q=1</a>, and <a href="https://t2.codes/#top">https://t2.codes#top</a>.</p>',
      expected:
        "See https://t2.codes, https://de.wikipedia.org/wiki/Straße, https://T2.CODES/docs, https://t2.codes:443/docs, http://t2.codes:80/docs, https://t2.codes?q=1, and https://t2.codes#top.",
    },
    {
      case: "URL-shaped labels whose destination differs or cannot autolink bare",
      plain:
        "Check https://t2.codes, https://t2.codes/docs, http://t2.codes, https://T2.CODES/docs., and https://t2.codes/a b.",
      html: '<p>Check <a href="https://example.org/other">https://t2.codes</a>, <a href="https://t2.codes/docs/">https://t2.codes/docs</a>, <a href="https://t2.codes/">http://t2.codes</a>, <a href="https://t2.codes/docs.">https://T2.CODES/docs.</a>, and <a href="https://t2.codes/a%20b">https://t2.codes/a b</a>.</p>',
      expected:
        "Check [https://t2.codes](https://example.org/other), [https://t2.codes/docs](https://t2.codes/docs/), [http://t2.codes](https://t2.codes/), [https://T2.CODES/docs.](https://t2.codes/docs.), and [https://t2.codes/a b](https://t2.codes/a%20b).",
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
    {
      case: "links beside SVG metadata and icon-only anchors",
      plain: "Read the docs",
      html: '<p>Read the <a href="https://example.com/icon"><svg><title>Edit</title></svg></a><a href="https://example.com/docs">docs<svg><title>External link</title><desc>Opens in new tab</desc><metadata>rdf</metadata><path d="M0 0"/></svg></a></p>',
      expected: "Read the [docs](https://example.com/docs)",
    },
    {
      case: "links in full-document HTML with title and noscript",
      plain: "See Docs",
      html: '<html><head><title>Page Title</title></head><body>See <a href="https://example.com/docs">Docs</a><noscript><a href="https://example.com/js">Enable JS</a></noscript></body></html>',
      expected: "See [Docs](https://example.com/docs)",
    },
    {
      case: "links beside an HTML title the page displays",
      plain: "See Docs",
      html: '<style>title.shown{display:inline}</style><div><title class="shown">See</title> <a href="https://example.com/docs">Docs</a></div>',
      expected: "See [Docs](https://example.com/docs)",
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

  it("keeps ion charges such as Ca<sup>2+</sup> and Na<sup>+</sup> raised when copied", () => {
    const root = document.createElement("div");
    const markdown =
      "Ca<sup>2+</sup>, Na<sup>+</sup>, Cl<sup>-</sup> and SO<sub>4</sub><sup>2-</sup>";
    root.innerHTML = toHtml(
      wordsHast(markdown, {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: {},
      }),
    );
    expect(serializeRenderedMarkdownFragment(root)).toBe("Ca²⁺, Na⁺, Cl⁻ and SO₄²⁻");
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
