import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  SPACE_TABLE_MAX_COLUMNS,
  SPACE_TABLE_MAX_ROWS,
  SpaceBookmarkBlock,
  SpaceTableBlock,
  SpaceTableOfContentsBlock,
  clipUtf16,
  isSpaceBookmarkUrl,
  spaceAllowedInSynced,
  spaceHoldsChildren,
  spaceMovesAllowed,
  spaceNestingAllowed,
  spaceTableMarkdown,
  spaceTableText,
} from "./spacesBlockKinds.ts";

const strict = { onExcessProperty: "error" } as const;
const base = { id: "b1", parentId: null, order: "1", version: 1 };
const cell = (text: string) => [{ text, marks: [] }];
const grid = (rows: number, columns: number) =>
  Array.from({ length: rows }, () => Array.from({ length: columns }, () => cell("x")));
const decodeTable = Schema.decodeUnknownOption(SpaceTableBlock, strict);
const decodeBookmark = Schema.decodeUnknownOption(SpaceBookmarkBlock, strict);
const decodeToc = Schema.decodeUnknownOption(SpaceTableOfContentsBlock, strict);
const decodesTable = (content: unknown) =>
  Option.isSome(decodeTable({ ...base, type: "table", content }));
const decodesBookmark = (content: unknown) =>
  Option.isSome(decodeBookmark({ ...base, type: "bookmark", content }));

describe("spaceNestingAllowed", () => {
  it.each([
    ["tab_pane", ["tabs"], true],
    ["tab_pane", [], false],
    ["tab_pane", ["paragraph"], false],
    ["tab_pane", ["tab_pane", "tabs"], false],
    ["paragraph", ["tabs"], false],
    ["paragraph", ["tab_pane", "tabs"], true],
    ["bulleted_item", ["tab_pane", "tabs"], true],
    ["tabs", ["tab_pane", "tabs"], true],
    ["tabs", [], true],
    ["paragraph", ["paragraph"], false],
    ["paragraph", ["toggle"], true],
    ["synced_block", [], true],
    ["synced_block", ["tab_pane", "tabs"], true],
    ["synced_block", ["synced_block"], false],
    ["synced_block", ["toggle", "synced_block"], false],
    ["synced_ref", [], true],
    ["synced_ref", ["synced_block"], false],
    ["synced_ref", ["toggle", "synced_block"], false],
    ["tabs", ["synced_block"], false],
    ["database", ["toggle", "synced_block"], false],
    ["child_page", ["synced_block"], false],
    ["paragraph", ["toggle", "synced_block"], true],
    ["paragraph", ["synced_ref"], false],
    ["column_list", [], true],
    ["column_list", ["tab_pane", "tabs"], true],
    ["column_list", ["toggle"], true],
    ["column_list", ["column", "column_list"], false],
    ["column_list", ["toggle", "column", "column_list"], false],
    ["column_list", ["tab_pane", "tabs", "column", "column_list"], false],
    ["column", ["column_list"], true],
    ["column", [], false],
    ["column", ["toggle"], false],
    ["column", ["column", "column_list"], false],
    ["paragraph", ["column_list"], false],
    ["tabs", ["column_list"], false],
    ["paragraph", ["column", "column_list"], true],
    ["table", ["column", "column_list"], true],
    ["tabs", ["column", "column_list"], true],
    ["toggle", ["column", "column_list"], true],
    ["column_list", ["synced_block"], false],
    ["column", ["column_list", "synced_block"], false],
    ["table_of_contents", ["synced_block"], false],
    ["table", ["synced_block"], true],
    ["bookmark", ["synced_block"], true],
    ["table", ["tab_pane", "tabs"], true],
    ["bookmark", ["tab_pane", "tabs"], true],
    ["table_of_contents", [], true],
    ["paragraph", ["table"], false],
    ["paragraph", ["table_of_contents"], false],
    ["paragraph", ["bookmark"], false],
  ])("%s under %j is %s", (child, ancestors, allowed) => {
    expect(spaceNestingAllowed(child, ancestors)).toBe(allowed);
  });

  it("knows which kinds hold children", () => {
    expect(
      ["tabs", "tab_pane", "toggle", "todo_item", "synced_block"].every(spaceHoldsChildren),
    ).toBe(true);
    expect(["paragraph", "database", "code", "synced_ref"].some(spaceHoldsChildren)).toBe(false);
  });

  it("holds children in columns but not in tables, contents or bookmarks", () => {
    expect(["column_list", "column"].every(spaceHoldsChildren)).toBe(true);
    expect(["table", "table_of_contents", "bookmark"].some(spaceHoldsChildren)).toBe(false);
    expect(["column_list", "column", "table_of_contents"].some(spaceAllowedInSynced)).toBe(false);
  });
});

describe("table block", () => {
  it("accepts a rectangular grid", () => {
    expect(decodesTable({ headerRow: true, rows: grid(2, 3) })).toBe(true);
    expect(decodesTable({ headerRow: false, rows: grid(1, 1) })).toBe(true);
  });

  it("refuses ragged rows, empty grids and oversized grids", () => {
    expect(decodesTable({ headerRow: true, rows: [...grid(1, 3), ...grid(1, 2)] })).toBe(false);
    expect(decodesTable({ headerRow: true, rows: [] })).toBe(false);
    expect(decodesTable({ headerRow: true, rows: [[]] })).toBe(false);
    expect(decodesTable({ headerRow: true, rows: grid(1, SPACE_TABLE_MAX_COLUMNS) })).toBe(true);
    expect(decodesTable({ headerRow: true, rows: grid(1, SPACE_TABLE_MAX_COLUMNS + 1) })).toBe(
      false,
    );
    expect(decodesTable({ headerRow: true, rows: grid(SPACE_TABLE_MAX_ROWS, 2) })).toBe(true);
    expect(decodesTable({ headerRow: true, rows: grid(SPACE_TABLE_MAX_ROWS + 1, 2) })).toBe(false);
  });

  it("refuses unknown content keys and a missing header flag", () => {
    expect(decodesTable({ headerRow: true, rows: grid(1, 1), widths: [1] })).toBe(false);
    expect(decodesTable({ rows: grid(1, 1) })).toBe(false);
  });

  it("decodes a table of contents with empty content only", () => {
    expect(Option.isSome(decodeToc({ ...base, type: "table_of_contents", content: {} }))).toBe(
      true,
    );
    expect(Option.isNone(decodeToc({ ...base, type: "table_of_contents", content: null }))).toBe(
      true,
    );
  });

  it("flattens to search text and a GFM table", () => {
    const content = {
      headerRow: true,
      rows: [
        [cell("Name"), cell("Note")],
        [
          cell("a|b"),
          [
            { text: "two", marks: [] },
            { text: "\nlines", marks: [] },
          ],
        ],
        [cell("back\\|slash"), cell("x")],
      ],
    };
    expect(spaceTableText(content)).toBe("Name Note\na|b two\nlines\nback\\|slash x");
    expect(spaceTableMarkdown(content)).toBe(
      "| Name | Note |\n| --- | --- |\n| a\\|b | two<br>lines |\n| back\\\\|slash | x |",
    );
  });

  it("renders cells through a custom renderer", () => {
    const content = { headerRow: false, rows: [[cell("x")]] };
    expect(spaceTableMarkdown(content, (runs) => `<${runs[0]?.text}>`)).toBe("| <x> |\n| --- |");
  });
});

describe("bookmark block", () => {
  it("accepts http and https urls with optional preview fields", () => {
    expect(decodesBookmark({ url: "https://example.com/a?b=1" })).toBe(true);
    expect(
      decodesBookmark({ url: "http://example.com", title: "T", description: "D", siteName: "S" }),
    ).toBe(true);
  });

  it("refuses other schemes, unparsable and oversized urls and long fields", () => {
    for (const url of ["javascript:alert(1)", "ftp://example.com", "not a url", ""]) {
      expect(decodesBookmark({ url })).toBe(false);
    }
    expect(decodesBookmark({ url: `https://example.com/${"a".repeat(2049 - 20)}` })).toBe(false);
    expect(decodesBookmark({ url: `https://e.com/${"a".repeat(2048 - 14)}` })).toBe(true);
    expect(decodesBookmark({ url: "https://example.com", title: "t".repeat(301) })).toBe(false);
    expect(decodesBookmark({ url: "https://example.com", title: "" })).toBe(false);
    expect(decodesBookmark({ url: "https://example.com", extra: 1 })).toBe(false);
  });

  it("checks urls", () => {
    expect(isSpaceBookmarkUrl("https://example.com")).toBe(true);
    expect(isSpaceBookmarkUrl("mailto:a@b.c")).toBe(false);
  });
});

describe("clipUtf16", () => {
  it("clips by UTF-16 units without splitting a surrogate pair", () => {
    expect(clipUtf16("abc", 5)).toBe("abc");
    expect(clipUtf16("abcdef", 3)).toBe("abc");
    expect(clipUtf16("ab😀cd", 3)).toBe("ab");
    expect(clipUtf16("ab😀cd", 4)).toBe("ab😀");
    expect(clipUtf16("😀", 1)).toBe("");
    expect(clipUtf16("😀", 0)).toBe("");
  });
});

describe("spaceMovesAllowed", () => {
  it("checks descendants of moved blocks against a synced destination", () => {
    const moved = [
      { depth: 1, type: "toggle" },
      { depth: 2, type: "tabs" },
    ];
    expect(spaceMovesAllowed(moved, ["synced_block"])).toBe(false);
    expect(spaceMovesAllowed(moved, [])).toBe(true);
    expect(spaceMovesAllowed([{ depth: 1, type: "synced_block" }], ["synced_block"])).toBe(false);
  });

  it("refuses a moved subtree that would nest column lists", () => {
    const moved = [
      { depth: 1, type: "toggle" },
      { depth: 2, type: "column_list" },
    ];
    expect(spaceMovesAllowed(moved, ["column", "column_list"])).toBe(false);
    expect(spaceMovesAllowed(moved, [])).toBe(true);
  });
});
