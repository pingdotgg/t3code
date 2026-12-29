// Adapted from opencode (MIT). Copyright (c) 2025 opencode. See LICENSE.opencode.
import type { XlsxAnchor } from "@betteroffice/xlsx";
import {
  extendTo,
  selectionAt,
  type CellAddr,
  type CellRange,
  type Selection,
} from "@betteroffice/xlsx/headless";

/** The sheet's last cell, zero-based: row 1,048,576 in column XFD. */
export const lastCell = { row: 1048575, col: 16383 };

/** A column's letters, such as "A", "Z" or "AA". */
export function columnName(index: number): string {
  return (
    (index < 26 ? "" : columnName(Math.floor(index / 26) - 1)) +
    String.fromCharCode(65 + (index % 26))
  );
}

/** The cells an export anchor names: one range for a cell or range anchor, none for any other kind. */
export function anchorRange(anchor: XlsxAnchor): CellRange[] {
  if (anchor.kind !== "cell" && anchor.kind !== "range") return [];

  const range = parseRange(anchor.a1);

  return range ? [range] : [];
}

/** An A1 cell or range, such as "B2" or "A1:F20"; undefined for anything else. */
export function parseRange(a1: string): CellRange | undefined {
  // A lone cell is its own last corner; an empty one, as in "A1:", names no range.
  const corners = a1.split(":");
  const first = parseCell(corners[0] ?? "");
  const last = corners.length === 1 ? first : parseCell(corners[1] ?? "");

  if (!first || !last) return undefined;

  return {
    top: Math.min(first.row, last.row),
    left: Math.min(first.col, last.col),
    bottom: Math.max(first.row, last.row),
    right: Math.max(first.col, last.col),
  };
}

/** Grows a range until it covers every merged cell it touches, as Excel selects. */
export function coverMerges(range: CellRange, merges: readonly CellRange[]): CellRange {
  let grown = range;
  for (let pass = 0; pass < 2; pass++) {
    const next = merges.reduce(
      (current, merge) =>
        overlaps(current, merge)
          ? {
              top: Math.min(current.top, merge.top),
              left: Math.min(current.left, merge.left),
              bottom: Math.max(current.bottom, merge.bottom),
              right: Math.max(current.right, merge.right),
            }
          : current,
      grown,
    );
    if (same(next, grown)) return next;
    grown = next;
  }

  // Each overlap inequality becomes true only once as the selection grows. Sweep sorted
  // edges so a chain of merges cannot force repeated full scans or recursive stack growth.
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
        crossed[index] = crossed[index]! + 1;
        if (crossed[index] === 4) {
          const merge = merges[index]!;
          const next = {
            top: Math.min(grown.top, merge.top),
            left: Math.min(grown.left, merge.left),
            bottom: Math.max(grown.bottom, merge.bottom),
            right: Math.max(grown.right, merge.right),
          };
          changed ||= !same(grown, next);
          grown = next;
        }
        edge = sweep.edges[++sweep.position];
      }
    }
  } while (changed);

  return grown;
}

/** Extends a selection to a cell, as a drag or Shift+click does; a cell in the anchor's merged cell selects just it. */
export function extendSelection(from: Selection, cell: CellAddr, merges: readonly CellRange[]) {
  return sameMerge(from.anchor, cell, merges) ? selectionAt(from.anchor) : extendTo(from, cell);
}

/** A run of hidden rows or columns, zero-based and inclusive. */
export type Span = { readonly start: number; readonly end: number };
type HiddenSpans = { readonly rows: readonly Span[]; readonly columns: readonly Span[] };

/** Hidden row spans such as "5:7", or column spans such as "C:D", as the export lists them. */
export function parseSpans(spans: readonly string[], axis: "rows" | "columns"): Span[] {
  const parsed: Span[] = [];
  let normalized = true;
  for (const span of spans) {
    const [first = "", last = first] = span.split(":");
    const start = axis === "rows" ? Number(first) - 1 : columnIndex(first);
    const end = axis === "rows" ? Number(last) - 1 : columnIndex(last);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) continue;
    const prev = parsed[parsed.length - 1];
    if (prev !== undefined && prev.end + 1 >= start) normalized = false;
    parsed.push({ start, end });
  }
  if (normalized || parsed.length <= 1) return parsed;
  parsed.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Span[] = [parsed[0]!];
  for (let i = 1; i < parsed.length; i++) {
    const current = parsed[i]!;
    const prev = merged[merged.length - 1]!;
    if (current.start <= prev.end + 1) {
      if (current.end > prev.end)
        merged[merged.length - 1] = { start: prev.start, end: current.end };
    } else {
      merged.push(current);
    }
  }
  return merged;
}

/**
 * Selects a cell, or the first visible cell of the merged cell holding it. A hidden row or column the cell cannot
 * leave within its merge gives way to the nearest visible one after it, then before it, and a merged cell it lands in
 * that way is selected from its own first visible cell.
 */
export function selectCell(
  cell: CellAddr,
  merges: readonly CellRange[],
  hidden: HiddenSpans,
): Selection {
  const merge = merges.find((candidate) => contains(candidate, cell)) ?? {
    top: cell.row,
    bottom: cell.row,
    left: cell.col,
    right: cell.col,
  };
  const firstVisible = (range: CellRange) => ({
    row: visible(range.top, range.bottom, hidden.rows, lastCell.row),
    col: visible(range.left, range.right, hidden.columns, lastCell.col),
  });
  const landed = firstVisible(merge);
  const target = merges.find((candidate) => contains(candidate, landed));
  return selectionAt(target ? firstVisible(target) : landed);
}

function visible(start: number, end: number, spans: readonly Span[], last: number) {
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

/** Runs an engine call that throws on input it cannot take, such as a viewport with too many cells to draw. */
export function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/** Whether a range holds a cell. */
export function contains(range: CellRange, cell: CellAddr) {
  return (
    cell.row >= range.top &&
    cell.row <= range.bottom &&
    cell.col >= range.left &&
    cell.col <= range.right
  );
}

function parseCell(a1: string): CellAddr | undefined {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)$/i.exec(a1);

  if (!match) return undefined;

  const col = columnIndex(match[1]!);
  const row = Number(match[2]) - 1;

  if (col > lastCell.col || row > lastCell.row) return undefined;

  return { row, col };
}

/** A column's zero-based index from its letters; NaN for anything but one to three letters. */
function columnIndex(letters: string) {
  if (!/^[A-Z]{1,3}$/i.test(letters)) return Number.NaN;

  return (
    [...letters.toUpperCase()].reduce(
      (total, letter) => total * 26 + letter.charCodeAt(0) - 64,
      0,
    ) - 1
  );
}

const sortedDisjointSpans = new WeakMap<readonly Span[], boolean>();

function isSortedDisjoint(spans: readonly Span[]): boolean {
  const cached = sortedDisjointSpans.get(spans);
  if (cached !== undefined) return cached;
  let ordered = spans[0]!.start <= spans[0]!.end;
  for (let i = 1; ordered && i < spans.length; i++) {
    const prev = spans[i - 1]!;
    const current = spans[i]!;
    if (!(current.start <= current.end && prev.end < current.start)) ordered = false;
  }
  sortedDisjointSpans.set(spans, ordered);
  return ordered;
}

export function hiddenSpan(index: number, spans: readonly Span[]) {
  if (spans.length === 0 || Number.isNaN(index)) return undefined;
  if (spans.length <= 8 || !isSortedDisjoint(spans)) {
    return spans.find((candidate) => index >= candidate.start && index <= candidate.end);
  }
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = spans[mid]!;
    if (index < candidate.start) high = mid - 1;
    else if (index > candidate.end) low = mid + 1;
    else return candidate;
  }
  return undefined;
}

function sameMerge(a: CellAddr, b: CellAddr, merges: readonly CellRange[]) {
  return merges.some((merge) => contains(merge, a) && contains(merge, b));
}

function overlaps(a: CellRange, b: CellRange) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function same(a: CellRange, b: CellRange) {
  return a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right;
}
