/** A text change as the file editor reports it: positions and offsets from before the change. */
export interface TextChange {
  readonly range: {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
  };
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/** The text after the change, as the editor's document reads it. */
export interface EditedText {
  charAt(offset: number): string;
  positionAt(offset: number): { line: number };
}

export interface LineEdit extends TextChange {
  readonly lineDelta: number;
  /** Nothing is left on the line after the replaced text. */
  readonly reachesLineEnd: boolean;
}

/** The editor's changes with the lines each adds or removes. */
export function lineEdits(changes: ReadonlyArray<TextChange>, editedText: EditedText): LineEdit[] {
  let offsetDelta = 0;
  let linesAdded = 0;
  return changes.map((change) => {
    const { range, text, start, end } = change;
    offsetDelta += text.length - (end - start);
    const editedEnd = end + offsetDelta;
    const lineDelta = editedText.positionAt(editedEnd).line - range.end.line - linesAdded;
    linesAdded += lineDelta;
    return {
      ...change,
      lineDelta,
      reachesLineEnd: /^[\r\n]?$/.test(editedText.charAt(editedEnd)),
    };
  });
}

/**
 * A 1-based line range moved through `edits`. Edits are sorted and use positions from before the
 * change; `deleted` means the edits removed the range's lines.
 */
export function mapRangeThroughEdits(
  range: { startLine: number; endLine: number },
  edits: ReadonlyArray<LineEdit>,
): { startLine: number; endLine: number; deleted: boolean } {
  const first = range.startLine - 1;
  const last = range.endLine - 1;
  let startLine = range.startLine;
  let endLine = range.endLine;
  for (const { range: replaced, text, lineDelta, reachesLineEnd } of edits) {
    const { start, end } = replaced;
    if (start.line > last) break;
    if (lineDelta === 0) continue;

    // A whole-line replacement ends at the start of the next line, which it does not touch.
    const endLineIndex = end.character === 0 && text.endsWith("\n") ? end.line - 1 : end.line;
    const deletesPastEnd = endLineIndex > last;
    const reachesRangeEnd = end.line === last && reachesLineEnd;
    const beginsBeforeRange = start.line < first;
    const coversStart = beginsBeforeRange || (start.line === first && start.character === 0);
    const replacesRange = beginsBeforeRange || (coversStart && text === "");
    if (replacesRange && (end.line > last || reachesRangeEnd)) {
      // With as many lines or more in its place, the comment keeps its position among them.
      if (lineDelta > 0) continue;
      const line = startLine + start.line - first;
      return { startLine: line, endLine: line, deleted: true };
    }

    const isInsertion = start.line === end.line && start.character === end.character;
    if (beginsBeforeRange || (isInsertion && coversStart)) {
      // The range starts at its first surviving line.
      const removesEndLine = text === "" && reachesLineEnd && end.line >= first;
      startLine += lineDelta + Math.max(0, end.line - first) + (removesEndLine ? 1 : 0);
    }
    // Lines added after the last commented character stay out of the comment.
    if (deletesPastEnd) {
      const removesStartLine = text === "" && start.character === 0;
      endLine += start.line - last - (removesStartLine ? 1 : 0);
    } else if (!(isInsertion && reachesRangeEnd) || coversStart) endLine += lineDelta;
  }
  if (endLine >= startLine) return { startLine, endLine, deleted: false };
  // Neighbouring edits removed it together.
  const line = Math.max(1, endLine);
  return { startLine: line, endLine: line, deleted: true };
}
