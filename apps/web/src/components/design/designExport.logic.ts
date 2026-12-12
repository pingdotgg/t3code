import {
  DESIGN_BRIDGE_TAG,
  type DesignBoard,
  type DesignBoardId,
  type DesignSelectedElement,
} from "@t3tools/contracts";

export const DESIGN_COMMENT_BOX_WIDTH = 280;

export type DesignSurface = "canvas" | "fullscreen";

export interface DesignFrameEntry {
  readonly boardId: DesignBoardId;
  readonly surface: DesignSurface;
}

export interface DesignSelection {
  readonly boardId: DesignBoardId;
  readonly element: DesignSelectedElement;
  readonly editing: boolean;
}

export const postToDesignFrame = (
  frame: Window | null | undefined,
  message: Record<string, unknown>,
) => frame?.postMessage({ [DESIGN_BRIDGE_TAG]: 1, ...message }, "*");

const EXPORT_TARGET_SCALE = 2;
export const MAX_EXPORT_CANVAS_SIDE = 16_384;
// Matches iOS Safari's canvas pixel ceiling so huge boards stay within every browser's limits.
export const MAX_EXPORT_CANVAS_AREA = 16_777_216;
const FULLSCREEN_STAGE_MARGIN = 32;

export const TRANSPARENT_PIXEL_DATA_URL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

// XML 1.0 forbids C0 control characters other than tab, LF, and CR, plus U+FFFE/U+FFFF.
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

// Conservative XML 1.0 attribute Name check: rejects HTML5 quirks like `@click` or `:class` that break XML parsing.
const VALID_XML_ATTR_NAME = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const ALLOWED_COLON_ATTR_NAMES = new Set(["xml:lang", "xml:space", "xlink:href"]);

const CSS_FONT_FACE_BLOCK = /@font-face\s*\{[^{}]*\}/gi;
const CSS_EXTERNAL_IMPORT = /@import\s+(?:url\(\s*)?(?:"[^"]*"|'[^']*'|[^;\s)]+)\s*\)?[^;]*;?/gi;
const CSS_URL_PATTERN = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;

export interface ExportDimensions {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

export function computeExportDimensions(
  width: number,
  height: number,
  targetScale: number = EXPORT_TARGET_SCALE,
): ExportDimensions {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? Math.round(height) : 1;
  const requestedScale = Number.isFinite(targetScale) && targetScale > 0 ? targetScale : 1;
  const scale = Math.min(
    requestedScale,
    MAX_EXPORT_CANVAS_SIDE / safeWidth,
    MAX_EXPORT_CANVAS_SIDE / safeHeight,
    Math.sqrt(MAX_EXPORT_CANVAS_AREA / (safeWidth * safeHeight)),
  );
  return {
    width: safeWidth,
    height: safeHeight,
    scale,
    canvasWidth: Math.max(1, Math.floor(safeWidth * scale)),
    canvasHeight: Math.max(1, Math.floor(safeHeight * scale)),
  };
}

export function boardExportFileName(boardId: string, extension: "png" | "html"): string {
  const safeBase = boardId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return `${safeBase || "board"}.${extension}`;
}

export function stripInvalidXmlChars(input: string): string {
  return input.replace(INVALID_XML_CHARS, "");
}

export function isValidXmlAttributeName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "xmlns" || lower.startsWith("xmlns:")) {
    return lower === "xmlns" || VALID_XML_ATTR_NAME.test(lower.slice("xmlns:".length));
  }
  if (ALLOWED_COLON_ATTR_NAMES.has(lower)) return true;
  return VALID_XML_ATTR_NAME.test(name);
}

export function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

function stripExternalFontCss(css: string): string {
  return css.replace(CSS_FONT_FACE_BLOCK, "").replace(CSS_EXTERNAL_IMPORT, "");
}

export function collectHttpsCssUrls(css: string): ReadonlyArray<string> {
  const urls = new Set<string>();
  const cleaned = stripExternalFontCss(css);
  for (const match of cleaned.matchAll(CSS_URL_PATTERN)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (isHttpsUrl(raw)) urls.add(raw);
  }
  return [...urls];
}

export function rewriteCssUrls(css: string, resolved: ReadonlyMap<string, string | null>): string {
  return stripExternalFontCss(css).replace(
    CSS_URL_PATTERN,
    (full, doubleQuoted?: string, singleQuoted?: string, unquoted?: string) => {
      const raw = (doubleQuoted ?? singleQuoted ?? unquoted ?? "").trim();
      if (!isHttpsUrl(raw)) return full;
      const inlined = resolved.get(raw);
      return `url("${inlined ?? TRANSPARENT_PIXEL_DATA_URL}")`;
    },
  );
}

export interface FullscreenBoardFit {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export function fitBoardInViewport(
  board: Pick<DesignBoard, "width" | "height">,
  viewport: { readonly width: number; readonly height: number },
  margin: number = FULLSCREEN_STAGE_MARGIN,
): FullscreenBoardFit {
  if (board.width <= 0 || board.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { scale: 1, x: 0, y: 0 };
  }
  const availableWidth = Math.max(1, viewport.width - margin * 2);
  const availableHeight = Math.max(1, viewport.height - margin * 2);
  const scale = Math.max(
    0.01,
    Math.min(1, availableWidth / board.width, availableHeight / board.height),
  );
  return {
    scale,
    x: (viewport.width - board.width * scale) / 2,
    y: (viewport.height - board.height * scale) / 2,
  };
}

export function stepBoardId(
  boards: ReadonlyArray<Pick<DesignBoard, "id">>,
  currentBoardId: DesignBoardId,
  delta: -1 | 1,
): DesignBoardId | null {
  if (boards.length === 0) return null;
  const index = boards.findIndex((board) => board.id === currentBoardId);
  if (index === -1) return boards[0]?.id ?? null;
  const nextIndex = (index + delta + boards.length) % boards.length;
  return boards[nextIndex]?.id ?? null;
}
