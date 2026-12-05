// A withheld file's diff line the server cut short ends in this note, which clients style apart.
const CUT_LINE_NOTE = / …\[[\d,]+ more characters\]$/;
// Withheld files are mostly minified bundles; megabyte lines would freeze the client's layout.
export const CUT_LINE_MAX_LENGTH = 1_000;

export function cutLineNote(omittedCharacters: number): string {
  return ` …[${omittedCharacters.toLocaleString("en-US")} more characters]`;
}

/** Where a cut line's note starts, past its leading space, or null for a whole line. */
export function cutLineNoteStart(line: string): number | null {
  const content = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!content.endsWith("more characters]")) return null;
  const note = CUT_LINE_NOTE.exec(content);
  // Without its diff prefix, a cut line keeps at least one less than the limit before the note.
  return note === null || note.index < CUT_LINE_MAX_LENGTH - 1 ? null : note.index + 1;
}

export function hasCutLines(patch: string): boolean {
  // Patch lines keep their diff prefix, so a cut one holds the full limit before its note.
  return patch.split("\n").some((line) => (cutLineNoteStart(line) ?? 0) > CUT_LINE_MAX_LENGTH);
}
