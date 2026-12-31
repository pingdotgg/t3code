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
// repeated lines; a time limit would make the same file text or binary depending on machine load.
const MAX_LINE_COMPARISONS = 250_000;

const splitLines = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

// Git's -w also ignores spaces and tabs inside a line.
const withoutGitWhitespace = (line: string) => line.replace(/[ \t\r\n]/g, "");

type LineMatch = { old: number; new: number };

// Matches the most lines that occur once on each side, then equal lines next to those. This is
// exact when no line repeats, and never needs a search.
function matchUniqueLines(oldKeys: string[], newKeys: string[]) {
  const uniqueIndexes = (keys: string[]) => {
    const indexes = new Map<string, number>();
    for (const [index, key] of keys.entries()) indexes.set(key, indexes.has(key) ? -1 : index);
    return indexes;
  };
  const oldIndexes = uniqueIndexes(oldKeys);
  const newIndexes = uniqueIndexes(newKeys);
  // Longest increasing run of new indexes: `ends[n]` is the lowest end of a run of n + 1 matches.
  type Link = LineMatch & { previous: Link | undefined };
  const ends: Link[] = [];
  for (const [key, oldIndex] of oldIndexes) {
    const newIndex = newIndexes.get(key) ?? -1;
    if (oldIndex === -1 || newIndex === -1) continue;
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ends[middle]!.new < newIndex) low = middle + 1;
      else high = middle;
    }
    ends[low] = { old: oldIndex, new: newIndex, previous: ends[low - 1] };
  }
  const anchors: LineMatch[] = [];
  for (let link = ends.at(-1); link; link = link.previous) anchors.push(link);
  anchors.reverse();

  const matches: LineMatch[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  for (const anchor of [...anchors, { old: oldKeys.length, new: newKeys.length }]) {
    while (
      oldIndex < anchor.old &&
      newIndex < anchor.new &&
      oldKeys[oldIndex] === newKeys[newIndex]
    ) {
      matches.push({ old: oldIndex++, new: newIndex++ });
    }
    let before = 0;
    while (
      anchor.old - before > oldIndex &&
      anchor.new - before > newIndex &&
      oldKeys[anchor.old - before - 1] === newKeys[anchor.new - before - 1]
    ) {
      before++;
    }
    for (; before > 0; before--) {
      matches.push({ old: anchor.old - before, new: anchor.new - before });
    }
    if (anchor.old < oldKeys.length) matches.push(anchor);
    oldIndex = anchor.old + 1;
    newIndex = anchor.new + 1;
  }
  return matches;
}

function searchMatches(oldKeys: string[], newKeys: string[]) {
  let comparisons = 0;
  let runs;
  try {
    runs = diffArrays(oldKeys, newKeys, {
      comparator: (left, right) => {
        if (++comparisons > MAX_LINE_COMPARISONS) throw new Error("Too many comparisons");
        return left === right;
      },
    });
  } catch {
    return null;
  }
  const matches: LineMatch[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  for (const { added, removed, count } of runs) {
    if (!added && !removed) {
      for (let line = 0; line < count; line++) {
        matches.push({ old: oldIndex + line, new: newIndex + line });
      }
    }
    if (!added) oldIndex += count;
    if (!removed) newIndex += count;
  }
  return matches;
}

// Lines both sides have, in order.
function matchLines(oldLines: string[], newLines: string[], ignoreWhitespace: boolean) {
  if (!oldLines.length || !newLines.length) return [];
  const oldKeys = ignoreWhitespace ? oldLines.map(withoutGitWhitespace) : oldLines;
  const newKeys = ignoreWhitespace ? newLines.map(withoutGitWhitespace) : newLines;
  // A line that only one side has never matches, so a rewritten file needs no search.
  const inOld = new Set(oldKeys);
  const inNew = new Set(newKeys);
  const oldShared = [...oldKeys.keys()].filter((index) => inNew.has(oldKeys[index]!));
  const newShared = [...newKeys.keys()].filter((index) => inOld.has(newKeys[index]!));
  const oldSharedKeys = oldShared.map((index) => oldKeys[index]!);
  const newSharedKeys = newShared.map((index) => newKeys[index]!);
  const sharedCount = new Set(oldSharedKeys).size;
  const repeats = oldShared.length > sharedCount || newShared.length > sharedCount;
  const matches =
    (repeats && searchMatches(oldSharedKeys, newSharedKeys)) ||
    matchUniqueLines(oldSharedKeys, newSharedKeys);
  return matches.map((match) => ({ old: oldShared[match.old]!, new: newShared[match.new]! }));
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
