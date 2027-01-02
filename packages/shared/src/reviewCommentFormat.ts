import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  type ComposerContextId,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";

import { sanitizeComposerContextLabel } from "./composerContextReferences.ts";
import {
  DIFF_EXCERPT_TRUNCATION_MARKER,
  diffChangeMarker,
  diffExcerptBlockOffset,
  findDiffExcerptInRows,
  formatDiffExcerpt,
  type DiffExcerptLine,
} from "./diffExcerpt.ts";

/** One diff line a review comment can cover. */
export type ReviewCommentLine = DiffExcerptLine;

export const FILE_COMMENT_SECTION_TITLE = "File comment";
const FILE_EXCERPT_SECTION_TITLE = "File excerpt";

// Matches ReviewCommentContextRecord schema limits in @t3tools/contracts.
const REVIEW_COMMENT_SECTION_ID_MAX_CHARS = 255;
const REVIEW_COMMENT_FENCE_LANGUAGE_MAX_CHARS = 64;
const DEFAULT_LEGACY_REVIEW_COMMENT_ID = "legacy_review-comment_1" as ComposerContextId;

function sliceSurrogateSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function clampReviewCommentText(value: string, max: number): string {
  if (value.length <= max) return value;
  const prefixMax = Math.max(0, max - DIFF_EXCERPT_TRUNCATION_MARKER.length);
  return `${sliceSurrogateSafe(value, prefixMax)}${DIFF_EXCERPT_TRUNCATION_MARKER}`;
}

export function clampReviewCommentSectionId(sectionId: string): string {
  return sliceSurrogateSafe(sectionId, REVIEW_COMMENT_SECTION_ID_MAX_CHARS);
}

export function clampReviewCommentShortString(value: string): string {
  return sliceSurrogateSafe(value, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
}

export function clampReviewCommentFenceLanguage(language: string): string {
  return sliceSurrogateSafe(language, REVIEW_COMMENT_FENCE_LANGUAGE_MAX_CHARS);
}

/** A file's lines in a review section, and the range of them a comment covers. */
export interface ReviewCommentTarget<Line extends ReviewCommentLine = ReviewCommentLine> {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly lines: ReadonlyArray<Line>;
  readonly startIndex: number;
  readonly endIndex: number;
  /** Git's id of the old file in the diff the lines come from. */
  readonly baseFileId?: string | undefined;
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
  target: Pick<
    ReviewCommentTarget<Line>,
    "sectionId" | "sectionTitle" | "filePath" | "lines" | "baseFileId"
  >,
  anchorIndex: number,
  lineIndex: number,
): ReviewCommentTarget<Line> {
  return {
    sectionId: target.sectionId,
    sectionTitle: target.sectionTitle,
    filePath: target.filePath,
    lines: target.lines,
    baseFileId: target.baseFileId,
    startIndex: Math.min(anchorIndex, lineIndex),
    endIndex: Math.max(anchorIndex, lineIndex),
  };
}

export function isFileReviewSectionId(sectionId: string): boolean {
  return sectionId.startsWith("file:");
}

export function isFileQuoteReviewComment(comment: {
  readonly sectionId: string;
  readonly text: string;
}): boolean {
  return isFileReviewSectionId(comment.sectionId) && comment.text.trim().length === 0;
}

export function resolveReviewCommentSectionTitle(comment: {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly text: string;
}): string {
  if (
    isFileReviewSectionId(comment.sectionId) &&
    comment.sectionTitle === FILE_COMMENT_SECTION_TITLE
  ) {
    return comment.text.trim().length > 0 ? FILE_COMMENT_SECTION_TITLE : FILE_EXCERPT_SECTION_TITLE;
  }
  return comment.sectionTitle;
}

export function inferReviewCommentFenceLanguage(filePath: string): string {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  const extensionIndex = fileName.lastIndexOf(".");
  let rawLanguage = "text";
  if (extensionIndex > 0 && extensionIndex < fileName.length - 1) {
    rawLanguage = fileName.slice(extensionIndex + 1);
  } else if (fileName.startsWith(".") && fileName.length > 1) {
    rawLanguage = fileName.slice(1);
  }
  if (/[\s`]/.test(rawLanguage)) {
    return "text";
  }
  return clampReviewCommentFenceLanguage(rawLanguage) || "text";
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

  if (isFileReviewSectionId(target.sectionId)) {
    return firstNumber === lastNumber ? `L${firstNumber}` : `L${firstNumber} to L${lastNumber}`;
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

/**
 * A queued comment moved onto the lines it quotes in a refreshed file's rows, with its range, excerpt and
 * label rewritten. Null when the quote is gone or nothing changed.
 */
export function relocateReviewComment<
  Comment extends {
    readonly startIndex: number;
    readonly endIndex: number;
    readonly rangeLabel: string;
    readonly diff: string;
    readonly blockOffset?: number;
    readonly baseFileId?: string;
    readonly label?: string;
  },
>(
  comment: Comment,
  rows: ReadonlyArray<(ReviewCommentLine & { readonly kind: "line" }) | { readonly kind: "hunk" }>,
  baseFileId?: string,
): Comment | null {
  const { lines, found } = findDiffExcerptInRows(
    rows,
    comment.diff,
    comment.startIndex,
    comment.endIndex - comment.startIndex + 1,
    { blockOffset: comment.blockOffset, savedBaseFileId: comment.baseFileId, baseFileId },
  );
  if (!found) return null;
  const target = { sectionId: "", sectionTitle: "", filePath: "", lines, ...found };
  const diff = clampReviewCommentText(
    formatDiffExcerpt(getSelectedReviewCommentLines(target)),
    COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  );
  const blockOffset = diffExcerptBlockOffset(lines, found.startIndex);
  if (
    diff === comment.diff &&
    blockOffset === comment.blockOffset &&
    (baseFileId === undefined || baseFileId === comment.baseFileId) &&
    found.startIndex === comment.startIndex &&
    found.endIndex === comment.endIndex
  ) {
    return null;
  }
  const rangeLabel = clampReviewCommentShortString(formatReviewSelectedRangeLabel(target));
  const suffix = ` ${comment.rangeLabel}`;
  return {
    ...comment,
    ...found,
    rangeLabel,
    diff,
    ...(blockOffset !== undefined ? { blockOffset } : {}),
    ...(baseFileId !== undefined ? { baseFileId } : {}),
    ...(comment.label?.endsWith(suffix)
      ? {
          label: sanitizeComposerContextLabel(
            `${comment.label.slice(0, -suffix.length)} ${rangeLabel}`,
            "review-comment",
          ),
        }
      : {}),
  };
}

function escapeReviewCommentAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Past the limit the shared truncator needs only one more code unit to add its marker. */
function fileQuote(lines: ReadonlyArray<ReviewCommentLine>): string {
  const parts: string[] = [];
  let remaining = COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS + 1;
  for (const { content } of lines) {
    if (parts.length > 0) remaining -= 1;
    if (content.length >= remaining) {
      parts.push(content.slice(0, remaining));
      break;
    }
    parts.push(content);
    remaining -= content.length;
  }
  return parts.join("\n");
}

function buildReviewCommentFields<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
  comment: string,
) {
  const isFile = isFileReviewSectionId(target.sectionId);
  const text = clampReviewCommentText(comment.trim(), COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
  const sectionId = clampReviewCommentSectionId(target.sectionId);
  const sectionTitle = clampReviewCommentShortString(
    resolveReviewCommentSectionTitle({
      sectionId,
      sectionTitle: target.sectionTitle,
      text,
    }),
  );
  const filePath = clampReviewCommentShortString(target.filePath);
  const rangeLabel = clampReviewCommentShortString(formatReviewSelectedRangeLabel(target));
  const selectedLines = getSelectedReviewCommentLines(target);
  const rawDiff = isFile ? fileQuote(selectedLines) : formatDiffExcerpt(selectedLines);
  const diff = clampReviewCommentText(rawDiff, COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS);
  const fenceLanguage = isFile
    ? clampReviewCommentFenceLanguage(inferReviewCommentFenceLanguage(target.filePath))
    : "diff";
  const startIndex = Math.max(0, Math.trunc(Math.min(target.startIndex, target.endIndex)));
  const endIndex = Math.max(startIndex, Math.trunc(Math.max(target.startIndex, target.endIndex)));
  return {
    sectionId,
    sectionTitle,
    filePath,
    startIndex,
    endIndex,
    blockOffset: isFile ? undefined : diffExcerptBlockOffset(target.lines, startIndex),
    baseFileId: isFile ? undefined : target.baseFileId?.slice(0, 64),
    rangeLabel,
    text,
    diff,
    fenceLanguage,
  };
}

/** Builds a schema-bounded `ReviewCommentContextRecord` directly from `target` and `comment`. */
export function buildReviewCommentContextRecord<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
  comment: string,
  contextId: ComposerContextId = DEFAULT_LEGACY_REVIEW_COMMENT_ID,
): ReviewCommentContextRecord {
  const fields = buildReviewCommentFields(target, comment);
  const basename = fields.filePath.split(/[\\/]/).at(-1) ?? fields.filePath;
  const rangeLabel = fields.rangeLabel || "line";
  const label = sanitizeComposerContextLabel(`${basename} ${rangeLabel}`, "review-comment");
  return {
    version: 1,
    contextId,
    kind: "review-comment",
    label,
    sectionId: fields.sectionId,
    sectionTitle: fields.sectionTitle || "Review",
    filePath: fields.filePath,
    startIndex: fields.startIndex,
    endIndex: fields.endIndex,
    ...(fields.blockOffset !== undefined ? { blockOffset: fields.blockOffset } : {}),
    ...(fields.baseFileId ? { baseFileId: fields.baseFileId } : {}),
    rangeLabel,
    text: fields.text,
    diff: fields.diff,
    fenceLanguage: fields.fenceLanguage,
  };
}

/**
 * The `<review_comment>` block for a comment on `target`. Clients upgrade it into a context
 * record with `upgradeLegacyContextMessage` before it reaches a draft.
 */
export function formatReviewCommentContext<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
  comment: string,
): string {
  const fields = buildReviewCommentFields(target, comment);
  const longestBacktickRun = Math.max(
    0,
    ...Array.from(fields.diff.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  return [
    [
      "<review_comment",
      ` sectionId="${escapeReviewCommentAttribute(fields.sectionId)}"`,
      ` sectionTitle="${escapeReviewCommentAttribute(fields.sectionTitle)}"`,
      ` filePath="${escapeReviewCommentAttribute(fields.filePath)}"`,
      ` startIndex="${fields.startIndex}"`,
      ` endIndex="${fields.endIndex}"`,
      ` rangeLabel="${escapeReviewCommentAttribute(fields.rangeLabel)}"`,
      ">",
    ].join(""),
    fields.text,
    `${fence}${fields.fenceLanguage}`,
    fields.diff,
    fence,
    "</review_comment>",
  ].join("\n");
}

const PULL_REQUEST_GENERATED_ID_PREFIXES = [
  "pull-request-context",
  "pull-request-finding",
  "pull-request-guide-stop",
  "pr-comment",
  "pr-reference",
] as const;

const PULL_REQUEST_USER_SELECTION_ID_PREFIX = "pull-request-selection";

function hasProducerIdPrefix(id: string, prefix: string): boolean {
  return id.startsWith(`${prefix}:`) || id.startsWith(`${prefix}-`);
}

/**
 * Whether a review comment's text was typed by the user rather than generated from PR metadata,
 * a review guide stop, or an imported PR review comment.
 */
export function isUserAuthoredReviewComment(comment: {
  readonly id?: string | undefined;
  readonly contextId?: string | undefined;
  readonly sectionId: string;
  readonly diff: string;
  readonly pullRequest?: unknown;
}): boolean {
  if (comment.pullRequest !== undefined) return false;
  if (!comment.sectionId.startsWith("pull-request:")) return true;
  const rawId = comment.id ?? comment.contextId ?? "";
  const normalizedId = rawId.startsWith("review-comment_")
    ? rawId.slice("review-comment_".length)
    : rawId;
  if (
    PULL_REQUEST_GENERATED_ID_PREFIXES.some((prefix) => hasProducerIdPrefix(normalizedId, prefix))
  ) {
    return false;
  }
  if (hasProducerIdPrefix(normalizedId, PULL_REQUEST_USER_SELECTION_ID_PREFIX)) {
    return true;
  }
  return comment.diff.trim().length > 0;
}
