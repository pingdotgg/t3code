import { describe, expect, it } from "vite-plus/test";

import { OPENUI_MAX_EXPANDED_SIZE, openUiExpandedSize, openUiMaxNesting } from "./expandedSize.ts";

const OVER = OPENUI_MAX_EXPANDED_SIZE + 1;

function chain(levels: number, leaf = "[]", fanOut = 10): string {
  const lines = [`a0=${leaf}`];
  for (let level = 1; level <= levels; level++) {
    lines.push(`a${level}=[${Array.from({ length: fanOut }, () => `a${level - 1}`).join(",")}]`);
  }
  return lines.join("\n");
}

const withRoot = (levels: number, body: string, leaf?: string) =>
  `root = Card([${body}])\n${chain(levels, leaf)}`;

describe("openUiExpandedSize", () => {
  it("counts a small program at about its size", () => {
    const size = openUiExpandedSize('root = Card([t], "T")\nt = Text("hi")');
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(20);
  });

  it("passes the kinds of programs agents write", () => {
    const answer = `root = Card([facts, steps, tbl, chart, tabs], "Deploy")
facts = Facts([Fact("Env", "staging"), Fact("Result", "passed", "success")])
steps = Steps([Step("Build", null, "done"), Step("Release", "needs approval", "active")])
tbl = Table(["Service", "Latency"], [["api", 120], ["web", 80]])
chart = Chart("bar", ["Mon", "Tue"], [Series("Deploys", [3, 5])], "Deploys per day")
tabs = Tabs([Tab("Summary", [Text("All green")]), Tab("Logs", [Code("build ok", "text")])])`;
    expect(openUiExpandedSize(answer)).toBeLessThan(OPENUI_MAX_EXPANDED_SIZE / 4);

    const rows = Array.from(
      { length: 20 },
      (_, row) => `[${Array.from({ length: 8 }, (_, cell) => `"r${row}c${cell}"`).join(",")}]`,
    );
    const columns = Array.from({ length: 8 }, (_, cell) => `"C${cell}"`).join(",");
    const table = `root = Card([Table([${columns}], [${rows.join(",")}])])`;
    expect(openUiExpandedSize(table)).toBeLessThanOrEqual(OPENUI_MAX_EXPANDED_SIZE);
  });

  it.each([
    ["a text expression", 'Text("" + a6)'],
    ["a built-in call", 'Text("" + @Count(a6))'],
    ["an action context", 'Button("Go", @ToAssistant("hi", a6))'],
    ["a list prop", "List(a6)"],
    ["a ternary", 'Text($t ? a6 : "x")'],
  ])("counts every use of a shared reference reached through %s", (_name, body) => {
    expect(openUiExpandedSize(withRoot(6, body))).toBe(OVER);
  });

  it("stays linear on a chain that would take forever to expand", () => {
    expect(openUiExpandedSize(withRoot(15, "Text(a15)"))).toBe(OVER);
    expect(openUiExpandedSize(withRoot(40, "Text(a40)", "missing"))).toBe(OVER);
  });

  it("measures a chain that is only reached from a state default", () => {
    expect(openUiExpandedSize(`root = Card([Text("x")])\n$s = a7\n${chain(7)}`)).toBe(OVER);
  });

  it("measures a chain that no statement reaches from root", () => {
    expect(openUiExpandedSize(`root = Card([Text("x")])\n${chain(7)}`)).toBe(OVER);
  });

  it("counts a chain of unresolved names the parser does not memoize", () => {
    expect(openUiExpandedSize(withRoot(6, "Text(a6)", "nowhere"))).toBe(OVER);
  });

  it("treats a reference cycle as too big", () => {
    expect(openUiExpandedSize("root = Card([a])\na = Card([b])\nb = Card([a, a])")).toBe(OVER);
    expect(openUiExpandedSize("a = a")).toBe(OVER);
  });

  it("takes the larger of two statements with the same name", () => {
    expect(openUiExpandedSize(`root = Card([Text(x)])\nx = "small"\n${chain(7)}\nx = a7`)).toBe(
      OVER,
    );
  });

  it("counts table cells as rows times columns, whatever the rows hold", () => {
    const names = (count: number) => Array.from({ length: count }, () => '"c"').join(",");
    const empty = (count: number) => Array.from({ length: count }, () => "e").join(",");
    const table = (columns: number, rows: number) =>
      `root = Card([Table([${names(columns)}], [${empty(rows)}])])\ne = []`;
    expect(openUiExpandedSize(table(3, 3))).toBeLessThan(60);
    expect(openUiExpandedSize(table(30, 100))).toBe(OVER);
    expect(openUiExpandedSize(table(3300, 3300))).toBe(OVER);
  });

  it("reads a table's size through references to its lists", () => {
    const names = Array.from({ length: 30 }, () => '"c"').join(",");
    const rows = Array.from({ length: 150 }, () => "e").join(",");
    const program = `root = Card([Table(cols, rows)])\ncols = [${names}]\nrows = [${rows}]\ne = []`;
    expect(openUiExpandedSize(program)).toBe(OVER);
  });

  it("counts chart points as labels times series", () => {
    const labels = Array.from({ length: 150 }, (_, index) => `"l${index}"`).join(",");
    const series = Array.from({ length: 8 }, () => 'Series("s", [])').join(",");
    const program = `root = Card([Chart("bar", [${labels}], [${series}])])`;
    expect(openUiExpandedSize(program)).toBeGreaterThan(1_200);
  });

  it("counts an @Each body once per item", () => {
    const each = (count: number) => {
      const items = Array.from({ length: count }, (_, index) => `"i${index}"`).join(",");
      return `root = Card(@Each([${items}], v, Text("a" + "b" + "c" + "d" + "e" + "f")))`;
    };
    expect(openUiExpandedSize(each(5))).toBeLessThan(100);
    expect(openUiExpandedSize(each(200))).toBe(OVER);
  });

  it("refuses text the renderer would read differently from a plain tokenizer", () => {
    expect(openUiExpandedSize('root = Card([Text("x")])\n```a = [a0]')).toBe(OVER);
    expect(openUiExpandedSize('root = Card([Text("x")])\n]]>openui:scripts')).toBe(OVER);
    expect(openUiExpandedSize('root = Card([Text("a ]]> b")])')).toBe(OVER);
  });

  it("returns over the cap, not an error, for programs too deep to parse", () => {
    expect(openUiExpandedSize(`root = ${"(".repeat(6_000)}`)).toBe(OVER);
    expect(openUiExpandedSize(`root = ${"!".repeat(6_000)}1`)).toBe(OVER);
    expect(openUiExpandedSize(`root = ${Array.from({ length: 6_000 }, () => "a").join("+")}`)).toBe(
      OVER,
    );
  });

  it("does not let a comment hide the structure that follows it", () => {
    expect(openUiExpandedSize(`# '\n${withRoot(6, "Text(a6)")}`)).toBe(OVER);
    expect(openUiExpandedSize(`// "\n${withRoot(6, "Text(a6)")}`)).toBe(OVER);
  });
});

describe("openUiMaxNesting", () => {
  const nested = (depth: number) => `root = ${"[".repeat(depth)}${"]".repeat(depth)}`;

  it("reads brackets the way the parser does", () => {
    expect(openUiMaxNesting(nested(24))).toBe(24);
    expect(openUiMaxNesting(nested(25))).toBe(25);
    expect(openUiMaxNesting(`a = Text("${"(".repeat(500)}")`)).toBe(1);
    expect(openUiMaxNesting(`// ${"(".repeat(500)}\na = Text("x")`)).toBe(1);
    expect(openUiMaxNesting(`# ${"(".repeat(500)}\na = Text("x")`)).toBe(1);
  });

  it("is not fooled by a hash comment that holds a quote", () => {
    expect(openUiMaxNesting(`# '\nroot = ${"[".repeat(6_000)}`)).toBe(6_000);
    expect(openUiMaxNesting(`# "\nroot = ${"[".repeat(6_000)}`)).toBe(6_000);
  });

  it("closes an unterminated run of openers", () => {
    expect(openUiMaxNesting("(".repeat(10_000))).toBe(10_000);
  });
});
