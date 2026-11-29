/** One diff line a review comment can cover. */
export interface ReviewCommentLine {
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  readonly content: string;
}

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

function getReviewChangeMarker(change: ReviewCommentLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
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

  const firstMarker = getReviewChangeMarker(firstLine.change).trim();
  const consistentMarker =
    lines.every((line) => line.change === firstLine.change) && firstMarker.length > 0
      ? getReviewChangeMarker(firstLine.change)
      : "";

  if (firstNumber === lastNumber) {
    return `${consistentMarker}${firstNumber}`;
  }

  return `${consistentMarker}${firstNumber} to ${consistentMarker}${lastNumber}`;
}

function getDiffHunkRange(
  selectedLines: ReadonlyArray<ReviewCommentLine>,
  key: "oldLineNumber" | "newLineNumber",
): {
  readonly start: number;
  readonly count: number;
} {
  const numberedLines = selectedLines.filter((line) => line[key] !== null);
  if (numberedLines.length === 0) {
    return { start: 0, count: 0 };
  }

  return {
    start: numberedLines[0]![key] ?? 0,
    count: numberedLines.length,
  };
}

function formatReviewSelectedDiff<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
): string {
  const selectedLines = getSelectedReviewCommentLines(target);
  const oldRange = getDiffHunkRange(selectedLines, "oldLineNumber");
  const newRange = getDiffHunkRange(selectedLines, "newLineNumber");
  const diffBody = selectedLines
    .map((line) => `${getReviewChangeMarker(line.change)}${line.content}`)
    .join("\n");

  return [
    `@@ -${oldRange.start},${oldRange.count} +${newRange.start},${newRange.count} @@`,
    diffBody.length > 0 ? diffBody : " ",
  ].join("\n");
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
  const diff = formatReviewSelectedDiff(target);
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
