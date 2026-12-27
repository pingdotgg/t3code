// Adapted from Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import {
  COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS,
  COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS,
  COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
  type PreviewAnnotationContextRecord,
} from "@t3tools/contracts/composerContext";
import type { PreviewAnnotationPayload, PreviewAnnotationRect } from "@t3tools/contracts/ipc";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

type Point = { x: number; y: number };
type Size = { width: number; height: number };

export function regionBox(start: Point, end: Point, bounds: Size): PreviewAnnotationRect {
  const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
  const x = clamp(Math.min(start.x, end.x), bounds.width);
  const y = clamp(Math.min(start.y, end.y), bounds.height);
  return {
    x,
    y,
    width: clamp(Math.max(start.x, end.x), bounds.width) - x,
    height: clamp(Math.max(start.y, end.y), bounds.height) - y,
  };
}

export interface RegionSelection {
  rect: PreviewAnnotationRect;
  bounds: Size;
  surface: "viewport" | "rendered content";
  label?: string | null;
  scroll?: Point;
}

export function regionLocation({ rect, bounds, surface, label, scroll }: RegionSelection) {
  const round = Math.round;
  return [
    label,
    `top-left (${round(rect.x)}, ${round(rect.y)}), size ${round(rect.width)}×${round(rect.height)} in ${round(bounds.width)}×${round(bounds.height)} ${surface}`,
    scroll && `scroll ${round(scroll.x)}, ${round(scroll.y)}`,
  ]
    .filter(Boolean)
    .join(", ");
}

function bounded(text: string, limit: number) {
  if (text.length <= limit) return text;
  const cut = limit - 1;
  return text.slice(0, splitsSurrogatePair(text, cut) ? cut - 1 : cut) + "…";
}

export function regionAnnotation(input: {
  id: string;
  path: string;
  comment: string;
  selection: RegionSelection;
  createdAt: string;
  screenshot?: PreviewAnnotationPayload["screenshot"];
}): PreviewAnnotationPayload {
  const { id, path, selection } = input;
  const location = `[${regionLocation(selection)}]`;
  const text = bounded(
    input.comment.trim(),
    COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS - location.length - 1,
  );
  return {
    id,
    pageUrl: bounded(path, COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS),
    pageTitle: bounded(path.split(/[\\/]/).at(-1) ?? path, COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS),
    comment: text ? `${text}\n${location}` : location,
    regions: [{ id, rect: selection.rect }],
    elements: [],
    strokes: [],
    styleChanges: [],
    createdAt: input.createdAt,
    screenshot: input.screenshot ?? null,
  };
}

export function regionCommentRecord(
  input: Parameters<typeof regionAnnotation>[0],
): PreviewAnnotationContextRecord {
  const annotation = regionAnnotation(input);
  return {
    version: 1,
    kind: "preview-annotation",
    contextId: toKindScopedComposerContextId("preview-annotation", annotation.id),
    annotationId: annotation.id,
    pageUrl: annotation.pageUrl,
    pageTitle: annotation.pageTitle,
    label: sanitizeComposerContextLabel(
      input.comment.trim() || annotation.pageTitle || input.path,
      "preview-annotation",
    ),
    comment: annotation.comment,
    targetSummary: "1 marked region",
    regionCount: 1,
    styleChanges: [],
  };
}
