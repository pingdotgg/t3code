import type { Nodes } from "mdast";
import { describe, expect, it } from "vite-plus/test";

import { mayContainMath } from "./markdownDisplayMath.ts";
import { mathKind } from "./markdownMath.ts";
import { markdownMathRanges, parseMarkdownWithMath } from "./markdownMath.ts";

const parse = parseMarkdownWithMath;

function collect(node: Nodes, out: Nodes[] = []): Nodes[] {
  out.push(node);
  if ("children" in node) for (const child of node.children) collect(child, out);
  return out;
}

/** Formulas as `[kind, tex]`, in document order. */
function formulas(markdown: string) {
  return collect(parse(markdown)).flatMap((node) => {
    if (node.type === "math") return [["display", node.value]];
    if (node.type !== "inlineMath") return [];
    const className = node.data?.hProperties?.className;
    return [[mathKind(Array.isArray(className) ? className.join(" ") : undefined), node.value]];
  });
}

function text(markdown: string) {
  return collect(parse(markdown))
    .flatMap((node) => (node.type === "text" ? [node.value] : []))
    .join("");
}

describe("chat math parsing", () => {
  it("reads the four delimiters models emit", () => {
    expect(formulas("Inline $x^2$ and \\(y_1\\), display $$a+b$$ and \\[c\\].")).toEqual([
      ["inline", "x^2"],
      ["inline", "y_1"],
      ["display", "a+b"],
      ["display", "c"],
    ]);
  });

  it("reads display blocks on their own lines", () => {
    expect(formulas("$$\n\\frac{a}{b}\n$$")).toEqual([["display", "\\frac{a}{b}"]]);
    expect(
      formulas("Where\n\\[\n\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}\n\\]\nholds."),
    ).toEqual([["display", "\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}"]]);
    expect(formulas("\\[\nx\n  \\]")).toEqual([["display", "x"]]);
  });

  it("reads bracket math past a line Markdown would take for block syntax", () => {
    const source = "\\[ x_a\n=\ny_b \\]\n\n\\[ x\n-\nb \\]";
    expect(markdownMathRanges(source).map((range) => range.source)).toEqual([
      "\\[ x_a\n=\ny_b \\]",
      "\\[ x\n-\nb \\]",
    ]);
  });

  it.each(["\\[\n  ", "\\[\n1]"])("keeps unclosed bracket math as text in %j", (markdown) => {
    expect(formulas(markdown)).toEqual([]);
  });

  it("keeps block syntax inside display blocks as TeX", () => {
    expect(formulas("\\[\nx\n- y\n# z\n\\]\nafter")).toEqual([["display", "x\n- y\n# z"]]);
    expect(formulas("> $$\n> x\n> $$")).toEqual([["display", "x"]]);
    // Same-line content is not a fence; it stays one formula.
    expect(formulas("$$x^2\n+y^2$$")).toEqual([["display", "x^2\n+y^2"]]);
    expect(text("$$E=mc^2")).toBe("$$E=mc^2");
  });

  it("keeps prices, shell variables, and skill tokens as prose", () => {
    for (const prose of [
      "It costs $5 and $10.",
      "Budget $5-$10 per seat, or $20,000-$30,000 a year.",
      "Plans are $5/$10 monthly.",
      "Pay $5,$10 now.",
      "Run $browser then $deploy on it.",
      "Set $HOME before running.",
      "Set $HOME,$PATH before running.",
      "Set $HOME, $PATH before running.",
      "Set $HOME,$_PATH before running.",
      "Set $home,$path before running.",
      "Set $HOME,${PATH} before running.",
      "Set $HOME,$? before running.",
      "Set $HOME,$@ before running.",
      "Set $HOME,$(pwd) before running.",
      "Pay $1,000,$2,000 now.",
    ]) {
      expect(formulas(prose), prose).toEqual([]);
      expect(text(prose), prose).toBe(prose);
    }
  });

  it("keeps dollar units in parentheses as text", () => {
    for (const unit of ["$M", "$", "$/mo", "US$M"]) {
      expect(formulas(`| Q3 (${unit}) | Q4 (${unit}) |\n| --: | --: |\n| 18 | 21 |`)).toEqual([]);
      expect(formulas(`From Q3 (${unit}) to Q4 (${unit}).`)).toEqual([]);
    }
    expect(formulas("Revenue ($M) minus cost ($M): **$R-C$**")).toEqual([["inline", "R-C"]]);
    expect(formulas("$[0,1) \\cup (1,2]$ and ($x$)")).toEqual([
      ["inline", "[0,1) \\cup (1,2]"],
      ["inline", "x"],
    ]);
    expect(formulas("$]0,1) ∪ (1,2[$ and ($]0,1) ∪ (1,2[$)")).toEqual([
      ["inline", "]0,1) ∪ (1,2["],
      ["inline", "]0,1) ∪ (1,2["],
    ]);
  });

  it("lets a pipe end a cell when the row then has the table's columns", () => {
    const cells = (markdown: string) =>
      collect(parse(markdown)).filter((node) => node.type === "tableCell").length;
    for (const row of ["| Revenue $M | Cost ($M) |", "| $/mo | Cost ($) |"]) {
      const table = `${row}\n| --- | --- |\n${row}`;
      expect(cells(table)).toBe(4);
      expect(formulas(table)).toEqual([]);
    }
    const row = "| $|x|$ | $P(A|B)$ |";
    expect(formulas(`${row}\n| --- | --- |\n${row}`).map(([, tex]) => tex)).toEqual([
      "|x|",
      "P(A|B)",
      "|x|",
      "P(A|B)",
    ]);
  });

  it("only sends a `$` pair on one line, closed without a space, to the parser", () => {
    expect(mayContainMath("Pay $5\n$10, or $5\r\n$10.")).toBe(false);
    expect(mayContainMath("It costs $5 and $10.")).toBe(false);
    expect(mayContainMath("Line\nthen $5 and $x$.")).toBe(true);
    expect(mayContainMath("$$")).toBe(true);
  });

  it("leaves code, escapes, links, and citations alone", () => {
    for (const [markdown, rendered] of [
      ["Use `$x$` in code.", "Use  in code."],
      ["It costs $5 and $10, and `$HOME` stays code.", "It costs $5 and $10, and  stays code."],
      ["Export $PATH, then `$HOME`.", "Export $PATH, then ."],
      ["\\(a `\\)` b", "(a  b"],
      [
        "Set $TOKEN, then open [users](https://graph.microsoft.com/v1.0/users?$select=id).",
        "Set $TOKEN, then open users.",
      ],
      [
        "Set $TOKEN, then open <https://graph.microsoft.com/v1.0/users?$select=id>.",
        "Set $TOKEN, then open https://graph.microsoft.com/v1.0/users?$select=id.",
      ],
      ["```\n$x$ \\(y\\)\n```", ""],
      ["Escaped \\$x\\$ stays.", "Escaped $x$ stays."],
      ["Escaped \\\\(x\\\\) stays.", "Escaped \\(x\\) stays."],
      ["See [docs](https://example.com/\\(a\\)) here.", "See docs here."],
      ["As shown in \\[1\\] and \\[2, 3\\].", "As shown in [1] and [2, 3]."],
      [
        "Edit [routes/$id.tsx](/repo/routes/$id.tsx) and [a/$b.ts](/repo/a/$b.ts).",
        "Edit routes/$id.tsx and a/$b.ts.",
      ],
      [
        "Pay $10 to edit [\\_app.$id.tsx](/repo/_app.$id.tsx) and [&#91;$slug&#93;.tsx](/repo/%5B$slug%5D.tsx).",
        "Pay $10 to edit _app.$id.tsx and [$slug].tsx.",
      ],
      [
        "Pay $10 to edit [page.tsx](/repo/routes/$id/page.tsx) and [the loader](/repo/routes/$id/loader.ts).",
        "Pay $10 to edit page.tsx and the loader.",
      ],
    ] as const) {
      expect(formulas(markdown), markdown).toEqual([]);
      expect(text(markdown), markdown).toBe(rendered);
    }
  });

  it("keeps each skill label attached to its own file as the reply streams", () => {
    const first = "[$verify-pr](/skills/verify-pr/SKILL.md:6)";
    const second = "[$fixup-external](/skills/fixup-external/SKILL.md:6)";
    const source = `Edit ${first} and ${second}.`;
    for (let end = source.indexOf(second); end <= source.length; end++) {
      const partial = source.slice(0, end);
      expect(markdownMathRanges(partial), partial).toEqual([]);
    }
    expect(collect(parse(source)).filter((node) => node.type === "link")).toMatchObject([
      { url: "/skills/verify-pr/SKILL.md:6", children: [{ type: "text", value: "$verify-pr" }] },
      {
        url: "/skills/fixup-external/SKILL.md:6",
        children: [{ type: "text", value: "$fixup-external" }],
      },
    ]);
  });

  it.each([
    ["$org-$repo.ts", "/r/$org-$repo.ts", "$org-$repo.ts"],
    ["\\_app.$org.$repo.tsx", "/r/_app.%24org.%24repo.tsx:6", "_app.$org.$repo.tsx"],
    ["$org/$repo.ts", "/r/$org/$repo.ts", "$org/$repo.ts"],
    ["routes/$id/[slug].tsx", "/r/routes/$id/[slug].tsx", "routes/$id/[slug].tsx"],
  ])("keeps the original label range for %s and the formula after it", (label, url, value) => {
    const source = `Pay $5 for [${label}](${url}) then $y$.`;
    const tree = parse(source);
    const start = source.indexOf(label);
    expect(collect(tree).find((node) => node.type === "link")).toMatchObject({
      url,
      children: [
        {
          type: "text",
          value,
          position: { start: { offset: start }, end: { offset: start + label.length } },
        },
      ],
    });
    expect(markdownMathRanges(source, tree)).toMatchObject([
      { source: "$y$", start: source.indexOf("$y$") },
    ]);
  });

  it.each([
    ["full", "Edit [$a/$b.ts][r] then $y$.\n\n[r]: /r/$a/$b.ts", "$a/$b.ts", "r"],
    ["shortcut", "Edit [$a/$b.ts] then $y$.\n\n[$a/$b.ts]: /r/$a/$b.ts", "$a/$b.ts", "$a/$b.ts"],
    [
      "duplicate definition (first wins)",
      "Edit [$a/$b.ts][r] then $y$.\n\n[r]: /r/$a/$b.ts\n[r]: /r/other.ts",
      "$a/$b.ts",
      "r",
    ],
    ["nested definition", "Edit [$a/$b.ts][r] then $y$.\n\n> [r]: /r/$a/$b.ts", "$a/$b.ts", "r"],
  ])(
    "keeps %s reference file link labels literal and preserves later math",
    (_, source, value, identifier) => {
      const tree = parse(source);
      const start = source.indexOf(value);
      expect(collect(tree).find((node) => node.type === "linkReference")).toMatchObject({
        identifier,
        children: [
          {
            type: "text",
            value,
            position: { start: { offset: start }, end: { offset: start + value.length } },
          },
        ],
      });
      expect(markdownMathRanges(source, tree)).toMatchObject([
        { source: "$y$", start: source.indexOf("$y$") },
      ]);
    },
  );

  it("keeps real math, a non-file first definition, and unresolved references as math", () => {
    expect(formulas("Edit [$x^2$][r]\n\n[r]: /r/$id.ts")).toEqual([["inline", "x^2"]]);
    expect(formulas("Edit [$a/$b.ts][r]\n\n[r]: /r/other.ts\n[r]: /r/$a/$b.ts")).toEqual([
      ["inline", "a/"],
    ]);
    expect(formulas("Edit [$a/$b.ts][missing]\n\n[other]: /r/$a/$b.ts")).toEqual([
      ["inline", "a/"],
    ]);
  });

  it("keeps an inline link when its label exceeds the reference label limit", () => {
    const path = `src/$org/${"segment/".repeat(150)}page.ts`;
    const source = `Pay $5 for [${path}](${path})`;
    expect(parse(source).children).toMatchObject([
      {
        type: "paragraph",
        children: [
          { type: "text", value: "Pay $5 for " },
          { type: "link", url: path, children: [{ type: "text", value: path }] },
        ],
      },
    ]);
  });

  it("keeps an interval inside a long formatted link label", () => {
    const source = `[${"*a* ".repeat(600)}$[0,1)$](https://example.com)`;
    const link = collect(parse(source)).find((node) => node.type === "link");
    expect(link?.url).toBe("https://example.com");
    expect(link?.children.at(-1)).toMatchObject({ type: "inlineMath", value: "[0,1)" });
  });

  it.each(["draft(v2", "draft)v2"])(
    "keeps parentheses literal in nested file labels (%s)",
    (name) => {
      const path = `src/$org/[${name}].md`;
      const source = `$5 for [${path}](<${path}>)`;
      expect(collect(parse(source)).find((node) => node.type === "link")).toMatchObject({
        url: path,
        children: [{ type: "text", value: path }],
      });
    },
  );

  it("keeps formulas inside link labels separate from file paths and prices", () => {
    expect(formulas("Pay $5 for [$x^2$](/r/$id.ts) and $[0,1)$.")).toEqual([
      ["inline", "x^2"],
      ["inline", "[0,1)"],
    ]);
    const interval = "Pay $5 for [$[0,1)$](https://example.com)";
    expect(collect(parse(interval)).find((node) => node.type === "link")).toMatchObject({
      url: "https://example.com",
      children: [{ type: "inlineMath", value: "[0,1)" }],
    });
    expect(formulas("$[a,b](x)$")).toEqual([["inline", "[a,b](x)"]]);
    expect(formulas("Edit [$id.ts](/r/$id.ts). [f$$x$$](https://example.com)")).toEqual([
      ["display", "x"],
    ]);
    expect(formulas("Edit [$id.ts](/r/$id.ts). [\\(a$b\\)](https://example.com)")).toEqual([
      ["inline", "a$b"],
    ]);
  });

  it("keeps TeX escapes inside formulas", () => {
    expect(formulas("Cost $a\\$b$ and \\(\\left(x\\right)\\).")).toEqual([
      ["inline", "a\\$b"],
      ["inline", "\\left(x\\right)"],
    ]);
  });

  it("keeps source offsets of the original message", () => {
    const markdown = "- [ ] check \\(x\\)\n- [x] [$id.ts](/r/$id.ts) then $y$";
    const offsets = collect(parse(markdown)).flatMap((node) =>
      node.type === "inlineMath" || node.type === "listItem"
        ? [[node.type, node.position?.start.offset]]
        : [],
    );
    expect(offsets).toEqual([
      ["listItem", 0],
      ["inlineMath", markdown.indexOf("\\(")],
      ["listItem", markdown.indexOf("- [x]")],
      ["inlineMath", markdown.indexOf("$y$")],
    ]);
  });

  it("shows unfinished formulas as text while a response streams", () => {
    const message = "Energy \\(E = mc^2\\) and $$\\sum_i x_i$$ done.";
    for (const response of [message, "Where\n\\[\n  x + y\n  \\]\ndone."]) {
      for (let end = 0; end <= response.length; end++) {
        expect(() => parse(response.slice(0, end))).not.toThrow();
      }
    }
    expect(text("Energy \\(E = mc")).toBe("Energy (E = mc");
    expect(formulas("$$\nx^2")).toEqual([]);
    expect(formulas("\\[\nx^2\n- y")).toEqual([]);
    expect(formulas(message)).toEqual([
      ["inline", "E = mc^2"],
      ["display", "\\sum_i x_i"],
    ]);
  });
});

describe("math in GFM tables", () => {
  it.each(["\\(\\frac{1}{|x|}\\)"])(
    "keeps pipes inside %s in one cell and preserves source offsets",
    (formula) => {
      const source = `| Name | Value |\n| --- | --- |\n| x | ${formula} |\n\n- [ ] next`;
      const tree = parseMarkdownWithMath(source);
      const table = tree.children[0];
      expect(table?.type).toBe("table");
      if (table?.type !== "table") throw new Error("Missing table");
      expect(table.children.map((row) => row.children.length)).toEqual([2, 2]);
      expect(markdownMathRanges(source)).toEqual([
        expect.objectContaining({ source: formula, start: source.indexOf(formula) }),
      ]);
      const checkbox = collect(tree).find((node) => node.type === "listItem");
      expect(checkbox?.position?.start.offset).toBe(source.indexOf("- [ ]"));
    },
  );
});
