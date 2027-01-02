import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { filePreviewEncoding } from "@t3tools/shared/filePreview";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch, type StructuredPatchHunk } from "diff";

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

// structuredPatch forwards the comparator to diffLines. Its ignoreWhitespace option
// only trims line ends, while Git's -w also ignores spaces and tabs inside a line.
function equalIgnoringGitWhitespace(left: string, right: string) {
  return left === right || gitWhitespaceKey(left) === gitWhitespaceKey(right);
}

function gitWhitespaceKey(line: string) {
  return line.replace(/[ \t\r\n]/g, "");
}

function splitLines(text: string) {
  const lines = text.split("\n").map((line) => `${line}\n`);
  const last = lines.pop()!;
  if (last !== "\n") lines.push(last.slice(0, -1));
  return lines;
}

function onlyOccurrences(keys: readonly string[]) {
  const indices = new Map<string, number>();
  for (const [index, key] of keys.entries()) indices.set(key, indices.has(key) ? -1 : index);
  return indices;
}

// Pairs lines that occur once on each side, keeping the longest run in the same order.
function uniqueLineAnchors(beforeKeys: readonly string[], afterKeys: readonly string[]) {
  const beforeOnce = onlyOccurrences(beforeKeys);
  const afterOnce = onlyOccurrences(afterKeys);
  const pairs: Array<[before: number, after: number]> = [];
  for (const [index, key] of beforeKeys.entries()) {
    const match = afterOnce.get(key) ?? -1;
    if (beforeOnce.get(key) === index && match >= 0) pairs.push([index, match]);
  }
  const tails: number[] = [];
  const previous: number[] = [];
  for (const [pair, [, after]] of pairs.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]!]![1] < after) low = middle + 1;
      else high = middle;
    }
    previous[pair] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = pair;
  }
  const anchors: Array<[before: number, after: number]> = [];
  for (let pair = tails.at(-1) ?? -1; pair >= 0; pair = previous[pair]!) anchors.push(pairs[pair]!);
  return anchors.reverse();
}

// Linear stand-in for the exact search: lines between two anchors count as replaced
// once their shared start and end are set aside, so the result can be larger than minimal.
function anchoredLineDiff(before: string, after: string, ignoreWhitespace: boolean | undefined) {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const beforeKeys = ignoreWhitespace ? beforeLines.map(gitWhitespaceKey) : beforeLines;
  const afterKeys = ignoreWhitespace ? afterLines.map(gitWhitespaceKey) : afterLines;
  const lines: string[] = [];
  let beforeStart = 0;
  let afterStart = 0;
  for (const [beforeEnd, afterEnd] of [
    ...uniqueLineAnchors(beforeKeys, afterKeys),
    [beforeLines.length, afterLines.length] as const,
  ]) {
    while (
      beforeStart < beforeEnd &&
      afterStart < afterEnd &&
      beforeKeys[beforeStart] === afterKeys[afterStart]
    ) {
      lines.push(` ${afterLines[afterStart++]}`);
      beforeStart++;
    }
    let beforeStop = beforeEnd;
    let afterStop = afterEnd;
    while (
      beforeStop > beforeStart &&
      afterStop > afterStart &&
      beforeKeys[beforeStop - 1] === afterKeys[afterStop - 1]
    ) {
      beforeStop--;
      afterStop--;
    }
    for (let index = beforeStart; index < beforeStop; index++) lines.push(`-${beforeLines[index]}`);
    for (let index = afterStart; index < afterStop; index++) lines.push(`+${afterLines[index]}`);
    for (let index = afterStop; index <= afterEnd && index < afterLines.length; index++) {
      lines.push(` ${afterLines[index]}`);
    }
    beforeStart = beforeEnd + 1;
    afterStart = afterEnd + 1;
  }
  return lines;
}

// Groups prefixed lines into hunks the way structuredPatch does.
function hunksFromLines(lines: readonly string[], context: number) {
  const hunks: StructuredPatchHunk[] = [];
  let hunk: StructuredPatchHunk | undefined;
  let unchanged: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  const add = (line: string) => {
    hunk!.lines.push(line.endsWith("\n") ? line.slice(0, -1) : line);
    if (!line.endsWith("\n")) hunk!.lines.push("\\ No newline at end of file");
    if (!line.startsWith("+")) hunk!.oldLines++;
    if (!line.startsWith("-")) hunk!.newLines++;
  };
  const close = () => {
    if (!hunk) return;
    for (const line of unchanged.slice(0, context)) add(line);
    hunks.push(hunk);
    hunk = undefined;
  };
  for (const line of lines) {
    if (line.startsWith(" ")) {
      unchanged.push(line);
      oldLine++;
      newLine++;
      continue;
    }
    if (hunk && unchanged.length > context * 2) close();
    const leading = hunk ? unchanged : unchanged.slice(-context);
    hunk ??= {
      oldStart: oldLine - leading.length,
      oldLines: 0,
      newStart: newLine - leading.length,
      newLines: 0,
      lines: [],
    };
    for (const unchangedLine of leading) add(unchangedLine);
    unchanged = [];
    add(line);
    if (line.startsWith("+")) newLine++;
    else oldLine++;
  }
  close();
  return hunks;
}

const CONTEXT_LINES = 3;

export function utf16ReviewDiff(
  file: ReviewDiffFileStat,
  before: string,
  after: string,
  options: { ignoreWhitespace?: boolean; includePatch?: boolean },
) {
  const oldFileName =
    file.changeType === "new"
      ? "/dev/null"
      : quoteGitPatchPath(`a/${file.previousPath ?? file.path}`);
  const newFileName =
    file.changeType === "deleted" ? "/dev/null" : quoteGitPatchPath(`b/${file.path}`);
  // The exact search blocks the server, so it gets 20 ms. A file that changed in
  // more places than that covers is still text and gets the linear diff instead.
  const patchOptions = {
    context: CONTEXT_LINES,
    timeout: 20,
    comparator: options.ignoreWhitespace ? equalIgnoringGitWhitespace : undefined,
  };
  const hunks =
    structuredPatch(oldFileName, newFileName, before, after, undefined, undefined, patchOptions)
      ?.hunks ??
    hunksFromLines(anchoredLineDiff(before, after, options.ignoreWhitespace), CONTEXT_LINES);
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      if (line.startsWith("-")) deletions++;
    }
  }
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
