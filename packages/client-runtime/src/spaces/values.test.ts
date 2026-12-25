import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpacePageId,
  type SpaceBlock,
  type SpaceMark,
  type SpaceRichText,
} from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import {
  canEditSpaceBlockOnMobile,
  copySpaceBlocks,
  editSpaceMobileText,
  isKnownSpaceBlock,
  canEditSpaceBlock,
  isSpaceBookmarkBlock,
  isSpaceColumnBlock,
  isSpaceColumnListBlock,
  isSpaceDatabaseBlock,
  isSpaceListItem,
  isSpaceSyncedBlock,
  isSpaceSyncedRef,
  isSpaceTableBlock,
  isSpaceTableOfContentsBlock,
  joinSpaceTextBlocks,
  spaceBlockHoldsChildren,
  spaceBlockRuns,
  splitSpaceTextBlock,
} from "./index.ts";

const key = {
  environmentId: EnvironmentId.make("environment-1"),
  pageId: SpacePageId.make("page-1"),
};
function paragraph(text: string, marks: readonly SpaceMark[] = []): SpaceBlock {
  return {
    id: SpaceBlockId.make("a"),
    parentId: null,
    order: "a",
    type: "paragraph",
    version: 1,
    content: { runs: [{ text, marks }] },
  };
}

describe("shared Spaces editing", () => {
  it("edits UTF-16 ranges across styled runs while preserving links and untouched marks", () => {
    const block = {
      ...paragraph(""),
      content: {
        runs: [
          { text: "A😀", marks: [{ type: "bold", version: 1 }] },
          { text: "linked", marks: [{ type: "link", version: 1, href: "https://example.com" }] },
          {
            text: " end",
            marks: [
              { type: "italic", version: 1 },
              { type: "code", version: 1 },
            ],
          },
        ],
      },
    };
    const edited = editSpaceMobileText(block, { start: 3, end: 9, text: "new" });
    expect(spaceBlockRuns(edited)).toEqual([
      { text: "A😀", marks: [{ type: "bold", version: 1 }] },
      { text: "new", marks: [{ type: "link", version: 1, href: "https://example.com" }] },
      {
        text: " end",
        marks: [
          { type: "italic", version: 1 },
          { type: "code", version: 1 },
        ],
      },
    ]);
    expect(edited.id).toBe(block.id);
    expect(() => editSpaceMobileText(block, { start: 2, end: 3, text: "x" })).toThrow("UTF-16");
  });

  it("knows underline and palette colors, keeps unknown colors opaque, and leaves them read-only on mobile", () => {
    const red = paragraph("x", [{ type: "color", version: 1, value: "red" }]);
    expect(isKnownSpaceBlock(red)).toBe(true);
    expect(isKnownSpaceBlock(paragraph("x", [{ type: "underline", version: 1 }]))).toBe(true);
    const teal = paragraph("x", [{ type: "color", version: 1, value: "teal" }]);
    expect(isKnownSpaceBlock(teal)).toBe(true);
    expect(spaceBlockRuns(teal)?.[0]?.marks).toEqual([
      { type: "color", version: 1, value: "teal" },
    ]);
    expect(canEditSpaceBlockOnMobile(red)).toBe(false);
  });

  it("nests under toggles but keeps them read-only on mobile", () => {
    const toggle = { ...paragraph("summary"), type: "toggle" };
    expect(isSpaceListItem(toggle)).toBe(true);
    expect(canEditSpaceBlockOnMobile(toggle)).toBe(false);
    expect(spaceBlockRuns(toggle)).toEqual([{ text: "summary", marks: [] }]);
  });

  it.each([
    { marks: [] },
    {
      marks: [
        { type: "bold", version: 1 },
        { type: "italic", version: 1 },
        { type: "code", version: 1 },
        { type: "link", version: 1, href: "https://example.com/first" },
      ],
    },
  ] satisfies readonly { readonly marks: readonly SpaceMark[] }[])(
    "bounds rich-run payloads through repeated typing (marks: $marks)",
    ({ marks }) => {
      const boundaries = [
        { text: "bold", marks: [{ type: "bold", version: 1 }] },
        {
          text: "first link",
          marks: [{ type: "link", version: 1, href: "https://example.com/first" }],
        },
        {
          text: "second link",
          marks: [{ type: "link", version: 1, href: "https://example.com/second" }],
        },
      ];
      let block: SpaceBlock = {
        ...paragraph(""),
        content: { runs: [{ text: "a", marks }, ...boundaries] },
      };
      for (let offset = 1; offset <= 200; offset++) {
        block = editSpaceMobileText(block, {
          start: offset,
          end: offset,
          text: "x",
          marks: offset % 2 === 0 ? marks.toReversed() : marks,
        });
      }
      expect(spaceBlockRuns(block)).toEqual([
        { text: `a${"x".repeat(200)}`, marks },
        ...boundaries,
      ]);
      expect(JSON.stringify(block).length).toBeLessThan(1000);
    },
  );

  it.each([
    { mark: { type: "strike", version: 1 } },
    {
      mark: {
        type: "block_mention",
        version: 1,
        target: { ...key, blockId: SpaceBlockId.make("other") },
      },
    },
    { mark: { type: "link", version: 1, href: "javascript:alert(1)" } },
    { mark: { type: "link", version: 2, href: "https://example.com" } },
    { mark: { type: "future", version: 1, data: { keep: true } } },
  ] satisfies readonly { readonly mark: SpaceMark }[])(
    "keeps unsupported marks read-only on mobile ($mark.type)",
    ({ mark }) => {
      const block = paragraph("preserve", [mark]);
      expect(canEditSpaceBlockOnMobile(block)).toBe(false);
      expect(() => editSpaceMobileText(block, { start: 0, end: 1, text: "x" })).toThrow(
        "read-only",
      );
      expect(spaceBlockRuns(block)).toEqual([{ text: "preserve", marks: [mark] }]);
    },
  );

  it("keeps the first identity through split and join and produces an explicit merge tombstone", () => {
    const original = paragraph("hello world", [{ type: "bold", version: 1 }]);
    const [first, second] = splitSpaceTextBlock(original, 5, {
      id: SpaceBlockId.make("b"),
      order: "b",
    });
    expect(first.id).toBe(original.id);
    expect(second.id).toBe("b");
    expect(spaceBlockRuns(first)).toEqual([
      { text: "hello", marks: [{ type: "bold", version: 1 }] },
    ]);
    expect(spaceBlockRuns(second)).toEqual([
      { text: " world", marks: [{ type: "bold", version: 1 }] },
    ]);
    const joined = joinSpaceTextBlocks(first, second);
    expect(joined.block.id).toBe(original.id);
    expect(joined.tombstone).toEqual({ blockId: "b", mergedInto: "a" });
    expect(
      spaceBlockRuns(joined.block)
        ?.map((run) => run.text)
        .join(""),
    ).toBe("hello world");
  });

  it("starts a paragraph when a heading is split at its end", () => {
    const heading = {
      ...paragraph("Title"),
      type: "heading",
      content: { level: 2, runs: [{ text: "Title", marks: [] }] },
    } as never;
    const [first, second] = splitSpaceTextBlock(heading, 5, {
      id: SpaceBlockId.make("b"),
      order: "b",
    });
    expect(first).toBe(heading);
    expect(second).toMatchObject({ id: "b", type: "paragraph", content: { runs: [] } });
  });

  it("copies fresh subtree identities and remaps only internal mentions in the same page", () => {
    const parent = { ...paragraph("parent"), type: "bulleted_item" };
    const child = {
      ...paragraph(""),
      id: SpaceBlockId.make("b"),
      parentId: parent.id,
      content: {
        runs: [
          {
            text: "ref",
            marks: [
              { type: "block_mention", version: 1, target: { ...key, blockId: parent.id } },
              {
                type: "block_mention",
                version: 1,
                target: { ...key, pageId: SpacePageId.make("other-page"), blockId: parent.id },
              },
            ],
          },
        ],
      },
    };
    let id = 0;
    const copied = copySpaceBlocks([parent, child], key, () => SpaceBlockId.make(`copy-${++id}`));
    expect(copied.map((block) => [block.id, block.parentId])).toEqual([
      ["copy-1", null],
      ["copy-2", "copy-1"],
    ]);
    expect(spaceBlockRuns(copied[1]!)?.[0]?.marks).toEqual([
      { type: "block_mention", version: 1, target: { ...key, blockId: "copy-1" } },
      { type: "block_mention", version: 1, target: { ...key, pageId: "other-page", blockId: "a" } },
    ]);
  });

  it("copies a tabs subtree with fresh ids and remapped parents", () => {
    const tabs = { ...paragraph(""), id: "t", type: "tabs", content: {} };
    const pane = { ...tabs, id: "p", parentId: "t", type: "tab_pane", content: { title: "One" } };
    const child = { ...paragraph("body"), id: "c", parentId: "p" };
    let id = 0;
    const copied = copySpaceBlocks(
      [tabs, pane, child].map((b) => b as SpaceBlock),
      key,
      () => SpaceBlockId.make(`copy-${++id}`),
    );
    expect(copied.map((block) => [block.id, block.parentId, block.type])).toEqual([
      ["copy-1", null, "tabs"],
      ["copy-2", "copy-1", "tab_pane"],
      ["copy-3", "copy-2", "paragraph"],
    ]);
    expect(copied[1]!.content).toEqual({ title: "One" });
  });

  it("copies a synced copy as is, holds children in originals only and refuses to duplicate an original", () => {
    const original: SpaceBlock = {
      ...paragraph(""),
      id: SpaceBlockId.make("o"),
      type: "synced_block",
      content: {},
    };
    const copy: SpaceBlock = {
      ...paragraph(""),
      id: SpaceBlockId.make("r"),
      type: "synced_ref",
      content: { sourceBlockId: "o" },
    };
    expect([original, copy].map(canEditSpaceBlock)).toEqual([true, true]);
    expect(isSpaceSyncedBlock(original) && isSpaceSyncedRef(copy)).toBe(true);
    expect([original, copy].map(spaceBlockHoldsChildren)).toEqual([true, false]);
    const [copied] = copySpaceBlocks([copy], key, () => SpaceBlockId.make("fresh"));
    expect(copied).toMatchObject({ id: "fresh", content: { sourceBlockId: "o" } });
    expect(() => copySpaceBlocks([original], key, () => SpaceBlockId.make("fresh"))).toThrow();
  });

  it("accepts hideTitle only as true on a database block", () => {
    const database = (extra: object) => ({
      ...paragraph(""),
      type: "database",
      content: { databaseId: "d", viewIds: [], ...extra },
    });
    expect(
      [{ hideTitle: true }, {}, { hideTitle: false }].map((e) => isSpaceDatabaseBlock(database(e))),
    ).toEqual([true, true, false]);
  });

  it.each([
    { ...paragraph(""), type: "child_page", content: { pageId: "nested" } },
    { ...paragraph(""), type: "future", content: { opaqueRef: "a" } },
    paragraph("unknown", [{ type: "future", version: 1, blockId: "a" }]),
  ])(
    "refuses to pretend copying can duplicate unknown references or nested page ownership ($type)",
    (block) => {
      expect(() => copySpaceBlocks([block], key, () => SpaceBlockId.make("copy"))).toThrow();
    },
  );

  describe("table, table of contents, column and bookmark blocks", () => {
    const base = { ...paragraph(""), content: {} };
    const cell = (text: string, marks: readonly SpaceMark[] = []) => [{ text, marks }];
    const table = (rows: SpaceRichText[][], extra: Record<string, number[]> = {}): SpaceBlock => ({
      ...base,
      type: "table",
      content: { headerRow: true, rows, ...extra },
    });

    it("recognises each kind strictly and keeps them out of the known blocks", () => {
      const blocks: SpaceBlock[] = [
        table([[cell("a")]]),
        { ...base, type: "table_of_contents" },
        { ...base, type: "column_list" },
        { ...base, type: "column" },
        { ...base, type: "bookmark", content: { url: "https://example.com", title: "T" } },
      ];
      expect(blocks.map(isKnownSpaceBlock)).toEqual([false, false, false, false, false]);
      expect([
        isSpaceTableBlock(blocks[0]),
        isSpaceTableOfContentsBlock(blocks[1]),
        isSpaceColumnListBlock(blocks[2]),
        isSpaceColumnBlock(blocks[3]),
        isSpaceBookmarkBlock(blocks[4]),
      ]).toEqual([true, true, true, true, true]);
      expect(blocks.map(canEditSpaceBlock)).toEqual([true, true, true, true, true]);
      expect(blocks.map(canEditSpaceBlockOnMobile)).toEqual([false, false, false, false, false]);
    });

    it("refuses unknown content keys, ragged tables and unsafe bookmarks", () => {
      expect(
        isSpaceTableOfContentsBlock({ ...base, type: "table_of_contents", content: { a: 1 } }),
      ).toBe(false);
      expect(isSpaceColumnListBlock({ ...base, type: "column_list", content: { a: 1 } })).toBe(
        false,
      );
      expect(isSpaceColumnBlock({ ...base, type: "column", content: { a: 1 } })).toBe(false);
      expect(isSpaceTableBlock(table([[cell("a")]], { widths: [1] }))).toBe(false);
      expect(isSpaceTableBlock(table([[cell("a"), cell("b")], [cell("c")]]))).toBe(false);
      expect(
        isSpaceBookmarkBlock({
          ...base,
          type: "bookmark",
          content: { url: "javascript:alert(1)" },
        }),
      ).toBe(false);
      expect(canEditSpaceBlock(table([[cell("a")]], { widths: [1] }))).toBe(false);
    });

    it("makes a table with an unknown mark or an unsafe link read-only", () => {
      expect(canEditSpaceBlock(table([[cell("a", [{ type: "future", version: 1 }])]]))).toBe(false);
      expect(
        canEditSpaceBlock(
          table([[cell("a", [{ type: "link", version: 1, href: "javascript:alert(1)" }])]]),
        ),
      ).toBe(false);
      expect(
        canEditSpaceBlock(
          table([[cell("a", [{ type: "link", version: 1, href: "https://example.com" }])]]),
        ),
      ).toBe(true);
    });

    it("holds children in columns only", () => {
      expect(spaceBlockHoldsChildren({ ...base, type: "column_list" })).toBe(true);
      expect(spaceBlockHoldsChildren({ ...base, type: "column" })).toBe(true);
      expect(spaceBlockHoldsChildren(table([[cell("a")]]))).toBe(false);
      expect(spaceBlockHoldsChildren({ ...base, type: "table_of_contents" })).toBe(false);
    });

    it("copies a table with remapped mentions in its cells", () => {
      const mention: SpaceMark = {
        type: "block_mention",
        version: 1,
        target: { ...key, blockId: SpaceBlockId.make("a") },
      };
      const copied = copySpaceBlocks([table([[cell("see", [mention])]])], key, () =>
        SpaceBlockId.make("copy-1"),
      );
      expect(isSpaceTableBlock(copied[0])).toBe(true);
      expect(JSON.stringify(copied[0]!.content)).toContain('"blockId":"copy-1"');
    });
  });
});
