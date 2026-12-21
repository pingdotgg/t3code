import type {
  EnvironmentContextRecord,
  EnvironmentId,
  PreviewAnnotationPayload,
  ResponseContextRecord,
  ThreadContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { mSource, msg, part, plural } from "gt-react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  hydrateImagesFromPersisted,
} from "../../composerDraftStore";
import type { MessageResolver } from "~/i18n/messages";
import {
  asKnownContextRecord,
  isResponseContextRecord,
  previewAnnotationFromRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "~/lib/composerContextRecords";
import { elementContextToPreviewAnnotation } from "~/lib/elementContext";
import type { TerminalContextDraft } from "~/lib/terminalContext";
import { randomUUID } from "~/lib/utils";
import type { PromptStashEntry } from "../../promptStashStore";
import type { ReviewCommentContext } from "../../reviewCommentContext";

/** Maximum back-row cards directly exposed above the front composer. */
export const MAX_VISIBLE_STASH_CARDS = 3;
/** Exposed top strip height per stacked card at rest (px). */
export const STASH_CARD_PEEK_PX = 26;
/** Upward GPU transform pull distance when hovering or focusing a back-row card (px). */
export const STASH_CARD_PULL_PX = 48;
/** Total card body height so pulled cards remain tucked cleanly behind the card in front (px). */
export const STASH_CARD_BODY_HEIGHT_PX = 104;
/** Height of the front composer's top rounded corner seam that cards tuck behind (px). */
export const STASH_COMPOSER_SEAM_PX = 16;
/** Compact row reserved above Card #3 when +N overflow entries exist (px). */
export const STASH_OVERFLOW_PILL_ROW_PX = 24;
/** Hover-intent delay before lifting a card so pointer transit does not accidentally pull cards. */
export const STASH_CARD_HOVER_INTENT_MS = 85;
/** Brief leave grace so moving across card controls does not flicker. */
export const STASH_CARD_LEAVE_GRACE_MS = 80;
/** Front composer's stacking z-index (`z-10`). Every back card stays strictly below this. */
export const FRONT_COMPOSER_Z_INDEX = 10;

const SNIPPET_MAX_CHARS = 90;
const snippetGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface VisibleStashCardsPartition {
  readonly visible: ReadonlyArray<PromptStashEntry>;
  readonly overflowCount: number;
}

export function partitionVisibleStashCards(
  entries: ReadonlyArray<PromptStashEntry>,
): VisibleStashCardsPartition {
  const visible = entries.slice(0, MAX_VISIBLE_STASH_CARDS);
  return {
    visible,
    overflowCount: Math.max(0, entries.length - MAX_VISIBLE_STASH_CARDS),
  };
}

interface StashCardLayout {
  /** Strictly monotonic z-index: Front (10) > #1 (3) > #2 (2) > #3 (1). Never changes on hover. */
  readonly zIndex: number;
  /** True for the hovered/focused card and every card behind it (`index >= activeIndex`). */
  readonly isElevated: boolean;
  /** True only for the specifically hovered/focused card (`index === activeIndex`). */
  readonly isActive: boolean;
  /** Resting vertical distance from the composer's top edge to this card's top edge (px). */
  readonly restingPeekOffsetPx: number;
  /** Bottom anchor inside the deck stage (relative to composer seam) so cards tuck cleanly. */
  readonly bottomOffsetPx: number;
  /** GPU-composited Y translation applied via `transform: translate3d(0, Y, 0)`. */
  readonly translateYPx: number;
}

/**
 * Computes strictly physical back-row card stacking.
 *
 * Z-index is strictly monotonic (`10 > 3 > 2 > 1`) regardless of hover state so front cards
 * always remain physically anchored in front of back cards. Hovering card `k` elevates card `k`
 * and every card behind it (`index >= k`) by `STASH_CARD_PULL_PX` via `transform`.
 */
export function computeStashCardLayout(input: {
  readonly index: number;
  readonly activeIndex: number | null;
}): StashCardLayout {
  const { index, activeIndex } = input;
  const clampedIndex = Math.max(0, Math.min(MAX_VISIBLE_STASH_CARDS - 1, index));
  const zIndex = MAX_VISIBLE_STASH_CARDS - clampedIndex;
  const isElevated = activeIndex !== null && clampedIndex >= activeIndex;
  const isActive = activeIndex !== null && clampedIndex === activeIndex;
  const restingPeekOffsetPx = (clampedIndex + 1) * STASH_CARD_PEEK_PX;
  // The stage bottom sits STASH_COMPOSER_SEAM_PX below the front composer's top edge.
  // Placing the card's top at `restingPeekOffsetPx` above the front composer means:
  // bottom = (STASH_COMPOSER_SEAM_PX + restingPeekOffsetPx) - STASH_CARD_BODY_HEIGHT_PX.
  const bottomOffsetPx = STASH_COMPOSER_SEAM_PX + restingPeekOffsetPx - STASH_CARD_BODY_HEIGHT_PX;
  const translateYPx = isElevated ? -STASH_CARD_PULL_PX : 0;
  return {
    zIndex,
    isElevated,
    isActive,
    restingPeekOffsetPx,
    bottomOffsetPx,
    translateYPx,
  };
}

export function computeStashDeckStageHeightPx(input: {
  readonly visibleCount: number;
  readonly overflowCount: number;
}): number {
  const clampedVisible = Math.max(0, Math.min(MAX_VISIBLE_STASH_CARDS, input.visibleCount));
  if (clampedVisible === 0) return 0;
  return (
    clampedVisible * STASH_CARD_PEEK_PX + (input.overflowCount > 0 ? STASH_OVERFLOW_PILL_ROW_PX : 0)
  );
}

export function missingStashImageCount(entry: PromptStashEntry): number {
  return entry.droppedImageNames.length + (entry.unreadableImageNames?.length ?? 0);
}

interface StashCardPresentation {
  readonly singleLine: string;
  readonly previewText: string;
  readonly hasText: boolean;
  readonly imageCount: number;
  readonly fileCount: number;
  readonly missingImageCount: number;
  readonly pendingImageCount: number;
}

function formatStashEntryPlainText(entry: PromptStashEntry): string {
  return assistantCitationsToPlainText(
    composerFileLinksToPlainText(
      replaceComposerContextReferences(entry.prompt, (reference) => reference.label),
    ),
  );
}

export function stashEntrySnippet(
  entry: PromptStashEntry,
  resolve: MessageResolver = mSource,
): string {
  const trimmed = formatStashEntryPlainText(entry).trim().replace(/\s+/g, " ");
  if (trimmed.length > 0) {
    if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed;
    const end =
      snippetGraphemes.segment(trimmed).containing(SNIPPET_MAX_CHARS)?.index ?? SNIPPET_MAX_CHARS;
    return `${trimmed.slice(0, end).trimEnd()}…`;
  }
  const imageCount =
    entry.attachments.length + missingStashImageCount(entry) + (entry.pendingImageCount ?? 0);
  const fileCount = entry.files?.length ?? 0;
  const attachmentCount = imageCount + fileCount;
  if (attachmentCount === 0) {
    return resolve(msg("(empty)"));
  }
  if (imageCount > 0 && fileCount > 0) {
    return resolve(
      msg`${plural(
        { count: attachmentCount },
        {
          one: part`(${{ count: attachmentCount }} attachment)`,
          other: part`(${{ count: attachmentCount }} attachments)`,
        },
      )}`,
    );
  }
  return fileCount > 0
    ? resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} file)`,
            other: part`(${{ count: attachmentCount }} files)`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} image)`,
            other: part`(${{ count: attachmentCount }} images)`,
          },
        )}`,
      );
}

export function buildStashCardPresentation(
  entry: PromptStashEntry,
  resolve: MessageResolver = mSource,
): StashCardPresentation {
  const rawPlain = formatStashEntryPlainText(entry);
  const previewText = rawPlain
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(/\n{3,}/g, "\n\n");
  const hasText = previewText.length > 0;
  const singleLine = stashEntrySnippet(entry, resolve);
  const missingImages = missingStashImageCount(entry);
  const pendingImageCount = entry.pendingImageCount ?? 0;
  const imageCount = entry.attachments.length + missingImages + pendingImageCount;
  const fileCount = entry.files?.length ?? 0;
  return {
    singleLine,
    previewText: hasText ? previewText : singleLine,
    hasText,
    imageCount,
    fileCount,
    missingImageCount: missingImages,
    pendingImageCount,
  };
}

export interface StashedEntrySendPayload {
  readonly prompt: string;
  readonly images: ComposerImageAttachment[];
  readonly files: ComposerFileAttachment[];
  readonly terminalContexts: TerminalContextDraft[];
  readonly previewAnnotations: PreviewAnnotationPayload[];
  readonly reviewComments: ReviewCommentContext[];
  readonly threadContexts: ThreadContextRecord[];
  readonly environmentContexts: EnvironmentContextRecord[];
  readonly replyTo: ResponseContextRecord | null;
}

/**
 * Unpacks a stashed card into a self-contained detached send payload without mutating
 * the active composer draft.
 */
export function buildStashedEntrySendPayload(input: {
  readonly entry: PromptStashEntry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
}): StashedEntrySendPayload {
  const { entry, environmentId, threadId, linkedEnvironments } = input;
  const images = entry.attachments.length > 0 ? hydrateImagesFromPersisted(entry.attachments) : [];
  const files: ComposerFileAttachment[] = (entry.files ?? []).map((file) => ({
    type: "file",
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    file: null,
    ...(file.source ? { source: file.source } : {}),
    uploadedAttachmentId: file.attachmentId,
    uploadEnvironmentId: environmentId,
  }));

  const terminalContexts: TerminalContextDraft[] = [];
  const previewAnnotations: PreviewAnnotationPayload[] = [];
  const reviewComments: ReviewCommentContext[] = [];
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  let replyTo: ResponseContextRecord | null = null;

  for (const candidate of entry.records ?? []) {
    if (isResponseContextRecord(candidate)) {
      if (
        replyTo === null &&
        threadId !== null &&
        candidate.citation.threadId === threadId &&
        candidate.citation.environmentId === environmentId
      ) {
        replyTo = candidate;
      }
      continue;
    }
    const record = asKnownContextRecord(candidate);
    if (!record) continue;
    switch (record.kind) {
      case "terminal":
        if (threadId !== null) {
          terminalContexts.push(terminalContextDraftFromRecord(record, threadId));
        }
        break;
      case "review-comment":
        reviewComments.push(reviewCommentFromRecord(record));
        break;
      case "preview-annotation":
        previewAnnotations.push(previewAnnotationFromRecord(record));
        break;
      case "element":
        previewAnnotations.push(
          elementContextToPreviewAnnotation(record, randomUUID(), entry.createdAt),
        );
        break;
      case "thread":
        if (
          record.environmentId === environmentId ||
          linkedEnvironments.has(record.environmentId)
        ) {
          threadContexts.push(record);
        }
        break;
      case "environment":
        environmentContexts.push(record);
        break;
      default:
        break;
    }
  }

  return {
    prompt: entry.prompt,
    images,
    files,
    terminalContexts,
    previewAnnotations,
    reviewComments,
    threadContexts,
    environmentContexts,
    replyTo,
  };
}
