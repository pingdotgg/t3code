// apps/web VirtualTablePreview's full-row height measurement. Columns scrolled out of view are
// not drawn, yet a row must stay as tall as its tallest cell, or rows would jump as the table
// scrolls sideways. Cells that may wrap are measured in a hidden probe at their column widths.

export const BASE_ROW_HEIGHT = 29;
const CELL_HORIZONTAL_INSET = 25;
const CELL_VERTICAL_INSET = 13;
export const MAX_MEASURED_CELLS_PER_ROW = 16;
// Wider than any common glyph, so estimates never undercount lines.
const MAX_GLYPH_WIDTH_EM = 1.35;
export const MAX_CACHED_ROW_HEIGHTS = 512;
export const MAX_SYNC_SCAN_CHARS = 128_000;
export const PROBE_CLASS_NAME =
  "pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden";
const PROBE_CELL_CLASS_NAME =
  "box-border border-r border-b border-transparent px-3 py-1.5 whitespace-pre-wrap break-words tabular-nums";

export interface CachedRowHeight {
  row: ReadonlyArray<string>;
  height: number;
}

interface RowCellCandidate {
  readonly column: number;
  readonly text: string;
  readonly upperLines: number;
}

/** Conservative greedy word-wrap upper bound on rendered lines without native text shaping. */
export function estimateUpperLines(text: string, innerWidth: number, fontSize: number): number {
  const length = text.length;
  let lines = 1;
  let lineWidth = 0;
  let wordWidth = 0;
  for (let index = 0; index < length; index++) {
    const code = text.charCodeAt(index);
    if (code === 10 || code === 13) {
      if (code === 13 && index + 1 < length && text.charCodeAt(index + 1) === 10) index++;
      if (wordWidth > 0) {
        if (lineWidth > 0 && lineWidth + wordWidth > innerWidth) lines++;
        wordWidth = 0;
      }
      lines++;
      lineWidth = 0;
      continue;
    }
    if (code === 32 || code === 9) {
      const spaceWidth = (code === 9 ? 4.5 : 0.38) * fontSize;
      if (wordWidth > 0) {
        if (lineWidth > 0 && lineWidth + wordWidth > innerWidth) {
          lines++;
          lineWidth = wordWidth;
        } else {
          lineWidth += wordWidth;
        }
        wordWidth = 0;
      }
      lineWidth += spaceWidth;
      if (lineWidth > innerWidth) {
        lines++;
        lineWidth = 0;
      }
      continue;
    }
    const charWidth = MAX_GLYPH_WIDTH_EM * fontSize;
    wordWidth += charWidth;
    if (wordWidth > innerWidth) {
      if (lineWidth > 0) {
        lines++;
        lineWidth = 0;
      }
      lines++;
      wordWidth = charWidth;
    }
  }
  if (wordWidth > 0 && lineWidth > 0 && lineWidth + wordWidth > innerWidth) lines++;
  return lines;
}

/** The cells of a row that might wrap at their column's width, tallest estimate first when many. */
export function collectRowHeightCandidates(
  row: ReadonlyArray<string>,
  columns: number,
  sizes: ReadonlyArray<number>,
  fontSize: number,
): { candidates: RowCellCandidate[]; scannedChars: number } {
  const candidates: RowCellCandidate[] = [];
  const limit = Math.min(columns, row.length);
  const maxGlyphWidth = fontSize * MAX_GLYPH_WIDTH_EM;
  let scannedChars = 0;
  for (let column = 0; column < limit; column++) {
    const text = row[column];
    if (!text) continue;
    const width = sizes[column];
    if (!width) continue;
    const innerWidth = Math.max(1, width - CELL_HORIZONTAL_INSET);
    const hasControlWhitespace = text.includes("\n") || text.includes("\r") || text.includes("\t");
    if (!hasControlWhitespace && text.length * maxGlyphWidth <= innerWidth) continue;
    scannedChars += text.length;
    const upperLines = estimateUpperLines(text, innerWidth, fontSize);
    if (!hasControlWhitespace && upperLines <= 1) continue;
    candidates.push({ column, text, upperLines });
  }
  if (candidates.length > MAX_MEASURED_CELLS_PER_ROW) {
    candidates.sort((left, right) => right.upperLines - left.upperLines);
  }
  return { candidates, scannedChars };
}

function measureProbeEntries(
  probe: HTMLElement,
  entries: ReadonlyArray<{ index: number; column: number; text: string }>,
  sizes: ReadonlyArray<number>,
  results: Map<number, CachedRowHeight>,
): void {
  if (entries.length === 0) return;
  const fragment = document.createDocumentFragment();
  const nodes: Array<{ index: number; node: HTMLDivElement }> = [];
  for (const entry of entries) {
    const node = document.createElement("div");
    node.className = PROBE_CELL_CLASS_NAME;
    node.style.width = `${sizes[entry.column]}px`;
    node.textContent = entry.text;
    fragment.append(node);
    nodes.push({ index: entry.index, node });
  }
  probe.replaceChildren(fragment);
  for (const { index, node } of nodes) {
    const height = node.getBoundingClientRect().height;
    const current = results.get(index);
    if (current && height > current.height) current.height = height;
  }
  probe.replaceChildren();
}

/**
 * Each row's height across all its columns, from the probe. Stops after `maxScanChars` of
 * candidate text (with at least one row done); `remaining` says rows are left for the next frame.
 */
export function measureRowsFullHeight(
  probe: HTMLElement,
  rows: ReadonlyArray<{ index: number; row: ReadonlyArray<string> }>,
  columns: number,
  sizes: ReadonlyArray<number>,
  fontSize: number,
  lineHeight: number,
  maxScanChars: number,
): { measured: Map<number, CachedRowHeight>; remaining: boolean } {
  const measured = new Map<number, CachedRowHeight>();
  const firstPassEntries: Array<{ index: number; column: number; text: string }> = [];
  const overflowRows: Array<{ index: number; candidates: RowCellCandidate[] }> = [];
  let scannedChars = 0;
  let remaining = false;
  for (const { index, row } of rows) {
    if (measured.size > 0 && scannedChars >= maxScanChars) {
      remaining = true;
      break;
    }
    const collected = collectRowHeightCandidates(row, columns, sizes, fontSize);
    scannedChars += collected.scannedChars;
    measured.set(index, { row, height: BASE_ROW_HEIGHT });
    const firstBatchCount = Math.min(collected.candidates.length, MAX_MEASURED_CELLS_PER_ROW);
    for (let candidateIndex = 0; candidateIndex < firstBatchCount; candidateIndex++) {
      const candidate = collected.candidates[candidateIndex]!;
      firstPassEntries.push({ index, column: candidate.column, text: candidate.text });
    }
    if (collected.candidates.length > MAX_MEASURED_CELLS_PER_ROW) {
      overflowRows.push({ index, candidates: collected.candidates });
    }
  }
  measureProbeEntries(probe, firstPassEntries, sizes, measured);
  if (overflowRows.length > 0) {
    const secondPassEntries: Array<{ index: number; column: number; text: string }> = [];
    for (const { index, candidates } of overflowRows) {
      const bestHeight = measured.get(index)?.height ?? BASE_ROW_HEIGHT;
      const measuredLines = Math.max(
        1,
        Math.floor((bestHeight - CELL_VERTICAL_INSET + 0.5) / lineHeight),
      );
      for (
        let candidateIndex = MAX_MEASURED_CELLS_PER_ROW;
        candidateIndex < candidates.length;
        candidateIndex++
      ) {
        const candidate = candidates[candidateIndex]!;
        if (candidate.upperLines <= measuredLines) break;
        secondPassEntries.push({ index, column: candidate.column, text: candidate.text });
      }
    }
    measureProbeEntries(probe, secondPassEntries, sizes, measured);
  }
  return { measured, remaining };
}

export const sameRowCells = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((cell, index) => cell === right[index]);
