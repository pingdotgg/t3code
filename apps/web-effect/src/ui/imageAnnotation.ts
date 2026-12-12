import * as Schema from "effect/Schema";

// apps/web ImageAnnotationOverlay + lib/annotationStroke: the marks drawn over an image, in the
// image's own pixels, and the geometry that builds them.

export const ANNOTATION_TOOLS = ["draw", "arrow", "text", "erase"] as const;
export const AnnotationTool = Schema.Literals(ANNOTATION_TOOLS);
export type AnnotationTool = typeof AnnotationTool.Type;

export const TOOL_SHORTCUTS = { d: "draw", e: "erase", a: "arrow", t: "text" } as const;

// The browser panel's Draw tool paints 4 CSS pixels wide in its theme's primary color.
export const STROKE_SCREEN_WIDTH = 4;
export const LABEL_SCREEN_SIZE = 20;
export const LABEL_FONT_FAMILY = "system-ui, sans-serif";
export const LABEL_FONT_WEIGHT = 600;
export const PRIMARY_COLOR = "var(--primary)";
export const STROKE_COLORS = [
  PRIMARY_COLOR,
  "#ef4444",
  "#f59e0b",
  "#22c55e",
  "#ffffff",
  "#000000",
] as const;

export const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number });
export type Point = typeof Point.Type;
export const Rect = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export type Rect = typeof Rect.Type;
export const ImageSize = Schema.Struct({ width: Schema.Number, height: Schema.Number });
export type ImageSize = typeof ImageSize.Type;

const DrawnStroke = Schema.Struct({
  kind: Schema.Literal("draw"),
  id: Schema.Number,
  color: Schema.String,
  width: Schema.Number,
  path: Schema.String,
  bounds: Rect,
});
const DrawnArrow = Schema.Struct({
  kind: Schema.Literal("arrow"),
  id: Schema.Number,
  color: Schema.String,
  width: Schema.Number,
  path: Schema.String,
});
export const TextLabel = Schema.Struct({
  kind: Schema.Literal("text"),
  id: Schema.Number,
  x: Schema.Number,
  y: Schema.Number,
  color: Schema.String,
  outline: Schema.String,
  size: Schema.Number,
  text: Schema.String,
  bounds: Rect,
});
export type TextLabel = typeof TextLabel.Type;
export const Mark = Schema.Union([DrawnStroke, DrawnArrow, TextLabel]);
export type Mark = typeof Mark.Type;

/** A finished stroke or arrow as the drawing surface reports it, before it gets an id. */
export const DrawnLine = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("draw"),
    color: Schema.String,
    width: Schema.Number,
    path: Schema.String,
    bounds: Rect,
  }),
  Schema.Struct({
    kind: Schema.Literal("arrow"),
    color: Schema.String,
    width: Schema.Number,
    path: Schema.String,
  }),
]);
export type DrawnLine = typeof DrawnLine.Type;

export const LabelDraft = Schema.Struct({
  anchor: Point,
  size: Schema.Number,
  color: Schema.String,
  outline: Schema.String,
  input: Schema.String,
  mark: Schema.NullOr(TextLabel),
});
export type LabelDraft = typeof LabelDraft.Type;

/** A dark outline on light colours, a light one on black and the theme colour, as apps/web. */
export const labelOutline = (swatch: string) =>
  swatch === "#000000" || swatch === PRIMARY_COLOR ? "rgba(255,255,255,0.85)" : "rgba(0,0,0,0.6)";

export const annotatedFileName = (name: string, mimeType: string) => {
  if (mimeType !== "image/png") return name;
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.png`;
};

/** JPEG and WebP keep their format; everything else is saved as PNG. */
export const annotatedMimeType = (mimeType: string) =>
  mimeType === "image/jpeg" || mimeType === "image/webp" ? mimeType : "image/png";

export const labelFont = (size: number) => `${LABEL_FONT_WEIGHT} ${size}px ${LABEL_FONT_FAMILY}`;

export const labelOutlineWidth = (size: number) => size / 7;

/** An arrow from `from` towards `to`, cut at the image's edge; null when too short to draw. */
export function arrowPath(from: Point, to: Point, width: number, image: ImageSize) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const fraction = Math.min(
    1,
    dx === 0 ? 1 : ((dx > 0 ? image.width : 0) - from.x) / dx,
    dy === 0 ? 1 : ((dy > 0 ? image.height : 0) - from.y) / dy,
  );
  const length = Math.hypot(dx, dy) * fraction;
  if (length < width) return null;
  const tip = { x: from.x + dx * fraction, y: from.y + dy * fraction };
  const angle = Math.atan2(dy, dx);
  const head = Math.min(width * 4.5, length * 0.65);
  const headPoint = (at: number) => ({
    x: tip.x - head * Math.cos(at),
    y: tip.y - head * Math.sin(at),
  });
  const left = headPoint(angle - Math.PI / 7);
  const right = headPoint(angle + Math.PI / 7);
  return `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${left.x} ${left.y} L ${tip.x} ${tip.y} L ${right.x} ${right.y}`;
}

// Setting a path's `d` makes Chromium parse the whole string again, so a long
// stroke is drawn as a run of paths and only the last one is rewritten per move.
const STROKE_SEGMENTS_PER_PATH = 100;

export interface StrokeGeometry {
  readonly points: Array<Point>;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  openPath: string;
  openSegments: number;
}

export const startStroke = (point: Point): StrokeGeometry => ({
  points: [point],
  minX: point.x,
  minY: point.y,
  maxX: point.x,
  maxY: point.y,
  openPath: `M ${point.x} ${point.y}`,
  openSegments: 0,
});

/** Adds a point; returns the final `d` of the path this point filled, if it filled one. */
export function addStrokePoint(geometry: StrokeGeometry, point: Point): string | null {
  const previous = geometry.points[geometry.points.length - 1] ?? point;
  let closedPath: string | null = null;
  if (geometry.points.length > 1) {
    const midX = (previous.x + point.x) / 2;
    const midY = (previous.y + point.y) / 2;
    geometry.openPath += ` Q ${previous.x} ${previous.y} ${midX} ${midY}`;
    geometry.openSegments += 1;
    if (geometry.openSegments === STROKE_SEGMENTS_PER_PATH) {
      closedPath = geometry.openPath;
      geometry.openPath = `M ${midX} ${midY}`;
      geometry.openSegments = 0;
    }
  }
  geometry.points.push(point);
  geometry.minX = Math.min(geometry.minX, point.x);
  geometry.minY = Math.min(geometry.minY, point.y);
  geometry.maxX = Math.max(geometry.maxX, point.x);
  geometry.maxY = Math.max(geometry.maxY, point.y);
  return closedPath;
}

export function openStrokePath(geometry: StrokeGeometry): string {
  const last = geometry.points[geometry.points.length - 1] ?? { x: 0, y: 0 };
  return `${geometry.openPath} L ${last.x} ${last.y}`;
}

export function strokeBounds(geometry: StrokeGeometry, width: number): Rect {
  const padding = width + 3;
  const left = geometry.minX - padding;
  const top = geometry.minY - padding;
  return {
    x: left,
    y: top,
    width: geometry.maxX + padding - left,
    height: geometry.maxY + padding - top,
  };
}

/** The mark an eraser press at `point` removes: the arrow it hit, or the last box it is in. */
export function erasedIndex(marks: ReadonlyArray<Mark>, point: Point, arrowId: number | null) {
  return marks.findLastIndex((mark) => {
    if (mark.kind === "arrow") return arrowId === mark.id;
    if (arrowId !== null) return false;
    const { bounds } = mark;
    return (
      point.x >= bounds.x &&
      point.x <= bounds.x + bounds.width &&
      point.y >= bounds.y &&
      point.y <= bounds.y + bounds.height
    );
  });
}

/** A text's ink box at a font size: left/right of the origin, ascent and descent. */
export interface TextExtent {
  readonly left: number;
  readonly right: number;
  readonly ascent: number;
  readonly descent: number;
}

/**
 * apps/web's positionLabel: the label shrunk to fit the image and kept inside it, with its top
 * at the press. `measure` gives the text's extent at a font size.
 */
export function placeLabel(
  draft: LabelDraft,
  input: string,
  image: ImageSize,
  id: number,
  measure: (text: string, size: number) => TextExtent,
): TextLabel | null {
  const text = input.trim();
  if (!text) return null;
  const unscaled = measure(text, draft.size);
  const width = unscaled.left + unscaled.right;
  const height = unscaled.ascent + unscaled.descent;
  const padding = labelOutlineWidth(draft.size) + 2;
  const scale = Math.min(1, image.width / (width + padding), image.height / (height + padding));
  const size = draft.size * scale;
  const metrics = measure(text, size);
  const pad = labelOutlineWidth(size) / 2;
  const left = metrics.left + pad;
  const right = metrics.right + pad;
  const top = metrics.ascent + pad;
  const bottom = metrics.descent + pad;
  const x = Math.max(left, Math.min(draft.anchor.x, image.width - right));
  const y = Math.max(top, Math.min(draft.anchor.y + top, image.height - bottom));
  return {
    kind: "text",
    id,
    x,
    y,
    text,
    size,
    color: draft.color,
    outline: draft.outline,
    bounds: { x: x - left, y: y - top, width: left + right, height: top + bottom },
  };
}
