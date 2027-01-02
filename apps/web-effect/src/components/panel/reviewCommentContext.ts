import type { FileDiffMetadata, SelectedLineRange, SelectionSide } from "@pierre/diffs";
import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  PullRequestContextMetadata,
  type ComposerContextId,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  type DiffExcerptLine,
  diffChangeMarker,
  findDiffExcerpt,
  formatDiffExcerpt,
} from "@t3tools/shared/diffExcerpt";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import {
  clampReviewCommentFenceLanguage,
  clampReviewCommentSectionId,
  clampReviewCommentShortString,
  clampReviewCommentText,
  FILE_COMMENT_SECTION_TITLE,
  resolveReviewCommentSectionTitle,
} from "@t3tools/shared/reviewCommentFormat";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

const Side = Schema.Literals(["additions", "deletions"]);

const ReviewCommentSelection = Schema.Struct({
  start: Schema.Number,
  side: Side,
  end: Schema.Number,
  endSide: Side,
});

/** apps/web's ReviewCommentContext: a comment on diff or file lines, kept in a composer draft. */
export const ReviewCommentContext = Schema.Struct({
  id: Schema.String,
  sectionId: Schema.String,
  sectionTitle: Schema.String,
  filePath: Schema.String,
  startIndex: Schema.Number,
  endIndex: Schema.Number,
  rangeLabel: Schema.String,
  text: Schema.String,
  diff: Schema.String,
  fenceLanguage: Schema.optional(Schema.String),
  selection: Schema.optional(ReviewCommentSelection),
  pullRequest: Schema.optional(PullRequestContextMetadata),
});
export type ReviewCommentContext = typeof ReviewCommentContext.Type;

export function inferReviewCommentFenceLanguage(filePath: string): string {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  const extensionIndex = fileName.lastIndexOf(".");
  if (extensionIndex > 0 && extensionIndex < fileName.length - 1) {
    return fileName.slice(extensionIndex + 1);
  }
  if (fileName.startsWith(".") && fileName.length > 1) return fileName.slice(1);
  return "text";
}

/**
 * Lines `startLine` to `endLine` joined by `\n`, and how many the file has of them. Lines break
 * where the editor breaks them: at `\n`, `\r\n` and a lone `\r`. Comments are rebuilt on every
 * edit, so this finds the lines' offsets instead of splitting the file.
 */
function fileLineRange(contents: string, startLine: number, endLine: number) {
  const lineBreak = /\r\n|\r|\n/g;
  let line = 1;
  while (line < startLine) {
    if (lineBreak.exec(contents) === null) return { text: "", count: 0 };
    line += 1;
  }
  const start = lineBreak.lastIndex;
  let end = contents.length;
  for (; ; line += 1) {
    const next = lineBreak.exec(contents);
    if (next === null) break;
    if (line === endLine) {
      end = next.index;
      break;
    }
  }
  const quote = contents.slice(start, end).replace(/\r\n?/g, "\n");
  // Draft comments can outlive the file. Detach a slice that would keep its text alive.
  return { text: ` ${quote}`.slice(1), count: Math.min(line, endLine) - startLine + 1 };
}

/** apps/web's fileReviewCommentMatches: the lines a file comment points at still hold its code. */
export function fileReviewCommentMatches(comment: ReviewCommentContext, contents: string): boolean {
  const lines = fileLineRange(contents, comment.startIndex + 1, comment.endIndex + 1);
  return lines.count === comment.endIndex - comment.startIndex + 1 && lines.text === comment.diff;
}

/** apps/web's buildFileReviewComment: a comment on a file's lines, quoting them. */
export function buildFileReviewComment(input: {
  readonly id: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly contents: string;
}): ReviewCommentContext {
  const startLine = Math.max(1, Math.min(input.startLine, input.endLine));
  const endLine = Math.max(startLine, Math.max(input.startLine, input.endLine));
  const sectionId = `file:${input.filePath}`;
  return {
    id: input.id,
    sectionId,
    // apps/web: a quote with no comment is a "File excerpt".
    sectionTitle: resolveReviewCommentSectionTitle({
      sectionId,
      sectionTitle: FILE_COMMENT_SECTION_TITLE,
      text: input.text.trim(),
    }),
    filePath: input.filePath,
    startIndex: startLine - 1,
    endIndex: endLine - 1,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the record sent to the agent
    rangeLabel: startLine === endLine ? `L${startLine}` : `L${startLine} to L${endLine}`,
    text: input.text.trim(),
    diff: fileLineRange(input.contents, startLine, endLine).text,
    fenceLanguage: inferReviewCommentFenceLanguage(input.filePath),
  };
}

const stripTrailingNewline = (value: string) => value.replace(/\r?\n$|\r$/, "");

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
    if (!slice || (rowIndex >= slice.startIndex && rowIndex <= slice.endIndex)) rows.push(row);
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
      pushContextGap(
        oldContextStart,
        newContextStart,
        Math.min(oldHunkStart - oldContextStart, newHunkStart - newContextStart),
      );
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
    pushContextGap(
      oldContextStart,
      newContextStart,
      Math.min(
        fileDiff.deletionLines.length - oldContextStart + 1,
        fileDiff.additionLines.length - newContextStart + 1,
      ),
    );
  }
  return rows;
}

function findDiffReviewLineIndex(
  fileDiff: FileDiffMetadata,
  lineNumber: number,
  side: SelectionSide | undefined,
  includeExpandedContext: boolean,
): number {
  const findOnSide = (selectedSide: "left" | "right") => {
    let rowIndex = 0;
    let oldContextStart = 1;
    let newContextStart = 1;
    const findContextIndex = (oldStart: number, newStart: number, lineCount: number) => {
      const count = Math.max(0, lineCount);
      const offset = lineNumber - (selectedSide === "left" ? oldStart : newStart);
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
    return findContextIndex(
      oldContextStart,
      newContextStart,
      Math.min(
        fileDiff.deletionLines.length - oldContextStart + 1,
        fileDiff.additionLines.length - newContextStart + 1,
      ),
    );
  };

  const selectedSide = side === "deletions" ? "left" : "right";
  const preferredIndex = findOnSide(selectedSide);
  return preferredIndex >= 0
    ? preferredIndex
    : findOnSide(selectedSide === "left" ? "right" : "left");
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

/**
 * apps/web's stacked-view check: Pierre pins the comment button to a selection's lower endpoint,
 * and stacked context rows have no left-side gutter, so a selection ending on one offers no way
 * to comment.
 */
export function stackedSelectionHidesComment(
  fileDiff: FileDiffMetadata,
  range: SelectedLineRange,
): boolean {
  const includeExpandedContext = !fileDiff.isPartial;
  const point = (lineNumber: number, side: SelectionSide | undefined) => ({
    lineNumber,
    side,
    index: findDiffReviewLineIndex(fileDiff, lineNumber, side, includeExpandedContext),
  });
  const start = point(range.start, range.side);
  const end = point(range.end, range.endSide ?? range.side);
  const bottom = start.index > end.index ? start : end;
  if (bottom.side !== "deletions") return false;
  if (bottom.index < 0) return true;
  const line = buildDiffReviewLines(fileDiff, includeExpandedContext, {
    startIndex: bottom.index,
    endIndex: bottom.index,
  })[0];
  return line?.change !== "delete" || line.oldLineNumber !== bottom.lineNumber;
}

/** apps/web's buildDiffReviewComment: the selected rows as a diff excerpt, or null off the diff. */
export function buildDiffReviewComment(input: {
  readonly id: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly fileDiff: FileDiffMetadata;
  readonly range: SelectedLineRange;
  readonly text: string;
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
  return {
    id: input.id,
    sectionId: input.sectionId,
    sectionTitle: input.sectionTitle,
    filePath: input.filePath,
    startIndex: normalizedStartIndex,
    endIndex: normalizedEndIndex,
    rangeLabel: formatDiffReviewRangeLabel(selectedLines),
    text: input.text.trim(),
    diff: formatDiffExcerpt(selectedLines),
    fenceLanguage: "diff",
    selection,
  };
}

function diffReviewSelectionPoint(
  line: DiffExcerptLine,
): { lineNumber: number; side: SelectionSide } | null {
  if (line.change === "delete" && line.oldLineNumber !== null) {
    return { lineNumber: line.oldLineNumber, side: "deletions" };
  }
  if (line.newLineNumber !== null) return { lineNumber: line.newLineNumber, side: "additions" };
  if (line.oldLineNumber !== null) return { lineNumber: line.oldLineNumber, side: "deletions" };
  return null;
}

/**
 * apps/web's relocateDiffReviewComment: a diff comment moved to the rows it quotes in a refreshed
 * diff, or null when they are gone.
 */
export function relocateDiffReviewComment(
  fileDiff: FileDiffMetadata,
  comment: ReviewCommentContext,
): ReviewCommentContext | null {
  const quoted = (diff: string) => diff.replace(/^@@.*(\n|$)/gm, "");
  // Unmoved lines stay put, even when a repeated copy sits nearer the old row index.
  const inPlace = comment.selection
    ? buildDiffReviewComment({ ...comment, fileDiff, range: comment.selection })
    : null;
  if (inPlace && quoted(inPlace.diff) === quoted(comment.diff)) return inPlace;
  const rows = buildDiffReviewLines(fileDiff, !fileDiff.isPartial);
  const found = findDiffExcerpt(
    rows,
    comment.diff,
    comment.startIndex,
    comment.endIndex - comment.startIndex + 1,
  );
  if (!found) return null;
  const startRow = rows[found.startIndex];
  const endRow = rows[found.endIndex];
  const start = startRow === undefined ? null : diffReviewSelectionPoint(startRow);
  const end = endRow === undefined ? null : diffReviewSelectionPoint(endRow);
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

/** Where a diff comment is drawn: under the line its selection ended on. */
export const reviewCommentAnchor = (
  selection: NonNullable<ReviewCommentContext["selection"]>,
): { readonly side: "additions" | "deletions"; readonly lineNumber: number } => ({
  side: selection.endSide === "deletions" ? "deletions" : "additions",
  lineNumber: selection.end,
});

export const reviewCommentContextId = (commentId: string): ComposerContextId =>
  toKindScopedComposerContextId("review-comment", commentId);

const basename = (filePath: string) => filePath.split(/[\\/]/).at(-1) ?? filePath;

/** apps/web's diffRangeLabel; English without `m`, for the record the agent reads. */
function diffRangeLabel(start: string, end: string | undefined, before: boolean, m?: M): string {
  if (m === undefined) {
    return `L${start}${end ? ` to L${end}` : ""}${before ? " (before)" : ""}`;
  }
  if (end === undefined) {
    return before
      ? m(msg({ context: "line in the old version of a diff" })`L${{ start }} (before)`)
      : `L${start}`;
  }
  return before
    ? m(
        msg({
          context: "line range in the old version of a diff",
        })`L${{ start }} to L${{ end }} (before)`,
      )
    : m(msg({ context: "line range in a diff" })`L${{ start }} to L${{ end }}`);
}

/** apps/web's reviewCommentContextLabel: the file and its lines; English without `m`. */
export function reviewCommentContextLabel(
  comment: Pick<ReviewCommentContext, "rangeLabel" | "sectionId" | "filePath">,
  m?: M,
): string {
  const diffRange = /^([+-]?)(\d+)(?: to \1(\d+))?$/u.exec(comment.rangeLabel);
  const rangeLabel = diffRange
    ? diffRangeLabel(diffRange[2]!, diffRange[3], diffRange[1] === "-", m)
    : comment.rangeLabel;
  const sectionPullRequest = /^pull-request:(\d+)$/u.exec(comment.sectionId)?.[1];
  const prefix = sectionPullRequest === undefined ? "" : `#${sectionPullRequest} `;
  return `${prefix}${basename(comment.filePath)} ${rangeLabel}`;
}

/** apps/web's reviewCommentRangeText: a stored range such as "+12 to +15" for display. */
export function reviewCommentRangeText(rangeLabel: string, m: M): string {
  const range = /^([+-]?L?\d+) to ([+-]?L?\d+)$/u.exec(rangeLabel);
  return range === null
    ? rangeLabel
    : m(
        msg({
          context: "a range of lines in a file or diff",
        })`${{ start: range[1]! }} to ${{ end: range[2]! }}`,
      );
}

/** The inline reference the prompt carries for a comment, as apps/web's. */
export const reviewCommentContextReference = (comment: ReviewCommentContext) => ({
  kind: "review-comment" as const,
  contextId: reviewCommentContextId(comment.id),
  label: reviewCommentContextLabel(comment),
});

/** apps/web's reviewCommentContextRecord: what a sent message carries for the comment. */
export const reviewCommentContextRecord = (
  comment: ReviewCommentContext,
): ReviewCommentContextRecord => ({
  version: 1,
  contextId: reviewCommentContextId(comment.id),
  kind: "review-comment",
  label: sanitizeComposerContextLabel(reviewCommentContextLabel(comment), "review-comment"),
  // apps/web: each field fits the record's schema limits, so a long path cannot fail the send.
  sectionId: clampReviewCommentSectionId(comment.sectionId),
  sectionTitle: clampReviewCommentShortString(comment.sectionTitle),
  filePath: clampReviewCommentShortString(comment.filePath),
  startIndex: comment.startIndex,
  endIndex: comment.endIndex,
  rangeLabel: clampReviewCommentShortString(comment.rangeLabel),
  text: clampReviewCommentText(comment.text, COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS),
  diff: clampReviewCommentText(comment.diff, COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
  ...(comment.fenceLanguage !== undefined
    ? { fenceLanguage: clampReviewCommentFenceLanguage(comment.fenceLanguage) }
    : {}),
  ...(comment.pullRequest !== undefined ? { pullRequest: comment.pullRequest } : {}),
});

/** apps/web's reviewCommentSectionText: a stored `sectionTitle` for display. */
export function reviewCommentSectionText(sectionTitle: string, m: M): string {
  if (sectionTitle === "File comment") return m(msg("File comment"));
  if (sectionTitle === "File excerpt") return m(msg("File excerpt"));
  if (sectionTitle === "Review guide") return m(msg("Review guide"));
  const number = /^PR #(\d+) review$/u.exec(sectionTitle)?.[1];
  return number === undefined ? sectionTitle : m(msg`PR #${{ number }} review`);
}

/** apps/web's formatReviewCommentFence: the quoted lines as a fenced code block. */
export function formatReviewCommentFence(language: string, contents: string): string {
  const longestBacktickRun = Math.max(
    0,
    ...Array.from(contents.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  return [`${fence}${language}`, contents.trimEnd(), fence].join("\n");
}

/** apps/web's buildReviewCommentRenderablePatch: a diff comment's lines as a patch, else "". */
export function buildReviewCommentRenderablePatch(
  comment: Pick<ReviewCommentContext, "fenceLanguage" | "sectionId" | "diff" | "filePath">,
): string {
  // A Files panel comment quotes file lines, not hunks, even when the file is a `.diff`.
  if ((comment.fenceLanguage ?? "diff") !== "diff" || comment.sectionId.startsWith("file:")) {
    return "";
  }
  if (comment.diff.trim().length === 0) return "";
  const diff = comment.diff.trimStart().replace(/\n+$/, "");
  if (diff.startsWith("diff --git ")) return diff;
  const normalizedPath = comment.filePath.replaceAll("\\", "/");
  const oldPath = quoteGitPatchPath(`a/${normalizedPath}`);
  const newPath = quoteGitPatchPath(`b/${normalizedPath}`);
  return [`diff --git ${oldPath} ${newPath}`, `--- ${oldPath}`, `+++ ${newPath}`, diff].join("\n");
}

/** apps/web's isPullRequestSummaryContext: a pull request named as a whole, not lines of it. */
export const isPullRequestSummaryContext = (
  comment: Pick<ReviewCommentContext, "sectionId" | "diff" | "filePath"> & {
    readonly pullRequest?: unknown;
  },
) =>
  comment.pullRequest !== undefined ||
  (comment.sectionId.startsWith("pull-request:") &&
    comment.diff.trim().length === 0 &&
    /^PR #\d+$/u.test(comment.filePath));
