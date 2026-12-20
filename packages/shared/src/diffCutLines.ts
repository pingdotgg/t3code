// A withheld file's diff line the server cut short ends in this note, which clients style apart.
const CUT_LINE_NOTE = / …\[[\d,]+ more characters\]$/;

export function cutLineNote(omittedCharacters: number): string {
  return ` …[${omittedCharacters.toLocaleString("en-US")} more characters]`;
}

/** Where a cut line's note starts, past its leading space, or null for a whole line. */
export function cutLineNoteStart(line: string): number | null {
  const content = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!content.endsWith("more characters]")) return null;
  const note = CUT_LINE_NOTE.exec(content);
  return note === null ? null : note.index + 1;
}

export function hasCutLines(patch: string): boolean {
  return new RegExp(CUT_LINE_NOTE.source, "m").test(patch);
}

interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly content: string;
}

function diffChangeMarker(change: DiffExcerptLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
}

/**
 * Finds the rows a formatted excerpt quotes, preferring `nearIndex` and then the copy nearest it,
 * so a comment can follow its code after a refresh. Null when the quoted rows are gone.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<DiffExcerptLine>,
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
  let match = nearIndex >= 0 && matchesAt(nearIndex) ? nearIndex : -1;
  for (let index = 0; match !== nearIndex && index + quoted.length <= lines.length; index += 1) {
    if (!matchesAt(index)) continue;
    if (match < 0 || Math.abs(index - nearIndex) < Math.abs(match - nearIndex)) match = index;
  }
  return match < 0 ? null : { startIndex: match, endIndex: match + quoted.length - 1 };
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
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const key = `${nearIndex}\n${excerpt}`;
  let found = entry.found.get(key);
  if (found === undefined) {
    found = findDiffExcerpt(lines, excerpt, nearIndex);
    entry.found.set(key, found);
  }
  return { lines, found };
}
