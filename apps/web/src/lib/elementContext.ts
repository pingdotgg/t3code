import {
  COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS,
  COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS,
} from "@t3tools/contracts/composerContext";
import type {
  PickedElementPayload,
  PickedElementStackFrame,
  PreviewAnnotationPayload,
} from "@t3tools/contracts/ipc";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const ELEMENT_CONTEXT_HTML_PREVIEW_LIMIT = 4000;
const ELEMENT_CONTEXT_STYLES_LIMIT = 4000;

export interface ElementContextSelection {
  pageUrl: string;
  pageTitle: string | null;
  tagName: string;
  selector: string | null;
  htmlPreview: string;
  componentName: string | null;
  source: PickedElementStackFrame | null;
  styles: string;
}

export function truncateString(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const cut = Math.max(0, limit - 1);
  return `${value.slice(0, splitsSurrogatePair(value, cut) ? cut - 1 : cut)}…`;
}

export function clampPageUrl(pageUrl: string): string {
  return truncateString(pageUrl, COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS);
}

export function clampPageTitle(pageTitle: string | null): string | null {
  return pageTitle === null
    ? null
    : truncateString(pageTitle, COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS);
}

export function clampOptionalShortString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? truncateString(trimmed, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS) : null;
}

function normalizeNonNegativeInt(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
}

/** Clamps string fields to keep large outerHTML payloads within localStorage limits. */
export function normalizeElementContextSelection(
  raw: PickedElementPayload,
): ElementContextSelection | null {
  const pageUrl = raw.pageUrl.trim();
  const tagName = raw.tagName.trim().toLowerCase();
  if (pageUrl.length === 0 || tagName.length === 0) {
    return null;
  }
  const stackFrame = raw.source ?? raw.stack[0] ?? null;
  return {
    pageUrl: clampPageUrl(pageUrl),
    pageTitle: clampPageTitle(raw.pageTitle?.trim() ?? null),
    tagName: truncateString(tagName, COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS),
    selector: clampOptionalShortString(raw.selector),
    htmlPreview: truncateString(normalizeText(raw.htmlPreview), ELEMENT_CONTEXT_HTML_PREVIEW_LIMIT),
    componentName: clampOptionalShortString(raw.componentName),
    source: stackFrame
      ? {
          functionName: clampOptionalShortString(stackFrame.functionName),
          fileName: clampOptionalShortString(stackFrame.fileName),
          lineNumber: normalizeNonNegativeInt(stackFrame.lineNumber),
          columnNumber: normalizeNonNegativeInt(stackFrame.columnNumber),
        }
      : null,
    styles: truncateString(normalizeText(raw.styles), ELEMENT_CONTEXT_STYLES_LIMIT),
  };
}

export function elementContextToPreviewAnnotation(
  element: ElementContextSelection,
  id: string,
  pickedAt: string,
): PreviewAnnotationPayload {
  return {
    id,
    pageUrl: element.pageUrl,
    pageTitle: element.pageTitle,
    comment: "",
    elements: [
      {
        id,
        element: { ...element, stack: [], pickedAt },
        rect: { x: 0, y: 0, width: 0, height: 0 },
      },
    ],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: pickedAt,
  };
}
