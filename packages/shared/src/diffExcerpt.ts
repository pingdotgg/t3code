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

/**
 * Finds the rows a formatted excerpt quotes, preferring `nearIndex` and then the copy nearest it,
 * so a comment can follow its code after a refresh. Null when the quoted rows are gone.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<Pick<DiffExcerptLine, "change" | "content">>,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
): { startIndex: number; endIndex: number } | null {
  const truncated = excerpt.endsWith(DIFF_EXCERPT_TRUNCATION_MARKER);
  const body = truncated ? excerpt.slice(0, -DIFF_EXCERPT_TRUNCATION_MARKER.length) : excerpt;
  const rawLines = body.split("\n");
  let hasPartialLastLine = false;
  if (truncated) {
    const last = rawLines.at(-1);
    if (last === "" || last === "@" || last?.startsWith("@@")) {
      rawLines.pop();
    } else {
      hasPartialLastLine = true;
    }
  }
  const quoted = rawLines.filter((line) => !line.startsWith("@@"));
  if (quoted.length === 0) return null;
  const contents = quoted.map((line) => line.slice(1));
  const partialIndex = hasPartialLastLine ? quoted.length - 1 : -1;
  const matchesAt = (index: number) =>
    quoted.every((text, offset) => {
      const line = lines[index + offset];
      if (line === undefined || diffChangeMarker(line.change) !== text[0]) return false;
      const content = contents[offset]!;
      return offset === partialIndex ? line.content.startsWith(content) : line.content === content;
    });
  const span =
    truncated && expectedLineCount !== undefined && Number.isInteger(expectedLineCount)
      ? Math.max(quoted.length, expectedLineCount)
      : quoted.length;
  const fitsSpan = (index: number) => index + span <= lines.length;
  if (nearIndex >= 0 && fitsSpan(nearIndex) && matchesAt(nearIndex)) {
    return { startIndex: nearIndex, endIndex: nearIndex + span - 1 };
  }
  let fullMatch = -1;
  let clippedMatch = -1;
  for (let index = 0; index + quoted.length <= lines.length; index += 1) {
    if (!matchesAt(index)) continue;
    if (fitsSpan(index)) {
      if (fullMatch < 0 || Math.abs(index - nearIndex) < Math.abs(fullMatch - nearIndex)) {
        fullMatch = index;
      }
    } else if (
      fullMatch < 0 &&
      (clippedMatch < 0 || Math.abs(index - nearIndex) < Math.abs(clippedMatch - nearIndex))
    ) {
      clippedMatch = index;
    }
  }
  const match = fullMatch >= 0 ? fullMatch : clippedMatch;
  return match < 0
    ? null
    : { startIndex: match, endIndex: Math.min(match + span - 1, lines.length - 1) };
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
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const key = `${nearIndex}\n${expectedLineCount ?? ""}\n${excerpt}`;
  let found = entry.found.get(key);
  if (found === undefined) {
    found = findDiffExcerpt(lines, excerpt, nearIndex, expectedLineCount);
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
