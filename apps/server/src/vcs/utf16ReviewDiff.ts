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

// Status refreshes run this on the server's event loop. Moved lines cost lines times edits, and
// a time limit instead would make the same file text or binary depending on machine load.
const MAX_LINE_EDITS = 1_000;

const splitLines = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

// Git's -w also ignores spaces and tabs inside a line.
const withoutGitWhitespace = (line: string) => line.replace(/[ \t\r\n]/g, "");

function diffHunks(oldLines: string[], newLines: string[], ignoreWhitespace: boolean) {
  const oldKeys = ignoreWhitespace ? oldLines.map(withoutGitWhitespace) : oldLines;
  const newKeys = ignoreWhitespace ? newLines.map(withoutGitWhitespace) : newLines;
  // A line that only one side has never matches, so a rewritten file needs no search.
  const inOld = new Set(oldKeys);
  const inNew = new Set(newKeys);
  const oldShared = [...oldKeys.keys()].filter((index) => inNew.has(oldKeys[index]!));
  const newShared = [...newKeys.keys()].filter((index) => inOld.has(newKeys[index]!));
  const runs = diffArrays(
    oldShared.map((index) => oldKeys[index]!),
    newShared.map((index) => newKeys[index]!),
    { maxEditLength: MAX_LINE_EDITS },
  );
  if (!runs) return null;

  const hunks: StructuredPatchHunk[] = [];
  let hunk: StructuredPatchHunk | undefined;
  let oldIndex = 0;
  let newIndex = 0;
  let unchanged = 0;
  const push = (prefix: " " | "-" | "+", lines: string[]) => {
    if (!hunk) return;
    for (const line of lines) {
      if (line.endsWith("\n")) hunk.lines.push(prefix + line.slice(0, -1));
      else hunk.lines.push(prefix + line, "\\ No newline at end of file");
    }
    if (prefix !== "+") hunk.oldLines += lines.length;
    if (prefix !== "-") hunk.newLines += lines.length;
  };
  const pushChange = (oldEnd: number, newEnd: number) => {
    if (oldIndex === oldEnd && newIndex === newEnd) return;
    const start = newIndex - unchanged;
    if (hunk && unchanged <= CONTEXT_LINES * 2) {
      push(" ", newLines.slice(start, newIndex));
    } else {
      push(" ", newLines.slice(start, start + CONTEXT_LINES));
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
    push("-", oldLines.slice(oldIndex, oldEnd));
    push("+", newLines.slice(newIndex, newEnd));
    oldIndex = oldEnd;
    newIndex = newEnd;
    unchanged = 0;
  };
  let oldRun = 0;
  let newRun = 0;
  for (const { added, removed, count } of runs) {
    if (!added && !removed) {
      for (let line = 0; line < count; line++) {
        pushChange(oldShared[oldRun + line]!, newShared[newRun + line]!);
        oldIndex++;
        newIndex++;
        unchanged++;
      }
    }
    if (!added) oldRun += count;
    if (!removed) newRun += count;
  }
  pushChange(oldLines.length, newLines.length);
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
