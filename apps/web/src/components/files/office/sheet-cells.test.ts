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
    bottom,
    left,
    right,
  });
  const run = (
    start: Selection,
    keys: readonly string[],
    merges: readonly CellRange[],
    {
      shiftKey = true,
      ctrlKey = false,
      metaKey = false,
      used,
      hidden = { rows: [], columns: [] },
    }: {
      shiftKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      used?: { bottom: number; right: number };
      hidden?: { rows: Span[]; columns: Span[] };
    } = {},
  ) =>
    keys.reduce((sel, key) => {
      const command = ctrlKey || metaKey;
      const action = selectionKeyReducer(
        sel,
        { key, shiftKey, ctrlKey, metaKey },
        {
          rows: Math.max((used?.bottom ?? lastCell.row) + 1, sel.focus.row + 1),
          cols: Math.max((used?.right ?? lastCell.col) + 1, sel.focus.col + 1),
          rowsPerPage: 10,
        },
      );
      if (action.type !== "move") throw new Error(`expected move for ${key}`);
      const settled = settleMerges(sel, action.selection, merges, hidden, !command);
      return skipHidden(sel.focus, settled, hidden, merges);
    }, start);

  it("extends and shrinks Shift+Arrow ranges across merged cells", () => {
    const row = [box(0, 0, 0, 2), box(0, 4, 0, 6)];
    const atD1 = run(selectionAt(cell(0, 0)), ["ArrowRight"], row);
    expect(atD1).toEqual({ anchor: cell(0, 0), focus: cell(0, 3) });
    const atE1 = run(atD1, ["ArrowRight"], row);
    expect(run(atE1, ["ArrowRight"], row, { shiftKey: false })).toEqual(selectionAt(cell(0, 7)));
    const atH1 = run(atE1, ["ArrowRight"], row);
    expect(atH1).toEqual({ anchor: cell(0, 0), focus: cell(0, 7) });
    expect(run(atH1, ["ArrowLeft", "ArrowLeft"], row)).toEqual(atD1);
    expect(run(atD1, ["ArrowLeft"], row)).toEqual(selectionAt(cell(0, 0)));

    const b2d3 = [box(1, 1, 2, 3)];
    const b2e4 = run(selectionAt(cell(1, 1)), ["ArrowRight", "ArrowDown"], b2d3);
    expect(b2e4).toEqual({ anchor: cell(1, 1), focus: cell(3, 4) });
    expect(run(b2e4, ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowLeft"], b2d3)).toEqual({
      anchor: cell(1, 1),
      focus: cell(1, 0),
    });

    const chain = [box(0, 2, 0, 4), box(1, 3, 1, 5)];
    expect(run({ anchor: cell(0, 0), focus: cell(1, 5) }, ["ArrowLeft"], chain)).toEqual({
      anchor: cell(0, 0),
      focus: cell(1, 1),
    });
    const hidden = { rows: [], columns: [{ start: 3, end: 3 }] };
    expect(run(selectionAt(cell(0, 0)), ["ArrowRight"], [row[0]!], { hidden })).toEqual({
      anchor: cell(0, 0),
      focus: cell(0, 4),
    });
    const b1c1 = [box(0, 1, 0, 2)];
    const pastHidden = run(selectionAt(cell(0, 1)), ["ArrowRight"], b1c1, { hidden });
    expect(pastHidden).toEqual({ anchor: cell(0, 1), focus: cell(0, 4) });
    const backToB1 = run(pastHidden, ["ArrowLeft"], b1c1, { hidden });
    expect(backToB1).toEqual(selectionAt(cell(0, 1)));
    expect(run(backToB1, ["ArrowLeft"], b1c1, { hidden })).toEqual({
      anchor: cell(0, 1),
      focus: cell(0, 0),
    });
    expect(run(backToB1, ["ArrowDown"], b1c1, { shiftKey: false, hidden })).toEqual(
      selectionAt(cell(1, 1)),
    );

    const table = { used: { bottom: 19, right: 4 } };
    const title = [box(0, 0, 0, 4)];
    const colA = run(selectionAt(cell(0, 0)), ["ArrowDown"], title, { ...table, ctrlKey: true });
    expect(colA).toEqual({ anchor: cell(0, 0), focus: cell(19, 0) });
    expect(run(colA, ["a"], title, { ...table, shiftKey: false, ctrlKey: true })).toEqual({
      anchor: cell(0, 0),
      focus: cell(19, 4),
    });
    expect(run(colA, ["ArrowRight"], title, { ...table, ctrlKey: true })).toEqual({
      anchor: cell(0, 0),
      focus: cell(19, 4),
    });
    expect(
      run(selectionAt(cell(1, 4)), ["ArrowUp"], title, {
        ...table,
        shiftKey: false,
        ctrlKey: true,
      }),
    ).toEqual(selectionAt(cell(0, 0)));
    expect(
      run(selectionAt(cell(0, 0)), ["a"], [box(0, 0, 0, 1)], {
        used: { bottom: 0, right: 1 },
        shiftKey: false,
        ctrlKey: true,
      }),
    ).toEqual({ anchor: cell(0, 0), focus: cell(0, 1) });

    const adjacent = [box(0, 0, 0, 2), box(0, 3, 0, 5)];
    expect(
      run({ anchor: cell(0, 0), focus: cell(0, 6) }, ["ArrowLeft", "ArrowLeft"], adjacent),
    ).toEqual(selectionAt(cell(0, 0)));
    expect(
      run({ anchor: cell(0, 1), focus: cell(0, 2) }, ["ArrowLeft"], [box(0, 1, 0, 3)]),
    ).toEqual(selectionAt(cell(0, 1)));

    const edge = [box(0, lastCell.col - 2, 0, lastCell.col)];
    expect(run(selectionAt(cell(0, lastCell.col - 2)), ["ArrowRight"], edge)).toEqual(
      selectionAt(cell(0, lastCell.col - 2)),
    );
  });
});
