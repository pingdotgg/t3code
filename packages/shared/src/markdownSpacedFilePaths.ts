import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Plugin } from "unified";
import { spacedFilePathDestinationEnd } from "./markdownLinks.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";

function hasSpacedDestinationAfterBracket(source: string): boolean {
  let pos = source.indexOf("](");
  while (pos >= 0) {
    let index = pos + 2;
    while (source[index] === " " || source[index] === "\t") index += 1;
    const first = source[index];
    if (first !== undefined && first !== "<" && first !== "#") {
      let sawSpace = false;
      let parenDepth = 0;
      for (; index < source.length; index += 1) {
        const ch = source[index]!;
        if (ch === "\r" || ch === "\n") break;
        // The next `](` starts its own candidate; stopping here keeps the scan linear.
        if (ch === "]" && source[index + 1] === "(") break;
        if (ch === " " || ch === "\t") {
          sawSpace = true;
        } else if (sawSpace && (ch === '"' || ch === "'")) {
          return true;
        } else if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          // Permissive pre-check: any `)` after a space is enough to run the real scan.
          if (sawSpace) return true;
          if (source[index - 1] === "\\") continue;
          if (parenDepth === 0) break;
          parenDepth -= 1;
        }
      }
    }
    pos = source.indexOf("](", pos + 2);
  }
  return false;
}

type OffsetRange = readonly [number, number];

function isEscaped(source: string, offset: number): boolean {
  let start = offset;
  while (source[start - 1] === "\\") start -= 1;
  return (offset - start) % 2 !== 0;
}

function mergeRanges(ranges: ReadonlyArray<OffsetRange>): OffsetRange[] {
  if (ranges.length <= 1) return ranges.filter(([from, to]) => from < to);
  const sorted = ranges
    .filter(([from, to]) => from < to)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: OffsetRange[] = [];
  for (const [from, to] of sorted) {
    const previous = merged.at(-1);
    if (previous && from <= previous[1]) {
      merged[merged.length - 1] = [previous[0], Math.max(previous[1], to)];
    } else {
      merged.push([from, to]);
    }
  }
  return merged;
}

/** Returns the index of the first merged range with `to > offset`, or `ranges.length`. */
function firstRangeEndingAfter(ranges: ReadonlyArray<OffsetRange>, offset: number): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle]![1] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function overlapsMergedRanges(
  ranges: ReadonlyArray<OffsetRange>,
  start: number,
  end: number,
): boolean {
  const index = firstRangeEndingAfter(ranges, start);
  return index < ranges.length && ranges[index]![0] < end;
}

function containsMergedOffset(ranges: ReadonlyArray<OffsetRange>, offset: number): boolean {
  const index = firstRangeEndingAfter(ranges, offset);
  return index < ranges.length && ranges[index]![0] <= offset;
}

function findNextBlankLine(source: string, from: number, limit: number): number {
  for (let index = from; index < limit; index += 1) {
    if (source[index] !== "\n") continue;
    let next = index + 1;
    while (
      next < limit &&
      (source[next] === " " || source[next] === "\t" || source[next] === "\r")
    ) {
      next += 1;
    }
    if (next < limit && source[next] === "\n") return index;
  }
  return limit;
}

/**
 * Indexes backtick runs per contiguous non-protected paragraph in linear time so unmatched
 * backtick runs never rescan the remaining paragraph.
 */
function createInlineCodeSpanFinder(source: string, protectedRanges: ReadonlyArray<OffsetRange>) {
  let segmentEnd = -1;
  let runsByLength = new Map<number, number[]>();

  const indexSegment = (from: number) => {
    const nextProtectedIndex = firstRangeEndingAfter(protectedRanges, from);
    const nextProtectedStart =
      nextProtectedIndex < protectedRanges.length
        ? protectedRanges[nextProtectedIndex]![0]
        : source.length;
    segmentEnd = findNextBlankLine(source, from, Math.min(source.length, nextProtectedStart));
    runsByLength = new Map();
    for (let index = from; index < segmentEnd;) {
      if (source[index] !== "`") {
        index += 1;
        continue;
      }
      let runEnd = index + 1;
      while (runEnd < segmentEnd && source[runEnd] === "`") runEnd += 1;
      const length = runEnd - index;
      let list = runsByLength.get(length);
      if (!list) {
        list = [];
        runsByLength.set(length, list);
      }
      list.push(index);
      index = runEnd;
    }
  };

  return (openStart: number): number => {
    if (openStart >= segmentEnd) indexSegment(openStart);
    let runEnd = openStart + 1;
    while (runEnd < segmentEnd && source[runEnd] === "`") runEnd += 1;
    const tickCount = runEnd - openStart;
    const starts = runsByLength.get(tickCount);
    if (!starts || starts.length < 2) return -1;
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle]! <= openStart) low = middle + 1;
      else high = middle;
    }
    return low < starts.length ? starts[low]! + tickCount : -1;
  };
}

interface SpacedFilePathCandidate {
  readonly isImage: boolean;
  readonly opener: number;
  readonly start: number;
  readonly end: number;
}

function* spacedFilePathCandidates(
  source: string,
  protectedRanges: ReadonlyArray<OffsetRange>,
): Generator<SpacedFilePathCandidate> {
  if (!hasSpacedDestinationAfterBracket(source)) return;
  const inlineCodeSpanEnd = createInlineCodeSpanFinder(source, protectedRanges);
  const openBrackets: number[] = [];
  const token = /[[\]\\`]|\n[ \t\r]*\n/g;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    const protectedIndex = firstRangeEndingAfter(protectedRanges, match.index);
    if (
      protectedIndex < protectedRanges.length &&
      protectedRanges[protectedIndex]![0] <= match.index
    ) {
      openBrackets.length = 0;
      token.lastIndex = protectedRanges[protectedIndex]![1];
      continue;
    }
    const ch = match[0];
    if (ch === "\\") {
      token.lastIndex = match.index + 2;
      continue;
    }
    if (ch === "`") {
      const codeEnd = inlineCodeSpanEnd(match.index);
      if (codeEnd > 0) {
        token.lastIndex = codeEnd;
      } else {
        let runEnd = match.index + 1;
        while (source[runEnd] === "`") runEnd += 1;
        token.lastIndex = runEnd;
      }
      continue;
    }
    if (ch.startsWith("\n")) {
      openBrackets.length = 0;
      continue;
    }
    if (ch === "[") {
      openBrackets.push(match.index);
      continue;
    }
    const bracketStart = openBrackets.pop();
    if (bracketStart === undefined || source[match.index + 1] !== "(") continue;
    let start = match.index + 2;
    while (source[start] === " " || source[start] === "\t") start += 1;
    const destination = spacedFilePathDestinationEnd(source, start);
    if (!destination) continue;
    const isImage =
      bracketStart > 0 && source[bracketStart - 1] === "!" && !isEscaped(source, bracketStart - 1);
    const opener = isImage ? bracketStart - 1 : bracketStart;
    yield { isImage, opener, start, end: destination.hrefEnd };
    // Links cannot nest, but an image can sit inside an enclosing link's label.
    if (!isImage) openBrackets.length = 0;
    token.lastIndex = destination.end;
  }
}

export interface WrappedSpacedFilePaths {
  readonly markdown: string;
  readonly insertions: readonly number[];
  /** Each wrapped candidate's `[` or `!` offset in the original source. */
  readonly openers: readonly number[];
}

export function hasSpacedFilePathCandidate(source: string): boolean {
  return hasSpacedDestinationAfterBracket(source);
}

/**
 * Wraps bare local file/media destinations containing spaces in `<...>`, skipping any candidate
 * whose opener or destination overlaps a protected range (such as code blocks, HTML comments, or
 * already-parsed links/images).
 */
export function wrapSpacedFilePathsInProtectedRanges(
  source: string,
  protectedRanges: ReadonlyArray<OffsetRange>,
  allowedOpenerRanges?: ReadonlyArray<OffsetRange>,
  protectedLinkRanges?: ReadonlyArray<OffsetRange>,
  inlineProtectedRanges?: ReadonlyArray<OffsetRange>,
  skipOpeners?: ReadonlySet<number>,
): WrappedSpacedFilePaths | undefined {
  const mergedProtected = mergeRanges(protectedRanges);
  const mergedInlineProtected = inlineProtectedRanges
    ? mergeRanges(inlineProtectedRanges)
    : undefined;
  const mergedAllowed = allowedOpenerRanges ? mergeRanges(allowedOpenerRanges) : undefined;
  const mergedProtectedLinks = protectedLinkRanges ? mergeRanges(protectedLinkRanges) : undefined;
  const candidates = [...spacedFilePathCandidates(source, mergedProtected)];
  if (candidates.length === 0) return undefined;

  const parts: string[] = [];
  const insertions: number[] = [];
  const openers: number[] = [];
  let writtenTo = 0;
  for (const { isImage, opener, start, end } of candidates) {
    if (
      start < writtenTo ||
      skipOpeners?.has(opener) ||
      (mergedAllowed !== undefined && !containsMergedOffset(mergedAllowed, opener)) ||
      containsMergedOffset(mergedProtected, opener) ||
      overlapsMergedRanges(mergedProtected, start, end) ||
      (mergedInlineProtected !== undefined &&
        (containsMergedOffset(mergedInlineProtected, opener) ||
          overlapsMergedRanges(mergedInlineProtected, start, end))) ||
      (!isImage &&
        mergedProtectedLinks !== undefined &&
        overlapsMergedRanges(mergedProtectedLinks, opener, end))
    ) {
      continue;
    }
    parts.push(source.slice(writtenTo, start), "<", source.slice(start, end), ">");
    insertions.push(start + insertions.length, end + insertions.length + 1);
    openers.push(opener);
    writtenTo = end;
  }
  if (insertions.length === 0) return undefined;
  parts.push(source.slice(writtenTo));
  return { markdown: parts.join(""), insertions, openers };
}

/**
 * Wraps, reparses, and keeps only wraps that became a link or image, so input the scanner misreads
 * (raw HTML, code, or a label broken across blocks) renders as it would without the repair.
 */
export function wrapSpacedFilePathsThatRender<T>(
  wrap: (skipOpeners?: ReadonlySet<number>) => WrappedSpacedFilePaths | undefined,
  parse: (markdown: string) => T,
  renderedStarts: (tree: T) => ReadonlySet<number>,
): (WrappedSpacedFilePaths & { readonly tree: T }) | undefined {
  const wrapped = wrap();
  if (!wrapped) return undefined;
  const tree = parse(wrapped.markdown);
  const starts = renderedStarts(tree);
  const original = wrapped.insertions.map((offset, index) => offset - index);
  const failed = wrapped.openers.filter((opener) => {
    let low = 0;
    let high = original.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (original[middle]! <= opener) low = middle + 1;
      else high = middle;
    }
    return !starts.has(opener + low);
  });
  if (failed.length === 0) return { ...wrapped, tree };
  const retried = wrap(new Set(failed));
  return retried && { ...retried, tree: parse(retried.markdown) };
}

function mdastLinkStarts(tree: Root): ReadonlySet<number> {
  const starts = new Set<number>();
  const visit = (node: Root | RootContent) => {
    if (
      (node.type === "link" || node.type === "image") &&
      node.position?.start.offset !== undefined
    ) {
      starts.add(node.position.start.offset);
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
  return starts;
}

function wrapSpacedFilePaths(source: string, tree: Root, parse: (markdown: string) => Root) {
  if (!hasSpacedFilePathCandidate(source)) return undefined;

  const textRanges: OffsetRange[] = [];
  const literalRanges: OffsetRange[] = [];
  const inlineCodeRanges: OffsetRange[] = [];
  const linkRanges: OffsetRange[] = [];
  const visit = (node: Root | RootContent) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if ("children" in node) {
      if (
        (node.type === "link" || node.type === "linkReference") &&
        start !== undefined &&
        end !== undefined
      ) {
        linkRanges.push([start, end]);
        const labelEnd = node.children.at(-1)?.position?.end.offset;
        if (labelEnd !== undefined && labelEnd < end) {
          literalRanges.push([labelEnd, end]);
        }
      }
      node.children.forEach(visit);
    } else if (start !== undefined && end !== undefined) {
      if (node.type === "text") textRanges.push([start, end]);
      else if (node.type === "inlineCode") inlineCodeRanges.push([start, end]);
      else literalRanges.push([start, end]);
    }
  };
  visit(tree);

  // remark leaves a leading BOM out of its offsets, so scan the text after it.
  const bom = source.startsWith("﻿") ? "﻿" : "";
  const body = source.slice(bom.length);
  const wrapped = wrapSpacedFilePathsThatRender(
    (skipOpeners) =>
      wrapSpacedFilePathsInProtectedRanges(
        body,
        literalRanges,
        textRanges,
        linkRanges,
        inlineCodeRanges,
        skipOpeners,
      ),
    (markdown) => parse(bom + markdown),
    mdastLinkStarts,
  );
  return wrapped && { ...wrapped, markdown: bom + wrapped.markdown };
}

let defaultParser: { parse(markdown: string): Root } | undefined;

function defaultParse(markdown: string): Root {
  defaultParser ??= unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);
  return defaultParser.parse(markdown);
}

export function markdownWithSpacedFilePaths(
  source: string,
  parse: (markdown: string) => Root = defaultParse,
): string {
  if (!hasSpacedFilePathCandidate(source)) return source;
  return wrapSpacedFilePaths(source, parse(source), parse)?.markdown ?? source;
}

export function countSpacedFilePathInsertionsBefore(
  insertions: readonly number[],
  offset: number,
): number {
  let low = 0;
  let high = insertions.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (insertions[middle]! < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Reparse only when a bare local file/media path needs angle brackets, keeping authored positions. */
export const remarkSpacedFilePaths: Plugin<[], Root> = function () {
  const parse = this.parser;
  if (!parse) return;
  this.parser = (source, file) => {
    const tree = parse(source, file) as Root;
    const repaired = wrapSpacedFilePaths(source, tree, (markdown) => parse(markdown, file) as Root);
    if (!repaired) return tree;
    const { insertions, tree: parsed } = repaired;
    const moved = new Set<object>();
    const restorePositions = (node: Root | RootContent) => {
      if (node.position) {
        for (const point of [node.position.start, node.position.end]) {
          if (point.offset === undefined || moved.has(point)) continue;
          moved.add(point);
          const before = countSpacedFilePathInsertionsBefore(insertions, point.offset);
          const beforeLine = countSpacedFilePathInsertionsBefore(
            insertions,
            point.offset - point.column + 1,
          );
          point.offset -= before;
          point.column -= before - beforeLine;
        }
      }
      if ("children" in node) node.children.forEach(restorePositions);
    };
    restorePositions(parsed);
    return parsed;
  };
};
