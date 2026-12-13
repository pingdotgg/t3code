import { useSyncExternalStore } from "react";
import type { OrchestrationMessageContext, ReviewCommentContextRecord } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { findDiffExcerpt } from "@t3tools/shared/diffCutLines";

import type { ReviewRenderableFile, ReviewRenderableLineRow } from "./reviewModel";
import { msg } from "gt-react-native";
import { m, type MessageResolver } from "../../i18n/messages";

export interface ReviewCommentTarget {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly lines: ReadonlyArray<ReviewRenderableLineRow>;
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface ReviewInlineComment {
  readonly id: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly rangeLabel: string;
  readonly text: string;
  readonly diff: string;
  readonly fenceLanguage?: string;
}

export type ReviewCommentMessageSegment =
  | {
      readonly kind: "text";
      readonly id: string;
      readonly text: string;
    }
  | {
      readonly kind: "review-comment";
      readonly comment: ReviewInlineComment;
    };

/** The first line of a range picked with a long press, waiting for its other end. */
export interface PendingReviewCommentRange extends Pick<
  ReviewCommentTarget,
  "sectionId" | "sectionTitle" | "filePath" | "lines"
> {
  readonly lineIndex: number;
  readonly rowId: string;
}

/** The sheet, thread and section a selection was made in, and the diff it was made over. */
export interface ReviewCommentSelectionScope {
  readonly key: string;
  /** Compared by `===`: a git section's diff hash, or a turn's diff as answered. */
  readonly content: string | null;
}

export interface ReviewCommentSelection {
  readonly scope: ReviewCommentSelectionScope | null;
  readonly target: ReviewCommentTarget | null;
  readonly pending: PendingReviewCommentRange | null;
}

const EMPTY_SELECTION: ReviewCommentSelection = { scope: null, target: null, pending: null };
let selection = EMPTY_SELECTION;
const listeners = new Set<() => void>();
const REVIEW_COMMENT_OPENING_PATTERN = /<review_comment\b([^<>]*)>/g;
const REVIEW_COMMENT_CLOSE = "</review_comment>";
// Mirrors `ReviewCommentContextRecord.filePath`; a longer path never upgrades anywhere.
const REVIEW_COMMENT_FILE_PATH_MAX_CHARS = 2_048;
// The value is optional so a name without one is consumed whole, not retried at each letter.
const REVIEW_COMMENT_ATTRIBUTE_PATTERN = /([a-zA-Z][a-zA-Z0-9_-]*)(?:="([^"]*)")?/g;
const REVIEW_COMMENT_FENCE_PATTERN = /(`{3,})([^\s`]*)[^\n]*\n([\s\S]*?)\n\1/g;

function setSelection(next: ReviewCommentSelection) {
  selection = next;
  listeners.forEach((listener) => listener());
}

function subscribeReviewCommentSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getReviewCommentSelection(): ReviewCommentSelection {
  return selection;
}

let lastReviewSheetId = 0;

/** A fresh id per mounted review sheet, so reopening the sheet starts without a selection. */
export function nextReviewSheetId(): number {
  lastReviewSheetId += 1;
  return lastReviewSheetId;
}

export function reviewCommentSelectionScope(
  sheetId: number,
  threadKey: string | null,
  section: { readonly id: string; readonly content: string | null } | null,
): ReviewCommentSelectionScope | null {
  return threadKey === null || section === null
    ? null
    : { key: JSON.stringify([sheetId, threadKey, section.id]), content: section.content };
}

function isSameScope(
  a: ReviewCommentSelectionScope | null,
  b: ReviewCommentSelectionScope | null,
): boolean {
  return a !== null && b !== null && a.key === b.key && a.content === b.content;
}

export function setReviewCommentTarget(
  scope: ReviewCommentSelectionScope,
  target: ReviewCommentTarget,
) {
  setSelection({ scope, target, pending: null });
}

/**
 * Keeps the pending range: when both ends are the same line the target is a single line, and
 * the range still waits for a different end.
 */
export function completeReviewCommentRange(
  scope: ReviewCommentSelectionScope,
  target: ReviewCommentTarget,
) {
  setSelection({
    scope,
    target,
    pending: isSameScope(selection.scope, scope) ? selection.pending : null,
  });
}

export function startReviewCommentRange(
  scope: ReviewCommentSelectionScope,
  pending: PendingReviewCommentRange,
) {
  setSelection({ scope, target: null, pending });
}

export function clearReviewCommentTarget() {
  setSelection(EMPTY_SELECTION);
}

/** A selection made in another sheet, thread or section, or over another diff, reads as empty. */
export function selectReviewCommentSelection(
  current: ReviewCommentSelection,
  scope: ReviewCommentSelectionScope | null,
): ReviewCommentSelection {
  return isSameScope(current.scope, scope) ? current : EMPTY_SELECTION;
}

export function useReviewCommentSelection(
  scope: ReviewCommentSelectionScope | null,
): ReviewCommentSelection {
  return selectReviewCommentSelection(
    useSyncExternalStore(
      subscribeReviewCommentSelection,
      getReviewCommentSelection,
      getReviewCommentSelection,
    ),
    scope,
  );
}

export function useReviewCommentTarget(): ReviewCommentTarget | null {
  return useSyncExternalStore(
    subscribeReviewCommentSelection,
    getReviewCommentSelection,
    getReviewCommentSelection,
  ).target;
}

export function getSelectedReviewCommentLines(
  target: ReviewCommentTarget,
): ReadonlyArray<ReviewRenderableLineRow> {
  return target.lines.slice(target.startIndex, target.endIndex + 1);
}

export function getReviewUnifiedLineNumber(line: ReviewRenderableLineRow): number | null {
  return line.newLineNumber ?? line.oldLineNumber;
}

function getReviewChangeMarker(change: ReviewRenderableLineRow["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
}

export function buildReviewCommentTarget(
  target: Pick<ReviewCommentTarget, "sectionId" | "sectionTitle" | "filePath" | "lines">,
  anchorIndex: number,
  lineIndex: number,
): ReviewCommentTarget {
  return {
    sectionId: target.sectionId,
    sectionTitle: target.sectionTitle,
    filePath: target.filePath,
    lines: target.lines,
    startIndex: Math.min(anchorIndex, lineIndex),
    endIndex: Math.max(anchorIndex, lineIndex),
  };
}

export function formatReviewSelectedRangeLabel(target: ReviewCommentTarget): string {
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
  selectedLines: ReadonlyArray<ReviewRenderableLineRow>,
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

function formatReviewSelectedDiff(target: ReviewCommentTarget): string {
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

function unescapeReviewCommentAttribute(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function readReviewCommentAttributes(rawAttributes: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of rawAttributes.matchAll(REVIEW_COMMENT_ATTRIBUTE_PATTERN)) {
    if (match[2] !== undefined) attributes[match[1]!] = unescapeReviewCommentAttribute(match[2]);
  }
  return attributes;
}

function readNonNegativeInteger(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) {
    return null;
  }
  return Number(value);
}

function extractReviewCommentBody(rawBody: string): {
  text: string;
  language: string;
  contents: string;
} {
  const matches = Array.from(rawBody.matchAll(REVIEW_COMMENT_FENCE_PATTERN));
  const match = matches.at(-1);
  const fenceIndex = match?.index;
  return {
    text: rawBody.slice(0, fenceIndex ?? rawBody.length).trim(),
    language: match?.[2]?.trim() || "diff",
    contents: match?.[3] ?? "",
  };
}

/** A stored "12 to 18" range label in the UI language, as the web chip shows it. */
export function reviewCommentRangeText(rangeLabel: string, resolve: MessageResolver): string {
  const range = /^([+-]?L?\d+) to ([+-]?L?\d+)$/u.exec(rangeLabel);
  return range === null
    ? rangeLabel
    : resolve(
        msg("{start} to {end}", {
          $context: "a range of lines in a file or diff",
          start: range[1]!,
          end: range[2]!,
        }),
      );
}

/** A review comment chip's stored "app.ts +3 to +5" label with its range in the UI language. */
export function reviewCommentChipLabel(
  label: string,
  rangeLabel: string,
  resolve: MessageResolver,
): string {
  return label.endsWith(` ${rangeLabel}`)
    ? `${label.slice(0, -rangeLabel.length)}${reviewCommentRangeText(rangeLabel, resolve)}`
    : label;
}

interface ReviewCommentBlock {
  readonly start: number;
  readonly end: number;
  readonly comment: ReviewInlineComment;
}

/**
 * The `<review_comment>` blocks of `value`, in order. `masked` is `value` with chip references
 * blanked, since a chip label containing the closing tag would otherwise truncate a block.
 */
function parseReviewCommentBlocks(
  value: string,
  masked: string,
  resolve: MessageResolver,
): ReviewCommentBlock[] {
  const blocks: ReviewCommentBlock[] = [];
  const openings = new RegExp(REVIEW_COMMENT_OPENING_PATTERN);
  const lastClose = masked.lastIndexOf(REVIEW_COMMENT_CLOSE);
  for (let opening = openings.exec(masked); opening; opening = openings.exec(masked)) {
    const bodyStart = openings.lastIndex;
    // Nothing past the last close can be a block, so unfinished tags are never validated.
    if (bodyStart > lastClose) break;
    const attributes = readReviewCommentAttributes(
      value.slice(opening.index + "<review_comment".length, bodyStart - 1),
    );
    const startIndex = readNonNegativeInteger(attributes.startIndex);
    const endIndex = readNonNegativeInteger(attributes.endIndex);
    const filePath = attributes.filePath;
    const sectionId = attributes.sectionId;
    // A tag without a usable target is prose; pairing it with a close would swallow a later block.
    if (
      !filePath ||
      filePath.length > REVIEW_COMMENT_FILE_PATH_MAX_CHARS ||
      !sectionId ||
      startIndex === null ||
      endIndex === null
    ) {
      continue;
    }
    const bodyEnd = masked.indexOf(REVIEW_COMMENT_CLOSE, bodyStart);
    const end = bodyEnd + REVIEW_COMMENT_CLOSE.length;
    const body = extractReviewCommentBody(value.slice(bodyStart, bodyEnd));
    blocks.push({
      start: opening.index,
      end,
      comment: {
        id: `review-comment:${blocks.length}:${sectionId}:${filePath}:${startIndex}:${endIndex}`,
        sectionId,
        sectionTitle:
          attributes.sectionTitle?.trim() ||
          resolve(msg("Review", { $context: "review comment section" })),
        filePath,
        startIndex: Math.min(startIndex, endIndex),
        endIndex: Math.max(startIndex, endIndex),
        rangeLabel: attributes.rangeLabel?.trim()
          ? reviewCommentRangeText(attributes.rangeLabel.trim(), resolve)
          : resolve(msg("line", { $context: "review comment range" })),
        text: body.text,
        diff: body.contents,
        fenceLanguage: body.language,
      },
    });
    openings.lastIndex = end;
  }
  return blocks;
}

export function formatReviewCommentContext(target: ReviewCommentTarget, comment: string): string {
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

export function parseReviewInlineComments(
  value: string,
  context?: OrchestrationMessageContext,
  resolve: MessageResolver = m,
): ReadonlyArray<ReviewInlineComment> {
  const comments: ReviewInlineComment[] = [];
  // Mask chip delimiters: labels containing </review_comment> would otherwise truncate the block.
  const masked = replaceComposerContextReferences(value, (reference) =>
    " ".repeat(reference.source.length),
  );
  for (const block of parseReviewCommentBlocks(value, masked, resolve)) {
    comments.push(block.comment);
  }
  const referencedIds = new Set(
    collectComposerContextReferences(value)
      .filter((reference) => reference.kind === "review-comment")
      .map((reference) => reference.contextId),
  );
  for (const record of context?.records ?? []) {
    if (
      record.kind !== "review-comment" ||
      "payload" in record ||
      record.sectionId.startsWith("pull-request:") ||
      !referencedIds.has(record.contextId)
    ) {
      continue;
    }
    comments.push({
      id: record.contextId,
      sectionId: record.sectionId,
      sectionTitle: record.sectionTitle,
      filePath: record.filePath,
      startIndex: record.startIndex,
      endIndex: record.endIndex,
      rangeLabel: reviewCommentRangeText(record.rangeLabel, resolve),
      text: record.text,
      diff: record.diff,
      ...(record.fenceLanguage !== undefined ? { fenceLanguage: record.fenceLanguage } : {}),
    });
  }
  return comments;
}

/**
 * The draft with its queued comments on `sectionId` moved onto the lines they quote in `files`,
 * chips included, or null when none moved.
 */
export function relocateDraftReviewComments(
  text: string,
  context: OrchestrationMessageContext | undefined,
  sectionId: string,
  files: ReadonlyArray<ReviewRenderableFile>,
): { text: string; context: OrchestrationMessageContext } | null {
  if (!context) return null;
  const moved = new Map<string, ReviewCommentContextRecord>();
  const records = context.records.map((record) => {
    if (record.kind !== "review-comment" || "payload" in record || record.sectionId !== sectionId) {
      return record;
    }
    const file = files.find((candidate) => candidate.path === record.filePath);
    const lines = file?.rows.filter((row): row is ReviewRenderableLineRow => row.kind === "line");
    if (!lines) return record;
    const found = findDiffExcerpt(lines, record.diff, record.startIndex);
    if (!found) return record;
    const target: ReviewCommentTarget = {
      sectionId: record.sectionId,
      sectionTitle: record.sectionTitle,
      filePath: record.filePath,
      lines,
      ...found,
    };
    const diff = formatReviewSelectedDiff(target);
    if (diff === record.diff && found.startIndex === record.startIndex) return record;
    const rangeLabel = formatReviewSelectedRangeLabel(target);
    const suffix = ` ${record.rangeLabel}`;
    const relocated: ReviewCommentContextRecord = {
      ...record,
      ...found,
      rangeLabel,
      diff,
      ...(record.label?.endsWith(suffix)
        ? { label: `${record.label.slice(0, -suffix.length)} ${rangeLabel}` }
        : {}),
    };
    moved.set(record.contextId, relocated);
    return relocated;
  });
  if (moved.size === 0) return null;
  return {
    text: replaceComposerContextReferences(text, (reference) => {
      const record = moved.get(reference.contextId);
      return record ? formatComposerContextReference(record) : reference.source;
    }),
    context: { ...context, records },
  };
}

export function parseReviewCommentMessageSegments(
  value: string,
  resolve: MessageResolver = m,
): ReadonlyArray<ReviewCommentMessageSegment> {
  const segments: ReviewCommentMessageSegment[] = [];
  let cursor = 0;
  const masked = replaceComposerContextReferences(value, (reference) =>
    " ".repeat(reference.source.length),
  );
  for (const block of parseReviewCommentBlocks(value, masked, resolve)) {
    const beforeText = value.slice(cursor, block.start);
    if (beforeText.length > 0) {
      segments.push({
        kind: "text",
        id: `review-comment-text:${cursor}`,
        text: beforeText,
      });
    }
    segments.push({ kind: "review-comment", comment: block.comment });
    cursor = block.end;
  }

  const rest = value.slice(cursor);
  if (rest.length > 0) {
    segments.push({
      kind: "text",
      id: `review-comment-text:${cursor}`,
      text: rest,
    });
  }

  return segments;
}
