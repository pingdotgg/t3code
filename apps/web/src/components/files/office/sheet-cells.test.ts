import { describe, expect, it } from "vite-plus/test";

import {
  selectionAt,
  selectionKeyReducer,
  type CellRange,
  type Selection,
} from "@betteroffice/xlsx/headless";

import {
  coverMerges,
  lastCell,
  selectCell,
  settleMerges,
  skipHidden,
  type Span,
} from "./sheet-cells";

describe("coverMerges", () => {
  it.each([false, true])("expands a long merge chain (reversed: %s)", (reversed) => {
    const count = 15_000;
    const merges = Array.from({ length: count }, (_, i) => ({
      top: i,
      bottom: i + 1,
      left: i % 2,
      right: i % 2,
    }));
    if (reversed) merges.reverse();
    const range = { top: count, bottom: count, left: 0, right: 1 };

    expect(coverMerges(range, merges)).toEqual({ ...range, top: 0 });
    expect(range.top).toBe(count);
  });

  it("revisits merges reached through expansion on every edge without including distant merges", () => {
    const merges = [
      { top: 1, bottom: 1, left: 0, right: 2 },
      { top: 1, bottom: 2, left: 3, right: 3 },
      { top: 3, bottom: 3, left: 3, right: 5 },
      { top: 2, bottom: 5, left: 2, right: 2 },
      { top: 6, bottom: 7, left: 6, right: 7 },
    ];
    const range = { top: 3, bottom: 3, left: 2, right: 3 };

    expect(coverMerges(range, merges)).toEqual({ top: 1, bottom: 5, left: 0, right: 5 });
    expect(coverMerges(range, [])).toEqual(range);
    expect(coverMerges({ top: 6, bottom: 6, left: 0, right: 0 }, merges)).toEqual({
      top: 6,
      bottom: 6,
      left: 0,
      right: 0,
    });
  });
});

describe("skipHidden", () => {
  const a1b1 = { top: 0, bottom: 0, left: 0, right: 1 };
  const span = (i: number) => ({ start: i, end: i });
  const move = (
    from: { row: number; col: number },
    to: { row: number; col: number },
    hidden: { rows?: { start: number; end: number }[]; columns?: { start: number; end: number }[] },
    merges = [a1b1],
  ) => {
    const spans = { rows: hidden.rows ?? [], columns: hidden.columns ?? [] };
    const previous = selectionAt(from);
    const next = settleMerges(previous, selectionAt(to), merges, spans);
    return skipHidden(previous.focus, next, spans, merges);
  };

  it("selects the first cell of a merged cell reached across a hidden column", () => {
    expect(move({ row: 0, col: 3 }, { row: 0, col: 2 }, { columns: [span(2)] })).toEqual(
      selectionAt({ row: 0, col: 0 }),
    );
  });

  it("stays on the visible cell when the merged cell's first cell is hidden", () => {
    expect(move({ row: 0, col: 3 }, { row: 0, col: 2 }, { columns: [span(0), span(2)] })).toEqual(
      selectionAt({ row: 0, col: 1 }),
    );
    expect(move({ row: 0, col: 2 }, { row: 0, col: 1 }, { columns: [span(0)] })).toEqual(
      selectionAt({ row: 0, col: 1 }),
    );
    expect(
      move({ row: 2, col: 0 }, { row: 1, col: 0 }, { rows: [span(0)] }, [
        { top: 0, bottom: 1, left: 0, right: 0 },
      ]),
    ).toEqual(selectionAt({ row: 1, col: 0 }));
    expect(
      move({ row: 0, col: 3 }, { row: 0, col: 2 }, { columns: [span(0), span(2)] }, [
        a1b1,
        { top: 0, bottom: 0, left: 2, right: 3 },
      ]),
    ).toEqual(selectionAt({ row: 0, col: 1 }));
  });

  it("steps down in the visible grid from a linked merge with every column hidden", () => {
    const a1a2 = { top: 0, bottom: 1, left: 0, right: 0 };
    const hidden = { columns: [span(0)] };
    const { focus } = selectCell({ row: 0, col: 0 }, [a1a2], { rows: [], ...hidden });
    expect(move(focus, { row: focus.row + 1, col: focus.col }, hidden, [a1a2])).toEqual(
      selectionAt({ row: 1, col: 1 }),
    );
  });

  it("lands on the nearest visible cell when a jump reaches hidden edge rows or columns", () => {
    expect(
      move(
        { row: 14, col: 3 },
        { row: 0, col: 0 },
        { rows: [{ start: 0, end: 2 }], columns: [span(0), span(1)] },
        [],
      ),
    ).toEqual(selectionAt({ row: 3, col: 2 }));
    expect(
      move({ row: 0, col: 2 }, { row: 0, col: 1 }, { columns: [span(0)] }, [
        { top: 0, bottom: 0, left: 0, right: 3 },
      ]),
    ).toEqual(selectionAt({ row: 0, col: 2 }));
    expect(
      move(
        { row: lastCell.row - 5, col: 0 },
        { row: lastCell.row, col: 0 },
        { rows: [{ start: lastCell.row - 2, end: lastCell.row - 1 }, span(lastCell.row)] },
        [],
      ),
    ).toEqual(selectionAt({ row: lastCell.row - 3, col: 0 }));
  });
});

describe("selectCell", () => {
  const b2c2 = { top: 1, bottom: 1, left: 1, right: 2 };
  const none = { rows: [], columns: [] };

  it("selects the merged cell's first visible cell, or the nearest visible cell past a hidden one", () => {
    expect(selectCell({ row: 1, col: 2 }, [b2c2], none)).toEqual(selectionAt({ row: 1, col: 1 }));
    expect(
      selectCell({ row: 1, col: 2 }, [b2c2], { rows: [], columns: [{ start: 1, end: 1 }] }),
    ).toEqual(selectionAt({ row: 1, col: 2 }));
    expect(
      selectCell({ row: 2, col: 1 }, [{ top: 1, bottom: 2, left: 1, right: 1 }], {
        rows: [{ start: 1, end: 1 }],
        columns: [],
      }),
    ).toEqual(selectionAt({ row: 2, col: 1 }));
    expect(
      selectCell({ row: 1, col: 1 }, [b2c2], { rows: [], columns: [{ start: 1, end: 1 }] }),
    ).toEqual(selectionAt({ row: 1, col: 2 }));
    expect(
      selectCell({ row: 1, col: 1 }, [{ top: 1, bottom: 3, left: 1, right: 1 }], {
        rows: [{ start: 1, end: 2 }],
        columns: [],
      }),
    ).toEqual(selectionAt({ row: 3, col: 1 }));
    expect(
      selectCell({ row: 1, col: 1 }, [b2c2], { rows: [], columns: [{ start: 1, end: 2 }] }),
    ).toEqual(selectionAt({ row: 1, col: 3 }));
    expect(
      selectCell({ row: 0, col: 0 }, [{ top: 0, bottom: 1, left: 0, right: 0 }], {
        rows: [],
        columns: [{ start: 0, end: 0 }],
      }),
    ).toEqual(selectionAt({ row: 0, col: 1 }));
    expect(
      selectCell({ row: 1, col: lastCell.col }, [], {
        rows: [],
        columns: [{ start: lastCell.col - 1, end: lastCell.col }],
      }),
    ).toEqual(selectionAt({ row: 1, col: lastCell.col - 2 }));
    expect(
      selectCell({ row: 0, col: 0 }, [], { rows: [{ start: 0, end: lastCell.row }], columns: [] }),
    ).toEqual(selectionAt({ row: 0, col: 0 }));
    expect(selectCell({ row: 2, col: 2 }, [b2c2], none)).toEqual(selectionAt({ row: 2, col: 2 }));
    expect(selectCell({ row: 2, col: 2 }, [], none)).toEqual(selectionAt({ row: 2, col: 2 }));
  });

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
      const action = selectionKeyReducer(
        selection,
        { key, shiftKey, ctrlKey, metaKey: false },
        {
          rows: Math.max((used?.bottom ?? lastCell.row) + 1, selection.focus.row + 1),
          cols: Math.max((used?.right ?? lastCell.col) + 1, selection.focus.col + 1),
          rowsPerPage: 10,
        },
      );
      if (action.type !== "move") throw new Error(`expected a move for ${key}`);
      const settled = settleMerges(selection, action.selection, merges, hidden, !ctrlKey);
      return skipHidden(selection.focus, settled, hidden, merges);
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
  });

  it("steps a range past a merged cell and the hidden column after it", () => {
    const hidden = { rows: [], columns: [{ start: 3, end: 3 }] };
    expect(press(selectionAt(cell(0, 0)), ["ArrowRight"], [box(0, 0, 0, 2)], { hidden })).toEqual({
      anchor: cell(0, 0),
      focus: cell(0, 4),
    });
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
});
