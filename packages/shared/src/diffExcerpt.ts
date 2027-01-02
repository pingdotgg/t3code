import type { ReviewCommentAnchor } from "@t3tools/contracts/composerContext";

export interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** Where the row sits on each side, including the side it does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
  readonly content: string;
}

type PositionedLine = Pick<DiffExcerptLine, "change" | "content"> &
  Partial<Pick<DiffExcerptLine, "oldLineNumber" | "newLineNumber" | "oldPosition" | "newPosition">>;

/** The first row past `position`. Rows are in file order on both sides, so this needs no scan. */
function firstRowAfter(
  lines: ReadonlyArray<PositionedLine>,
  side: "oldPosition" | "newPosition",
  position: number,
): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((lines[middle]![side] ?? 0) > position) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The added rows at one insertion point; the base line there, if shown, is the row after them. */
function addedBlock(lines: ReadonlyArray<PositionedLine>, position: number) {
  const start = firstRowAfter(lines, "oldPosition", position - 1);
  const after = firstRowAfter(lines, "oldPosition", position);
  const end = after > start && lines[after - 1]!.change !== "add" ? after - 1 : after;
  return { start, length: end - start };
}

/** What a comment keeps to find its first line again. */
export function diffExcerptAnchor(
  lines: ReadonlyArray<DiffExcerptLine>,
  index: number,
  baseFileId: string | undefined,
): ReviewCommentAnchor | undefined {
  const line = lines[index];
  const block = line?.change === "add" ? addedBlock(lines, line.oldPosition) : undefined;
  if (block === undefined && baseFileId === undefined) return undefined;
  return {
    ...(baseFileId !== undefined ? { baseFileId } : {}),
    ...(block ? { blockOffset: index - block.start, blockLength: block.length } : {}),
  };
}

/** Git abbreviates ids to different lengths, so one may be a prefix of the other. */
export function baseFileChanged(previous: string | undefined, next: string | undefined): boolean {
  return (
    previous !== undefined &&
    next !== undefined &&
    !previous.startsWith(next) &&
    !next.startsWith(previous)
  );
}

/** Whether a comment has to store `next`, even when its quote did not move. */
export function diffExcerptAnchorChanged(
  previous: ReviewCommentAnchor | undefined,
  next: ReviewCommentAnchor | undefined,
): boolean {
  if (next === undefined) return false;
  return (
    previous?.blockOffset !== next.blockOffset ||
    previous?.blockLength !== next.blockLength ||
    (previous?.baseFileId === undefined && next.baseFileId !== undefined) ||
    baseFileChanged(previous?.baseFileId, next.baseFileId)
  );
}

export const DIFF_EXCERPT_TRUNCATION_MARKER = "\n… truncated …";

export function diffChangeMarker(change: DiffExcerptLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
}

/**
 * Finds the quoted rows at their original file line, then the copy nearest `nearIndex`, or null.
 * A truncated excerpt holds only the first of its `expectedLineCount` rows, so the match extends to
 * that count, and copies with room for all of them win. Older comments have no `anchor`.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<PositionedLine>,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  anchor?: ReviewCommentAnchor,
  baseFileId?: string,
): { startIndex: number; endIndex: number } | null {
  const truncated = excerpt.endsWith(DIFF_EXCERPT_TRUNCATION_MARKER);
  const body = truncated ? excerpt.slice(0, -DIFF_EXCERPT_TRUNCATION_MARKER.length) : excerpt;
  const rawLines = body.split("\n");
  // The cut can fall after a newline or inside a hunk header, leaving no partial row to match.
  const cutBetweenRows = truncated && /^(@|$)/.test(rawLines.at(-1)!);
  if (cutBetweenRows) rawLines.pop();
  const quoted = rawLines.filter((line) => !line.startsWith("@@"));
  if (quoted.length === 0) return null;
  const contents = quoted.map((line) => line.slice(1));
  const partialIndex = truncated && !cutBetweenRows ? quoted.length - 1 : -1;
  const matchesAt = (index: number) => {
    for (let offset = 0; offset < quoted.length; offset += 1) {
      const line = lines[index + offset];
      if (line === undefined || diffChangeMarker(line.change) !== quoted[offset]![0]) return false;
      const content = contents[offset]!;
      if (offset === partialIndex) return line.content.startsWith(content);
      if (line.content !== content) return false;
    }
    return true;
  };
  const span = truncated ? Math.max(quoted.length, expectedLineCount ?? 0) : quoted.length;
  const fitsSpan = (index: number) => index + span <= lines.length;
  const original = findOriginal();
  if (original !== null) return { startIndex: original, endIndex: original + span - 1 };

  function findOriginal(): number | null {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n([-+ ])/.exec(excerpt);
    if (!header) return null;
    const [, oldStart, oldCount, newStart, newCount, marker] = header;
    const atLine = (side: "old" | "new", number: number) => {
      // The line itself is the last row at its position.
      const index = firstRowAfter(lines, `${side}Position`, number) - 1;
      const found = lines[index]?.[`${side}LineNumber`] === number;
      return found && fitsSpan(index) && matchesAt(index) ? index : null;
    };
    const baseChanged = baseFileChanged(anchor?.baseFileId, baseFileId);
    if (marker === "-") {
      const atOldLine = atLine("old", Number(oldStart));
      // In another base file the old line counts only if the new side did not move either.
      const newPosition = Number(newStart) + (newCount === "0" ? 1 : 0);
      return atOldLine !== null && baseChanged && lines[atOldLine]!.newPosition !== newPosition
        ? null
        : atOldLine;
    }
    const atNewLine = atLine("new", Number(newStart));
    if (baseChanged) return atNewLine;
    if (marker === " ") return atLine("old", Number(oldStart)) ?? atNewLine;

    // A zero-length old range names the line before the insertion.
    const position = Number(oldStart) + (oldCount === "0" ? 1 : 0);
    const block = addedBlock(lines, position);
    // The same block can have moved as a whole. Otherwise a line that stayed put is the best guess.
    if (anchor?.blockOffset !== undefined && anchor.blockLength === block.length) {
      const index = block.start + anchor.blockOffset;
      if (fitsSpan(index) && matchesAt(index)) return index;
    }
    if (atNewLine !== null && lines[atNewLine]!.oldPosition === position) return atNewLine;
    let nearest: number | null = null;
    for (let index = block.start; index < block.start + block.length; index += 1) {
      if (!fitsSpan(index) || !matchesAt(index)) continue;
      if (nearest === null || Math.abs(index - nearIndex) < Math.abs(nearest - nearIndex)) {
        nearest = index;
      }
    }
    return nearest ?? atNewLine;
  }
  let match = nearIndex >= 0 && fitsSpan(nearIndex) && matchesAt(nearIndex) ? nearIndex : -1;
  for (let index = 0; match !== nearIndex && index + quoted.length <= lines.length; index += 1) {
    if (match >= 0 && fitsSpan(match) && !fitsSpan(index)) break;
    if (!matchesAt(index)) continue;
    if (match < 0 || Math.abs(index - nearIndex) < Math.abs(match - nearIndex)) match = index;
    // Later copies are farther away and have less room for the span.
    if (index >= nearIndex) break;
  }
  return match < 0
    ? null
    : { startIndex: match, endIndex: Math.min(match + span, lines.length) - 1 };
}

interface DiffExcerptMatch {
  readonly startIndex: number;
  readonly endIndex: number;
}

const rowsExcerptCache = new WeakMap<
  ReadonlyArray<object>,
  { readonly lines: ReadonlyArray<object>; readonly found: Map<string, DiffExcerptMatch | null> }
>();

/**
 * `findDiffExcerpt` over a rendered file's line rows. Rendering and draft relocation hold the same
 * rows after a refresh, so each quote, a miss included, is searched once per rows array.
 */
export function findDiffExcerptInRows<Line extends DiffExcerptLine & { readonly kind: "line" }>(
  rows: ReadonlyArray<Line | { readonly kind: "hunk" }>,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  anchor?: ReviewCommentAnchor,
  baseFileId?: string,
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const key = `${nearIndex}\n${expectedLineCount ?? ""}\n${anchor?.baseFileId ?? ""}:${anchor?.blockOffset ?? ""}:${anchor?.blockLength ?? ""}\n${excerpt}`;
  let found = entry.found.get(key);
  if (found === undefined) {
    found = findDiffExcerpt(lines, excerpt, nearIndex, expectedLineCount, anchor, baseFileId);
    entry.found.set(key, found);
  }
  return { lines, found };
}

function diffRange(
  lines: ReadonlyArray<DiffExcerptLine>,
  side: "old" | "new",
): { start: number; count: number } {
  const [numberKey, positionKey] =
    side === "old"
      ? (["oldLineNumber", "oldPosition"] as const)
      : (["newLineNumber", "newPosition"] as const);
  const count = lines.filter((line) => line[numberKey] !== null).length;
  const position = lines[0]?.[positionKey] ?? 1;
  // A side with no lines names the line before the change, as unified diffs do.
  return { start: count === 0 ? position - 1 : position, count };
}

/**
 * Formats selected diff rows as a unified diff. A selection can span hunks whose gap is not
 * loaded, so each run of consecutive lines gets its own header to keep the line numbers.
 */
export function formatDiffExcerpt(lines: ReadonlyArray<DiffExcerptLine>): string {
  const runs: DiffExcerptLine[][] = [];
  let previous: DiffExcerptLine | undefined;
  for (const line of lines) {
    const run = runs.at(-1);
    if (
      !run ||
      !previous ||
      line.oldPosition !== previous.oldPosition + (previous.oldLineNumber === null ? 0 : 1) ||
      line.newPosition !== previous.newPosition + (previous.newLineNumber === null ? 0 : 1)
    ) {
      runs.push([line]);
    } else {
      run.push(line);
    }
    previous = line;
  }
  return runs
    .flatMap((run) => {
      const oldRange = diffRange(run, "old");
      const newRange = diffRange(run, "new");
      return [
        `@@ -${oldRange.start},${oldRange.count} +${newRange.start},${newRange.count} @@`,
        ...run.map((line) => `${diffChangeMarker(line.change)}${line.content}`),
      ];
    })
    .join("\n");
}
