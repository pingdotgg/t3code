import type { FileDiffMetadata, SelectionSide } from "@pierre/diffs";

/** Unchanged lines opened past a revealed line, so it does not sit at the edge of a gap. */
export const REVEAL_CONTEXT_LINES = 10;

/** The new-file line beside `line`; a removed line maps to where its hunk's new side resumes. */
export function additionLineOf(
  diff: FileDiffMetadata,
  line: number,
  side: SelectionSide | undefined,
): number {
  if (side !== "deletions") return line;
  const next = diff.hunks.find((hunk) => line < hunk.deletionStart + hunk.deletionCount);
  const last = diff.hunks.at(-1);
  return next
    ? line + next.additionStart - next.deletionStart
    : last
      ? line + last.additionStart + last.additionCount - last.deletionStart - last.deletionCount
      : line;
}

/** Whether the diff removes the old file's `line`: a removed line is always in a hunk. */
export function removesLine(
  diff: FileDiffMetadata,
  line: number,
  side: SelectionSide | undefined,
): boolean {
  return (
    side === "deletions" &&
    diff.hunks.some(
      (hunk) => line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount,
    )
  );
}

/**
 * Opens the gap of a patch-only diff that holds the new file's `line`, as the viewer's own
 * `revealLine` measures it from the gap's edges; false when a hunk already shows the line.
 */
export function expandPartialDiffToLine(
  diff: FileDiffMetadata,
  line: number,
  expandHunk: (hunkIndex: number, direction: "up" | "down", lineCount: number) => void,
): boolean {
  const { hunks } = diff;
  if (
    hunks.some(
      (hunk) => line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount,
    )
  ) {
    return false;
  }
  const next = hunks.findIndex((hunk) => line < hunk.additionStart);
  const previous = next === -1 ? hunks.at(-1) : hunks[next - 1];
  const fromStart = line - (previous ? previous.additionStart + previous.additionCount : 1) + 1;
  const after = next === -1 ? undefined : hunks[next];
  if (after === undefined) expandHunk(hunks.length, "up", fromStart + REVEAL_CONTEXT_LINES);
  else if (fromStart <= after.additionStart - line) {
    expandHunk(next, "up", fromStart + REVEAL_CONTEXT_LINES);
  } else expandHunk(next, "down", after.additionStart - line + REVEAL_CONTEXT_LINES);
  return true;
}
