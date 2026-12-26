import { officePreviewKind } from "@t3tools/shared/filePreview";

import type { HtmlRenderSurface, RightPanelSurface } from "../../rightPanelStore";

type FileSurface = Extract<RightPanelSurface, { kind: "file" }>;

/** Each kept document holds its parsed file and page layout, so the number is small. */
const KEPT_DOCUMENT_LIMIT = 3;

/** Keep recently viewed pinned HTML renders mounted so tab switches preserve interactive state. */
const KEPT_HTML_RENDER_LIMIT = 6;

/** A file tab the Office viewer draws, from the workspace or a chat attachment. */
export function isOfficeDocumentSurface(surface: RightPanelSurface): surface is FileSurface {
  if (surface.kind !== "file") return false;
  return (
    officePreviewKind(
      surface.attachment
        ? { name: surface.attachment.name, mimeType: surface.attachment.mimeType }
        : { name: surface.relativePath },
    ) !== null
  );
}

export function isHtmlRenderSurface(surface: RightPanelSurface): surface is HtmlRenderSurface {
  return surface.kind === "html-render";
}

function keptSurfaceIds(
  previous: ReadonlyArray<string>,
  surfaces: ReadonlyArray<RightPanelSurface>,
  activeSurfaceId: string | null,
  matches: (surface: RightPanelSurface) => boolean,
  limit: number,
): ReadonlyArray<string> {
  const open = new Map<string, RightPanelSurface>(surfaces.map((surface) => [surface.id, surface]));
  const active = activeSurfaceId === null ? undefined : open.get(activeSurfaceId);
  const kept = previous.filter((id) => {
    const surface = open.get(id);
    return surface !== undefined && matches(surface) && id !== active?.id;
  });
  const next = (active && matches(active) ? [active.id, ...kept] : kept).slice(0, limit);
  return next.length === previous.length && next.every((id, index) => id === previous[index])
    ? previous
    : next;
}

/**
 * The Office document tabs that stay mounted behind the selected tab, most recently selected
 * first. Returns `previous` itself when nothing changed.
 */
export function keptDocumentSurfaceIds(
  previous: ReadonlyArray<string>,
  surfaces: ReadonlyArray<RightPanelSurface>,
  activeSurfaceId: string | null,
): ReadonlyArray<string> {
  return keptSurfaceIds(
    previous,
    surfaces,
    activeSurfaceId,
    isOfficeDocumentSurface,
    KEPT_DOCUMENT_LIMIT,
  );
}

/**
 * The HTML render tabs that stay mounted behind the selected tab, most recently selected
 * first. Returns `previous` itself when nothing changed.
 */
export function keptHtmlRenderSurfaceIds(
  previous: ReadonlyArray<string>,
  surfaces: ReadonlyArray<RightPanelSurface>,
  activeSurfaceId: string | null,
): ReadonlyArray<string> {
  return keptSurfaceIds(
    previous,
    surfaces,
    activeSurfaceId,
    isHtmlRenderSurface,
    KEPT_HTML_RENDER_LIMIT,
  );
}
