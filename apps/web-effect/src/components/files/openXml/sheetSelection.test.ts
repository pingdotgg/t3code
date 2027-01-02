import { assert, describe, it } from "@effect/vitest";
import {
  selectionAt,
  selectionKeyReducer,
  type CellRange,
  type Selection,
} from "@betteroffice/xlsx/headless";

import {
  copyRange,
  extendSelection,
  LAST_CELL,
  selectCell,
  settleMerges,
  sheetSelectionKey,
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

describe("Shift+Arrow ranges around merged cells", () => {
  const cell = (row: number, col: number) => ({ row, col });
  const box = (top: number, left: number, bottom: number, right: number) => ({
    top,
    left,
    bottom,
    right,
  });
  const press = (
    start: Selection,
    keys: ReadonlyArray<string>,
    merges: ReadonlyArray<CellRange>,
    {
      shiftKey = true,
      ctrlKey = false,
      usedRange,
      hidden = { rows: [], columns: [] },
    }: {
      shiftKey?: boolean;
      ctrlKey?: boolean;
      usedRange?: { bottom: number; right: number };
      hidden?: { rows: Array<Span>; columns: Array<Span> };
    } = {},
  ) =>
    keys.reduce((selection, key) => {
      const limits = {
        rows: Math.max((usedRange?.bottom ?? LAST_CELL.row) + 1, selection.focus.row + 1),
        cols: Math.max((usedRange?.right ?? LAST_CELL.col) + 1, selection.focus.col + 1),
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

  it("leaves a merged cell after a drag or Shift+click inside it", () => {
    const b1d1 = [box(0, 1, 0, 3)];
    const b1 = selectionAt(cell(0, 1));
    const dragged = extendSelection(b1, cell(0, 2), b1d1);
    assert.deepStrictEqual(dragged, b1);
    assert.deepStrictEqual(
      press(dragged, ["ArrowLeft"], b1d1, { shiftKey: false }),
      selectionAt(cell(0, 0)),
    );
    assert.deepStrictEqual(press(dragged, ["ArrowLeft"], b1d1), {
      anchor: cell(0, 1),
      focus: cell(0, 0),
    });
    assert.deepStrictEqual(extendSelection(b1, cell(0, 4), b1d1), {
      anchor: cell(0, 1),
      focus: cell(0, 4),
    });
  });

  it("extends a range past merged cells and shrinks it back", () => {
    const toD1 = press(selectionAt(cell(0, 0)), ["ArrowRight"], a1c1e1g1);
    assert.deepStrictEqual(toD1, { anchor: cell(0, 0), focus: cell(0, 3) });
    const toH1 = press(toD1, ["ArrowRight", "ArrowRight"], a1c1e1g1);
    assert.deepStrictEqual(toH1, { anchor: cell(0, 0), focus: cell(0, 7) });
    assert.deepStrictEqual(press(toH1, ["ArrowLeft", "ArrowLeft"], a1c1e1g1), toD1);
    assert.deepStrictEqual(press(toD1, ["ArrowLeft"], a1c1e1g1), selectionAt(cell(0, 0)));

    const b2d3 = [box(1, 1, 2, 3)];
    const toE4 = press(selectionAt(cell(1, 1)), ["ArrowRight", "ArrowDown"], b2d3);
    assert.deepStrictEqual(toE4, { anchor: cell(1, 1), focus: cell(3, 4) });
    assert.deepStrictEqual(
      press(toE4, ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowLeft"], b2d3),
      { anchor: cell(1, 1), focus: cell(1, 0) },
    );
  });

  it("shrinks a range out of a chain of merged cells it does not start in", () => {
    const chain = [box(0, 2, 0, 4), box(1, 3, 1, 5)];
    assert.deepStrictEqual(press({ anchor: cell(0, 0), focus: cell(1, 5) }, ["ArrowLeft"], chain), {
      anchor: cell(0, 0),
      focus: cell(1, 1),
    });
  });

  it("steps past a merged cell and the hidden column after it, and stops at the sheet's edge", () => {
    const hidden = { rows: [], columns: [{ start: 3, end: 3 }] };
    assert.deepStrictEqual(
      press(selectionAt(cell(0, 0)), ["ArrowRight"], [box(0, 0, 0, 2)], { hidden }),
      { anchor: cell(0, 0), focus: cell(0, 4) },
    );
    const start = selectionAt(cell(0, LAST_CELL.col - 2));
    assert.deepStrictEqual(
      press(start, ["ArrowRight"], [box(0, LAST_CELL.col - 2, 0, LAST_CELL.col)]),
      start,
    );
  });

  it("keeps a Ctrl+Arrow jump inside the used range when its last row or column is hidden, as apps/web (#59901)", () => {
    const jump = { usedRange: { bottom: 2, right: 2 }, shiftKey: false, ctrlKey: true };
    const lastHidden = [{ start: 2, end: 2 }];
    const a1 = selectionAt(cell(0, 0));
    assert.deepStrictEqual(
      press(a1, ["ArrowRight"], [], { ...jump, hidden: { rows: [], columns: lastHidden } }),
      selectionAt(cell(0, 1)),
    );
    assert.deepStrictEqual(
      press(a1, ["ArrowDown"], [], { ...jump, hidden: { rows: lastHidden, columns: [] } }),
      selectionAt(cell(1, 0)),
    );
  });

  it("keeps Ctrl+Shift+Arrow jumps as the engine makes them", () => {
    const table = { usedRange: { bottom: 19, right: 4 }, ctrlKey: true };
    const title = [box(0, 0, 0, 4)];
    const columnA = press(selectionAt(cell(0, 0)), ["ArrowDown"], title, table);
    assert.deepStrictEqual(press(columnA, ["ArrowRight"], title, table), {
      anchor: cell(0, 0),
      focus: cell(19, 4),
    });
  });

  it("keeps Ctrl+Arrow jumps inside a merged cell at the used range edge, as apps/web (#60705)", () => {
    const jump = { usedRange: { bottom: 19, right: 4 }, shiftKey: false, ctrlKey: true };
    const a1 = selectionAt(cell(0, 0));
    assert.deepStrictEqual(press(a1, ["ArrowRight"], [box(0, 0, 0, 4)], jump), a1);
    assert.deepStrictEqual(press(a1, ["Enter"], [box(0, 0, 2, 0)], jump), selectionAt(cell(3, 0)));
  });
});

it("Ctrl+A selects every cell on a non-Latin layout, as apps/web (#70274)", () => {
  // Ctrl+A on a Russian layout types "ф" on the A key.
  const action = selectionKeyReducer(
    selectionAt({ row: 2, col: 1 }),
    sheetSelectionKey({
      key: "ф",
      code: "KeyA",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
    }),
    { rows: 10, cols: 4, rowsPerPage: 10 },
  );
  assert.strictEqual(action.type, "move");
  if (action.type !== "move") return;
  assert.deepStrictEqual(action.selection, {
    anchor: { row: 0, col: 0 },
    focus: { row: 9, col: 3 },
  });
});
