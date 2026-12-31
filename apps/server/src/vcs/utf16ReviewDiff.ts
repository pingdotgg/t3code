import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { filePreviewEncoding } from "@t3tools/shared/filePreview";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { diffArrays, FILE_HEADERS_ONLY, formatPatch, type StructuredPatchHunk } from "diff";

export function decodeUtf16(bytes: Uint8Array) {
  const encoding = filePreviewEncoding(bytes);
  if (encoding !== "utf-16le" && encoding !== "utf-16be") return null;
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

const CONTEXT_LINES = 3;

// Status refreshes run this on the server's event loop. Counting comparisons bounds the search for
// moved lines; a time limit would make the same file text or binary depending on machine load.
const MAX_LINE_COMPARISONS = 200_000;

const splitLines = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

// Git's -w also ignores spaces and tabs inside a line.
const withoutGitWhitespace = (line: string) => line.replace(/[ \t\r\n]/g, "");

// Lines both sides have, in order, or null when finding them takes too long.
function matchLines(oldLines: string[], newLines: string[], ignoreWhitespace: boolean) {
  if (!oldLines.length || !newLines.length) return [];
  const oldKeys = ignoreWhitespace ? oldLines.map(withoutGitWhitespace) : oldLines;
  const newKeys = ignoreWhitespace ? newLines.map(withoutGitWhitespace) : newLines;
  // A line that only one side has never matches, so a rewritten file needs no search.
  const inOld = new Set(oldKeys);
  const inNew = new Set(newKeys);
  const oldShared = [...oldKeys.keys()].filter((index) => inNew.has(oldKeys[index]!));
  const newShared = [...newKeys.keys()].filter((index) => inOld.has(newKeys[index]!));
  let comparisons = 0;
  let runs;
  try {
    runs = diffArrays(
      oldShared.map((index) => oldKeys[index]!),
      newShared.map((index) => newKeys[index]!),
      {
        comparator: (left, right) => {
          if (++comparisons > MAX_LINE_COMPARISONS) throw new Error("Too many comparisons");
          return left === right;
        },
      },
    );
  } catch {
    return null;
  }
  const matches: Array<{ old: number; new: number }> = [];
  let oldRun = 0;
  let newRun = 0;
  for (const { added, removed, count } of runs) {
    if (!added && !removed) {
      for (let line = 0; line < count; line++) {
        matches.push({ old: oldShared[oldRun + line]!, new: newShared[newRun + line]! });
      }
    }
    if (!added) oldRun += count;
    if (!removed) newRun += count;
  }
  return matches;
}

function diffHunks(oldLines: string[], newLines: string[], ignoreWhitespace: boolean) {
  const isEqual = (left: string, right: string) =>
    left === right ||
    (ignoreWhitespace && withoutGitWhitespace(left) === withoutGitWhitespace(right));
  let start = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (start < oldEnd && start < newEnd && isEqual(oldLines[start]!, newLines[start]!)) start++;
  while (
    oldEnd > start &&
    newEnd > start &&
    isEqual(oldLines[oldEnd - 1]!, newLines[newEnd - 1]!)
  ) {
    oldEnd--;
    newEnd--;
  }
  const matches = matchLines(
    oldLines.slice(start, oldEnd),
    newLines.slice(start, newEnd),
    ignoreWhitespace,
  );
  if (!matches) return null;

  const hunks: StructuredPatchHunk[] = [];
  let hunk: StructuredPatchHunk | undefined;
  let oldIndex = start;
  let newIndex = start;
  let unchanged = start;
  const push = (prefix: " " | "-" | "+", lines: string[]) => {
    if (!hunk) return;
    for (const line of lines) {
      if (line.endsWith("\n")) hunk.lines.push(prefix + line.slice(0, -1));
      else hunk.lines.push(prefix + line, "\\ No newline at end of file");
    }
    if (prefix !== "+") hunk.oldLines += lines.length;
    if (prefix !== "-") hunk.newLines += lines.length;
  };
  const pushChange = (oldTo: number, newTo: number) => {
    if (oldIndex === oldTo && newIndex === newTo) return;
    const contextStart = newIndex - unchanged;
    if (hunk && unchanged <= CONTEXT_LINES * 2) {
      push(" ", newLines.slice(contextStart, newIndex));
    } else {
      push(" ", newLines.slice(contextStart, contextStart + CONTEXT_LINES));
      const leading = Math.min(unchanged, CONTEXT_LINES);
      hunk = {
        oldStart: oldIndex - leading + 1,
        oldLines: 0,
        newStart: newIndex - leading + 1,
        newLines: 0,
        lines: [],
      };
      hunks.push(hunk);
      push(" ", newLines.slice(newIndex - leading, newIndex));
    }
    push("-", oldLines.slice(oldIndex, oldTo));
    push("+", newLines.slice(newIndex, newTo));
    oldIndex = oldTo;
    newIndex = newTo;
    unchanged = 0;
  };
  for (const match of matches) {
    pushChange(start + match.old, start + match.new);
    oldIndex++;
    newIndex++;
    unchanged++;
  }
  pushChange(oldEnd, newEnd);
  const trailing = newIndex - unchanged;
  push(" ", newLines.slice(trailing, trailing + CONTEXT_LINES));
  return hunks;
}

export function utf16ReviewDiff(
  file: ReviewDiffFileStat,
  before: string,
  after: string,
  options: { ignoreWhitespace?: boolean; includePatch?: boolean },
) {
  const hunks = diffHunks(splitLines(before), splitLines(after), options.ignoreWhitespace === true);
  if (!hunks) return null;
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      if (line.startsWith("-")) deletions++;
    }
  }
  const oldFileName =
    file.changeType === "new"
      ? "/dev/null"
      : quoteGitPatchPath(`a/${file.previousPath ?? file.path}`);
  const newFileName =
    file.changeType === "deleted" ? "/dev/null" : quoteGitPatchPath(`b/${file.path}`);
  return {
    additions,
    deletions,
    patch: options.includePatch
      ? formatPatch(
          { oldFileName, newFileName, oldHeader: undefined, newHeader: undefined, hunks },
          FILE_HEADERS_ONLY,
        )
      : undefined,
  };
}
