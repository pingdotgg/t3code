import { COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS } from "@t3tools/contracts/composerContext";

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
 * Finds the rows an excerpt quotes, preferring `nearIndex` then the unique copy nearest it; null
 * when gone or equidistant copies tie. Truncated excerpts extend to `expectedLineCount`, and
 * copies with room for the full span win.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<Pick<DiffExcerptLine, "change" | "content">>,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  plain = false,
): { startIndex: number; endIndex: number } | null {
  // Plain file excerpts can literally end with the marker line; only treat it as synthetic
  // truncation when the excerpt length matches the clamped review-diff budget.
  const truncated =
    excerpt.endsWith(DIFF_EXCERPT_TRUNCATION_MARKER) &&
    (!plain ||
      (excerpt.length >= COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS - 1 &&
        excerpt.length <= COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS));
  const body = truncated ? excerpt.slice(0, -DIFF_EXCERPT_TRUNCATION_MARKER.length) : excerpt;
  const rawLines = body.split("\n");
  // The cut can fall after a newline or inside a hunk header, leaving no partial row to match.
  const cutBetweenRows =
    truncated && (plain ? rawLines.at(-1) === "" : /^(@|$)/.test(rawLines.at(-1)!));
  if (cutBetweenRows) rawLines.pop();
  const quoted = plain ? rawLines : rawLines.filter((line) => !line.startsWith("@@"));
  if (quoted.length === 0) return null;
  const contents = plain ? quoted : quoted.map((line) => line.slice(1));
  const partialIndex = truncated && !cutBetweenRows ? quoted.length - 1 : -1;
  const matchesAt = (index: number) =>
    quoted.every((text, offset) => {
      const line = lines[index + offset];
      if (line === undefined || (!plain && diffChangeMarker(line.change) !== text[0])) {
        return false;
      }
      const content = contents[offset]!;
      return offset === partialIndex ? line.content.startsWith(content) : line.content === content;
    });
  const span = truncated ? Math.max(quoted.length, expectedLineCount ?? 0) : quoted.length;
  const fitsSpan = (index: number) => index + span <= lines.length;
  let match = nearIndex >= 0 && fitsSpan(nearIndex) && matchesAt(nearIndex) ? nearIndex : -1;
  let ambiguous = false;
  for (let index = 0; match !== nearIndex && index + quoted.length <= lines.length; index += 1) {
    if (match >= 0 && fitsSpan(match) && !fitsSpan(index)) break;
    if (!matchesAt(index)) continue;
    const distance = Math.abs(index - nearIndex);
    const bestDistance = match < 0 ? Number.POSITIVE_INFINITY : Math.abs(match - nearIndex);
    if (distance < bestDistance) {
      match = index;
      ambiguous = false;
    } else if (distance === bestDistance) {
      ambiguous = true;
    }
  }
  return match < 0 || ambiguous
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
  plain = false,
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const key = `${plain ? "1" : "0"}\n${nearIndex}\n${expectedLineCount ?? ""}\n${excerpt}`;
  let found = entry.found.get(key);
  if (found === undefined) {
    found = findDiffExcerpt(lines, excerpt, nearIndex, expectedLineCount, plain);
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
