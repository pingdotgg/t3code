/* One scene description, two renderers: inline SVG on screen and a 2D canvas for the PNG. */

import { T3_WORDMARK_PATH } from "../t3WordmarkPath";

/** A one-colour logo and the box its ink sits in. */
export interface Mark {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly paths: ReadonlyArray<{
    readonly d: string;
    readonly fillRule?: "evenodd" | "nonzero" | undefined;
  }>;
}

/* The T sits on y=93 and is 56 tall; the 3 overshoots that box slightly, as a round glyph should. */
export const T3_MARK: Mark = {
  x: 15.5309,
  y: 37,
  w: 94.3941,
  h: 56,
  paths: [{ d: T3_WORDMARK_PATH }],
};

export const SANS =
  '"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';

type Stops = readonly (readonly [number, string])[];

export function formatHourLabel(hr: number, locale: string): string {
  const n = ((hr % 24) + 24) % 24;
  if (!locale.startsWith("en")) {
    return new Intl.DateTimeFormat(locale, { timeZone: "UTC", hour: "numeric" }).format(
      n * 3_600_000,
    );
  }
  return `${n % 12 === 0 ? 12 : n % 12} ${n < 12 ? "AM" : "PM"}`;
}

export type CardLayout = "land" | "port";

export interface LinPaint {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly stops: Stops;
}
export type Paint = string | LinPaint;

export type Prim =
  | {
      readonly k: "rect";
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly r: number;
      readonly fill: Paint;
    }
  | {
      readonly k: "text";
      readonly x: number;
      readonly y: number;
      readonly s: string;
      readonly size: number;
      readonly weight: number;
      readonly fill: Paint;
      readonly anchor: "start" | "middle" | "end";
      readonly track: number;
    }
  | {
      readonly k: "mark";
      readonly mark: Mark;
      readonly x: number;
      readonly y: number;
      readonly scale: number;
      readonly fill: string;
    }
  | {
      readonly k: "path";
      readonly d: string;
      readonly fill: Paint;
    };

export interface Scene {
  readonly W: number;
  readonly H: number;
  readonly prims: readonly Prim[];
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function fontOf(size: number, weight: number): string {
  return `${weight} ${size}px ${SANS}`;
}

let measureCtx: CanvasRenderingContext2D | null = null;
let fontCacheEpoch = 0;
const measureCache = new Map<string, number>();
const MAX_MEASURE_CACHE = 512;

export function measure(s: string, size: number, weight: number, track: number): number {
  if (typeof document === "undefined") return s.length * size * (0.54 + track);
  const key = `${fontCacheEpoch}\0${weight}\0${size}\0${track}\0${s}`;
  const hit = measureCache.get(key);
  if (hit !== undefined) return hit;
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return s.length * size * 0.55;
  measureCtx.font = fontOf(size, weight);
  /* Browsers draw Japanese and Chinese text without the letter-spacing. */
  const tracked = /[\u3040-\u30ff\u4e00-\u9fff]/.test(s) ? 0 : track * size * s.length;
  const width = measureCtx.measureText(s).width + tracked;
  if (measureCache.size >= MAX_MEASURE_CACHE) measureCache.clear();
  measureCache.set(key, width);
  return width;
}

export interface InkBounds {
  /* From the text origin to the first ink: the glyph's left side bearing. */
  readonly left: number;
  readonly ascent: number;
  readonly descent: number;
}

/* Where a string's ink sits against its origin and baseline, so text can be aligned by what is drawn instead of by its em box. */
export function inkBounds(s: string, size: number, weight: number): InkBounds {
  const estimate = {
    left: size * 0.05,
    ascent: size * 0.74,
    descent: /[gjpqy,;]/.test(s) ? size * 0.2 : 0,
  };
  if (typeof document === "undefined") return estimate;
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return estimate;
  measureCtx.font = fontOf(size, weight);
  const m = measureCtx.measureText(s);
  return {
    left: -m.actualBoundingBoxLeft,
    ascent: m.actualBoundingBoxAscent,
    descent: Math.max(0, m.actualBoundingBoxDescent),
  };
}

export function fit(s: string, size: number, weight: number, track: number, maxW: number): number {
  if (maxW <= 0) return size;
  const width = measure(s, size, weight, track);
  return width <= maxW ? size : Math.max(10, Math.floor((size * maxW) / width));
}

interface TextOpts {
  readonly anchor?: "start" | "middle" | "end";
  readonly track?: number;
}

export function text(
  x: number,
  y: number,
  s: string,
  size: number,
  weight: number,
  fill: Paint,
  opts: TextOpts = {},
): Prim {
  return {
    k: "text",
    x,
    y,
    s,
    size,
    weight,
    fill,
    anchor: opts.anchor ?? "start",
    track: opts.track ?? 0,
  };
}

function toFill(ctx: CanvasRenderingContext2D, p: Paint): string | CanvasGradient {
  if (typeof p === "string") return p;
  const g = ctx.createLinearGradient(p.x0, p.y0, p.x1, p.y1);
  for (const [at, color] of p.stops) g.addColorStop(at, color);
  return g;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function drawScene(ctx: CanvasRenderingContext2D, scene: Scene) {
  for (const p of scene.prims) {
    if (p.k === "rect") {
      roundRect(ctx, p.x, p.y, p.w, p.h, p.r);
      ctx.fillStyle = toFill(ctx, p.fill);
      ctx.fill();
    } else if (p.k === "path") {
      ctx.fillStyle = toFill(ctx, p.fill);
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill, not Array.prototype.fill
      ctx.fill(new Path2D(p.d));
    } else if (p.k === "mark") {
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.scale(p.scale, p.scale);
      ctx.translate(-p.mark.x, -p.mark.y);
      ctx.fillStyle = p.fill;
      for (const { d, fillRule } of p.mark.paths) {
        // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill, not Array.prototype.fill
        ctx.fill(new Path2D(d), fillRule);
      }
      ctx.restore();
    } else {
      ctx.font = fontOf(p.size, p.weight);
      (ctx as unknown as { letterSpacing: string }).letterSpacing = `${p.track * p.size}px`;
      ctx.textAlign = p.anchor === "middle" ? "center" : p.anchor === "end" ? "right" : "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = toFill(ctx, p.fill);
      ctx.fillText(p.s, p.x, p.y);
    }
  }
}

let fontsPromise: Promise<void> | null = null;

export function ensureWrappedFonts(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return Promise.resolve();
  if (fontsPromise !== null) return fontsPromise;
  const wanted = [
    '500 32px "Inter Variable"',
    '600 32px "Inter Variable"',
    '700 32px "Inter Variable"',
    '500 32px "Inter"',
    '600 32px "Inter"',
    '700 32px "Inter"',
  ];
  fontsPromise = Promise.all(wanted.map((f) => document.fonts.load(f).catch(() => [])))
    .then(() => document.fonts.ready)
    .then(() => {
      fontCacheEpoch += 1;
      measureCache.clear();
    });
  return fontsPromise;
}

const EXPORT_SCALE = 2;

export function exportFilename(year: number): string {
  return `t3-code-wrapped-${year}.png`;
}

/* Rasterises a scene at 2x. The scene is built after the fonts load, so its text fits match the screen. */
export async function exportScenePng(build: () => Scene): Promise<Blob> {
  await ensureWrappedFonts();
  const scene = build();
  const canvas = document.createElement("canvas");
  canvas.width = scene.W * EXPORT_SCALE;
  canvas.height = scene.H * EXPORT_SCALE;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas is unavailable");
  ctx.scale(EXPORT_SCALE, EXPORT_SCALE);
  drawScene(ctx, scene);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))),
      "image/png",
    );
  });
}

export type CardFrame = "dark" | "light";

/* Design-space insets, so the on-screen frame radius can stay concentric with the tiles. */
export const CARD_INSET = {
  land: { pad: 16, r: 20, width: 1600, height: 900 },
  port: { pad: 18, r: 30, width: 900, height: 1548 },
} as const;
