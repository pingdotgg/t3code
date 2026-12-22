import { describe, expect, it } from "vite-plus/test";

import {
  selectionAt,
  selectionKeyReducer,
  type CellRange,
  type Selection,
} from "@betteroffice/xlsx/headless";

import {
  extendSelection,
  isSignedNumberDisplay,
  lastCell,
  selectCell,
  settleMerges,
  skipHidden,
  type Span,
} from "./sheet-cells";

describe("selectCell", () => {
  it("resolves the merged cell reached after stepping off hidden rows or columns", () => {
    const c5e5 = { top: 4, bottom: 4, left: 2, right: 4 };
    const rows3to4 = { rows: [{ start: 2, end: 3 }], columns: [] };
    expect(selectCell({ row: 2, col: 3 }, [c5e5], rows3to4)).toEqual(
      selectionAt({ row: 4, col: 2 }),
    );
    expect(
      selectCell({ row: 2, col: 3 }, [{ top: 2, bottom: 3, left: 3, right: 4 }, c5e5], rows3to4),
    ).toEqual(selectionAt({ row: 4, col: 2 }));
    expect(
      selectCell(
        { row: lastCell.row, col: 3 },
        [{ top: lastCell.row - 3, bottom: lastCell.row - 2, left: 2, right: 4 }],
        { rows: [{ start: lastCell.row - 1, end: lastCell.row }], columns: [] },
      ),
    ).toEqual(selectionAt({ row: lastCell.row - 3, col: 2 }));
  });
});

describe("isSignedNumberDisplay", () => {
  it("accepts signed numeric displays including unsigned exponents and rejects formula shapes", () => {
    const accepted = [
      "-1.2E5",
      "-123456.00E0",
      "+1500.0E0",
      "+1.5e3",
      "-123456.E0",
      "-1.23E+05",
      "-1.2E-3",
      "-12.50",
      "-€5.00",
      "-50 %",
      "-1 234,50 €",
    ];
    const rejected = [
      "-$E1",
      "+$E1",
      "- E1",
      "+ E1",
      "- 1 E1",
      "-.E1",
      "-%E1",
      "-,E1",
      "- e+1",
      "-1 e+1",
      "- ",
      "+.",
      "-$",
      "-%",
      "-1e",
      "-1e+",
      "-1/2",
      "-1.5x",
      "-1+1",
      "=1+1",
      "-1/ABC",
    ];
    expect(accepted.filter((text) => !isSignedNumberDisplay(text))).toEqual([]);
    expect(rejected.filter((text) => isSignedNumberDisplay(text))).toEqual([]);
  });
});

describe("settleMerges", () => {
  const cell = (row: number, col: number) => ({ row, col });
  const box = (top: number, left: number, bottom: number, right: number) => ({
    top,
    left,
    bottom,
    right,
  });
  const press = (
    start: Selection,
    keys: readonly string[],
    merges: readonly CellRange[],
    {
      shiftKey = true,
      ctrlKey = false,
      used,
      hidden = { rows: [], columns: [] },
    }: {
      shiftKey?: boolean;
      ctrlKey?: boolean;
      used?: { bottom: number; right: number };
      hidden?: { rows: Span[]; columns: Span[] };
    } = {},
  ) =>
    keys.reduce((selection, key) => {
      const limits = {
        rows: Math.max((used?.bottom ?? lastCell.row) + 1, selection.focus.row + 1),
        cols: Math.max((used?.right ?? lastCell.col) + 1, selection.focus.col + 1),
        rowsPerPage: 10,
      };
      const action = selectionKeyReducer(
        selection,
        { key, shiftKey, ctrlKey, metaKey: false },
        limits,
      );
      if (action.type !== "move") throw new Error(`expected a move for ${key}`);
      const jump = ctrlKey && key !== "Enter" && key !== "PageDown" && key !== "PageUp";
      const settled = settleMerges(selection, action.selection, merges, hidden, !jump);
      const bounds = jump ? { row: limits.rows - 1, col: limits.cols - 1 } : undefined;
      return skipHidden(selection.focus, settled, hidden, merges, bounds);
    }, start);
  const a1c1e1g1 = [box(0, 0, 0, 2), box(0, 4, 0, 6)];

  it("extends a Shift+Arrow range past merged cells and shrinks it back", () => {
    const toD1 = press(selectionAt(cell(0, 0)), ["ArrowRight"], a1c1e1g1);
    expect(toD1).toEqual({ anchor: cell(0, 0), focus: cell(0, 3) });
    const toH1 = press(toD1, ["ArrowRight", "ArrowRight"], a1c1e1g1);
    expect(toH1).toEqual({ anchor: cell(0, 0), focus: cell(0, 7) });
    expect(press(toH1, ["ArrowLeft", "ArrowLeft"], a1c1e1g1)).toEqual(toD1);
    expect(press(toD1, ["ArrowLeft"], a1c1e1g1)).toEqual(selectionAt(cell(0, 0)));
    const all = { anchor: cell(0, 0), focus: cell(0, 2) };
    expect(press(all, ["ArrowLeft"], a1c1e1g1)).toEqual(selectionAt(cell(0, 0)));

    const b2d3 = [box(1, 1, 2, 3)];
    const toE4 = press(selectionAt(cell(1, 1)), ["ArrowRight", "ArrowDown"], b2d3);
    expect(toE4).toEqual({ anchor: cell(1, 1), focus: cell(3, 4) });
    expect(
      press(toE4, ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowLeft"], b2d3),
    ).toEqual({ anchor: cell(1, 1), focus: cell(1, 0) });
  });

  it("shrinks a range out of a chain of merged cells it does not start in", () => {
    const chain = [box(0, 2, 0, 4), box(1, 3, 1, 5)];
    expect(press({ anchor: cell(0, 0), focus: cell(1, 5) }, ["ArrowLeft"], chain)).toEqual({
      anchor: cell(0, 0),
      focus: cell(1, 1),
    });
    const c1e1 = [box(0, 2, 0, 4)];
    const used = { bottom: 1, right: 4 };
    const toE1 = press(selectionAt(cell(1, 3)), ["ArrowUp"], c1e1, { used });
    const jumped = press(toE1, ["ArrowRight"], c1e1, { used, ctrlKey: true });
    expect(press(jumped, ["ArrowLeft"], c1e1, { used })).toEqual({
      anchor: cell(1, 3),
      focus: cell(0, 3),
    });
  });

  it("steps a range past a merged cell and the hidden column after it", () => {
    const hidden = { rows: [], columns: [{ start: 3, end: 3 }] };
    expect(press(selectionAt(cell(0, 0)), ["ArrowRight"], [box(0, 0, 0, 2)], { hidden })).toEqual({
      anchor: cell(0, 0),
      focus: cell(0, 4),
    });
  });

  it("keeps a Ctrl+Arrow jump inside the used range when its last row or column is hidden", () => {
    const used = { bottom: 2, right: 2 };
    const jump = { used, shiftKey: false, ctrlKey: true };
    const lastHidden = [{ start: 2, end: 2 }];
    const a1 = selectionAt(cell(0, 0));
    expect(
      press(a1, ["ArrowRight"], [], { ...jump, hidden: { rows: [], columns: lastHidden } }),
    ).toEqual(selectionAt(cell(0, 1)));
    expect(
      press(a1, ["ArrowDown"], [], { ...jump, hidden: { rows: lastHidden, columns: [] } }),
    ).toEqual(selectionAt(cell(1, 0)));
  });

  it("keeps a range that cannot step past a merged cell at the sheet's edge", () => {
    const start = selectionAt(cell(0, lastCell.col - 2));
    expect(press(start, ["ArrowRight"], [box(0, lastCell.col - 2, 0, lastCell.col)])).toEqual(
      start,
    );
  });

  it("moves an arrow key out of a range whose focus is in a merged cell", () => {
    const toE1 = { anchor: cell(0, 0), focus: cell(0, 4) };
    expect(press(toE1, ["ArrowRight"], a1c1e1g1, { shiftKey: false })).toEqual(
      selectionAt(cell(0, 7)),
    );
  });

  it("leaves a merged cell after a drag or Shift+click inside it", () => {
    const b1d1 = [box(0, 1, 0, 3)];
    const b1 = selectionAt(cell(0, 1));
    const dragged = extendSelection(b1, cell(0, 2), b1d1);
    expect(dragged).toEqual(b1);
    expect(press(dragged, ["ArrowLeft"], b1d1, { shiftKey: false })).toEqual(
      selectionAt(cell(0, 0)),
    );
    expect(press(dragged, ["ArrowLeft"], b1d1)).toEqual({ anchor: cell(0, 1), focus: cell(0, 0) });
    expect(extendSelection(b1, cell(0, 4), b1d1)).toEqual({
      anchor: cell(0, 1),
      focus: cell(0, 4),
    });
  });

  it("keeps Ctrl+Shift+Arrow jumps as the engine makes them", () => {
    const table = { used: { bottom: 19, right: 4 }, ctrlKey: true };
    const title = [box(0, 0, 0, 4)];
    const columnA = press(selectionAt(cell(0, 0)), ["ArrowDown"], title, table);
    expect(press(columnA, ["ArrowRight"], title, table)).toEqual({
      anchor: cell(0, 0),
      focus: cell(19, 4),
    });
    const b1e1 = [box(0, 1, 0, 4)];
    const toB1 = press(selectionAt(cell(0, 0)), ["ArrowRight"], b1e1);
    expect(press(toB1, ["ArrowRight"], b1e1, { ...table, shiftKey: false })).toEqual(
      selectionAt(cell(0, 1)),
    );
  });

  it("keeps Ctrl+Arrow jumps inside a merged cell at the used range edge", () => {
    const jump = { used: { bottom: 19, right: 4 }, shiftKey: false, ctrlKey: true };
    const a1 = selectionAt(cell(0, 0));
    expect(press(a1, ["ArrowRight"], [box(0, 0, 0, 4)], jump)).toEqual(a1);
    expect(press(a1, ["Enter"], [box(0, 0, 2, 0)], jump)).toEqual(selectionAt(cell(3, 0)));
  });
});
