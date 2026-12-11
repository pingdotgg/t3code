import { SpaceBlockId, type SpaceBlock, type SpaceBookmarkBlock } from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import { spaceBookmarkDisplay, spaceTableCells, spaceTocHeadings } from "./contentBlocks.ts";

const id = SpaceBlockId.make;
const heading = (
  name: string,
  level: 1 | 2 | 3,
  text: string,
  order: string,
  parentId: string | null = null,
): SpaceBlock => ({
  id: id(name),
  parentId: parentId === null ? null : id(parentId),
  order,
  version: 1,
  type: "heading",
  content: { level, runs: text === "" ? [] : [{ text, marks: [] }] },
});
const bookmark = (content: SpaceBookmarkBlock["content"]): SpaceBookmarkBlock => ({
  id: id("bookmark"),
  parentId: null,
  order: "a",
  version: 1,
  type: "bookmark",
  content,
});

describe("spaceTocHeadings", () => {
  it("lists headings in document order with their levels", () => {
    const blocks = [
      heading("c", 3, "Third", "c"),
      heading("a", 1, "First", "a"),
      heading("b", 2, "Second", "b"),
      { ...heading("p", 1, "", "d"), type: "paragraph", content: { runs: [] } } as SpaceBlock,
    ];
    expect(spaceTocHeadings(blocks)).toEqual([
      { id: "a", level: 1, text: "First" },
      { id: "b", level: 2, text: "Second" },
      { id: "c", level: 3, text: "Third" },
    ]);
  });

  it("reads nested headings where they sit, not at the end", () => {
    const toggle: SpaceBlock = {
      id: id("toggle"),
      parentId: null,
      order: "b",
      version: 1,
      type: "toggle",
      content: { runs: [] },
    };
    const blocks = [
      heading("later", 1, "Later", "c"),
      heading("inner", 2, "Inner", "a", "toggle"),
      toggle,
      heading("first", 1, "First", "a"),
    ];
    expect(spaceTocHeadings(blocks).map((entry) => entry.text)).toEqual([
      "First",
      "Inner",
      "Later",
    ]);
  });

  it("skips headings without text and joins styled runs on one line", () => {
    const styled: SpaceBlock = {
      ...heading("s", 2, "", "b"),
      content: {
        level: 2,
        runs: [
          { text: "Two\n", marks: [{ type: "bold", version: 1 }] },
          { text: "  words", marks: [] },
        ],
      },
    };
    expect(
      spaceTocHeadings([heading("e", 1, "", "a"), heading("w", 1, "   ", "c"), styled]),
    ).toEqual([{ id: "s", level: 2, text: "Two words" }]);
  });

  it("treats a block whose parent is not loaded as a root", () => {
    expect(spaceTocHeadings([heading("x", 2, "Orphan", "a", "missing")])).toEqual([
      { id: "x", level: 2, text: "Orphan" },
    ]);
  });
});

describe("spaceBookmarkDisplay", () => {
  it("shows the stored title and description with a link", () => {
    expect(
      spaceBookmarkDisplay(
        bookmark({ url: "https://www.example.com/a?b=1", title: "Example", description: "About" }),
      ),
    ).toEqual({
      href: "https://www.example.com/a?b=1",
      title: "Example",
      description: "About",
      host: "example.com",
    });
  });

  it("falls back to the host, then to the url, for the title", () => {
    expect(spaceBookmarkDisplay(bookmark({ url: "https://docs.example.com/x" }))).toMatchObject({
      title: "docs.example.com",
      description: null,
    });
    expect(spaceBookmarkDisplay(bookmark({ url: "not a url" }))).toEqual({
      href: null,
      title: "not a url",
      description: null,
      host: "",
    });
  });

  it("never links an unsafe url", () => {
    expect(spaceBookmarkDisplay(bookmark({ url: "javascript:alert(1)" })).href).toBeNull();
    expect(spaceBookmarkDisplay(bookmark({ url: "ftp://example.com/file" })).href).toBeNull();
  });
});

describe("spaceTableCells", () => {
  it("returns plain text cells row by row", () => {
    const table: SpaceBlock = {
      id: id("table"),
      parentId: null,
      order: "a",
      version: 1,
      type: "table",
      content: {
        headerRow: true,
        rows: [
          [[{ text: "Name", marks: [] }], [{ text: "Qty", marks: [] }]],
          [
            [
              { text: "Ap", marks: [{ type: "bold", version: 1 }] },
              { text: "ple", marks: [] },
            ],
            [],
          ],
        ],
      },
    };
    expect(spaceTableCells(table)).toEqual([
      ["Name", "Qty"],
      ["Apple", ""],
    ]);
  });

  it("is null for other blocks and for a ragged table", () => {
    expect(spaceTableCells(heading("h", 1, "x", "a"))).toBeNull();
    expect(
      spaceTableCells({
        id: id("t"),
        parentId: null,
        order: "a",
        version: 1,
        type: "table",
        content: { headerRow: false, rows: [[[], []], [[]]] },
      }),
    ).toBeNull();
  });
});
