export interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** Where the row sits on each side, including the side it does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
  readonly content: string;
}

export const DIFF_EXCERPT_TRUNCATION_MARKER = "\n… truncated …";

export function diffChangeMarker(change: DiffExcerptLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
}

type PositionedLine = Pick<DiffExcerptLine, "change" | "content"> &
  Partial<Pick<DiffExcerptLine, "oldLineNumber" | "newLineNumber" | "oldPosition" | "newPosition">>;

/** The first row at or past `position`. Rows are in file order on both sides, so no scan. */
function firstRowAt(
  lines: ReadonlyArray<PositionedLine>,
  side: "oldPosition" | "newPosition",
  position: number,
): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((lines[middle]![side] ?? 0) < position) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * How many copies of a changed row sit above it in its block: added rows share an old position,
 * deleted rows a new one. An edit elsewhere can shift a repeated line onto the line numbers and row
 * index its other copy had, so a comment stores this to tell the copies apart.
 */
export function diffExcerptCopyIndex(
  lines: ReadonlyArray<PositionedLine>,
  index: number,
): number | undefined {
  const line = lines[index];
  if (line === undefined || line.change === "context") return undefined;
  const side = line.change === "add" ? "oldPosition" : "newPosition";
  const position = line[side];
  if (position === undefined) return undefined;
  let copies = 0;
  for (let above = firstRowAt(lines, side, position); above < index; above += 1) {
    if (lines[above]!.content === line.content) copies += 1;
  }
  return copies;
}

/** What a comment saved to find its first row again, next to the refreshed diff's base. */
export interface DiffExcerptAnchor {
  readonly copyIndex?: number | undefined;
  /** Git's id of the old file when the comment was saved, and now. */
  readonly savedBaseFileId?: string | undefined;
  readonly baseFileId?: string | undefined;
}

/** Git abbreviates ids to different lengths, so one may be a prefix of the other. */
export function diffBaseChanged(saved: string | undefined, current: string | undefined): boolean {
  return (
    saved !== undefined &&
    current !== undefined &&
    !saved.startsWith(current) &&
    !current.startsWith(saved)
  );
}

/**
 * Finds the rows a formatted excerpt quotes after a refresh, or null when they are gone. With a hunk
 * header and `copyIndex`, the copy at the saved old line wins, then the one at the saved new line,
 * or the reverse when the base file changed. Otherwise `nearIndex`, then the copy nearest it. A
 * truncated excerpt spans `expectedLineCount` rows, and copies with room for all of them win.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<PositionedLine>,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  anchor?: DiffExcerptAnchor,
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
  const anchored = findAnchored();
  if (anchored >= 0) return { startIndex: anchored, endIndex: anchored + span - 1 };

  function findAnchored(): number {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n([-+ ])/.exec(excerpt);
    if (!header || lines[0]?.oldPosition === undefined) return -1;
    const change = header[5] === "+" ? "add" : header[5] === "-" ? "delete" : "context";
    // Comments saved before `copyIndex` existed keep the nearest-row search, and so does a quote
    // cut inside its first row, whose copies cannot be counted.
    if (change !== "context" && (anchor?.copyIndex === undefined || partialIndex === 0)) return -1;
    const copyIndex = anchor?.copyIndex ?? 0;
    // A side with no lines names the line before the change.
    const saved = {
      old: Number(header[1]) + (header[2] === "0" ? 1 : 0),
      new: Number(header[3]) + (header[4] === "0" ? 1 : 0),
    };
    const probe = (side: "old" | "new") => {
      const position = saved[side];
      const positionKey = side === "old" ? "oldPosition" : "newPosition";
      if (change === (side === "old" ? "add" : "delete")) {
        // The row does not consume this side, so its block starts at the saved position.
        let copies = 0;
        for (let index = firstRowAt(lines, positionKey, position); ; index += 1) {
          const line = lines[index];
          if (line?.change !== change || line[positionKey] !== position) return -1;
          if (line.content !== contents[0]) continue;
          if (copies === copyIndex) return fitsSpan(index) && matchesAt(index) ? index : -1;
          copies += 1;
        }
      }
      // The row that consumes a line is the last one at its position.
      const index = firstRowAt(lines, positionKey, position + 1) - 1;
      const line = lines[index];
      if (line?.change !== change || line[`${side}LineNumber`] !== position) return -1;
      if (!fitsSpan(index) || !matchesAt(index)) return -1;
      return change === "context" || diffExcerptCopyIndex(lines, index) === copyIndex ? index : -1;
    };
    // An edit moves the numbers of the side it is on. A new base file means the old side moved.
    const [first, second] = diffBaseChanged(anchor?.savedBaseFileId, anchor?.baseFileId)
      ? (["new", "old"] as const)
      : (["old", "new"] as const);
    const atFirst = probe(first);
    return atFirst >= 0 ? atFirst : probe(second);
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
  anchor?: DiffExcerptAnchor,
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const baseChanged = diffBaseChanged(anchor?.savedBaseFileId, anchor?.baseFileId);
  const key = `${nearIndex}\n${expectedLineCount ?? ""}\n${anchor?.copyIndex ?? ""}\n${baseChanged}\n${excerpt}`;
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
