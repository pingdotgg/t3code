import type { FileDiffMetadata, SelectedLineRange, SelectionSide } from "@pierre/diffs";
import type { TextDocument } from "@pierre/diffs/edit";
import { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import type { PullRequestReviewPosition } from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import {
  type DiffExcerptLine,
  diffBaseChanged,
  diffChangeMarker,
  findDiffExcerpt,
  formatDiffExcerpt,
} from "@t3tools/shared/diffExcerpt";
import {
  FILE_COMMENT_SECTION_TITLE,
  inferReviewCommentFenceLanguage,
  isFileReviewSectionId,
  resolveReviewCommentSectionTitle,
} from "@t3tools/shared/reviewCommentFormat";

import { isLineInFileDiff } from "./components/pullRequest/pullRequestDiff.logic";

const ReviewCommentSelectionSchema = Schema.Struct({
  start: Schema.Number,
  side: Schema.Literals(["additions", "deletions"]),
  end: Schema.Number,
  endSide: Schema.Literals(["additions", "deletions"]),
});
type ReviewCommentSelection = typeof ReviewCommentSelectionSchema.Type;

export const ReviewCommentContextSchema = Schema.Struct({
  id: Schema.String,
  sectionId: Schema.String,
  sectionTitle: Schema.String,
  filePath: Schema.String,
  startIndex: Schema.Number,
  endIndex: Schema.Number,
  copyIndex: Schema.optional(Schema.Number),
  baseFileId: Schema.optional(Schema.String),
  rangeLabel: Schema.String,
  text: Schema.String,
  diff: Schema.String,
  fenceLanguage: Schema.optional(Schema.String),
  selection: Schema.optional(ReviewCommentSelectionSchema),
  pullRequest: Schema.optional(PullRequestContextMetadata),
});

export interface ReviewCommentContext {
  readonly id: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly startIndex: number;
  readonly endIndex: number;
  /** Copies of the first quoted row above it in its added or deleted block. */
  readonly copyIndex?: number | undefined;
  /** Git's id of the diff's old file; its old line numbers hold only while this is the same. */
  readonly baseFileId?: string | undefined;
  readonly rangeLabel: string;
  readonly text: string;
  readonly diff: string;
  readonly fenceLanguage?: string | undefined;
  readonly selection?: ReviewCommentSelection | undefined;
  readonly pullRequest?: PullRequestContextMetadata | undefined;
}

export function formatReviewCommentFence(language: string, contents: string): string {
  const longestBacktickRun = Math.max(
    0,
    ...Array.from(contents.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  return [`${fence}${language}`, contents.trimEnd(), fence].join("\n");
}

export { inferReviewCommentFenceLanguage };

/** Lines break where the editor breaks them: at `\n`, `\r\n` and a lone `\r`. */
export function fileLineRange(contents: string, startLine: number, endLine: number): string[] {
  return contents.split(/\r\n|\r|\n/, Math.min(endLine, 0xffffffff)).slice(startLine - 1);
}

/** Whether the lines a file comment points at still hold the code it quotes. */
export function fileReviewCommentMatches(comment: ReviewCommentContext, contents: string): boolean {
  const lines = fileLineRange(contents, comment.startIndex + 1, comment.endIndex + 1);
  return (
    lines.length === comment.endIndex - comment.startIndex + 1 && lines.join("\n") === comment.diff
  );
}

type FileCommentDocument = Pick<
  TextDocument,
  "lineCount" | "offsetAt" | "getLineLength" | "getTextSlice"
>;

/** Rebuilding comments on every edit can use the editor's line index and LF-normalized text. */
function fileCommentDiff(
  contents: string | FileCommentDocument,
  startLine: number,
  endLine: number,
) {
  if (typeof contents === "string") return fileLineRange(contents, startLine, endLine).join("\n");
  if (startLine > contents.lineCount) return "";
  const last = Math.min(endLine, contents.lineCount) - 1;
  const quote = contents.getTextSlice(
    contents.offsetAt({ line: startLine - 1, character: 0 }),
    contents.offsetAt({ line: last, character: contents.getLineLength(last) }),
  );
  // Draft comments can outlive the editor. Detach slices that would keep its file buffer alive.
  return ` ${quote}`.slice(1);
}

export function buildFileReviewComment(input: {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
  contents: string | FileCommentDocument;
}): ReviewCommentContext {
  const startLine = Math.max(1, Math.min(input.startLine, input.endLine));
  const endLine = Math.max(startLine, Math.max(input.startLine, input.endLine));
  const trimmedText = input.text.trim();
  const sectionId = `file:${input.filePath}`;
  return {
    id: input.id,
    sectionId,
    sectionTitle: resolveReviewCommentSectionTitle({
      sectionId,
      sectionTitle: FILE_COMMENT_SECTION_TITLE,
      text: trimmedText,
    }),
    filePath: input.filePath,
    startIndex: startLine - 1,
    endIndex: endLine - 1,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the review comment record sent to the agent
    rangeLabel: startLine === endLine ? `L${startLine}` : `L${startLine} to L${endLine}`,
    text: trimmedText,
    diff: fileCommentDiff(input.contents, startLine, endLine),
    fenceLanguage: inferReviewCommentFenceLanguage(input.filePath),
  };
}

function stripTrailingNewline(value: string): string {
  return value.replace(/\r?\n$|\r$/, "");
}

function buildDiffReviewLines(
  fileDiff: FileDiffMetadata,
  includeExpandedContext: boolean,
  slice?: { readonly startIndex: number; readonly endIndex: number },
): ReadonlyArray<DiffExcerptLine> {
  const rows: DiffExcerptLine[] = [];
  let rowIndex = 0;
  let oldContextStart = 1;
  let newContextStart = 1;
  const pushRow = (row: DiffExcerptLine) => {
    if (!slice || (rowIndex >= slice.startIndex && rowIndex <= slice.endIndex)) {
      rows.push(row);
    }
    rowIndex += 1;
  };
  const pushContextGap = (oldStart: number, newStart: number, lineCount: number) => {
    const count = Math.max(0, lineCount);
    const firstOffset = slice ? Math.max(0, slice.startIndex - rowIndex) : 0;
    const lastOffset = slice ? Math.min(count - 1, slice.endIndex - rowIndex) : count - 1;
    for (let offset = firstOffset; offset <= lastOffset; offset += 1) {
      rows.push({
        change: "context",
        oldLineNumber: oldStart + offset,
        newLineNumber: newStart + offset,
        oldPosition: oldStart + offset,
        newPosition: newStart + offset,
        content: stripTrailingNewline(fileDiff.additionLines[newStart + offset - 1] ?? ""),
      });
    }
    rowIndex += count;
  };

  for (const hunk of fileDiff.hunks) {
    if (includeExpandedContext) {
      const oldHunkStart = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0);
      const newHunkStart = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0);
      const contextLines = Math.min(oldHunkStart - oldContextStart, newHunkStart - newContextStart);
      pushContextGap(oldContextStart, newContextStart, contextLines);
    }

    // A side with no lines names the line before the hunk.
    let oldLineNumber = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0);
    let newLineNumber = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0);
    let deletionLineIndex = hunk.deletionLineIndex;
    let additionLineIndex = hunk.additionLineIndex;

    for (const segment of hunk.hunkContent) {
      if (segment.type === "context") {
        for (let index = 0; index < segment.lines; index += 1) {
          pushRow({
            change: "context",
            oldLineNumber,
            newLineNumber,
            oldPosition: oldLineNumber,
            newPosition: newLineNumber,
            content: stripTrailingNewline(
              fileDiff.additionLines[additionLineIndex] ??
                fileDiff.deletionLines[deletionLineIndex] ??
                "",
            ),
          });
          oldLineNumber += 1;
          newLineNumber += 1;
          deletionLineIndex += 1;
          additionLineIndex += 1;
        }
        continue;
      }

      for (let index = 0; index < segment.deletions; index += 1) {
        pushRow({
          change: "delete",
          oldLineNumber,
          newLineNumber: null,
          oldPosition: oldLineNumber,
          newPosition: newLineNumber,
          content: stripTrailingNewline(fileDiff.deletionLines[deletionLineIndex] ?? ""),
        });
        oldLineNumber += 1;
        deletionLineIndex += 1;
      }

      for (let index = 0; index < segment.additions; index += 1) {
        pushRow({
          change: "add",
          oldLineNumber: null,
          newLineNumber,
          oldPosition: oldLineNumber,
          newPosition: newLineNumber,
          content: stripTrailingNewline(fileDiff.additionLines[additionLineIndex] ?? ""),
        });
        newLineNumber += 1;
        additionLineIndex += 1;
      }
    }

    oldContextStart = hunk.deletionStart + hunk.deletionCount;
    newContextStart = hunk.additionStart + hunk.additionCount;
    if (hunk.deletionCount === 0) oldContextStart += 1;
    if (hunk.additionCount === 0) newContextStart += 1;
  }

  if (includeExpandedContext) {
    const trailingLines = Math.min(
      fileDiff.deletionLines.length - oldContextStart + 1,
      fileDiff.additionLines.length - newContextStart + 1,
    );
    pushContextGap(oldContextStart, newContextStart, trailingLines);
  }

  return rows;
}

function getDiffReviewSelectionPoint(
  line: DiffExcerptLine,
): { lineNumber: number; side: SelectionSide } | null {
  if (line.change === "delete" && line.oldLineNumber !== null) {
    return { lineNumber: line.oldLineNumber, side: "deletions" };
  }
  if (line.newLineNumber !== null) {
    return { lineNumber: line.newLineNumber, side: "additions" };
  }
  if (line.oldLineNumber !== null) {
    return { lineNumber: line.oldLineNumber, side: "deletions" };
  }
  return null;
}

export function restoreDiffReviewCommentRange(
  fileDiff: FileDiffMetadata,
  comment: ReviewCommentContext,
): SelectedLineRange | null {
  // A refresh can move the quoted lines; follow them before trusting the stored line numbers.
  const moved = relocateDiffReviewComment(fileDiff, comment)?.selection;
  if (moved) return moved;
  if (comment.selection) return comment.selection;

  const includeExpandedContext = !fileDiff.isPartial;
  const startLine = buildDiffReviewLines(fileDiff, includeExpandedContext, {
    startIndex: comment.startIndex,
    endIndex: comment.startIndex,
  })[0];
  const endLine =
    comment.endIndex === comment.startIndex
      ? startLine
      : buildDiffReviewLines(fileDiff, includeExpandedContext, {
          startIndex: comment.endIndex,
          endIndex: comment.endIndex,
        })[0];
  if (!startLine || !endLine) return null;
  const start = getDiffReviewSelectionPoint(startLine);
  const end = getDiffReviewSelectionPoint(endLine);
  if (!start || !end) return null;
  return {
    start: start.lineNumber,
    side: start.side,
    end: end.lineNumber,
    endSide: end.side,
  };
}

function findDiffReviewLineIndex(
  fileDiff: FileDiffMetadata,
  lineNumber: number,
  side: SelectionSide | undefined,
  includeExpandedContext = !fileDiff.isPartial,
): number {
  const findOnSide = (selectedSide: "left" | "right") => {
    let rowIndex = 0;
    let oldContextStart = 1;
    let newContextStart = 1;
    const findContextIndex = (oldStart: number, newStart: number, lineCount: number) => {
      const count = Math.max(0, lineCount);
      const selectedStart = selectedSide === "left" ? oldStart : newStart;
      const offset = lineNumber - selectedStart;
      return offset >= 0 && offset < count ? rowIndex + offset : -1;
    };

    for (const hunk of fileDiff.hunks) {
      if (includeExpandedContext) {
        const oldContextEnd = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0);
        const newContextEnd = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0);
        const contextLines = Math.min(
          oldContextEnd - oldContextStart,
          newContextEnd - newContextStart,
        );
        const contextIndex = findContextIndex(oldContextStart, newContextStart, contextLines);
        if (contextIndex >= 0) return contextIndex;
        rowIndex += Math.max(0, contextLines);
      }

      let oldLineNumber = hunk.deletionStart;
      let newLineNumber = hunk.additionStart;
      for (const segment of hunk.hunkContent) {
        if (segment.type === "context") {
          const contextIndex = findContextIndex(oldLineNumber, newLineNumber, segment.lines);
          if (contextIndex >= 0) return contextIndex;
          rowIndex += segment.lines;
          oldLineNumber += segment.lines;
          newLineNumber += segment.lines;
          continue;
        }

        if (
          selectedSide === "left" &&
          lineNumber >= oldLineNumber &&
          lineNumber < oldLineNumber + segment.deletions
        ) {
          return rowIndex + lineNumber - oldLineNumber;
        }
        rowIndex += segment.deletions;
        oldLineNumber += segment.deletions;

        if (
          selectedSide === "right" &&
          lineNumber >= newLineNumber &&
          lineNumber < newLineNumber + segment.additions
        ) {
          return rowIndex + lineNumber - newLineNumber;
        }
        rowIndex += segment.additions;
        newLineNumber += segment.additions;
      }

      oldContextStart = hunk.deletionStart + hunk.deletionCount;
      newContextStart = hunk.additionStart + hunk.additionCount;
      if (hunk.deletionCount === 0) oldContextStart += 1;
      if (hunk.additionCount === 0) newContextStart += 1;
    }

    if (!includeExpandedContext) return -1;
    const trailingLines = Math.min(
      fileDiff.deletionLines.length - oldContextStart + 1,
      fileDiff.additionLines.length - newContextStart + 1,
    );
    return findContextIndex(oldContextStart, newContextStart, trailingLines);
  };

  const selectedSide = side === "deletions" ? "left" : "right";
  const preferredIndex = findOnSide(selectedSide);
  return preferredIndex >= 0
    ? preferredIndex
    : findOnSide(selectedSide === "left" ? "right" : "left");
}

export function resolveDiffReviewPosition(
  fileDiff: FileDiffMetadata,
  lineNumber: number,
  side: SelectionSide | undefined,
): PullRequestReviewPosition | null {
  const lineIndex = findDiffReviewLineIndex(fileDiff, lineNumber, side);
  if (lineIndex < 0) return null;
  const line = buildDiffReviewLines(fileDiff, !fileDiff.isPartial, {
    startIndex: lineIndex,
    endIndex: lineIndex,
  })[0];
  if (line === undefined) return null;

  // An explicit selection must not resolve to a same-numbered line on the other side.
  if (
    (side === "additions" && line.newLineNumber !== lineNumber) ||
    (side === "deletions" && line.oldLineNumber !== lineNumber)
  ) {
    return null;
  }

  switch (line.change) {
    case "add":
      return line.newLineNumber === null ? null : { kind: "added", newLine: line.newLineNumber };
    case "delete":
      return line.oldLineNumber === null ? null : { kind: "deleted", oldLine: line.oldLineNumber };
    case "context":
      // An expanded file also shows the gaps between hunks, and GitHub rejects a whole review
      // over one comment anchored there.
      return line.oldLineNumber === null ||
        line.newLineNumber === null ||
        !isLineInFileDiff(fileDiff, "right", line.newLineNumber)
        ? null
        : {
            kind: "context",
            oldLine: line.oldLineNumber,
            newLine: line.newLineNumber,
            side: side === "deletions" ? "left" : "right",
          };
  }
}

function reviewHunkIndex(fileDiff: FileDiffMetadata, position: PullRequestReviewPosition): number {
  const [side, line] =
    position.kind === "deleted"
      ? (["left", position.oldLine] as const)
      : (["right", position.newLine] as const);
  return fileDiff.hunks.findIndex((hunk) =>
    side === "left"
      ? line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount
      : line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount,
  );
}

/**
 * Where a review comment on `range` is anchored. With `ranged`, a selection inside one hunk
 * keeps its first line, in diff order, as `startPosition`, because hosts refuse a range that
 * crosses hunks. Otherwise the comment sits on the line the selection ended on.
 */
export function resolveDiffReviewAnchor(
  fileDiff: FileDiffMetadata,
  range: SelectedLineRange,
  ranged: boolean,
): {
  readonly position: PullRequestReviewPosition;
  readonly startPosition?: PullRequestReviewPosition;
} | null {
  const endSide = range.endSide ?? range.side;
  const last = resolveDiffReviewPosition(fileDiff, range.end, endSide);
  if (last === null) return null;
  const first = ranged ? resolveDiffReviewPosition(fileDiff, range.start, range.side) : null;
  if (first === null) return { position: last };
  const startIndex = findDiffReviewLineIndex(fileDiff, range.start, range.side);
  const endIndex = findDiffReviewLineIndex(fileDiff, range.end, endSide);
  if (startIndex === endIndex) return { position: last };
  const [start, end] = startIndex < endIndex ? [first, last] : [last, first];
  const hunk = reviewHunkIndex(fileDiff, end);
  return hunk >= 0 && reviewHunkIndex(fileDiff, start) === hunk
    ? { position: end, startPosition: start }
    : { position: last };
}

function formatDiffReviewRangeLabel(lines: ReadonlyArray<DiffExcerptLine>): string {
  const firstLine = lines[0];
  const lastLine = lines.at(-1);
  if (!firstLine || !lastLine) return "line";
  const firstNumber = firstLine.newLineNumber ?? firstLine.oldLineNumber;
  const lastNumber = lastLine.newLineNumber ?? lastLine.oldLineNumber;
  if (firstNumber === null || lastNumber === null || firstNumber > lastNumber) {
    return lines.length === 1 ? "line" : `${lines.length} lines`;
  }

  const firstMarker = diffChangeMarker(firstLine.change).trim();
  const marker =
    firstMarker.length > 0 && lines.every((line) => line.change === firstLine.change)
      ? firstMarker
      : "";
  return firstNumber === lastNumber
    ? `${marker}${firstNumber}`
    : `${marker}${firstNumber} to ${marker}${lastNumber}`;
}

/** The endpoint drawn lower in stacked view, where Pierre pins the comment button. */
export function diffSelectionBottom(
  fileDiff: FileDiffMetadata,
  range: SelectedLineRange,
): { lineNumber: number; side: SelectionSide | undefined } {
  const start = { lineNumber: range.start, side: range.side };
  const end = { lineNumber: range.end, side: range.endSide ?? range.side };
  return findDiffReviewLineIndex(fileDiff, start.lineNumber, start.side) >
    findDiffReviewLineIndex(fileDiff, end.lineNumber, end.side)
    ? start
    : end;
}

export function diffReviewSelectionId(fileKey: string, range: SelectedLineRange): string {
  return `${fileKey}:${range.side ?? "additions"}:${range.start}:${range.endSide ?? range.side ?? "additions"}:${range.end}`;
}

/** `diffExcerptCopyIndex` for one row, read from the hunks so no other row is built. */
function diffReviewCopyIndex(fileDiff: FileDiffMetadata, line: DiffExcerptLine): number | null {
  if (line.change === "context") return null;
  const copiesAbove = (lines: ReadonlyArray<string>, index: number, blockRows: number) => {
    let copies = 0;
    for (let above = index - blockRows; above < index; above += 1) {
      if (stripTrailingNewline(lines[above] ?? "") === line.content) copies += 1;
    }
    return copies;
  };
  for (const hunk of fileDiff.hunks) {
    let oldLineNumber = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0);
    let newLineNumber = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0);
    let deletionLineIndex = hunk.deletionLineIndex;
    let additionLineIndex = hunk.additionLineIndex;
    let deletedBlockStart = oldLineNumber;
    let addedBlockStart = newLineNumber;
    for (const segment of hunk.hunkContent) {
      if (segment.type === "context") {
        oldLineNumber += segment.lines;
        newLineNumber += segment.lines;
        deletionLineIndex += segment.lines;
        additionLineIndex += segment.lines;
        deletedBlockStart = oldLineNumber;
        addedBlockStart = newLineNumber;
        continue;
      }
      if (segment.deletions > 0) {
        const offset = (line.oldLineNumber ?? -1) - oldLineNumber;
        if (line.change === "delete" && offset >= 0 && offset < segment.deletions) {
          return copiesAbove(
            fileDiff.deletionLines,
            deletionLineIndex + offset,
            line.oldPosition - deletedBlockStart,
          );
        }
        oldLineNumber += segment.deletions;
        deletionLineIndex += segment.deletions;
        addedBlockStart = newLineNumber;
      }
      if (segment.additions > 0) {
        const offset = (line.newLineNumber ?? -1) - newLineNumber;
        if (line.change === "add" && offset >= 0 && offset < segment.additions) {
          return copiesAbove(
            fileDiff.additionLines,
            additionLineIndex + offset,
            line.newPosition - addedBlockStart,
          );
        }
        newLineNumber += segment.additions;
        additionLineIndex += segment.additions;
        deletedBlockStart = oldLineNumber;
      }
    }
  }
  return null;
}

export function buildDiffReviewComment(input: {
  id: string;
  sectionId: string;
  sectionTitle: string;
  filePath: string;
  fileDiff: FileDiffMetadata;
  range: SelectedLineRange;
  text: string;
}): ReviewCommentContext | null {
  const includeExpandedContext = !input.fileDiff.isPartial;
  const startIndex = findDiffReviewLineIndex(
    input.fileDiff,
    input.range.start,
    input.range.side,
    includeExpandedContext,
  );
  const endIndex = findDiffReviewLineIndex(
    input.fileDiff,
    input.range.end,
    input.range.endSide ?? input.range.side,
    includeExpandedContext,
  );
  if (startIndex < 0 || endIndex < 0) return null;

  const normalizedStartIndex = Math.min(startIndex, endIndex);
  const normalizedEndIndex = Math.max(startIndex, endIndex);
  const startSide = input.range.side ?? "additions";
  const endSide = input.range.endSide ?? startSide;
  const selection =
    startIndex > endIndex
      ? { start: input.range.end, side: endSide, end: input.range.start, endSide: startSide }
      : { start: input.range.start, side: startSide, end: input.range.end, endSide };
  const selectedLines = buildDiffReviewLines(input.fileDiff, includeExpandedContext, {
    startIndex: normalizedStartIndex,
    endIndex: normalizedEndIndex,
  });
  const copyIndex = selectedLines[0] && diffReviewCopyIndex(input.fileDiff, selectedLines[0]);
  return {
    id: input.id,
    sectionId: input.sectionId,
    sectionTitle: input.sectionTitle,
    filePath: input.filePath,
    startIndex: normalizedStartIndex,
    endIndex: normalizedEndIndex,
    ...(typeof copyIndex === "number" ? { copyIndex } : {}),
    ...(input.fileDiff.prevObjectId ? { baseFileId: input.fileDiff.prevObjectId } : {}),
    rangeLabel: formatDiffReviewRangeLabel(selectedLines),
    text: input.text.trim(),
    diff: formatDiffExcerpt(selectedLines),
    fenceLanguage: "diff",
    selection,
  };
}

interface RelocationRecord {
  readonly additionLines: FileDiffMetadata["additionLines"];
  readonly deletionLines: FileDiffMetadata["deletionLines"];
  readonly isPartial: FileDiffMetadata["isPartial"];
  readonly result: ReviewCommentContext | null;
}

// Keyed by the hunks array because diff views rewrap the same parsed file on every fold. Pierre's
// in-place hydration can keep the hunks while swapping the line arrays and `isPartial`.
const relocationCache = new WeakMap<
  FileDiffMetadata["hunks"],
  WeakMap<ReviewCommentContext, RelocationRecord>
>();

/** Moves a diff comment to the rows it quotes in a refreshed diff, or null when they are gone. */
export function relocateDiffReviewComment(
  fileDiff: FileDiffMetadata,
  comment: ReviewCommentContext,
): ReviewCommentContext | null {
  let byComment = relocationCache.get(fileDiff.hunks);
  const cached = byComment?.get(comment);
  if (
    cached &&
    cached.additionLines === fileDiff.additionLines &&
    cached.deletionLines === fileDiff.deletionLines &&
    cached.isPartial === fileDiff.isPartial
  ) {
    return cached.result;
  }
  const result = relocateDiffReviewCommentUncached(fileDiff, comment);
  if (!byComment) {
    byComment = new WeakMap();
    relocationCache.set(fileDiff.hunks, byComment);
  }
  byComment.set(comment, {
    additionLines: fileDiff.additionLines,
    deletionLines: fileDiff.deletionLines,
    isPartial: fileDiff.isPartial,
    result,
  });
  return result;
}

function relocateDiffReviewCommentUncached(
  fileDiff: FileDiffMetadata,
  comment: ReviewCommentContext,
): ReviewCommentContext | null {
  const quoted = (diff: string) => diff.replace(/^@@.*(\n|$)/gm, "");
  const inPlace = comment.selection
    ? buildDiffReviewComment({ ...comment, fileDiff, range: comment.selection })
    : null;
  if (inPlace && quoted(inPlace.diff) === quoted(comment.diff)) {
    // Matching text at the saved line can be another copy of a repeated line that an edit
    // elsewhere shifted there, so the row must also sit where it did on both sides. A new base
    // file moves only the old side. A comment saved before `copyIndex` cannot tell.
    const savedWithoutCopy = comment.copyIndex === undefined && inPlace.copyIndex !== undefined;
    const sameCopy = inPlace.copyIndex === comment.copyIndex;
    const baseMoved =
      comment.selection?.side === "additions" &&
      diffBaseChanged(comment.baseFileId, fileDiff.prevObjectId);
    if (savedWithoutCopy || (sameCopy && (baseMoved || inPlace.diff === comment.diff))) {
      return inPlace;
    }
  }
  const rows = buildDiffReviewLines(fileDiff, !fileDiff.isPartial);
  const found = findDiffExcerpt(
    rows,
    comment.diff,
    comment.startIndex,
    comment.endIndex - comment.startIndex + 1,
    {
      copyIndex: comment.copyIndex,
      savedBaseFileId: comment.baseFileId,
      baseFileId: fileDiff.prevObjectId,
    },
  );
  if (!found) return null;
  if (inPlace?.startIndex === found.startIndex && inPlace.endIndex === found.endIndex) {
    return inPlace;
  }
  const start = getDiffReviewSelectionPoint(rows[found.startIndex]!);
  const end = getDiffReviewSelectionPoint(rows[found.endIndex]!);
  if (!start || !end) return null;
  return buildDiffReviewComment({
    id: comment.id,
    sectionId: comment.sectionId,
    sectionTitle: comment.sectionTitle,
    filePath: comment.filePath,
    text: comment.text,
    fileDiff,
    range: { start: start.lineNumber, side: start.side, end: end.lineNumber, endSide: end.side },
  });
}

export function buildReviewCommentRenderablePatch(comment: ReviewCommentContext): string {
  // A Files panel comment quotes file lines, not hunks, even when the file is a `.diff`.
  if ((comment.fenceLanguage ?? "diff") !== "diff" || isFileReviewSectionId(comment.sectionId)) {
    return "";
  }
  if (comment.diff.trim().length === 0) {
    return "";
  }
  const diff = comment.diff.trimStart().replace(/\n+$/, "");
  if (diff.startsWith("diff --git ")) {
    return diff;
  }

  const normalizedPath = comment.filePath.replaceAll("\\", "/");
  const oldPath = quoteGitPatchPath(`a/${normalizedPath}`);
  const newPath = quoteGitPatchPath(`b/${normalizedPath}`);
  return [`diff --git ${oldPath} ${newPath}`, `--- ${oldPath}`, `+++ ${newPath}`, diff].join("\n");
}
