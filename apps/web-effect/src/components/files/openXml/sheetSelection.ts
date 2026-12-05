import {
  normalizeRange,
  selectionAt,
  type CellAddr,
  type CellRange,
  type Selection,
} from "@betteroffice/xlsx/headless";

// apps/web's sheet-cells: how the Excel preview's selection moves around merged and hidden cells.

/** The sheet's last cell, zero-based: row 1,048,576 in column XFD. */
export const LAST_CELL = { row: 1048575, col: 16383 };

/** The most cells one copy reads from the workbook worker. */
export const COPY_CELL_LIMIT = 200_000;

/** A run of hidden rows or columns, zero-based and inclusive. */
export type Span = { readonly start: number; readonly end: number };

export function contains(range: CellRange, cell: CellAddr) {
  return (
    cell.row >= range.top &&
    cell.row <= range.bottom &&
    cell.col >= range.left &&
    cell.col <= range.right
  );
}

/** Grows a range until it covers every merged cell it touches, as Excel selects. */
export function coverMerges(range: CellRange, merges: ReadonlyArray<CellRange>): CellRange {
  let grown = range;
  for (let pass = 0; pass < 2; pass++) {
    const next = merges.reduce(
      (current, merge) => (overlaps(current, merge) ? union(current, merge) : current),
      grown,
    );
    if (same(next, grown)) return next;
    grown = next;
  }
  // Each overlap inequality becomes true only once as the selection grows. Sweep sorted
  // edges so a chain of merges cannot force repeated full scans.
  const sweeps = (
    [
      { mergeEdge: "top", rangeEdge: "bottom", direction: 1 },
      { mergeEdge: "bottom", rangeEdge: "top", direction: -1 },
      { mergeEdge: "left", rangeEdge: "right", direction: 1 },
      { mergeEdge: "right", rangeEdge: "left", direction: -1 },
    ] as const
  ).map(({ mergeEdge, rangeEdge, direction }) => ({
    rangeEdge,
    direction,
    position: 0,
    edges: merges
      .map((merge, index) => ({ index, value: direction * merge[mergeEdge] }))
      .sort((a, b) => a.value - b.value),
  }));
  const crossed = new Uint8Array(merges.length);
  let changed;
  do {
    changed = false;
    for (const sweep of sweeps) {
      let edge = sweep.edges[sweep.position];
      while (edge && edge.value <= sweep.direction * grown[sweep.rangeEdge]) {
        const index = edge.index;
        crossed[index] = (crossed[index] ?? 0) + 1;
        const merge = merges[index];
        if (crossed[index] === 4 && merge) {
          const next = union(grown, merge);
          changed ||= !same(grown, next);
          grown = next;
        }
        edge = sweep.edges[++sweep.position];
      }
    }
  } while (changed);
  return grown;
}

/**
 * Selects a cell, or the first visible cell of the merged cell holding it. A hidden row or column the cell cannot
 * leave within its merge gives way to the nearest visible one after it, then before it, and a merged cell it lands in
 * that way is selected from its own first visible cell.
 */
export function selectCell(
  cell: CellAddr,
  merges: ReadonlyArray<CellRange>,
  hidden: HiddenSpans,
): Selection {
  const merge = merges.find((item) => contains(item, cell)) ?? {
    top: cell.row,
    bottom: cell.row,
    left: cell.col,
    right: cell.col,
  };
  const firstVisible = (range: CellRange) => ({
    row: visible(range.top, range.bottom, hidden.rows, LAST_CELL.row),
    col: visible(range.left, range.right, hidden.columns, LAST_CELL.col),
  });
  const landed = firstVisible(merge);
  const target = merges.find((candidate) => contains(candidate, landed));
  return selectionAt(target ? firstVisible(target) : landed);
}

function visible(start: number, end: number, spans: ReadonlyArray<Span>, last: number) {
  let index = start;
  while (index <= last) {
    const span = hiddenSpan(index, spans);
    if (!span) return index;
    index = span.end + 1;
  }
  index = start - 1;
  while (index >= 0) {
    const span = hiddenSpan(index, spans);
    if (!span) return index;
    index = span.start - 1;
  }
  return start;
}

/**
 * Moves a collapsed selection the way Excel moves its active cell around merged cells: landing
 * in one selects its first cell unless that cell is hidden, and a step that stays inside the
 * merged cell it started from steps past it.
 */
export function settleMerges(
  previous: Selection,
  next: Selection,
  merges: ReadonlyArray<CellRange>,
  hidden: HiddenSpans,
): Selection {
  if (!collapsed(next)) return next;
  const merge = merges.find((candidate) => contains(candidate, next.focus));
  if (!merge) return next;
  if (!collapsed(previous) || !contains(merge, previous.focus))
    return selectionAt(mergeFocus(next.focus, merge, hidden));
  const cell = {
    row: clamp(past(previous.focus.row, next.focus.row, merge.top, merge.bottom), LAST_CELL.row),
    col: clamp(past(previous.focus.col, next.focus.col, merge.left, merge.right), LAST_CELL.col),
  };
  const landed = merges.find((candidate) => contains(candidate, cell));
  return selectionAt(mergeFocus(cell, landed, hidden));
}

type HiddenSpans = { readonly rows: ReadonlyArray<Span>; readonly columns: ReadonlyArray<Span> };

/**
 * Moves a selection's focus off hidden rows and columns, on in the direction it moved, as
 * Excel's arrow keys skip them. A move that hits a hidden edge lands on the nearest visible cell
 * back toward where it started.
 */
export function skipHidden(
  from: CellAddr,
  selection: Selection,
  hidden: HiddenSpans,
  merges: ReadonlyArray<CellRange>,
): Selection {
  const focus = {
    row: clear(from.row, selection.focus.row, hidden.rows, LAST_CELL.row),
    col: clear(from.col, selection.focus.col, hidden.columns, LAST_CELL.col),
  };
  if (focus.row === selection.focus.row && focus.col === selection.focus.col) return selection;
  if (collapsed(selection)) {
    const merge = merges.find((candidate) => contains(candidate, focus));
    if (merge && contains(merge, from)) return selectionAt(from);
    return selectionAt(mergeFocus(focus, merge, hidden));
  }
  return { anchor: selection.anchor, focus };
}

/** The selected cells, grown over merges: what the grid outlines. */
export const selectedRange = (selection: Selection, merges: ReadonlyArray<CellRange>) =>
  coverMerges(normalizeRange(selection), merges);

/**
 * The cells a copy reads: the selection clipped to the sheet's used range, so a whole column or
 * the whole sheet copies its cells rather than a million empty rows. Undefined past the limit.
 */
export function copyRange(
  selection: Selection,
  merges: ReadonlyArray<CellRange>,
  used: CellRange | undefined,
): CellRange | undefined {
  const selected = selectedRange(selection, merges);
  const clipped = {
    ...selected,
    bottom: Math.min(selected.bottom, Math.max(selected.top, used?.bottom ?? 0)),
    right: Math.min(selected.right, Math.max(selected.left, used?.right ?? 0)),
  };
  const cells = (clipped.bottom - clipped.top + 1) * (clipped.right - clipped.left + 1);
  return cells > COPY_CELL_LIMIT ? undefined : clipped;
}

const clamp = (value: number, last: number) => Math.min(last, Math.max(0, value));

/** Where a move along one axis lands once past any hidden span it ended in. */
function clear(from: number, to: number, spans: ReadonlyArray<Span>, last: number): number {
  const span = hiddenSpan(to, spans);
  if (!span || to === from) return to;
  const forward = to > from;
  const next = forward ? span.end + 1 : span.start - 1;
  if (next < 0 || next > last) {
    let back = forward ? span.start - 1 : span.end + 1;
    while (forward ? back > from : back < from) {
      const hidden = hiddenSpan(back, spans);
      if (!hidden) return back;
      back = forward ? hidden.start - 1 : hidden.end + 1;
    }
    return from;
  }
  return clear(from, next, spans, last);
}

const hiddenSpan = (index: number, spans: ReadonlyArray<Span>) =>
  spans.find((candidate) => index >= candidate.start && index <= candidate.end);

/** One step along an axis: past the merge's far edge in the direction of the move. */
function past(from: number, to: number, low: number, high: number) {
  if (to > from) return high + 1;
  if (to < from) return low - 1;
  return from;
}

function mergeFocus(cell: CellAddr, merge: CellRange | undefined, hidden: HiddenSpans): CellAddr {
  return merge &&
    !hidden.rows.some((span) => merge.top >= span.start && merge.top <= span.end) &&
    !hidden.columns.some((span) => merge.left >= span.start && merge.left <= span.end)
    ? { row: merge.top, col: merge.left }
    : cell;
}

function collapsed(selection: Selection) {
  return (
    selection.anchor.row === selection.focus.row && selection.anchor.col === selection.focus.col
  );
}

function overlaps(a: CellRange, b: CellRange) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function union(a: CellRange, b: CellRange): CellRange {
  return {
    top: Math.min(a.top, b.top),
    left: Math.min(a.left, b.left),
    bottom: Math.max(a.bottom, b.bottom),
    right: Math.max(a.right, b.right),
  };
}

function same(a: CellRange, b: CellRange) {
  return a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right;
}
