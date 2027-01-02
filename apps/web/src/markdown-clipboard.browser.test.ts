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

it("keeps <br> line breaks in a partial selection inside preformatted code", () => {
  const pre = document.createElement("pre");
  pre.innerHTML = "<code><span>npm install  <br></span><b>\tnpm test\n</b></code>";
  document.body.append(pre);
  try {
    const selection = window.getSelection()!;
    const first = pre.querySelector("span")!.firstChild!;
    const last = pre.querySelector("b")!.firstChild!;
    selection.setBaseAndExtent(first, 4, last, 4);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("install  \n\tnpm");
  } finally {
    pre.remove();
  }
});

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

it.each(["- [x] **Parent**\n  - Child\n- Next", "- [x] Parent\n\n  - Child\n- Next"])(
  "copies the parent task marker of %j only with its label",
  (source) => {
    const root = document.createElement("div");
    root.innerHTML = toHtml(
      wordsHast(source, {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: {},
      }),
    );
    document.body.append(root);
    try {
      const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const textNode = (text: string) => {
        while (texts.nextNode()) {
          const node = texts.currentNode as Text;
          if (node.data.includes(text)) return node;
        }
        throw new Error(`No text node contains ${text}`);
      };
      const parent = textNode("Parent");
      const next = textNode("Next");
      const selection = window.getSelection()!;
      const copyFrom = (node: Node, offset: number) => {
        selection.setBaseAndExtent(node, offset, next, next.data.indexOf("Next") + 4);
        return chatMarkdownClipboardPayload(selection)?.text;
      };
      expect(copyFrom(parent, parent.data.indexOf("Parent") + 6)).toBe("- - Child\n- Next");
      expect(copyFrom(root.querySelector("input")!.nextSibling!, 0)).toContain("- [x] ");
    } finally {
      root.remove();
    }
  },
);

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

it("keeps the partly selected first block of another window's selection", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const popout = frame.contentDocument!;
    popout.body.innerHTML = `<ul><li><input type="checkbox" checked>Ship it</li><li>Test it</li></ul>`;
    const [ship, test] = popout.querySelectorAll("li");
    const selection = popout.getSelection()!;
    selection.setBaseAndExtent(ship!.lastChild!, 5, test!.firstChild!, 4);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("- [x] it\n- Test");
  } finally {
    frame.remove();
  }
});

it("keeps out-of-range ordered list numbers and single-escaped pipes inside details in a table cell", () => {
  const root = document.createElement("div");
  root.innerHTML = `<table><thead><tr><th>Steps</th></tr></thead><tbody><tr><td>
    <div data-markdown-details="" data-markdown-details-open="true">
      <button data-markdown-details-summary=""><svg aria-hidden="true"></svg><span>More | info</span></button>
      <div><div data-markdown-details-content=""><ol start="-1"><li>alpha | one</li><li>beta</li></ol></div></div>
    </div>
  </td></tr></tbody></table>`;
  expect(serializeTableElementToMarkdown(root.querySelector("table")!)).toBe(
    "| Steps |\n| --- |\n| <details open> <summary>More \\| info</summary> -1. alpha \\| one 0. beta </details> |",
  );
});
