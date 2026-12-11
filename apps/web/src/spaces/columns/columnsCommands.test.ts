import { describe, expect, it } from "vite-plus/test";
import type { SpaceBlock } from "@t2code/contracts/spaces";

import { caretIn, id, paragraph, setup } from "../test/adapterHarness";
import {
  addColumn,
  fillColumn,
  insertColumns,
  removeLastColumn,
  unwrapColumns,
} from "./columnsCommands";

const container = (key: string, type: string, extra: Partial<SpaceBlock> = {}): SpaceBlock => ({
  id: id(key),
  parentId: null,
  order: key,
  type,
  version: 1,
  content: {},
  ...extra,
});

/** A list of two columns holding "alpha" and "beta", then a root paragraph. */
const columnsBlocks = (): SpaceBlock[] => [
  container("l", "column_list"),
  container("c1", "column", { parentId: id("l"), order: "a" }),
  paragraph("a", "alpha", { parentId: id("c1") }),
  container("c2", "column", { parentId: id("l"), order: "b" }),
  paragraph("b", "beta", { parentId: id("c2") }),
  paragraph("z", "tail", { order: "z" }),
];

const shape = (fixture: ReturnType<typeof setup>) =>
  fixture.blocks().map((block) => [block.id, block.parentId, block.type]);

describe("columns commands", () => {
  it("inserts a list of columns, each with an empty paragraph, in place of an empty paragraph", () => {
    const fixture = setup([paragraph("a", "")]);
    caretIn(fixture, "a");
    expect(fixture.run(insertColumns(fixture.adapter, id("a"), 3))).toBe(true);
    const blocks = fixture.blocks();
    const list = blocks.find((block) => block.type === "column_list")!;
    const columns = blocks.filter((block) => block.type === "column");
    expect(blocks.some((block) => block.id === id("a"))).toBe(false);
    expect(columns.map((column) => column.parentId)).toEqual([list.id, list.id, list.id]);
    expect(new Set(columns.map((column) => column.order)).size).toBe(3);
    for (const column of columns)
      expect(blocks.filter((block) => block.parentId === column.id).map((b) => b.type)).toEqual([
        "paragraph",
      ]);
    expect(blocks.at(-1)?.parentId).toBeNull();
    expect(fixture.state.selection.$from.parent.type.name).toBe("paragraph");
  });

  it("refuses columns inside a column, at any depth", () => {
    const fixture = setup([
      ...columnsBlocks(),
      container("t", "tabs", { parentId: id("c1"), order: "t" }),
      container("p", "tab_pane", { parentId: id("t") }),
      paragraph("deep", "", { parentId: id("p") }),
    ]);
    expect(fixture.run(insertColumns(fixture.adapter, id("a"), 2))).toBe(false);
    expect(fixture.run(insertColumns(fixture.adapter, id("deep"), 2))).toBe(false);
  });

  it("refuses to drag columns into a column, or a block holding columns into one, at any depth", () => {
    const fixture = setup([
      ...columnsBlocks(),
      paragraph("tg", "t", { type: "toggle", parentId: id("c1"), order: "t" }),
      container("l2", "column_list", { order: "y" }),
      container("d1", "column", { parentId: id("l2"), order: "a" }),
      paragraph("d", "delta", { parentId: id("d1") }),
      paragraph("tg2", "t2", { type: "toggle", order: "x" }),
      container("l3", "column_list", { parentId: id("tg2"), order: "a" }),
      container("e1", "column", { parentId: id("l3"), order: "a" }),
      paragraph("e", "echo", { parentId: id("e1") }),
    ]);
    expect(fixture.adapter.move(id("l2"), id("tg"))(fixture.state)).toBe(false);
    expect(fixture.adapter.move(id("tg2"), id("c2"))(fixture.state)).toBe(false);
    expect(fixture.run(fixture.adapter.move(id("l2"), id("tg")))).toBe(false);
    expect(fixture.run(fixture.adapter.move(id("tg2"), null, id("z")))).toBe(true);
  });

  it("adds columns up to five, then stops", () => {
    const fixture = setup(columnsBlocks());
    for (const count of [3, 4, 5]) {
      expect(fixture.run(addColumn(fixture.adapter, id("l")))).toBe(true);
      expect(fixture.blocks().filter((block) => block.type === "column")).toHaveLength(count);
    }
    expect(fixture.run(addColumn(fixture.adapter, id("l")))).toBe(false);
    const last = fixture
      .blocks()
      .filter((block) => block.parentId === id("l"))
      .at(-1)!;
    expect(fixture.blocks().filter((block) => block.parentId === last.id)).toHaveLength(1);
  });

  it("removes the last column and moves its blocks to the end of the one before", () => {
    const fixture = setup(columnsBlocks());
    expect(fixture.run(removeLastColumn(fixture.adapter, id("l")))).toBe(true);
    expect(shape(fixture)).toEqual([
      [id("l"), null, "column_list"],
      [id("c1"), id("l"), "column"],
      [id("a"), id("c1"), "paragraph"],
      [id("b"), id("c1"), "paragraph"],
      [id("z"), null, "paragraph"],
    ]);
    const orderOf = (key: string) => fixture.blocks().find((block) => block.id === id(key))!.order;
    expect(orderOf("a") < orderOf("b")).toBe(true);
    expect(fixture.run(removeLastColumn(fixture.adapter, id("l")))).toBe(false);
  });

  it("drops a last column that holds only the empty paragraph a new column starts with", () => {
    const fixture = setup(columnsBlocks());
    expect(fixture.run(addColumn(fixture.adapter, id("l")))).toBe(true);
    expect(fixture.run(removeLastColumn(fixture.adapter, id("l")))).toBe(true);
    expect(shape(fixture)).toEqual(shape(setup(columnsBlocks())));
  });

  it("unwraps the list into its blocks in column order at the list's place", () => {
    const fixture = setup([paragraph("first", "one", { order: "0" }), ...columnsBlocks()]);
    expect(fixture.run(unwrapColumns(fixture.adapter, id("l")))).toBe(true);
    expect(shape(fixture)).toEqual([
      [id("first"), null, "paragraph"],
      [id("a"), null, "paragraph"],
      [id("b"), null, "paragraph"],
      [id("z"), null, "paragraph"],
    ]);
    const orders = fixture.blocks().map((block) => block.order);
    expect([...orders].sort()).toEqual(orders);
  });

  it("refuses to unwrap or shrink around blocks that cannot change parent", () => {
    const fixture = setup([
      ...columnsBlocks(),
      container("db", "database", {
        parentId: id("c2"),
        order: "d",
        content: { databaseId: "db1", viewIds: [] },
      }),
    ]);
    expect(fixture.run(unwrapColumns(fixture.adapter, id("l")))).toBe(false);
    expect(fixture.run(removeLastColumn(fixture.adapter, id("l")))).toBe(false);
  });

  it("writes into an empty column by adding one paragraph", () => {
    const fixture = setup([
      container("l", "column_list"),
      container("c1", "column", { parentId: id("l"), order: "a" }),
      container("c2", "column", { parentId: id("l"), order: "b" }),
      paragraph("b", "beta", { parentId: id("c2") }),
    ]);
    expect(fixture.run(fillColumn(fixture.adapter, id("c2")))).toBe(false);
    expect(fixture.run(fillColumn(fixture.adapter, id("c1")))).toBe(true);
    expect(shape(fixture).filter(([, parent]) => parent === id("c1"))).toHaveLength(1);
  });

  it("opens pages an agent wrote with six columns, none, or a column outside a list", () => {
    const six = Array.from({ length: 6 }, (_, i) =>
      container(`c${i}`, "column", { parentId: id("l"), order: `c${i}` }),
    );
    const fixture = setup([
      container("l", "column_list"),
      ...six,
      container("empty", "column_list", { order: "e" }),
      container("loose", "column", { order: "f" }),
      paragraph("kept", "text", { order: "g" }),
    ]);
    expect(fixture.blocks().filter((block) => block.type === "column")).toHaveLength(7);
    expect(fixture.state.doc.firstChild?.type.name).toBe("spaceColumnList");
    expect(fixture.run(addColumn(fixture.adapter, id("l")))).toBe(false);
  });
});
