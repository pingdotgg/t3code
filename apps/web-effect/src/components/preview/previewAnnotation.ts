import {
  COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS,
  COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS,
  COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS,
  COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
  COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX,
  COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS,
  type PreviewAnnotationContextRecord,
} from "@t3tools/contracts/composerContext";
import { type PickedElementPayload, type PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { mSource, msg, part, plural, type M } from "gt-i18n";

// apps/web's lib/composerContextRecords.ts and lib/elementContext.ts, for the one record kind the
// preview produces.

const PREVIEW_LABEL_MAX_CHARS = 48;
const ELEMENT_TEXT_LIMIT = 4000;
const TRUNCATION_MARKER = "\n… truncated …";
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

const clampContextText = (value: string, max: number) => {
  if (value.length <= max) return value;
  let end = Math.max(0, max - TRUNCATION_MARKER.length);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}${TRUNCATION_MARKER}`;
};

const truncateString = (value: string, limit: number) => {
  if (value.length <= limit) return value;
  const cut = Math.max(0, limit - 1);
  return `${value.slice(0, splitsSurrogatePair(value, cut) ? cut - 1 : cut)}…`;
};

const clampPageTitle = (pageTitle: string | null) =>
  pageTitle === null ? null : truncateString(pageTitle, COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS);

const clampOptionalShortString = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? truncateString(trimmed, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS) : null;
};

const normalizeNonNegativeInt = (value: number | null | undefined) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

const normalizeText = (value: string) => value.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");

const normalizeElement = (raw: PickedElementPayload) => {
  const pageUrl = raw.pageUrl.trim();
  const tagName = raw.tagName.trim().toLowerCase();
  if (pageUrl.length === 0 || tagName.length === 0) return null;
  const frame = raw.source ?? raw.stack[0] ?? null;
  return {
    pageUrl: truncateString(pageUrl, COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS),
    pageTitle: clampPageTitle(raw.pageTitle?.trim() ?? null),
    tagName: truncateString(tagName, COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS),
    selector: clampOptionalShortString(raw.selector),
    htmlPreview: truncateString(normalizeText(raw.htmlPreview), ELEMENT_TEXT_LIMIT),
    componentName: clampOptionalShortString(raw.componentName),
    source: frame
      ? {
          functionName: clampOptionalShortString(frame.functionName),
          fileName: clampOptionalShortString(frame.fileName),
          lineNumber: normalizeNonNegativeInt(frame.lineNumber),
          columnNumber: normalizeNonNegativeInt(frame.columnNumber),
        }
      : null,
    styles: truncateString(normalizeText(raw.styles), ELEMENT_TEXT_LIMIT),
  };
};

/** The record's label stays English: the agent reads it. */
const annotationLabel = (annotation: PreviewAnnotationPayload) => {
  const comment = annotation.comment.trim().replace(/\s+/g, " ");
  if (comment) {
    if (comment.length <= PREVIEW_LABEL_MAX_CHARS) return comment;
    const characters = Array.from(comment);
    let end = 0;
    let units = 0;
    for (const character of characters) {
      if (units + character.length >= PREVIEW_LABEL_MAX_CHARS) break;
      units += character.length;
      end += 1;
    }
    end = graphemeCutIndex(characters, end);
    return `${trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "")}…`;
  }
  return annotation.pageTitle?.trim() || mSource(msg("Preview annotation"));
};

const targetSummary = (annotation: PreviewAnnotationPayload) => {
  const parts: Array<string> = [];
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  if (annotation.elements.length > 0) {
    parts.push(plural(annotation.elements.length, "selected element"));
  }
  if (annotation.regions.length > 0) parts.push(plural(annotation.regions.length, "marked region"));
  if (annotation.strokes.length > 0) parts.push(plural(annotation.strokes.length, "drawing"));
  return parts.join(", ");
};

export const previewAnnotationContextRecord = (
  annotation: PreviewAnnotationPayload,
): PreviewAnnotationContextRecord => {
  // The screenshot still shows every target; the record keeps as many as it can hold.
  const targets = annotation.elements
    .flatMap((target) => {
      const element = normalizeElement(target.element);
      return element ? [{ id: target.id, element }] : [];
    })
    .slice(0, COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX);
  const styleChanges = annotation.styleChanges.slice(0, COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX);
  return {
    version: 1,
    contextId: toKindScopedComposerContextId("preview-annotation", annotation.id),
    kind: "preview-annotation",
    label: sanitizeComposerContextLabel(annotationLabel(annotation), "preview-annotation"),
    annotationId: annotation.id,
    pageUrl: truncateString(annotation.pageUrl, COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS),
    pageTitle: clampPageTitle(annotation.pageTitle),
    comment: clampContextText(
      annotation.comment.trim(),
      COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
    ),
    targetSummary: targetSummary(annotation),
    styleChanges: styleChanges.map((change) =>
      truncateString(
        `${change.property}: ${change.previousValue || "(unset)"} → ${change.value}`,
        COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
      ),
    ),
    ...(targets.length > 0
      ? {
          elements: targets.map((target) => target.element),
          elementIds: targets.map((target) => target.id),
        }
      : {}),
    styleChangeDetails: styleChanges.map((change) => ({
      ...change,
      selector: clampOptionalShortString(change.selector),
      previousValue: truncateString(
        change.previousValue,
        COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS,
      ),
      value: truncateString(change.value, COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
    })),
    ...(annotation.regions.length > 0 ? { regionCount: annotation.regions.length } : {}),
    ...(annotation.strokes.length > 0 ? { strokeCount: annotation.strokes.length } : {}),
  };
};

// Older records keep region and drawing counts only in the English summary.
export function previewAnnotationShapeCounts(
  record: Pick<PreviewAnnotationContextRecord, "targetSummary" | "regionCount" | "strokeCount">,
) {
  const summaryCount = (pattern: RegExp) => Number(pattern.exec(record.targetSummary)?.[1] ?? 0);
  return {
    regions: record.regionCount ?? summaryCount(/(?:^|, )(\d+) marked regions?\b/),
    strokes: record.strokeCount ?? summaryCount(/(?:^|, )(\d+) drawings?\b/),
  };
}

/** apps/web's previewAnnotationTargetText: the record's `targetSummary` in the UI language when it has counts. */
export function previewAnnotationTargetText(
  record: Pick<
    PreviewAnnotationContextRecord,
    "targetSummary" | "elementIds" | "regionCount" | "strokeCount"
  >,
  m: M,
): string {
  const parts: Array<string> = [];
  // The stored summary also counts selected elements whose details failed to normalize.
  const summaryElements = /^(\d+) selected elements?\b/.exec(record.targetSummary)?.[1];
  const elements =
    summaryElements === undefined ? (record.elementIds?.length ?? 0) : Number(summaryElements);
  const { regions, strokes } = previewAnnotationShapeCounts(record);
  if (elements > 0) {
    parts.push(
      m(
        msg`${plural(
          { count: elements },
          {
            one: part`${{ count: elements }} selected element`,
            other: part`${{ count: elements }} selected elements`,
          },
        )}`,
      ),
    );
  }
  if (regions > 0) {
    parts.push(
      m(
        msg`${plural(
          { count: regions },
          {
            one: part`${{ count: regions }} marked region`,
            other: part`${{ count: regions }} marked regions`,
          },
        )}`,
      ),
    );
  }
  if (strokes > 0) {
    parts.push(
      m(
        msg`${plural(
          { count: strokes },
          {
            one: part`${{ count: strokes }} drawing`,
            other: part`${{ count: strokes }} drawings`,
          },
        )}`,
      ),
    );
  }
  return parts.length === 0 ? record.targetSummary : parts.join(", ");
}

/** Electron's PNG crop of the annotated area, decoded locally; a data URL fetch breaks connect-src. */
export const previewAnnotationScreenshot = (
  annotation: PreviewAnnotationPayload,
):
  | { readonly _tag: "None" }
  | { readonly _tag: "Failed" }
  | { readonly _tag: "Captured"; readonly file: File } => {
  if (!annotation.screenshot) return { _tag: "None" };
  const { dataUrl } = annotation.screenshot;
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return { _tag: "Failed" };
  try {
    const binary = atob(dataUrl.slice(PNG_DATA_URL_PREFIX.length));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const file = new File([bytes], `preview-annotation-${annotation.id}.png`, {
      type: "image/png",
    });
    return file.size > 0 ? { _tag: "Captured", file } : { _tag: "Failed" };
  } catch {
    return { _tag: "Failed" };
  }
};
