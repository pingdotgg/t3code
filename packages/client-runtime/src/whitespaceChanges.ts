import type { FileDiffMetadata } from "@pierre/diffs/types";
import { processFile } from "@pierre/diffs/utils/parsePatchFiles";
import { diffArrays } from "diff";

/** Runs of lines that both sides have, in order, or null when finding them takes too long. */
export type MatchLines = (
  oldLines: ReadonlyArray<string>,
  newLines: ReadonlyArray<string>,
) => ReadonlyArray<{ readonly old: number; readonly new: number; readonly count: number }> | null;

// Moved lines cost lines times edits, and mobile matches on the UI's own thread.
const MAX_LINE_EDITS = 1000;

const matchLinesWithJsDiff: MatchLines = (oldLines, newLines) => {
  let oldIndex = 0;
  let newIndex = 0;
  const runs = diffArrays([...oldLines], [...newLines], { maxEditLength: MAX_LINE_EDITS });
  if (runs === undefined) return null;
  return runs.flatMap(({ added, removed, value }) => {
    const run = { old: oldIndex, new: newIndex, count: value.length };
    if (!added) oldIndex += value.length;
    if (!removed) newIndex += value.length;
    return added || removed ? [] : [run];
  });
};

// Only what `git diff -w` ignores: Unicode spaces and the byte-order mark are real changes.
export const GIT_IGNORED_WHITESPACE = /[ \t\r\n]/g;

// A diff costs lines times edits, so a rewritten file would freeze the app. A line that only one
// side has never matches: leaving those lines out and putting them back gives the same rows.
// Context lines are always shared, so when no other line is, there is nothing to hide.
function diffStrippedText(
  oldText: string,
  newText: string,
  contextLines: number,
  matchLines: MatchLines,
) {
  const oldLines = oldText.split("\n").slice(0, -1);
  const newLines = newText.split("\n").slice(0, -1);
  const inOld = new Set(oldLines);
  const inNew = new Set(newLines);
  const oldShared = [...oldLines.keys()].filter((index) => inNew.has(oldLines[index]!));
  const newShared = [...newLines.keys()].filter((index) => inOld.has(newLines[index]!));
  if (oldShared.length === contextLines && newShared.length === contextLines) return null;
  const shared = matchLines(
    oldShared.map((index) => oldLines[index]!),
    newShared.map((index) => newLines[index]!),
  );
  if (shared === null) return null;
  let patch = `--- a\n+++ b\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n`;
  let oldIndex = 0;
  let newIndex = 0;
  const addChanges = (oldEnd = oldLines.length, newEnd = newLines.length) => {
    while (oldIndex < oldEnd) patch += `-${oldLines[oldIndex++]}\n`;
    while (newIndex < newEnd) patch += `+${newLines[newIndex++]}\n`;
  };
  for (const run of shared) {
    for (let line = 0; line < run.count; line += 1) {
      addChanges(oldShared[run.old + line], newShared[run.new + line]);
      patch += ` ${oldLines[oldIndex++]}\n`;
      newIndex += 1;
    }
  }
  addChanges();
  return processFile(patch)?.hunks[0];
}

/** The file without changes that only move whitespace, for a diff the host cannot filter itself. */
export function hideWhitespaceChanges(
  file: FileDiffMetadata,
  matchLines: MatchLines = matchLinesWithJsDiff,
): FileDiffMetadata {
  let splitDelta = 0;
  let unifiedDelta = 0;
  const hunks = file.hunks.map((hunk) => {
    const moved = {
      ...hunk,
      splitLineStart: hunk.splitLineStart + splitDelta,
      unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
    };
    // Re-diffing a one-sided hunk hides nothing but can move changed lines onto repeated context.
    if (hunk.additionLines === 0 || hunk.deletionLines === 0) return moved;
    const oldContents = file.deletionLines
      .slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount)
      .map((line) => `${line.replace(GIT_IGNORED_WHITESPACE, "")}\n`)
      .join("");
    const newContents = file.additionLines
      .slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount)
      .map((line) => `${line.replace(GIT_IGNORED_WHITESPACE, "")}\n`)
      .join("");
    const filtered =
      oldContents === newContents
        ? undefined
        : diffStrippedText(
            oldContents,
            newContents,
            hunk.deletionCount - hunk.deletionLines,
            matchLines,
          );
    if (filtered === null) return moved;
    const next = {
      ...moved,
      additionLines: filtered?.additionLines ?? 0,
      deletionLines: filtered?.deletionLines ?? 0,
      hunkContent: filtered
        ? filtered.hunkContent.map((content) => ({
            ...content,
            additionLineIndex: content.additionLineIndex + hunk.additionLineIndex,
            deletionLineIndex: content.deletionLineIndex + hunk.deletionLineIndex,
          }))
        : [
            {
              type: "context" as const,
              lines: hunk.additionCount,
              additionLineIndex: hunk.additionLineIndex,
              deletionLineIndex: hunk.deletionLineIndex,
            },
          ],
      splitLineCount: filtered?.splitLineCount ?? hunk.additionCount,
      unifiedLineCount: filtered?.unifiedLineCount ?? hunk.additionCount,
    };
    splitDelta += next.splitLineCount - hunk.splitLineCount;
    unifiedDelta += next.unifiedLineCount - hunk.unifiedLineCount;
    return next;
  });
  return {
    ...file,
    hunks,
    splitLineCount: file.splitLineCount + splitDelta,
    unifiedLineCount: file.unifiedLineCount + unifiedDelta,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:ignore-whitespace` } : {}),
  };
}
