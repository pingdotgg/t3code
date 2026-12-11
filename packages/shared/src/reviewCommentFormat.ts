import { diffChangeMarker, formatDiffExcerpt, type DiffExcerptLine } from "./diffExcerpt.ts";

/** One diff line a review comment can cover. */
export type ReviewCommentLine = DiffExcerptLine;

/** A file's lines in a review section, and the range of them a comment covers. */
export interface ReviewCommentTarget<Line extends ReviewCommentLine = ReviewCommentLine> {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly lines: ReadonlyArray<Line>;
  readonly startIndex: number;
  readonly endIndex: number;
}

export function getSelectedReviewCommentLines<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
): ReadonlyArray<Line> {
  return target.lines.slice(target.startIndex, target.endIndex + 1);
}

export function getReviewUnifiedLineNumber(line: ReviewCommentLine): number | null {
  return line.newLineNumber ?? line.oldLineNumber;
}

export function buildReviewCommentTarget<Line extends ReviewCommentLine>(
  target: Pick<ReviewCommentTarget<Line>, "sectionId" | "sectionTitle" | "filePath" | "lines">,
  anchorIndex: number,
  lineIndex: number,
): ReviewCommentTarget<Line> {
  return {
    sectionId: target.sectionId,
    sectionTitle: target.sectionTitle,
    filePath: target.filePath,
    lines: target.lines,
    startIndex: Math.min(anchorIndex, lineIndex),
    endIndex: Math.max(anchorIndex, lineIndex),
  };
}

export function formatReviewSelectedRangeLabel<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
): string {
  const lines = getSelectedReviewCommentLines(target);
  const firstLine = lines[0]!;
  const lastLine = lines[lines.length - 1]!;
  const firstNumber = getReviewUnifiedLineNumber(firstLine);
  const lastNumber = getReviewUnifiedLineNumber(lastLine);

  if (firstNumber === null || lastNumber === null || firstNumber > lastNumber) {
    return lines.length === 1 ? "line" : `${lines.length} lines`;
  }

  const firstMarker = diffChangeMarker(firstLine.change).trim();
  const consistentMarker =
    lines.every((line) => line.change === firstLine.change) && firstMarker.length > 0
      ? diffChangeMarker(firstLine.change)
      : "";

  if (firstNumber === lastNumber) {
    return `${consistentMarker}${firstNumber}`;
  }

  return `${consistentMarker}${firstNumber} to ${consistentMarker}${lastNumber}`;
}

function escapeReviewCommentAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * The `<review_comment>` block for a comment on `target`. Clients upgrade it into a context
 * record with `upgradeLegacyContextMessage` before it reaches a draft.
 */
export function formatReviewCommentContext<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
  comment: string,
): string {
  const rangeLabel = formatReviewSelectedRangeLabel(target);
  const diff = formatDiffExcerpt(getSelectedReviewCommentLines(target));
  const longestBacktickRun = Math.max(
    0,
    ...Array.from(diff.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  return [
    [
      "<review_comment",
      ` sectionId="${escapeReviewCommentAttribute(target.sectionId)}"`,
      ` sectionTitle="${escapeReviewCommentAttribute(target.sectionTitle)}"`,
      ` filePath="${escapeReviewCommentAttribute(target.filePath)}"`,
      ` startIndex="${target.startIndex}"`,
      ` endIndex="${target.endIndex}"`,
      ` rangeLabel="${escapeReviewCommentAttribute(rangeLabel)}"`,
      ">",
    ].join(""),
    comment.trim(),
    `${fence}diff`,
    diff,
    fence,
    "</review_comment>",
  ].join("\n");
}
