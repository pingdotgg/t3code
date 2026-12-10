import { SpaceBlockId, SpacePageId, type SpaceBlock } from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import {
  looksLikeMarkdown,
  spaceBlocksFromMarkdown,
  spaceBlocksToMarkdown,
  type SpaceMarkdownOptions,
} from "./markdownIndex.ts";

const counter = () => {
  let next = 0;
  return () => SpaceBlockId.make(`b${++next}`);
};

const parse = (markdown: string, options: Partial<SpaceMarkdownOptions> = {}) =>
  spaceBlocksFromMarkdown(markdown, { mintId: counter(), maxBlocks: 100, ...options });

const run = (text: string, ...marks: SpaceBlock["content"][]) => ({
  text,
  marks: marks.map((m) => (typeof m === "string" ? { type: m, version: 1 } : m)),
});

/** Structure without ids and orders: type, content and nesting. */
interface Shape {
  readonly type: string;
  readonly content: SpaceBlock["content"];
  readonly children: Shape[];
}
const shape = (blocks: readonly SpaceBlock[], parentId: string | null = null): Shape[] =>
  blocks
    .filter((block) => block.parentId === parentId)
    .toSorted((a, b) => (a.order < b.order ? -1 : 1))
    .map((block) => ({
      type: block.type,
      content: block.content,
      children: shape(blocks, block.id),
    }));

const flat = (markdown: string) =>
  parse(markdown).blocks.map(({ type, content }) => ({ type, content }));

describe("spaceBlocksFromMarkdown", () => {
  it("maps headings to levels 1-3 and deeper headings to level 3", () => {
    const blocks = flat("# a\n\n## b\n\n### c\n\n#### d\n\n###### e");
    expect(blocks.map((block) => block.content)).toEqual([
      { runs: [run("a")], level: 1 },
      { runs: [run("b")], level: 2 },
      { runs: [run("c")], level: 3 },
      { runs: [run("d")], level: 3 },
      { runs: [run("e")], level: 3 },
    ]);
  });

  it("maps inline marks, links, images and breaks", () => {
    const [block] = flat(
      "**b** _i_ ~~s~~ `c` [ok](https://x.dev) [bad](javascript:alert(1)) ![alt](https://x.dev/a.png)  \nnext\nsoft",
    );
    expect(block?.content).toEqual({
      runs: [
        run("b", "bold"),
        run(" "),
        run("i", "italic"),
        run(" "),
        run("s", "strike"),
        run(" "),
        run("c", "code"),
        run(" "),
        run("ok", { type: "link", version: 1, href: "https://x.dev" }),
        run(" bad "),
        run("alt", { type: "link", version: 1, href: "https://x.dev/a.png" }),
        run("\nnext soft"),
      ],
    });
  });

  it("merges adjacent runs that carry the same marks", () => {
    const [block] = flat("**a**__b__");
    expect(block?.content).toEqual({ runs: [run("ab", "bold")] });
  });

  it("splits a blockquote into one quote per paragraph", () => {
    expect(flat("> one\n>\n> two")).toEqual([
      { type: "quote", content: { runs: [run("one")] } },
      { type: "quote", content: { runs: [run("two")] } },
    ]);
  });

  it("turns GitHub alerts into callouts", () => {
    expect(flat("> [!WARNING]\n> careful\n>\n> more")).toEqual([
      { type: "callout", content: { runs: [run("careful\nmore")], icon: "⚠️" } },
    ]);
    expect(flat("> [!NOTE]\n> hi")[0]?.content).toEqual({ runs: [run("hi")], icon: "💡" });
  });

  it("maps list items, task items and numbered items", () => {
    expect(flat("- a\n- [x] b\n- [ ] c\n\n1. d\n2. e")).toEqual([
      { type: "bulleted_item", content: { runs: [run("a")] } },
      { type: "todo_item", content: { runs: [run("b")], checked: true } },
      { type: "todo_item", content: { runs: [run("c")], checked: false } },
      { type: "numbered_item", content: { runs: [run("d")] } },
      { type: "numbered_item", content: { runs: [run("e")] } },
    ]);
  });

  it("nests a list three levels deep and keeps further item content as children", () => {
    const { blocks } = parse("- a\n  - b\n    - c\n  - d\n\n  more about a\n- e");
    expect(shape(blocks)).toEqual([
      {
        type: "bulleted_item",
        content: { runs: [run("a")] },
        children: [
          {
            type: "bulleted_item",
            content: { runs: [run("b")] },
            children: [{ type: "bulleted_item", content: { runs: [run("c")] }, children: [] }],
          },
          { type: "bulleted_item", content: { runs: [run("d")] }, children: [] },
          { type: "paragraph", content: { runs: [run("more about a")] }, children: [] },
        ],
      },
      { type: "bulleted_item", content: { runs: [run("e")] }, children: [] },
    ]);
  });

  it("lifts blocks that would exceed the depth limit", () => {
    const { blocks } = parse("- a\n  - b\n    - c", { maxDepth: 2 });
    const c = blocks.find((block) => JSON.stringify(block.content).includes('"c"'));
    const b = blocks.find((block) => JSON.stringify(block.content).includes('"b"'));
    expect(c?.parentId).toBe(blocks[0]?.id);
    expect(b?.parentId).toBe(blocks[0]?.id);
  });

  it("maps code, dividers, tables and html", () => {
    expect(
      flat(
        "```ts\nconst a = 1;\n```\n\n    indented\n\n---\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<b>raw</b>",
      ),
    ).toEqual([
      { type: "code", content: { text: "const a = 1;", language: "ts" } },
      { type: "code", content: { text: "indented", language: "" } },
      { type: "divider", content: {} },
      { type: "code", content: { text: "| a | b |\n| - | - |\n| 1 | 2 |", language: "markdown" } },
      { type: "paragraph", content: { runs: [run("<b>raw</b>")] } },
    ]);
  });

  it("drops front matter and keeps a leading divider", () => {
    expect(flat("---\ntitle: Hi\n---\n\ntext")).toEqual([
      { type: "paragraph", content: { runs: [run("text")] } },
    ]);
    expect(flat("---\n\ntext").map((block) => block.type)).toEqual(["divider", "paragraph"]);
  });

  it("spaces roots evenly and keeps parents before children", () => {
    const { blocks } = parse("a\n\nb\n\n- c\n  - d");
    const rank = (n: number) => (BigInt(n) << 100n).toString(16).padStart(32, "0");
    expect(blocks.map((block) => block.order)).toEqual([rank(1), rank(2), rank(3), rank(1)]);
    expect(blocks[3]?.parentId).toBe(blocks[2]?.id);
  });

  it("truncates at maxBlocks, children included", () => {
    const result = parse("- a\n  - b\n- c\n\nd", { maxBlocks: 2 });
    expect(result.truncated).toBe(true);
    expect(result.blocks.map((block) => block.type)).toEqual(["bulleted_item", "bulleted_item"]);
    expect(parse("a\n\nb", { maxBlocks: 2 }).truncated).toBe(false);
  });

  it("splits a block over maxBlockBytes", () => {
    const code = Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n");
    const result = parse(`\`\`\`\n${code}\n\`\`\``, { maxBlockBytes: 1_200 });
    const texts = result.blocks.map((block) => (block.content as { text: string }).text);
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join("\n")).toBe(code);
    for (const block of result.blocks) {
      expect(new TextEncoder().encode(JSON.stringify(block.content)).length).toBeLessThan(1_200);
    }
    const paragraph = parse("word ".repeat(600), { maxBlockBytes: 1_500 });
    expect(paragraph.blocks.length).toBeGreaterThan(1);
    expect(paragraph.blocks.every((block) => block.type === "paragraph")).toBe(true);
  });
});

describe("spaceBlocksToMarkdown", () => {
  const block = (
    id: string,
    type: string,
    content: SpaceBlock["content"],
    order: string,
    parentId: string | null = null,
  ): SpaceBlock => ({
    id: SpaceBlockId.make(id),
    parentId: parentId === null ? null : SpaceBlockId.make(parentId),
    order,
    version: 1,
    type,
    content,
  });
  const text = (value: string, ...marks: string[]) => ({ runs: [run(value, ...marks)] });

  it("renders every known kind", () => {
    const markdown = spaceBlocksToMarkdown(
      [
        block("1", "heading", { ...text("Title"), level: 1 }, "01"),
        block("2", "paragraph", text("plain"), "02"),
        block("3", "quote", text("said"), "03"),
        block("4", "callout", { ...text("note"), icon: "💡" }, "04"),
        block("5", "bulleted_item", text("a"), "05"),
        block("6", "bulleted_item", text("a1"), "01", "5"),
        block("7", "numbered_item", text("one"), "06"),
        block("8", "numbered_item", text("two"), "07"),
        block("9", "todo_item", { ...text("done"), checked: true }, "08"),
        block("10", "todo_item", { ...text("open"), checked: false }, "09"),
        block("11", "toggle", text("more"), "10"),
        block("12", "paragraph", text("hidden"), "01", "11"),
        block("13", "code", { text: "x = 1", language: "py" }, "11"),
        block("14", "divider", {}, "12"),
      ],
      {},
    );
    expect(markdown).toBe(
      [
        "# Title",
        "",
        "plain",
        "",
        "> said",
        "",
        "> 💡 note",
        "",
        "- a\n  - a1\n1. one\n2. two\n- [x] done\n- [ ] open\n- more\n\n  hidden",
        "",
        "```py\nx = 1\n```",
        "",
        "---",
      ].join("\n"),
    );
  });

  it("numbers each run of numbered items from 1 and indents under the marker width", () => {
    const markdown = spaceBlocksToMarkdown([
      block("1", "numbered_item", text("a"), "01"),
      block("2", "bulleted_item", text("child"), "01", "1"),
      block("3", "numbered_item", text("b"), "02"),
      block("4", "paragraph", text("gap"), "03"),
      block("5", "numbered_item", text("c"), "04"),
    ]);
    expect(markdown).toBe("1. a\n   - child\n2. b\n\ngap\n\n1. c");
  });

  it("renders marks, nested marks and unsafe links", () => {
    const markdown = spaceBlocksToMarkdown([
      block(
        "1",
        "paragraph",
        {
          runs: [
            run("a "),
            run("bold", "bold"),
            run(" and ", "bold"),
            run("both", "bold", "italic"),
            run(" "),
            run("gone", "strike"),
            run(" "),
            run("x `y`", "code"),
            run(" "),
            run("site", { type: "link", version: 1, href: "https://x.dev/a b" }),
            run(" "),
            run("evil", { type: "link", version: 1, href: "javascript:alert(1)" }),
            run(" "),
            run("under", "underline"),
          ],
        },
        "01",
      ),
    ]);
    expect(markdown).toBe(
      "a **bold and _both_** ~~gone~~ `` x `y` `` [site](<https://x.dev/a b>) evil under",
    );
  });

  it("uses a fence longer than any backtick run in code", () => {
    const markdown = spaceBlocksToMarkdown([
      block("1", "code", { text: "a\n```js\nb\n```", language: "md" }, "01"),
    ]);
    expect(markdown).toBe("````md\na\n```js\nb\n```\n````");
    expect(flat(markdown)).toEqual([
      { type: "code", content: { text: "a\n```js\nb\n```", language: "md" } },
    ]);
  });

  it("writes labels for blocks without a Markdown form", () => {
    const markdown = spaceBlocksToMarkdown(
      [
        block("1", "image", { assetId: "a", caption: [run("Chart")] }, "01"),
        block("2", "pdf", { assetId: "a" }, "02"),
        block("3", "video", { assetId: "a", caption: [run("Demo")] }, "03"),
        block("4", "child_page", { pageId: "p1" }, "04"),
        block("5", "child_page", { pageId: "p2" }, "05"),
        block("6", "database", { dataSourceId: "d" }, "06"),
        block("7", "synced_ref", { sourceBlockId: "x" }, "07"),
        block("8", "mystery", { a: 1 }, "08"),
        block("9", "tabs", {}, "09"),
        block("10", "tab_pane", { title: "First" }, "01", "9"),
        block("11", "paragraph", text("in first"), "01", "10"),
        block("12", "synced_block", {}, "10"),
        block("13", "paragraph", text("synced child"), "01", "12"),
      ],
      { titles: new Map([[SpacePageId.make("p1"), "Roadmap"]]) },
    );
    expect(markdown).toBe(
      [
        "[Image: Chart]",
        "[PDF]",
        "[Video: Demo]",
        "[Sub-page: Roadmap]",
        "[Sub-page: Untitled page]",
        "[Database]",
        "[Synced block]",
        "### First\n\nin first",
        "synced child",
      ].join("\n\n"),
    );
  });

  it("round-trips a representative document", () => {
    const source = [
      "# Release plan",
      "",
      "Plain text with **bold**, _italic_, ~~strike~~ and `code` plus [a link](https://x.dev).",
      "",
      "> A quote",
      "",
      "- first",
      "  - nested",
      "    - deeper",
      "- [x] done",
      "- [ ] todo",
      "",
      "1. one",
      "2. two",
      "",
      "```ts",
      "const x = `a`;",
      "```",
      "",
      "---",
      "",
      "Escapes: 2 * 3 \\* [brackets] snake_case \\_lead \\# not heading, 1\\. not a list, <not html>, a \\> b",
    ].join("\n");
    const first = parse(source).blocks;
    const second = parse(spaceBlocksToMarkdown(first)).blocks;
    expect(shape(second)).toEqual(shape(first));
  });

  it("escapes text that would otherwise parse as structure", () => {
    const literal = [
      "* star",
      "- dash",
      "+ plus",
      "1. one",
      "# hash",
      "> quote",
      "_x_ and *y* and [z] and `w` and ~v~ and <b> and &amp;",
      "snake_case_name",
    ].join("\n");
    const blocks = [
      block("1", "paragraph", { runs: [run(literal)] }, "01"),
      block("2", "bulleted_item", { runs: [run("- inside")] }, "02"),
    ];
    const markdown = spaceBlocksToMarkdown(blocks);
    const back = parse(markdown).blocks;
    expect(back.map((entry) => entry.type)).toEqual(["paragraph", "bulleted_item"]);
    expect(back[0]?.content).toEqual({ runs: [run(literal)] });
    expect(back[1]?.content).toEqual({ runs: [run("- inside")] });
  });

  it("is empty for nothing and treats blocks with a missing parent as roots", () => {
    expect(spaceBlocksToMarkdown([])).toBe("");
    expect(spaceBlocksToMarkdown([block("2", "paragraph", text("lone"), "01", "gone")])).toBe(
      "lone",
    );
  });
});

describe("looksLikeMarkdown", () => {
  it.each([
    "```\ncode\n```",
    "# Title\ntext",
    "intro\n- item",
    "intro\n* item",
    "1. one\n2. two",
    "- [ ] task\n- [x] done",
    "text\n> quote",
    "text\n\n---",
    "| a | b |\n| - | - |",
  ])("is true for %j", (text) => {
    expect(looksLikeMarkdown(text)).toBe(true);
  });

  it.each([
    "",
    "plain sentence",
    "**x**",
    "# lonely heading",
    "- single item",
    "two lines\nof plain text",
    "price is 5 - 3\nnot a list",
  ])("is false for %j", (text) => {
    expect(looksLikeMarkdown(text)).toBe(false);
  });
});
