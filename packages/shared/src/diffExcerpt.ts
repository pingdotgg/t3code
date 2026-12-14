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

/**
 * Finds the rows a formatted excerpt quotes, preferring `nearIndex` and then the copy nearest it,
 * so a comment can follow its code after a refresh. Null when the quoted rows are gone.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<Pick<DiffExcerptLine, "change" | "content">>,
  excerpt: string,
  nearIndex: number,
): { startIndex: number; endIndex: number } | null {
  const quoted = excerpt.split("\n").filter((line) => !line.startsWith("@@"));
  if (quoted.length === 0) return null;
  const matchesAt = (index: number) =>
    quoted.every((text, offset) => {
      const line = lines[index + offset];
      return line !== undefined && `${diffChangeMarker(line.change)}${line.content}` === text;
    });
  const last = lines.length - quoted.length;
  if (last < 0) return null;
  const center = Math.max(0, Math.min(nearIndex, last));
  for (let distance = 0; center - distance >= 0 || center + distance <= last; distance++) {
    const left = center - distance;
    const right = center + distance;
    if (left >= 0 && matchesAt(left)) {
      return { startIndex: left, endIndex: left + quoted.length - 1 };
    }
    if (distance > 0 && right <= last && matchesAt(right)) {
      return { startIndex: right, endIndex: right + quoted.length - 1 };
    }
  }
  return null;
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
