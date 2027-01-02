import type { ReviewCommentAnchor } from "@t3tools/contracts/composerContext";

export interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** Where the row sits on each side, including the side it does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
  /** Added lines above this one in its run, which all share its `oldPosition`. */
  readonly insertionOffset?: number | undefined;
  /** Git's id of the file the old line numbers belong to. */
  readonly baseFileId?: string | undefined;
  readonly content: string;
}

/** What a comment starting on `line` keeps to find it again. */
export function diffExcerptAnchor(
  line: DiffExcerptLine | undefined,
): ReviewCommentAnchor | undefined {
  if (line?.insertionOffset === undefined && line?.baseFileId === undefined) return undefined;
  return {
    ...(line.baseFileId !== undefined ? { baseFileId: line.baseFileId } : {}),
    ...(line.insertionOffset !== undefined ? { insertionOffset: line.insertionOffset } : {}),
  };
}

/** Git abbreviates ids to different lengths, so one may be a prefix of the other. */
function baseFileChanged(previous: string | undefined, next: string | undefined): boolean {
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
    previous?.insertionOffset !== next.insertionOffset ||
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
  lines: ReadonlyArray<
    Pick<DiffExcerptLine, "change" | "content"> &
      Partial<
        Pick<
          DiffExcerptLine,
          "oldLineNumber" | "newLineNumber" | "oldPosition" | "insertionOffset" | "baseFileId"
        >
      >
  >,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  anchor?: ReviewCommentAnchor,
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
    const header = /^@@ -(\d+),(\d+) \+(\d+),\d+ @@\n([-+ ])/.exec(excerpt);
    if (!header) return null;
    const [, oldStart, oldCount, newStart, marker] = header;
    const atLine = (side: "oldLineNumber" | "newLineNumber", number: number) => {
      const index =
        lines[nearIndex]?.[side] === number
          ? nearIndex
          : lines.findIndex((line) => line[side] === number);
      return index >= 0 && fitsSpan(index) && matchesAt(index) ? index : null;
    };
    const baseChanged = baseFileChanged(anchor?.baseFileId, lines[0]?.baseFileId);
    if (marker === "-") return baseChanged ? null : atLine("oldLineNumber", Number(oldStart));
    const atNewLine = atLine("newLineNumber", Number(newStart));
    if (baseChanged) return atNewLine;
    if (marker === " ") return atLine("oldLineNumber", Number(oldStart)) ?? atNewLine;

    // A zero-length old range names the line before the insertion.
    const position = Number(oldStart) + (oldCount === "0" ? 1 : 0);
    let nearest: number | null = null;
    for (let index = 0; fitsSpan(index); index += 1) {
      const line = lines[index]!;
      if (line.oldPosition !== position || !matchesAt(index)) continue;
      if (anchor?.insertionOffset !== undefined && line.insertionOffset === anchor.insertionOffset)
        return index;
      if (nearest === null || Math.abs(index - nearIndex) < Math.abs(nearest - nearIndex)) {
        nearest = index;
      }
    }
    // Without a match at the insertion point, the base may have changed and only the new line can hold.
    return atNewLine !== null && (nearest === null || lines[atNewLine]!.oldPosition === position)
      ? atNewLine
      : nearest;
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
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const key = `${nearIndex}\n${expectedLineCount ?? ""}\n${anchor?.baseFileId ?? ""}:${anchor?.insertionOffset ?? ""}\n${excerpt}`;
  let found = entry.found.get(key);
  if (found === undefined) {
    found = findDiffExcerpt(lines, excerpt, nearIndex, expectedLineCount, anchor);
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
