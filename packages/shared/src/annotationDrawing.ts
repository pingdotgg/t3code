import type { PreviewAnnotationPoint, PreviewAnnotationRect } from "@t3tools/contracts/ipc";
import { textDirection } from "./textDirection.ts";
import { resolveEventKeys } from "./keybindingMatching.ts";
import {
  addStrokePoint,
  openStrokePath,
  startStroke,
  strokeBounds,
  type StrokeGeometry,
} from "./annotationStroke.ts";

export const DRAWING_TOOLS = ["draw", "arrow", "rectangle", "text", "erase"] as const;
export type DrawingTool = (typeof DRAWING_TOOLS)[number];
export const DRAWING_ICONS = {
  draw: "M17 3a2.83 2.83 0 0 1 4 4L7 21l-5 1 1-5Z M15 5l4 4",
  arrow: "M7 7h10v10M7 17 17 7",
  rectangle: "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
  text: "M4 7V4h16v3M12 4v16M9 20h6",
  erase:
    "m7 21-4.5-4.5a2 2 0 0 1 0-3l10-10a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3L13 21H7ZM6 10l9 9M11 21h11",
  undo: "M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-2",
  redo: "m15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h2",
};

const shortcuts = new Map<string, DrawingTool | "select" | "marquee">([
  ["v", "select"],
  ["m", "marquee"],
  ["d", "draw"],
  ["a", "arrow"],
  ["r", "rectangle"],
  ["t", "text"],
  ["e", "erase"],
]);
export function drawingShortcut(event: KeyboardEvent) {
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    event.altKey ||
    event.getModifierState?.("AltGraph")
  )
    return;
  if (!/^\p{L}$/u.test(event.key)) return;
  const keys = resolveEventKeys(event);
  if (event.metaKey || event.ctrlKey) {
    if (event.metaKey && event.ctrlKey) return;
    if (keys.has("z")) return event.shiftKey ? "redo" : "undo";
    if (keys.has("y") && event.ctrlKey && !event.shiftKey) return "redo";
    return;
  }
  if (event.shiftKey) return;
  for (const key of keys) {
    const tool = shortcuts.get(key);
    if (tool) return tool;
  }
}

export type DrawingAction<Mark> = "undo" | "redo" | { add: Mark } | { erase: number };

interface DrawingStep<Mark> {
  readonly mark: Mark;
  readonly index: number;
  readonly remove: boolean;
  readonly next: DrawingStep<Mark> | null;
}

interface DrawingHistory<Mark> {
  readonly present: readonly Mark[];
  readonly undo: DrawingStep<Mark> | null;
  readonly redo: DrawingStep<Mark> | null;
}

export function drawingHistory<Mark>(): DrawingHistory<Mark> {
  return { present: [], undo: null, redo: null };
}

export function changeDrawing<Mark>(history: DrawingHistory<Mark>, action: DrawingAction<Mark>) {
  const { present } = history;
  let { undo, redo } = history;
  const edit =
    typeof action === "string"
      ? history[action]
      : "add" in action
        ? { mark: action.add, index: present.length, remove: false }
        : { mark: present[action.erase], index: action.erase, remove: true };
  if (!edit || edit.mark === undefined) return null;
  const { mark, index, remove } = edit;
  const marks = present.slice();
  if (remove) marks.splice(index, 1);
  else marks.splice(index, 0, mark);
  const inverse = { mark, index, remove: !remove };
  if (action === "undo") {
    undo = undo?.next ?? null;
    redo = { ...inverse, next: redo };
  } else {
    undo = { ...inverse, next: undo };
    redo = action === "redo" ? (redo?.next ?? null) : null;
  }
  return { mark, index, remove, history: { present: marks, undo, redo } };
}

export interface TextLabel extends PreviewAnnotationPoint {
  readonly kind: "text";
  readonly id: number;
  readonly color: string;
  readonly outline: string;
  readonly size: number;
  readonly text: string;
  readonly direction: "ltr" | "rtl";
  readonly bounds: PreviewAnnotationRect;
}

export interface LabelDraft {
  readonly anchor: PreviewAnnotationPoint;
  readonly size: number;
  readonly color: string;
  readonly outline: string;
  readonly input: string;
  readonly mark: TextLabel | null;
}

export interface ActiveStroke {
  readonly kind: "draw" | "arrow" | "rectangle";
  readonly pointerId: number;
  readonly pointerType: string;
  readonly color: string;
  readonly width: number;
  readonly geometry: StrokeGeometry;
  readonly closedPaths: string[];
  readonly group: SVGGElement;
  path: SVGPathElement;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const STROKE_SCREEN_WIDTH = 4;
export const LABEL_SCREEN_SIZE = 20;
export const LABEL_FONT_FAMILY = "system-ui, sans-serif";
export const LABEL_FONT_WEIGHT = 600;
export const PRIMARY_COLOR = "var(--primary)";
export const STROKE_COLORS = [PRIMARY_COLOR, "#ef4444", "#f59e0b", "#22c55e", "#ffffff", "#000000"];

export function labelColors(swatch: string, primary: string) {
  return {
    color: swatch === PRIMARY_COLOR ? primary : swatch,
    outline:
      swatch === "#000000" || swatch === PRIMARY_COLOR
        ? "rgba(255,255,255,0.85)"
        : "rgba(0,0,0,0.6)",
  };
}

function arrowPath(
  from: PreviewAnnotationPoint,
  to: PreviewAnnotationPoint,
  width: number,
  image: { width: number; height: number },
) {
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
  const headPoint = (angle: number) => ({
    x: tip.x - head * Math.cos(angle),
    y: tip.y - head * Math.sin(angle),
  });
  const left = headPoint(angle - Math.PI / 7);
  const right = headPoint(angle + Math.PI / 7);
  return {
    path: `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${left.x} ${left.y} L ${tip.x} ${tip.y} L ${right.x} ${right.y}`,
    points: [from, tip, left, tip, right],
  };
}

function rectanglePath(
  from: PreviewAnnotationPoint,
  to: PreviewAnnotationPoint,
  width: number,
  image: { width: number; height: number },
) {
  const x = Math.max(0, Math.min(to.x, image.width));
  const y = Math.max(0, Math.min(to.y, image.height));
  if (Math.abs(x - from.x) < width && Math.abs(y - from.y) < width) return null;
  return {
    path: `M ${from.x} ${from.y} H ${x} V ${y} H ${from.x} Z`,
    points: [from, { x, y: from.y }, { x, y }, { x: from.x, y }, from],
  };
}

let labelContext: CanvasRenderingContext2D | null;

export function labelFont(size: number) {
  return `${LABEL_FONT_WEIGHT} ${size}px ${LABEL_FONT_FAMILY}`;
}

export function labelOutlineWidth(size: number) {
  return size / 7;
}

export function positionLabel(
  draft: LabelDraft,
  input: string,
  image: { width: number; height: number },
  id: number,
): TextLabel | null {
  const text = input.trim();
  if (!text) return null;
  const context = (labelContext ??= document.createElement("canvas").getContext("2d"));
  if (!context) return null;
  context.font = labelFont(draft.size);
  const direction = textDirection(text) ?? "ltr";
  context.direction = direction;
  context.textAlign = "left";
  const unscaled = context.measureText(text);
  const width = unscaled.actualBoundingBoxLeft + unscaled.actualBoundingBoxRight;
  const height = unscaled.actualBoundingBoxAscent + unscaled.actualBoundingBoxDescent;
  const padding = labelOutlineWidth(draft.size) + 2;
  const scale = Math.min(1, image.width / (width + padding), image.height / (height + padding));
  const size = draft.size * scale;
  let metrics = unscaled;
  if (scale < 1) {
    context.font = labelFont(size);
    metrics = context.measureText(text);
  }
  const pad = labelOutlineWidth(size) / 2;
  const left = metrics.actualBoundingBoxLeft + pad;
  const right = metrics.actualBoundingBoxRight + pad;
  const top = metrics.actualBoundingBoxAscent + pad;
  const bottom = metrics.actualBoundingBoxDescent + pad;
  const x = Math.max(left, Math.min(draft.anchor.x, image.width - right));
  const y = Math.max(top, Math.min(draft.anchor.y + top, image.height - bottom));
  return {
    kind: "text",
    id,
    x,
    y,
    text,
    direction,
    size,
    color: draft.color,
    outline: draft.outline,
    bounds: { x: x - left, y: y - top, width: left + right, height: top + bottom },
  };
}

export function beginStroke(
  layer: SVGElement,
  kind: ActiveStroke["kind"],
  { pointerId, pointerType }: Pick<PointerEvent, "pointerId" | "pointerType">,
  point: PreviewAnnotationPoint,
  color: string,
  scale = 1,
): ActiveStroke {
  const group = document.createElementNS(SVG_NS, "g");
  const width = STROKE_SCREEN_WIDTH * scale;
  group.setAttribute("stroke", color);
  group.setAttribute("stroke-width", String(width));
  const path = group.appendChild(document.createElementNS(SVG_NS, "path"));
  layer.appendChild(group);
  return {
    kind,
    pointerId,
    pointerType,
    color,
    width,
    geometry: startStroke(point),
    closedPaths: [],
    group,
    path,
  };
}

type Extent = { width: number; height: number };
function shape(active: ActiveStroke, to: PreviewAnnotationPoint, size: Extent) {
  return (active.kind === "arrow" ? arrowPath : rectanglePath)(
    active.geometry.points[0]!,
    to,
    active.width,
    size,
  );
}

export function moveStroke(active: ActiveStroke, to: PreviewAnnotationPoint, size: Extent) {
  if (active.kind !== "draw") {
    active.path.setAttribute("d", shape(active, to, size)?.path ?? "");
    return;
  }
  const closedPath = addStrokePoint(active.geometry, to);
  if (closedPath) {
    active.path.setAttribute("d", closedPath);
    active.closedPaths.push(closedPath);
    active.path = active.group.appendChild(document.createElementNS(SVG_NS, "path"));
  }
  active.path.setAttribute("d", openStrokePath(active.geometry));
}

export function endStroke(active: ActiveStroke, to: PreviewAnnotationPoint, size: Extent) {
  active.group.remove();
  const { geometry, width, color, kind } = active;
  if (kind === "draw") {
    const last = geometry.points.at(-1)!;
    if (last.x !== to.x || last.y !== to.y) {
      const closedPath = addStrokePoint(geometry, to);
      if (closedPath) active.closedPaths.push(closedPath);
    }
    if (geometry.points.length < 2) return null;
  }
  const outline = kind === "draw" ? null : shape(active, to, size);
  if (kind !== "draw" && !outline) return null;
  if (outline) {
    for (const point of outline.points.slice(1)) addStrokePoint(geometry, point);
  }
  return {
    color,
    width,
    path: outline?.path ?? [...active.closedPaths, openStrokePath(geometry)].join(" "),
    points: geometry.points,
    bounds: strokeBounds(geometry, width),
  };
}
