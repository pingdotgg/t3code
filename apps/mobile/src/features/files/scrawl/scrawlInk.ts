import {
  DEFAULT_MARKUP_STROKE_WEIGHT,
  MARKUP_STROKE_WEIGHT_WIDTHS,
  type MarkupStrokeWidths,
} from "../../../lib/markupPreferences";

export type ScrawlTool = "scroll" | "pen" | "arrow";
type ScrawlViewport = {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly width: number;
  readonly height: number;
};

type Point = { readonly x: number; readonly y: number };
type InkSample = Point & {
  readonly t: number;
  readonly force?: number | undefined;
};
type Bounds = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};

export type InkMark = {
  readonly id: number;
  readonly tool: Exclude<ScrawlTool, "scroll">;
  readonly start: Point;
  readonly end: Point;
  readonly path: string;
  readonly fillPath?: string | undefined;
  readonly bounds: Bounds;
  readonly zoom: number;
  readonly samples: number;
  readonly widths: MarkupStrokeWidths;
  readonly points?: ReadonlyArray<InkSample> | undefined;
};

export const MAX_MARKS = 128;
const MAX_SAMPLES = 2048;
const DEFAULT_WIDTHS = MARKUP_STROKE_WEIGHT_WIDTHS[DEFAULT_MARKUP_STROKE_WEIGHT];

const coords = (p: Point) => `${p.x.toFixed(2)} ${p.y.toFixed(2)}`;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Builds a single filled SVG ribbon path with subtle pressure/velocity width variation.
 * Uses hardware touch force when available and falls back to smooth inverse-velocity pressure.
 */
export function buildPressureRibbonPath(
  samples: ReadonlyArray<InkSample>,
  zoom = 1,
  widths: MarkupStrokeWidths = DEFAULT_WIDTHS,
): string {
  const safeZoom = zoom > 0 ? zoom : 1;
  const count = samples.length;
  if (count === 0) return "";
  const minR = (widths.min * 0.5) / safeZoom;
  const baseR = (widths.base * 0.5) / safeZoom;
  const maxR = (widths.max * 0.5) / safeZoom;

  if (count === 1) {
    const p = samples[0]!;
    const r = p.force && p.force > 0 ? minR + clamp01(p.force) * (maxR - minR) : baseR;
    return `M${(p.x - r).toFixed(2)} ${p.y.toFixed(2)}A${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(p.x + r).toFixed(2)} ${p.y.toFixed(2)}A${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(p.x - r).toFixed(2)} ${p.y.toFixed(2)}Z`;
  }

  const radii: number[] = [];
  let smoothedR = baseR;
  for (let i = 0; i < count; i += 1) {
    const current = samples[i]!;
    let targetR: number;
    if (typeof current.force === "number" && Number.isFinite(current.force) && current.force > 0) {
      // Subtle non-linear curve so light pressure stays clean and firmer press thickens gently.
      const pressure = Math.pow(clamp01(current.force), 0.85);
      targetR = minR + pressure * (maxR - minR);
    } else if (i === 0) {
      targetR = baseR;
    } else {
      const prev = samples[i - 1]!;
      const dist = Math.hypot(current.x - prev.x, current.y - prev.y) * safeZoom;
      const dt = Math.max(8, current.t - prev.t);
      const speed = dist / dt;
      // Slow deliberate strokes (~0.15 px/ms) are thicker; fast flicks (>=1.8 px/ms) taper thinner.
      const slowness = 1 - clamp01((speed - 0.15) / 1.65);
      targetR = minR + slowness * (maxR - minR);
    }
    smoothedR = i === 0 ? targetR : smoothedR * 0.68 + targetR * 0.32;
    radii.push(smoothedR);
  }

  // Gentle taper on the start and finish tips so strokes look organic without sharp needles.
  if (count >= 3) {
    radii[0] = Math.max(minR * 0.85, radii[0]! * 0.82);
    radii[count - 1] = Math.max(minR * 0.8, radii[count - 1]! * 0.72);
  }

  const left: Point[] = [];
  const right: Point[] = [];
  let lastNx = 0;
  let lastNy = 1;
  for (let i = 0; i < count; i += 1) {
    const prev = samples[Math.max(0, i - 1)]!;
    const next = samples[Math.min(count - 1, i + 1)]!;
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy);
    if (len > 0.001) {
      lastNx = -dy / len;
      lastNy = dx / len;
    }
    const r = radii[i]!;
    const p = samples[i]!;
    left.push({ x: p.x + lastNx * r, y: p.y + lastNy * r });
    right.push({ x: p.x - lastNx * r, y: p.y - lastNy * r });
  }

  const parts: string[] = [`M${coords(left[0]!)}`];
  for (let i = 1; i < left.length; i += 1) {
    parts.push(`L${coords(left[i]!)}`);
  }
  const endR = radii[count - 1]!;
  // With normal (-dy, dx), left->right at the tip sweeps CCW (flag 0) in screen coords for a convex cap.
  parts.push(`A${endR.toFixed(2)} ${endR.toFixed(2)} 0 0 0 ${coords(right[count - 1]!)}`);
  for (let i = right.length - 2; i >= 0; i -= 1) {
    parts.push(`L${coords(right[i]!)}`);
  }
  const startR = radii[0]!;
  parts.push(`A${startR.toFixed(2)} ${startR.toFixed(2)} 0 0 0 ${coords(left[0]!)}Z`);
  return parts.join("");
}

function bounds(a: Point, b: Point): Bounds {
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    right: Math.max(a.x, b.x),
    bottom: Math.max(a.y, b.y),
  };
}

function extend(box: Bounds, p: Point): Bounds {
  return {
    left: Math.min(box.left, p.x),
    top: Math.min(box.top, p.y),
    right: Math.max(box.right, p.x),
    bottom: Math.max(box.bottom, p.y),
  };
}

// Native content offsets are post-zoom. Store the actual mark in unzoomed document coordinates.
export function pagePoint(page: ScrawlViewport, local: Point): Point {
  return {
    x: (page.x + Math.min(page.width, Math.max(0, local.x))) / page.zoom,
    y: (page.y + Math.min(page.height, Math.max(0, local.y))) / page.zoom,
  };
}

export function beginMark(
  id: number,
  tool: InkMark["tool"],
  start: Point,
  zoom: number,
  sampleMeta?: { readonly t: number; readonly force?: number | undefined },
  widths: MarkupStrokeWidths = DEFAULT_WIDTHS,
): InkMark {
  const points =
    tool === "pen" && sampleMeta
      ? [{ x: start.x, y: start.y, t: sampleMeta.t, force: sampleMeta.force }]
      : undefined;
  return {
    id,
    tool,
    start,
    end: start,
    zoom,
    widths,
    bounds: bounds(start, start),
    samples: 1,
    path: `M${coords(start)}l0.01 0`,
    ...(points ? { points, fillPath: buildPressureRibbonPath(points, zoom, widths) } : {}),
  };
}

export function moveMark(
  mark: InkMark,
  end: Point,
  sampleMeta?: { readonly t: number; readonly force?: number | undefined },
): InkMark {
  const { start, zoom, widths } = mark;
  if (mark.tool === "pen") {
    if (
      mark.samples >= MAX_SAMPLES ||
      Math.hypot(end.x - mark.end.x, end.y - mark.end.y) * zoom < 1.25
    )
      return mark;
    const points =
      mark.points && sampleMeta
        ? [...mark.points, { x: end.x, y: end.y, t: sampleMeta.t, force: sampleMeta.force }]
        : undefined;
    return {
      ...mark,
      end,
      path: `${mark.path}L${coords(end)}`,
      ...(points ? { points, fillPath: buildPressureRibbonPath(points, zoom, widths) } : {}),
      bounds: extend(mark.bounds, end),
      samples: mark.samples + 1,
    };
  }
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length * zoom < 5) return beginMark(mark.id, mark.tool, start, zoom, undefined, widths);
  const scale = Math.min(18 / zoom / length, 0.45);
  const base = { x: end.x - dx * scale, y: end.y - dy * scale };
  const wing = (side: number) => ({
    x: base.x + dy * scale * side,
    y: base.y - dx * scale * side,
  });
  const a = wing(0.55);
  const b = wing(-0.55);
  return {
    ...mark,
    end,
    bounds: extend(extend(bounds(start, end), a), b),
    path: `M${coords(start)}L${coords(end)}M${coords(a)}L${coords(end)}L${coords(b)}`,
    samples: 2,
  };
}
