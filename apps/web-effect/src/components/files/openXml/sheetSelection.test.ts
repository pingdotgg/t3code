import { assert, it } from "@effect/vitest";
import { selectionAt } from "@betteroffice/xlsx/headless";

import {
  copyRange,
  LAST_CELL,
  selectCell,
  settleMerges,
  skipHidden,
  type Span,
} from "./sheetSelection.ts";

const used = { top: 0, left: 0, bottom: 9, right: 3 };

it("a copy grows over merged cells and stops at the used range", () => {
  const merges = [{ top: 2, left: 1, bottom: 4, right: 2 }];
  assert.deepStrictEqual(
    copyRange({ anchor: { row: 3, col: 0 }, focus: { row: 3, col: 1 } }, merges, used),
    { top: 2, left: 0, bottom: 4, right: 2 },
  );
  assert.deepStrictEqual(
    copyRange({ anchor: { row: LAST_CELL.row, col: 1 }, focus: { row: 0, col: 1 } }, [], used),
    { top: 0, left: 1, bottom: 9, right: 1 },
  );
  assert.strictEqual(
    copyRange({ anchor: { row: 0, col: 0 }, focus: { row: 999, col: 999 } }, [], {
      top: 0,
      left: 0,
      bottom: 999,
      right: 999,
    }),
    undefined,
  );
});

it("arrowing into a merged cell whose first row or column is hidden selects its visible cell", () => {
  const a1b1 = { top: 0, bottom: 0, left: 0, right: 1 };
  const span = (i: number): Span => ({ start: i, end: i });
  const move = (
    from: { row: number; col: number },
    to: { row: number; col: number },
    hidden: { rows?: Array<Span>; columns?: Array<Span> },
    merges = [a1b1],
  ) => {
    const spans = { rows: hidden.rows ?? [], columns: hidden.columns ?? [] };
    const previous = selectionAt(from);
    return skipHidden(
      previous.focus,
      settleMerges(previous, selectionAt(to), merges, spans),
      spans,
      merges,
    );
  };
  assert.deepStrictEqual(
    move({ row: 0, col: 2 }, { row: 0, col: 1 }, { columns: [span(0)] }),
    selectionAt({ row: 0, col: 1 }),
  );
  assert.deepStrictEqual(
    move({ row: 2, col: 0 }, { row: 1, col: 0 }, { rows: [span(0)] }, [
      { top: 0, bottom: 1, left: 0, right: 0 },
    ]),
    selectionAt({ row: 1, col: 0 }),
  );
  assert.deepStrictEqual(
    move({ row: 0, col: 3 }, { row: 0, col: 2 }, { columns: [span(0), span(2)] }, [
      a1b1,
      { top: 0, bottom: 0, left: 2, right: 3 },
    ]),
    selectionAt({ row: 0, col: 1 }),
  );
});

it("a jump that reaches hidden edge rows or columns lands on the nearest visible cell", () => {
  const span = (i: number): Span => ({ start: i, end: i });
  const move = (
    from: { row: number; col: number },
    to: { row: number; col: number },
    hidden: { rows?: Array<Span>; columns?: Array<Span> },
    merges: Array<{ top: number; bottom: number; left: number; right: number }>,
  ) => {
    const spans = { rows: hidden.rows ?? [], columns: hidden.columns ?? [] };
    const previous = selectionAt(from);
    return skipHidden(
      previous.focus,
      settleMerges(previous, selectionAt(to), merges, spans),
      spans,
      merges,
    );
  };
  assert.deepStrictEqual(
    move(
      { row: 14, col: 3 },
      { row: 0, col: 0 },
      { rows: [{ start: 0, end: 2 }], columns: [span(0), span(1)] },
      [],
    ),
    selectionAt({ row: 3, col: 2 }),
  );
  assert.deepStrictEqual(
    move({ row: 0, col: 2 }, { row: 0, col: 1 }, { columns: [span(0)] }, [
      { top: 0, bottom: 0, left: 0, right: 3 },
    ]),
    selectionAt({ row: 0, col: 2 }),
  );
  assert.deepStrictEqual(
    move(
      { row: LAST_CELL.row - 5, col: 0 },
      { row: LAST_CELL.row, col: 0 },
      { rows: [{ start: LAST_CELL.row - 2, end: LAST_CELL.row - 1 }, span(LAST_CELL.row)] },
      [],
    ),
    selectionAt({ row: LAST_CELL.row - 3, col: 0 }),
  );
});

it("arrowing down from a linked merged cell with every column hidden steps through the visible grid", () => {
  const a1a2 = { top: 0, bottom: 1, left: 0, right: 0 };
  const hidden = { rows: [], columns: [{ start: 0, end: 0 }] };
  const { focus } = selectCell({ row: 0, col: 0 }, [a1a2], hidden);
  const previous = selectionAt(focus);
  const next = settleMerges(
    previous,
    selectionAt({ row: focus.row + 1, col: focus.col }),
    [a1a2],
    hidden,
  );
  assert.deepStrictEqual(
    skipHidden(previous.focus, next, hidden, [a1a2]),
    selectionAt({ row: 1, col: 1 }),
  );
});

it("clicking a merged cell selects its first visible cell, or the nearest visible cell past a hidden one", () => {
  const b2c2 = { top: 1, bottom: 1, left: 1, right: 2 };
  const none = { rows: [], columns: [] };
  assert.deepStrictEqual(
    selectCell({ row: 1, col: 2 }, [b2c2], none),
    selectionAt({ row: 1, col: 1 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 1, col: 2 }, [b2c2], { rows: [], columns: [{ start: 1, end: 1 }] }),
    selectionAt({ row: 1, col: 2 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 2, col: 1 }, [{ top: 1, bottom: 2, left: 1, right: 1 }], {
      rows: [{ start: 1, end: 1 }],
      columns: [],
    }),
    selectionAt({ row: 2, col: 1 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 1, col: 1 }, [b2c2], { rows: [], columns: [{ start: 1, end: 1 }] }),
    selectionAt({ row: 1, col: 2 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 1, col: 1 }, [{ top: 1, bottom: 3, left: 1, right: 1 }], {
      rows: [{ start: 1, end: 2 }],
      columns: [],
    }),
    selectionAt({ row: 3, col: 1 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 1, col: 1 }, [b2c2], { rows: [], columns: [{ start: 1, end: 2 }] }),
    selectionAt({ row: 1, col: 3 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 0, col: 0 }, [{ top: 0, bottom: 1, left: 0, right: 0 }], {
      rows: [],
      columns: [{ start: 0, end: 0 }],
    }),
    selectionAt({ row: 0, col: 1 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 1, col: LAST_CELL.col }, [], {
      rows: [],
      columns: [{ start: LAST_CELL.col - 1, end: LAST_CELL.col }],
    }),
    selectionAt({ row: 1, col: LAST_CELL.col - 2 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 0, col: 0 }, [], { rows: [{ start: 0, end: LAST_CELL.row }], columns: [] }),
    selectionAt({ row: 0, col: 0 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 2, col: 2 }, [b2c2], none),
    selectionAt({ row: 2, col: 2 }),
  );
  assert.deepStrictEqual(selectCell({ row: 2, col: 2 }, [], none), selectionAt({ row: 2, col: 2 }));
});

it("a link to a hidden cell selects the merged cell it lands in from that merge's first visible cell", () => {
  const c5e5 = { top: 4, bottom: 4, left: 2, right: 4 };
  const rows3to4 = { rows: [{ start: 2, end: 3 }], columns: [] };
  assert.deepStrictEqual(
    selectCell({ row: 2, col: 3 }, [c5e5], rows3to4),
    selectionAt({ row: 4, col: 2 }),
  );
  assert.deepStrictEqual(
    selectCell({ row: 2, col: 3 }, [{ top: 2, bottom: 3, left: 3, right: 4 }, c5e5], rows3to4),
    selectionAt({ row: 4, col: 2 }),
  );
  assert.deepStrictEqual(
    selectCell(
      { row: LAST_CELL.row, col: 3 },
      [{ top: LAST_CELL.row - 3, bottom: LAST_CELL.row - 2, left: 2, right: 4 }],
      { rows: [{ start: LAST_CELL.row - 1, end: LAST_CELL.row }], columns: [] },
    ),
    selectionAt({ row: LAST_CELL.row - 3, col: 2 }),
  );
});
