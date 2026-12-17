import { useSyncExternalStore } from "react";
import { type OrchestrationMessageContext, ReviewCommentContextRecord } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

import {
  buildReviewCommentContextRecord,
  formatReviewCommentContext,
  relocateReviewComment,
  type ReviewCommentTarget as SharedReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";

import type { ReviewRenderableFile, ReviewRenderableLineRow } from "./reviewModel";
import { mSource, msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export {
  buildReviewCommentTarget,
  formatReviewCommentContext,
  formatReviewSelectedRangeLabel,
  getReviewUnifiedLineNumber,
  getSelectedReviewCommentLines,
} from "@t3tools/shared/reviewCommentFormat";

export type ReviewCommentTarget = SharedReviewCommentTarget<ReviewRenderableLineRow>;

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

/** Selects an anchor line immediately as both the pending range start and active single-line target. */
export function selectReviewCommentAnchor(
  scope: ReviewCommentSelectionScope,
  pending: PendingReviewCommentRange,
  target: ReviewCommentTarget,
) {
  setSelection({ scope, target, pending });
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
        msg({
          context: "a range of lines in a file or diff",
        })`${{ start: range[1]! }} to ${{ end: range[2]! }}`,
      );
}

const REVIEW_SECTION_TITLES: ReadonlyMap<string, string> = new Map([
  ["File comment", msg("File comment")],
  ["File excerpt", msg("File excerpt")],
  ["Review guide", msg("Review guide")],
]);

/** A stored review comment `sectionTitle` in the UI language; the record itself stays English. */
export function reviewCommentSectionText(sectionTitle: string, resolve: MessageResolver): string {
  const known = REVIEW_SECTION_TITLES.get(sectionTitle);
  if (known !== undefined) return resolve(known);
  const review = /^(PR #|MR !)(\d+) review$/u.exec(sectionTitle);
  if (review === null) return sectionTitle;
  const number = review[2]!;
  return resolve(
    review[1] === "MR !" ? msg`MR !${{ number }} review` : msg`PR #${{ number }} review`,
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
          resolve(msg({ context: "review comment section" })`Review`),
        filePath,
        startIndex: Math.min(startIndex, endIndex),
        endIndex: Math.max(startIndex, endIndex),
        rangeLabel: attributes.rangeLabel?.trim()
          ? reviewCommentRangeText(attributes.rangeLabel.trim(), resolve)
          : resolve(msg({ context: "review comment range" })`line`),
        text: body.text,
        diff: body.contents,
        fenceLanguage: body.language,
      },
    });
    openings.lastIndex = end;
  }
  return blocks;
}

const isReviewCommentContextRecord = Schema.is(ReviewCommentContextRecord);

/** Builds a bounded context record directly, so markup in the note cannot end a block or fence. */
export function reviewCommentComposerDraft(target: ReviewCommentTarget, comment: string) {
  const record = buildReviewCommentContextRecord(target, comment);
  return isReviewCommentContextRecord(record)
    ? { text: formatComposerContextReference(record), records: [record] }
    : upgradeLegacyContextMessage(formatReviewCommentContext(target, comment));
}
export function parseReviewInlineComments(
  value: string,
  context?: OrchestrationMessageContext,
  resolve: MessageResolver = mSource,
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
    const relocated = lines && relocateReviewComment(record, lines);
    if (!relocated) return record;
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
  resolve: MessageResolver = mSource,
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
