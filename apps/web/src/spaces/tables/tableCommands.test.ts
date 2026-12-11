import { describe, expect, it } from "vite-plus/test";
import { TextSelection } from "@tiptap/pm/state";
import { SPACE_TABLE_MAX_COLUMNS, SPACE_TABLE_MAX_ROWS } from "@t2code/contracts/spaces";

import { id, paragraph, setup } from "../test/adapterHarness";
import { tableBlock } from "../test/tableFixtures";
import {
  addTableColumn,
  addTableRow,
  deleteTableColumn,
  deleteTableRow,
  goToTableCell,
} from "./tableCommands";
import { insertTable, insertTableOfContents } from "./insertBlock";

type Harness = ReturnType<typeof setup>;

/** Puts the caret at the end of one cell of the first table. */
function caretAt(harness: Harness, row: number, column: number) {
  let found = -1;
  let seen = 0;
  harness.state.doc.descendants((node, pos) => {
    if (node.type.name === "spaceTableCell" && found < 0) {
      const width = harness.state.doc.firstChild!.firstChild!.childCount;
      if (seen++ === row * width + column) found = pos + 1 + node.content.size;
    }
    return found < 0;
  });
  harness.dispatch(harness.state.tr.setSelection(TextSelection.create(harness.state.doc, found)));
}

const grid = (harness: Harness) =>
  (harness.blocks()[0]!.content as { rows: { text: string }[][][] }).rows.map((row) =>
    row.map((cell) => cell.map((run) => run.text).join("")),
  );

const two = () =>
  tableBlock("t", [
    ["a", "b"],
    ["c", "d"],
  ]);

describe("table commands", () => {
  it("adds a row below the caret row and moves the caret into it", () => {
    const harness = setup([two(), paragraph("z", "after")]);
    caretAt(harness, 0, 1);
    expect(harness.run(addTableRow(id("t")))).toBe(true);
    expect(grid(harness)).toEqual([
      ["a", "b"],
      ["", ""],
      ["c", "d"],
    ]);
    const { $head } = harness.state.selection;
    expect($head.parent.type.name).toBe("spaceTableCell");
    expect([$head.index($head.depth - 2), $head.index($head.depth - 1)]).toEqual([1, 1]);
  });

  it("adds a column right of the caret column, at the end when the caret is elsewhere", () => {
    const harness = setup([two(), paragraph("z", "after")]);
    caretAt(harness, 1, 0);
    harness.run(addTableColumn(id("t")));
    expect(grid(harness)).toEqual([
      ["a", "", "b"],
      ["c", "", "d"],
    ]);
    harness.dispatch(
      harness.state.tr.setSelection(
        TextSelection.create(harness.state.doc, harness.state.doc.content.size - 2),
      ),
    );
    harness.run(addTableColumn(id("t")));
    expect(grid(harness)[0]).toEqual(["a", "", "b", ""]);
  });

  it("deletes the caret row and column but never the last one", () => {
    const harness = setup([two()]);
    caretAt(harness, 0, 0);
    harness.run(deleteTableRow(id("t")));
    expect(grid(harness)).toEqual([["c", "d"]]);
    expect(harness.run(deleteTableRow(id("t")))).toBe(false);
    caretAt(harness, 0, 1);
    harness.run(deleteTableColumn(id("t")));
    expect(grid(harness)).toEqual([["c"]]);
    expect(harness.run(deleteTableColumn(id("t")))).toBe(false);
  });

  it("stops at 100 rows and 20 columns", () => {
    const wide = setup([
      tableBlock("t", [Array.from({ length: SPACE_TABLE_MAX_COLUMNS }, () => "")]),
    ]);
    expect(wide.run(addTableColumn(id("t")))).toBe(false);
    const tall = setup([
      tableBlock(
        "t",
        Array.from({ length: SPACE_TABLE_MAX_ROWS }, () => [""]),
      ),
    ]);
    expect(tall.run(addTableRow(id("t")))).toBe(false);
  });

  it("undoes a row edit as one step", () => {
    const harness = setup([two()]);
    caretAt(harness, 1, 1);
    harness.run(addTableRow(id("t")));
    expect(grid(harness)).toHaveLength(3);
    harness.run(harness.adapter.undoLocal());
    expect(grid(harness)).toHaveLength(2);
  });

  it("toggles the header row through the adapter and undoes it", () => {
    const harness = setup([two()]);
    expect(harness.run(harness.adapter.setTableHeaderRow(id("t"), true))).toBe(false);
    expect(harness.run(harness.adapter.setTableHeaderRow(id("t"), false))).toBe(true);
    expect(harness.blocks()[0]!.content).toMatchObject({ headerRow: false });
    harness.run(harness.adapter.undoLocal());
    expect(harness.blocks()[0]!.content).toMatchObject({ headerRow: true });
  });

  it("moves between cells in reading order and one row down", () => {
    const harness = setup([two()]);
    caretAt(harness, 0, 1);
    harness.run(goToTableCell("next"));
    expect(harness.state.selection.$head.parent.textContent).toBe("c");
    harness.run(goToTableCell("previous"));
    expect(harness.state.selection.$head.parent.textContent).toBe("b");
    harness.run(goToTableCell("below"));
    expect(harness.state.selection.$head.parent.textContent).toBe("d");
    expect(harness.run(goToTableCell("next"))).toBe(false);
    expect(harness.run(goToTableCell("below"))).toBe(false);
  });

  it("inserts a 3 by 3 header table over an empty paragraph with a new id", () => {
    const harness = setup([paragraph("p", "")]);
    expect(harness.run(insertTable(harness.adapter, id("p")))).toBe(true);
    const [table, tail] = harness.blocks();
    expect(table).toMatchObject({ type: "table", content: { headerRow: true } });
    expect(table!.id).not.toBe(id("p"));
    expect(grid(harness)).toHaveLength(3);
    expect(tail).toMatchObject({ type: "paragraph" });
    expect(harness.state.selection.$head.parent.type.name).toBe("spaceTableCell");
  });

  it("inserts a table of contents before the next block and puts the caret there", () => {
    const harness = setup([paragraph("a", "one"), paragraph("b", "two")]);
    expect(harness.run(insertTableOfContents(harness.adapter, id("a")))).toBe(true);
    expect(harness.blocks().map((block) => block.type)).toEqual([
      "paragraph",
      "table_of_contents",
      "paragraph",
    ]);
    expect(harness.state.doc.child(1).type.name).toBe("spaceToc");
    expect(harness.state.selection.$head.parent.textContent).toBe("two");
  });
});
