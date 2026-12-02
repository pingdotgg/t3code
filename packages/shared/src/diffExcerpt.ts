export interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** Where the row sits on each side, including the side it does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
  readonly content: string;
}

export function diffChangeMarker(change: DiffExcerptLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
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

const SURROUNDING_ROW_COUNT = 3;
const SURROUNDING_ROW_MAX_CHARS = 256;

/** Diff rows next to an excerpt, as clipped `<marker><content>` strings, nearest last in `before`. */
export interface DiffExcerptSurrounding {
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
}

type DiffExcerptRow = Pick<DiffExcerptLine, "change" | "content">;

function surroundingRow(line: DiffExcerptRow): string {
  return `${diffChangeMarker(line.change)}${line.content}`.slice(0, SURROUNDING_ROW_MAX_CHARS);
}

export function diffExcerptSurrounding(
  lines: ReadonlyArray<DiffExcerptRow>,
  startIndex: number,
  endIndex: number,
): DiffExcerptSurrounding {
  return {
    before: lines
      .slice(Math.max(0, startIndex - SURROUNDING_ROW_COUNT), startIndex)
      .map(surroundingRow),
    after: lines.slice(endIndex + 1, endIndex + 1 + SURROUNDING_ROW_COUNT).map(surroundingRow),
  };
}

/**
 * The row index where the rows quoted by `excerpt` (a `formatDiffExcerpt` result) start in
 * `lines` now, or null when they are no longer there. A stored index goes stale when a refreshed
 * diff shifts its rows. Among repeated copies the one with the most recorded neighbours still
 * around it wins, then the one nearest `startIndex`.
 */
export function locateDiffExcerpt(
  lines: ReadonlyArray<DiffExcerptRow>,
  anchor: {
    readonly excerpt: string;
    readonly startIndex: number;
    readonly surrounding?: DiffExcerptSurrounding | undefined;
  },
): number | null {
  const quoted = anchor.excerpt
    .replace(/\n+$/, "")
    .split("\n")
    .filter((row) => !row.startsWith("@@"));
  if (quoted.length === 0) return null;
  const before = anchor.surrounding?.before ?? [];
  const after = anchor.surrounding?.after ?? [];

  const isQuotedAt = (index: number) =>
    index >= 0 &&
    index + quoted.length <= lines.length &&
    quoted.every((row, offset) => {
      const line = lines[index + offset]!;
      return (
        row.length === line.content.length + 1 &&
        row.startsWith(diffChangeMarker(line.change)) &&
        row.endsWith(line.content)
      );
    });
  const score = (index: number) => {
    let matched = 0;
    for (let offset = 1; offset <= before.length; offset += 1) {
      const line = lines[index - offset];
      if (!line || surroundingRow(line) !== before[before.length - offset]) break;
      matched += 1;
    }
    for (let offset = 0; offset < after.length; offset += 1) {
      const line = lines[index + quoted.length + offset];
      if (!line || surroundingRow(line) !== after[offset]) break;
      matched += 1;
    }
    return matched;
  };

  if (isQuotedAt(anchor.startIndex) && score(anchor.startIndex) === before.length + after.length) {
    return anchor.startIndex;
  }
  let best: number | null = null;
  let bestScore = -1;
  for (let index = 0; index + quoted.length <= lines.length; index += 1) {
    if (!isQuotedAt(index)) continue;
    const candidateScore = score(index);
    if (
      candidateScore > bestScore ||
      (candidateScore === bestScore &&
        Math.abs(index - anchor.startIndex) < Math.abs(best! - anchor.startIndex))
    ) {
      best = index;
      bestScore = candidateScore;
    }
  }
  return best;
}
