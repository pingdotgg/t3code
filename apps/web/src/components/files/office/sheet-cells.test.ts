import { describe, expect, it } from "vite-plus/test";

import { selectionAt } from "@betteroffice/xlsx/headless";

import { coverMerges, lastCell, selectCell, settleMerges, skipHidden } from "./sheet-cells";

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
      selectCell({ row: 2, col: 3 }, [{ top: 4, bottom: 4, left: 1, right: 4 }], {
        rows: [{ start: 2, end: 3 }],
        columns: [{ start: 1, end: 1 }],
      }),
    ).toEqual(selectionAt({ row: 4, col: 2 }));
    expect(
      selectCell(
        { row: lastCell.row, col: 3 },
        [{ top: lastCell.row - 3, bottom: lastCell.row - 2, left: 2, right: 4 }],
        { rows: [{ start: lastCell.row - 1, end: lastCell.row }], columns: [] },
      ),
    ).toEqual(selectionAt({ row: lastCell.row - 3, col: 2 }));
    expect(
      selectCell({ row: 2, col: 1 }, [{ top: 1, bottom: 2, left: 2, right: 4 }], {
        rows: [{ start: 0, end: lastCell.row }],
        columns: [{ start: 1, end: 1 }],
      }),
    ).toEqual(selectionAt({ row: 1, col: 2 }));
  });
});
