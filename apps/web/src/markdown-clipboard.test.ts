import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  serializeRenderedMarkdownFragment,
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "@t3tools/shared/markdownClipboard";
import type { Element as HastElement, ElementContent, Root } from "hast";

import { markdownTree } from "./markdown/wordsHast";

// Copied Markdown read back as the chat reads it, to check it says what was copied.
const elementsOf = (node: Root | HastElement) =>
  (node.children as ElementContent[]).filter(
    (child): child is HastElement => child.type === "element",
  );
const textOf = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(textOf).join("")
      : "";
const readBack = (markdown: string, options?: Parameters<typeof markdownTree>[1]) =>
  elementsOf(markdownTree(markdown, options))[0]!;
// A user message's reading: a single `~` stays text.
const readUserBack = (markdown: string) => readBack(markdown, { singleTilde: false });
const inline = (node: ElementContent) =>
  node.type === "element" ? [node.tagName, textOf(node)] : [node.type, textOf(node)];

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

class FakeText {
  readonly nodeType = TEXT_NODE;
  readonly childNodes: ReadonlyArray<never> = [];

  constructor(readonly textContent: string) {}
}

class FakeElement {
  readonly nodeType = ELEMENT_NODE;
  checked = false;
  nextSibling: FakeElement | FakeText | null = null;
  readonly childNodes: Array<FakeElement | FakeText> = [];
  readonly classList = {
    contains: (name: string) => this.classNames.includes(name),
  };

  constructor(
    readonly tagName: string,
    private readonly classNames: ReadonlyArray<string> = [],
    private readonly attributes: Readonly<Record<string, string>> = {},
  ) {}

  get localName(): string {
    return this.tagName.toLowerCase();
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  get children(): ReadonlyArray<FakeElement> {
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement);
  }

  append(...children: Array<FakeElement | FakeText>): this {
    const previous = this.childNodes.at(-1);
    if (previous instanceof FakeElement) previous.nextSibling = children[0] ?? null;
    children.forEach((child, index) => {
      if (child instanceof FakeElement) child.nextSibling = children[index + 1] ?? null;
    });
    this.childNodes.push(...children);
    return this;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  hasAttribute(name: string): boolean {
    return Object.hasOwn(this.attributes, name);
  }

  closest(): FakeElement | null {
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector.includes(", ")) {
      for (const part of selector.split(", ")) {
        const match = this.querySelector(part);
        if (match) return match;
      }
      return null;
    }
    const childOnly = selector.startsWith(":scope > ");
    const [target, ...rest] = (childOnly ? selector.slice(":scope > ".length) : selector).split(
      " > ",
    );
    const matches = (element: FakeElement): boolean => {
      if (target === 'input[type="checkbox"]') {
        return element.tagName === "INPUT" && element.getAttribute("type") === "checkbox";
      }
      return element.tagName === target?.toUpperCase();
    };
    const search = (parent: FakeElement): FakeElement | null => {
      for (const child of parent.childNodes) {
        if (!(child instanceof FakeElement)) continue;
        if (matches(child)) {
          if (rest.length === 0) return child;
          const nested = child.querySelector(`:scope > ${rest.join(" > ")}`);
          if (nested) return nested;
        }
        if (!childOnly) {
          const nested = search(child);
          if (nested) return nested;
        }
      }
      return null;
    };
    return search(this);
  }

  /** Supports the `:scope > a > b` child paths the table serializer queries. */
  querySelectorAll(selector: string): FakeElement[] {
    return selector.split(", ").flatMap((part) =>
      part
        .replace(/^:scope > /, "")
        .split(" > ")
        .reduce<FakeElement[]>(
          (level, tag) =>
            level.flatMap((element) =>
              element.children.filter((child) => child.tagName === tag.toUpperCase()),
            ),
          [this],
        ),
    );
  }
}

function asNode(element: FakeElement): Node {
  return element as unknown as Node;
}

function shikiCodeLine(text: string): FakeElement {
  const token = new FakeElement("SPAN").append(new FakeText(text));
  return new FakeElement("SPAN", ["line"]).append(token);
}

function renderedCodeBlock(lines: ReadonlyArray<string>): FakeElement {
  const code = new FakeElement("CODE");
  lines.forEach((line, index) => {
    if (index > 0) code.append(new FakeText("\n"));
    code.append(shikiCodeLine(line));
  });
  return new FakeElement("DIV", ["chat-markdown-codeblock"]).append(
    new FakeElement("DIV", ["chat-markdown-codeblock-header", "select-none"]).append(
      new FakeText("sh"),
    ),
    new FakeElement("DIV", ["chat-markdown-shiki"]).append(new FakeElement("PRE").append(code)),
  );
}

describe("serializeRenderedMarkdownFragment", () => {
  beforeEach(() => {
    vi.stubGlobal("Node", { TEXT_NODE, ELEMENT_NODE });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    "Wrap formulas in $...$ to render them",
    "Expand $HOME/$USER first",
    "Café 🙂 costs $a$ or $b$",
    "C:\\work\\file$a$.txt",
    "$x C:\\a\\b$ and $y$",
  ])("copies literal dollar signs that do not read back as math: %s", (value) => {
    const container = new FakeElement("DIV").append(new FakeText(value));
    const markdown = serializeRenderedMarkdownFragment(asNode(container));
    for (const math of [true, false]) {
      expect(readBack(markdown, { math }).children.map(inline)).toEqual([["text", value]]);
    }
  });

  it.each([
    ["H1", [new FakeText("one\ntwo")], "# one two", "one two"],
    ["H2", [new FakeText("a"), new FakeElement("BR"), new FakeText("b")], "## a b", "a b"],
    ["H3", [new FakeText("a"), new FakeElement("BR"), new FakeText("#")], "### a \\#", "a #"],
  ])("keeps a multi-line %s as one copied heading", (tag, children, copied, text) => {
    const heading = new FakeElement(tag).append(...children);
    const markdown = serializeRenderedMarkdownFragment(
      asNode(new FakeElement("DIV").append(heading)),
    );
    const tree = markdownTree(markdown);

    expect({ markdown, blocks: elementsOf(tree).map(inline) }).toEqual({
      markdown: copied,
      blocks: [[tag.toLowerCase(), text]],
    });
  });

  it("keeps a multi-line code selection plain instead of inline-wrapping it", () => {
    const code = new FakeElement("CODE").append(new FakeText("first line\nsecond line"));
    const container = new FakeElement("DIV").append(code);

    expect(serializeRenderedMarkdownFragment(asNode(container))).toBe("first line\nsecond line");
  });

  it("keeps line breaks in preformatted commands copied with surrounding prose", () => {
    const container = new FakeElement("DIV").append(
      new FakeElement("P").append(new FakeText("Run")),
      new FakeElement("PRE").append(
        new FakeText("npm install"),
        new FakeElement("BR"),
        new FakeText("npm test"),
      ),
      new FakeElement("P").append(new FakeText("Done")),
    );

    expect(serializeRenderedMarkdownFragment(asNode(container))).toBe(
      "Run\n\nnpm install\nnpm test\n\nDone",
    );
  });

  it("keeps literal whitespace around nested breaks when copying only a pre", () => {
    const span = new FakeElement("SPAN").append(
      new FakeText("  first  "),
      new FakeElement("BR"),
      new FakeText("\t# second\n\n"),
    );
    const pre = new FakeElement("PRE").append(new FakeElement("CODE").append(span));
    expect(serializeRenderedMarkdownFragment(asNode(new FakeElement("DIV").append(pre)))).toBe(
      "  first  \n\t# second\n",
    );
  });

  it.each([
    String.raw`see C:\me\.t3\shot.png`,
    String.raw`edit C:\proj\pkg\__init__.py and C:/temp/**bold**.txt`,
    "a*word*b and a_word_b; ~~literal~~ and ~single~",
    "- item\n+ item\n* item",
    "a | b\n---|---",
  ])("copies prose that parses back unchanged: %s", (value) => {
    const container = new FakeElement("DIV").append(new FakeText(value));
    const paragraph = readUserBack(serializeRenderedMarkdownFragment(asNode(container)));
    expect(paragraph.tagName).toBe("p");
    expect(paragraph.children.map(inline)).toEqual([["text", value]]);
  });

  it("escapes literal block starts across containers without escaping real blocks or verbatim spans", () => {
    const el = (tag: string, ...children: Array<FakeElement | string>) =>
      new FakeElement(tag).append(
        ...children.map((c) => (typeof c === "string" ? new FakeText(c) : c)),
      );
    const copy = (node: FakeElement) => serializeRenderedMarkdownFragment(asNode(node));
    const displayMath = new FakeElement("SPAN", [], {
      "data-markdown-math": "display",
      "data-markdown-copy": "\\[\n- x\n\\]\n\n",
    }).append(new FakeText("- x"));
    const rawCopy = new FakeElement("SPAN", [], { "data-markdown-copy": "- raw" }).append(
      new FakeText("raw"),
    );

    for (const [node, expected] of [
      [el("P", "first", el("BR"), "- second"), [["text", "first\n- second"]]],
      [el("DIV", "# literal"), [["text", "# literal"]]],
      [el("P", el("SPAN", "#"), " not a heading"), [["text", "# not a heading"]]],
      [el("P", el("SPAN", "1"), ". not numbered"), [["text", "1. not numbered"]]],
      [el("P", el("STRONG", "a", el("BR"), "- b")), [["strong", "a\n- b"]]],
      [
        el("P", "- prose ", el("CODE", "x\u2028- flag"), " ", el("CODE", "x\u2029# title")),
        [
          ["text", "- prose "],
          ["code", "x\u2028- flag"],
          ["text", " "],
          ["code", "x\u2029# title"],
        ],
      ],
    ] as const) {
      expect(readUserBack(copy(el("DIV", node))).children.map(inline)).toEqual(expected);
    }

    for (const [node, tag, children] of [
      [el("UL", el("LI", "- literal"), el("LI", "1. literal")), "ul", ["- literal", "1. literal"]],
      [el("BLOCKQUOTE", "- literal"), "blockquote", ["- literal"]],
      [el("BLOCKQUOTE", el("P", "# literal")), "blockquote", ["# literal"]],
    ] as const) {
      const parsed = readUserBack(copy(el("DIV", node)));
      expect(parsed.tagName).toBe(tag);
      expect(elementsOf(parsed).map(textOf)).toEqual(children);
    }

    const table = renderedTable(
      [new FakeText("- col"), new FakeText("# col")],
      [new FakeText("- cell"), new FakeText("1. cell")],
    );
    const expectedTable = "| - col | # col |\n| --- | --- |\n| - cell | 1. cell |";
    for (const [node, expected] of [
      [el("DIV", el("H2", "Title", el("BR"), "- x")), "## Title - x"],
      [el("BODY", "- item"), "\\- item"],
      [
        el("DIV", el("DL", el("DT", "Term"), el("DD", "\n", el("UL", el("LI", "item"))))),
        "Term\n- item",
      ],
      [el("DIV", el("P", el("SPAN", el("CODE", "# c\n- d")))), "# c\n- d"],
      [el("DIV", el("P", el("CODE", "a\nb"), "- x")), "a\nb- x"],
      [el("DIV", el("P", el("CODE", "a\nb\n"), "- x")), "a\nb\n\\- x"],
      [el("DIV", el("P", "a", el("BR"), "\u0003- x")), "a\n\u0003- x"],
      [el("DIV", rawCopy), "- raw"],
      [el("P", "See ", renderedFormula("a\n- b"), " - end"), "See \\(a\n- b\\) - end"],
      [el("DIV", displayMath, "- after"), "\\[\n- x\n\\]\n\n\\- after"],
      [el("P", "See ", el("CODE", "x"), " - not a list"), "See `x` - not a list"],
      [el("P", "intro", el("BR"), el("BR"), "    - literal"), "intro\n\n    - literal"],
      ...["#123", "-flag", "1.5", "1234567890. ten", "= foo"].map((s) => [el("DIV", s), s]),
      [el("DIV", table), expectedTable],
    ] as Array<[FakeElement, string]>) {
      expect(copy(node)).toBe(expected);
    }
    expect(serializeTableElementToMarkdown(table as unknown as Element)).toBe(expectedTable);
  });

  it("keeps numeric superscripts distinct from ordinary digits when pasted back", () => {
    const sup = (value: string) => new FakeElement("SUP").append(new FakeText(value));
    const value = new FakeElement("SPAN").append(
      new FakeText("109 vs 10"),
      sup("9"),
      new FakeText(" and 10"),
      sup("-6"),
      new FakeText(" or 10"),
      sup("6 "),
      new FakeText("rows"),
    );
    const expected = "109 vs 10⁹ and 10⁻⁶ or 10⁶ rows";
    const copied = serializeRenderedMarkdownFragment(asNode(value));
    expect(textOf(readUserBack(copied))).toBe(expected);
    const table = renderedTable([new FakeText("Values")], [value]);
    expect(serializeTableElementToMarkdown(table as unknown as Element)).toBe(
      `| Values |\n| --- |\n| ${expected} |`,
    );
    expect(serializeTableElementToCsv(table as unknown as Element)).toBe(`Values\n${expected}`);
  });

  it("keeps numeric subscripts distinct from ordinary digits when pasted back", () => {
    const sub = (value: string) => new FakeElement("SUB").append(new FakeText(value));
    const value = new FakeElement("SPAN").append(
      new FakeText("log"),
      sub("2"),
      new FakeText("16; log"),
      sub("2 "),
      new FakeText("16 and a"),
      sub("-1"),
    );
    const expected = "log₂16; log₂ 16 and a₋₁";
    const copied = serializeRenderedMarkdownFragment(asNode(value));
    expect(textOf(readUserBack(copied))).toBe(expected);
    const table = renderedTable([new FakeText("Values")], [value]);
    expect(serializeTableElementToMarkdown(table as unknown as Element)).toBe(
      `| Values |\n| --- |\n| ${expected} |`,
    );
    expect(serializeTableElementToCsv(table as unknown as Element)).toBe(`Values\n${expected}`);
  });

  it("copies a bare web address as shown when its destination is the normalized spelling", () => {
    const container = new FakeElement("DIV").append(
      new FakeElement("A", [], { href: "https://de.wikipedia.org/wiki/Stra%C3%9Fe" }).append(
        new FakeText("https://de.wikipedia.org/wiki/Straße"),
      ),
    );
    expect(serializeRenderedMarkdownFragment(asNode(container))).toBe(
      "https://de.wikipedia.org/wiki/Straße",
    );
  });

  it.each(["* only", "获取文档"])("keeps %s outside the copied URL", (suffix) => {
    const url = "https://example.com/api/";
    const anchor = new FakeElement("A", [], { href: url }).append(new FakeText(url));
    const container = new FakeElement("DIV").append(
      new FakeText("CORS allows "),
      anchor,
      new FakeText(suffix),
    );

    const paragraph = readUserBack(serializeRenderedMarkdownFragment(asNode(container)));
    expect(elementsOf(paragraph)[0]?.properties.href).toBe(url);
    expect(textOf(paragraph)).toBe(`CORS allows ${url}${suffix}`);
  });

  it.each([
    ["array[index]", "https://example.com"],
    [String.raw`C:\work\[id]\page.tsx`, "https://example.com"],
    ["C:/work/a]b", "https://example.com"],
    ["C:]", "https://example.com"],
    ["Setup", "#setup"],
    ["#setup", "#setup"],
  ] as const)("keeps the link label and destination: %s", (label, href) => {
    const anchor = new FakeElement("A", [], { href }).append(new FakeText(label));
    const container = new FakeElement("DIV").append(anchor);
    const paragraph = readUserBack(serializeRenderedMarkdownFragment(asNode(container)));
    expect(
      paragraph.children.map((child) =>
        child.type === "element"
          ? [child.tagName, decodeURI(String(child.properties.href)), textOf(child)]
          : [child.type, textOf(child)],
      ),
    ).toEqual([["a", href, label]]);
  });

  it("copies a command and the prose after it as shown, without code fences", () => {
    const container = new FakeElement("DIV").append(
      renderedCodeBlock(["printf 'hello\\n'"]),
      new FakeElement("P").append(new FakeText("T")),
    );

    expect(serializeRenderedMarkdownFragment(asNode(container))).toBe("printf 'hello\\n'\n\nT");
  });

  it("keeps blank lines inside a code block in a list item, quote, or longer fence", () => {
    const code = ["import os", "", "", "def main():"];
    const list = new FakeElement("OL").append(
      new FakeElement("LI").append(new FakeText("Create it:\n"), renderedCodeBlock(code)),
    );
    const quote = new FakeElement("BLOCKQUOTE").append(
      new FakeElement("P").append(new FakeText("Note:")),
      renderedCodeBlock(code),
    );
    const nestedFence = new FakeElement("DIV").append(
      new FakeElement("P").append(new FakeText("Example:")),
      renderedCodeBlock(["```js", "a()", "", "", "b()  ", "```"]),
    );

    expect(serializeRenderedMarkdownFragment(asNode(nestedFence))).toBe(
      "Example:\n\n```js\na()\n\n\nb()  \n```",
    );

    expect(serializeRenderedMarkdownFragment(asNode(new FakeElement("DIV").append(list)))).toBe(
      "1. Create it:\n   import os\n\n\n   def main():",
    );
    expect(serializeRenderedMarkdownFragment(asNode(new FakeElement("DIV").append(quote)))).toBe(
      "> Note:\n>\n> import os\n>\n>\n> def main():",
    );
  });

  it.each([
    {
      label: "negative start",
      listAttrs: { start: "-1" },
      items: [
        [{}, "alpha"],
        [{}, "beta"],
      ] as const,
      expectedMarkdown: "0. alpha\n0. beta",
      expectedStart: "0",
      expectedTexts: ["alpha", "beta"],
    },
    {
      label: "negative explicit value",
      listAttrs: {},
      items: [
        [{}, "alpha"],
        [{ value: "-1" }, "beta"],
        [{}, "gamma"],
      ] as const,
      expectedMarkdown: "1. alpha\n0. beta\n0. gamma",
      expectedStart: undefined,
      expectedTexts: ["alpha", "beta", "gamma"],
    },
  ])(
    "clamps negative ordered list markers to zero for $label",
    ({ listAttrs, items, expectedMarkdown, expectedStart, expectedTexts }) => {
      const list = new FakeElement("OL", [], listAttrs).append(
        ...items.map(([attrs, text]) =>
          new FakeElement("LI", [], attrs).append(new FakeText(text)),
        ),
      );
      const copied = serializeRenderedMarkdownFragment(asNode(new FakeElement("DIV").append(list)));
      expect(copied).toBe(expectedMarkdown);
      const parsed = readBack(copied);
      expect(parsed.tagName).toBe("ol");
      expect(parsed.properties.start).toBe(expectedStart);
      expect(elementsOf(parsed).map(textOf)).toEqual(expectedTexts);
    },
  );

  it("keeps shown numbers past the nine-digit marker limit on the first item or explicit value", () => {
    const startedPast = new FakeElement("OL", [], { start: "1000000000" }).append(
      new FakeElement("LI").append(new FakeText("second")),
      new FakeElement("LI").append(new FakeText("third")),
    );
    expect(
      serializeRenderedMarkdownFragment(asNode(new FakeElement("DIV").append(startedPast))),
    ).toBe("1000000000. second\n1000000001. third");

    const explicitPast = new FakeElement("OL").append(
      new FakeElement("LI").append(new FakeText("alpha")),
      new FakeElement("LI", [], { value: "1000000000" }).append(new FakeText("beta")),
      new FakeElement("LI").append(new FakeText("gamma")),
    );
    expect(
      serializeRenderedMarkdownFragment(asNode(new FakeElement("DIV").append(explicitPast))),
    ).toBe("1. alpha\n1000000000. beta\n1000000001. gamma");
  });
});

function renderedFormula(tex: string): FakeElement {
  // MarkdownMath's wrapper; its children stand in for KaTeX's glyphs.
  return new FakeElement("SPAN", [], {
    "data-markdown-math": "inline",
    "data-markdown-copy": `\\(${tex}\\)`,
  }).append(new FakeText(tex));
}

function renderedTable(...rows: Array<Array<FakeElement | FakeText>>): FakeElement {
  const row = (tag: string, cells: Array<FakeElement | FakeText>) =>
    new FakeElement("TR").append(...cells.map((cell) => new FakeElement(tag).append(cell)));
  const [head = [], ...body] = rows;
  return new FakeElement("TABLE").append(
    new FakeElement("THEAD").append(row("TH", head)),
    new FakeElement("TBODY").append(...body.map((cells) => row("TD", cells))),
  );
}

describe("copying a table as HTML", () => {
  const cell = (
    tag: "TH" | "TD",
    text: string,
    attributes: Record<string, string> = {},
    style?: { textAlign: string },
  ) => {
    const element = new FakeElement(tag, [], attributes).append(new FakeText(text));
    return style ? Object.assign(element, { style }) : element;
  };
  const row = (...cells: FakeElement[]) => new FakeElement("TR").append(...cells);
  const html = (table: FakeElement) => serializeTableElementToHtml(table as unknown as Element);

  beforeEach(() => {
    vi.stubGlobal("Node", { TEXT_NODE, ELEMENT_NODE });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Structure only: every style attribute is reduced to its text alignment. */
  const structure = (table: FakeElement) =>
    html(table).replace(/ style="([^"]*)"/g, (_, style: string) => {
      const align = /text-align:(\w+)/.exec(style)?.[1];
      return align ? ` align="${align}"` : "";
    });

  it("escapes text and keeps column alignment from the style or the align attribute", () => {
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(
        row(cell("TH", "Name"), cell("TH", "Amount", {}, { textAlign: "right" })),
      ),
      new FakeElement("TBODY").append(
        row(cell("TD", 'A & B <"Ltd">'), cell("TD", "1,200", {}, { textAlign: "right" })),
        // An absent inline style reads as "": the align attribute still applies.
        row(cell("TD", "  Bob\n  Smith "), cell("TD", "3", { align: "center" }, { textAlign: "" })),
        row(cell("TD", "text", { align: "justify" }), cell("TD", "4", {}, { textAlign: "end" })),
      ),
    );

    expect(structure(table)).toBe(
      [
        '<table dir="ltr">',
        "  <thead>",
        '    <tr><th align="left">Name</th><th align="right">Amount</th></tr>',
        "  </thead>",
        "  <tbody>",
        '    <tr><td>A &amp; B &lt;&quot;Ltd&quot;&gt;</td><td align="right">1,200</td></tr>',
        '    <tr><td>Bob Smith</td><td align="center">3</td></tr>',
        '    <tr><td align="justify">text</td><td align="right">4</td></tr>',
        "  </tbody>",
        "</table>",
      ].join("\n"),
    );
  });
});

describe("copying a table as CSV", () => {
  it("keeps visible image labels in text formats without leaking decorative images", () => {
    const badge = new FakeElement("IMG", [], {
      src: "status.svg",
      alt: "passing",
      "data-markdown-copy": "![passing](status.svg)",
    });
    const table = renderedTable(
      [new FakeText("Status")],
      [
        new FakeElement("SPAN").append(
          badge,
          new FakeElement("IMG", [], { src: "blank.svg", alt: "" }),
          new FakeElement("IMG", [], { src: "missing.svg" }),
          new FakeElement("IMG", [], { alt: "private", hidden: "", "data-markdown-copy": "x" }),
          new FakeElement("IMG", [], { alt: "private", "aria-hidden": "true" }),
        ),
      ],
    ) as unknown as Element;

    expect(serializeTableElementToCsv(table)).toBe("Status\npassing");
    expect(serializeTableElementToHtml(table).includes(">passing</td>")).toBe(true);
    expect(serializeTableElementForChat(table).text.includes("\npassing\n")).toBe(true);
    expect(serializeTableElementToMarkdown(table).includes("![passing](status.svg)")).toBe(true);
  });

  it("keeps the labels of adjacent badge images apart", () => {
    const badge = (alt: string, href: string) =>
      new FakeElement("A", [], { href }).append(
        new FakeElement("IMG", [], { src: `${alt}.svg`, alt, "data-markdown-copy": alt }),
      );
    const table = renderedTable(
      [new FakeText("Status")],
      [
        new FakeElement("SPAN").append(
          badge("build", "https://x/ci"),
          badge("coverage", "https://x/cov"),
          new FakeElement("IMG", [], { src: "e.svg", alt: "" }),
          new FakeElement("IMG", [], { src: "l.svg", alt: "license" }),
        ),
      ],
    ) as unknown as Element;

    expect(serializeTableElementToCsv(table)).toBe("Status\nbuild coverage license");
    expect(serializeTableElementToHtml(table).includes(">build coverage license</td>")).toBe(true);
    expect(serializeTableElementForChat(table).text.includes("\nbuild coverage license\n")).toBe(
      true,
    );
  });

  it("keeps a footnote number apart from the value it annotates", () => {
    const ref = new FakeElement("A", [], { "data-footnote-ref": "", href: "#user-content-fn-1" });
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(row(new FakeElement("TH").append(new FakeText("Qty")))),
      new FakeElement("TBODY").append(
        row(td(new FakeText("12"), new FakeElement("SUP").append(ref.append(new FakeText("1"))))),
      ),
    ) as unknown as Element;

    expect(serializeTableElementToCsv(table)).toBe("Qty\n12[1]");
    expect(serializeTableElementToHtml(table).includes(">12[1]</td>")).toBe(true);
    expect(serializeTableElementForChat(table).text.includes("\n12[1]")).toBe(true);
    expect(serializeTableElementToMarkdown(table).includes("| 12[^1] |")).toBe(true);
  });

  const row = (...cells: FakeElement[]) => new FakeElement("TR").append(...cells);
  const td = (...children: Array<FakeElement | FakeText>) =>
    new FakeElement("TD").append(...children);

  beforeEach(() => {
    vi.stubGlobal("Node", { TEXT_NODE, ELEMENT_NODE });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("separates line breaks and block edges, and leaves out hidden elements", () => {
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(
        row(
          new FakeElement("TH").append(new FakeText("Col A")),
          new FakeElement("TH").append(new FakeText("Col B")),
        ),
      ),
      new FakeElement("TBODY").append(
        row(
          td(new FakeText("line 1"), new FakeElement("BR"), new FakeText("line 2")),
          td(
            new FakeElement("P").append(new FakeText("para 1")),
            new FakeElement("P").append(new FakeText("para 2")),
          ),
        ),
        row(
          td(
            new FakeElement("SPAN", ["sr-only"]).append(new FakeText("hidden")),
            new FakeText("visible"),
          ),
          td(
            new FakeElement("SPAN", [], { "aria-hidden": "true" }).append(new FakeText("icon")),
            new FakeText("a, b"),
          ),
        ),
      ),
    );

    expect(serializeTableElementToCsv(table as unknown as Element)).toBe(
      'Col A,Col B\nline 1 line 2,para 1 para 2\nvisible,"a, b"',
    );
  });

  it("keeps a definition list's term and meaning apart in a copied cell", () => {
    // Raw HTML in chat renders a definition list inside the cell, one line per term and meaning.
    const rendered = markdownTree(
      "<table><tr><th>Word</th></tr><tr><td><dl><dt>Term</dt><dd>Meaning</dd></dl></td></tr></table>",
    );
    expect(JSON.stringify(rendered)).toMatch(/"tagName":"td".*"tagName":"dl".*"tagName":"dt"/);
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(row(new FakeElement("TH").append(new FakeText("Word")))),
      new FakeElement("TBODY").append(
        row(
          td(
            new FakeElement("DL").append(
              new FakeElement("DT").append(new FakeText("Term")),
              new FakeElement("DD").append(new FakeText("Meaning")),
            ),
          ),
        ),
      ),
    );

    expect(serializeTableElementToCsv(table as unknown as Element)).toBe("Word\nTerm Meaning");
    expect(serializeTableElementToHtml(table as unknown as Element)).toMatch(
      /<td style="[^"]*">Term<br>Meaning<\/td>/,
    );
    expect(serializeTableElementForChat(table as unknown as Element).text).toMatch(
      /\nTerm Meaning\n/,
    );
  });

  it("keeps the text on each side of a rule apart in a copied cell", () => {
    // The chat renders a rule inside a table cell, so the text around it sits on two lines.
    const rendered = markdownTree("| Note |\n| --- |\n| Intro<hr>Details |");
    expect(JSON.stringify(rendered)).toMatch(/"tagName":"td".*"tagName":"hr"/);
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(row(new FakeElement("TH").append(new FakeText("Note")))),
      new FakeElement("TBODY").append(
        row(td(new FakeText("Intro"), new FakeElement("HR"), new FakeText("Details"))),
      ),
    );

    expect(serializeTableElementToCsv(table as unknown as Element)).toBe("Note\nIntro Details");
    expect(serializeTableElementToHtml(table as unknown as Element)).toMatch(
      /<td style="[^"]*">Intro<br>Details<\/td>/,
    );
    expect(serializeTableElementForChat(table as unknown as Element).text).toMatch(
      /\nIntro Details\n/,
    );
  });

  it("keeps checked and unchecked table cells distinct from empty cells", () => {
    const checked = new FakeElement("INPUT", [], { type: "checkbox" });
    checked.checked = true;
    const table = renderedTable(
      [new FakeText("Done")],
      [checked],
      [new FakeElement("INPUT", [], { type: "checkbox" })],
      [new FakeElement("INPUT", [], { type: "text" })],
    ) as unknown as Element;

    expect(serializeTableElementToCsv(table)).toBe("Done\n[x]\n[ ]\n");
    expect(serializeTableElementToMarkdown(table)).toBe(
      "| Done |\n| --- |\n| [x] |\n| [ ] |\n|  |",
    );
  });

  it("preserves out-of-range ordered list numbers inside table cells", () => {
    const table = renderedTable(
      [new FakeText("Negative"), new FakeText("Over")],
      [
        new FakeElement("OL", [], { start: "-1" }).append(
          new FakeElement("LI").append(new FakeText("alpha")),
          new FakeElement("LI").append(new FakeText("beta")),
        ),
        new FakeElement("OL", [], { start: "1000000000" }).append(
          new FakeElement("LI").append(new FakeText("first")),
          new FakeElement("LI").append(new FakeText("second")),
        ),
      ],
    ) as unknown as Element;

    expect(serializeTableElementToMarkdown(table)).toBe(
      "| Negative | Over |\n| --- | --- |\n| -1. alpha 0. beta | 1000000000. first 1000000001. second |",
    );
    expect(serializeTableElementToCsv(table)).toBe(
      "Negative,Over\n-1. alpha 0. beta,1000000000. first 1000000001. second",
    );
  });

  it("keeps repeated spaces inside inline code distinct in copied CSV", () => {
    const code = (value: string) => new FakeElement("CODE").append(new FakeText(value));
    const table = renderedTable(
      [new FakeText("Case"), new FakeText("Value")],
      [new FakeText("A"), code('"a b"')],
      [new FakeText("B"), code('"a  b"')],
      [new FakeText("C"), code('"a,b"')],
      [new FakeText("D"), new FakeText("a  b")],
      [new FakeText("E"), code(" a ")],
      [new FakeText("F"), new FakeText("\u00a0")],
      [new FakeText("G"), new FakeText("\u00a0a \u00a0\t\r\n\u00a0b\u00a0")],
    ) as unknown as Element;

    // Inline code is verbatim, so B's two spaces survive; prose in D, F and G still collapses.
    // E's edge spaces are quoted so a CSV reader keeps them.
    expect(serializeTableElementToCsv(table)).toBe(
      'Case,Value\nA,"""a b"""\nB,"""a  b"""\nC,"""a,b"""\nD,a b\nE," a "\nF,\nG,a b',
    );
    expect(serializeTableElementForChat(table).text).toMatch(/"a {2}b"/);
    expect(serializeTableElementToHtml(table)).toMatch(/a&nbsp;&nbsp;b/);
    expect(serializeTableElementToHtml(table)).toMatch(/>&nbsp;a /);
  });

  it("keeps each column's left, centre and right alignment in copied Markdown", () => {
    // The chat renders a GFM column alignment as the cell's text-align style.
    const th = (value: string, textAlign: string) =>
      Object.assign(new FakeElement("TH").append(new FakeText(value)), { style: { textAlign } });
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(
        row(th("الاسم", "left"), th("الوسط", "center"), th("المجموع", "right"), th("ملاحظة", "")),
      ),
      new FakeElement("TBODY").append(row(td(new FakeText("أحمد")), td(new FakeText("نعم")))),
    );

    // An RTL table moves an unmarked column to the right, so an explicit left must survive.
    expect(serializeTableElementToMarkdown(table as unknown as Element).split("\n")[1]).toBe(
      "| :--- | :---: | ---: | --- |",
    );
  });

  it("keeps literal backslashes before pipes in inline code without shifting the next cell", () => {
    const patterns = [String.raw`red\|blue`, String.raw`red\\|blue`, String.raw`red\\\|blue`];
    const table = renderedTable(
      [new FakeText("Regex"), new FakeText("Matches")],
      ...patterns.map((pattern) => [
        new FakeElement("CODE").append(new FakeText(pattern)),
        new FakeText("red|blue"),
      ]),
    );

    const parsed = readBack(serializeTableElementToMarkdown(table as unknown as Element));
    const rows = elementsOf(elementsOf(parsed)[1]!);
    expect(rows.map((row) => elementsOf(row).map(textOf))).toEqual(
      patterns.map((pattern) => [pattern, "red|blue"]),
    );
  });

  it("keeps Markdown values under their headers when cells are merged", () => {
    const text = (value: string) => td(new FakeText(value));
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(
        row(
          new FakeElement("TH", [], { colspan: "2" }).append(new FakeText("AB")),
          new FakeElement("TH").append(new FakeText("C")),
        ),
      ),
      new FakeElement("TBODY").append(
        row(new FakeElement("TD", [], { colspan: "2" }).append(new FakeText("wide")), text("c1")),
        row(
          new FakeElement("TD", [], { rowspan: "2" }).append(
            new FakeElement("STRONG").append(new FakeText("tall")),
          ),
          text("b2"),
          text("c2"),
        ),
        row(text("b3"), text("c3")),
      ),
    );

    expect(serializeTableElementToMarkdown(table as unknown as Element)).toBe(
      [
        "| AB |  | C |",
        "| --- | --- | --- |",
        "| wide |  | c1 |",
        "| **tall** | b2 | c2 |",
        "|  | b3 | c3 |",
      ].join("\n"),
    );
  });

  it("aligns columns with spaces inside a code fence for chat apps", () => {
    const table = new FakeElement("TABLE").append(
      new FakeElement("THEAD").append(
        row(
          new FakeElement("TH").append(new FakeText("Name")),
          new FakeElement("TH", [], { align: "right" }).append(new FakeText("Amount")),
        ),
      ),
      new FakeElement("TBODY").append(
        row(td(new FakeText("Ada")), td(new FakeText("1,200"))),
        row(td(new FakeText("東京")), td(new FakeText("5"))),
        row(td(new FakeText("```"))),
      ),
    );

    const { text, html } = serializeTableElementForChat(table as unknown as Element);
    const aligned = ["Name  Amount", "----  ------", "Ada    1,200", "東京       5", "```"].join(
      "\n",
    );
    expect(text).toBe(`\`\`\`\`\n${aligned}\n\`\`\`\``);
    expect(html).toBe(`<meta charset="utf-8"><pre>${aligned}</pre>`);
  });
});
