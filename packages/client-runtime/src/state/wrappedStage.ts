/* The story's layout: the screen's sizes, and where the share card and its controls sit. */

import { CARD_INSET } from "./wrappedScene.ts";

/* The height of Button's `touch` size, and the least width of a control in the grid. */
export const TOUCH = 44;
export const FRAME_PAIR_WIDTH = 2 * TOUCH + 2;
export const MIN_GRID_WIDTH = 2 * TOUCH + FRAME_PAIR_WIDTH + 2 * 8;

export const clamp = (lo: number, v: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The screen, and the sizes slides take from it. */
export interface Vp {
  readonly w: number;
  readonly h: number;
  readonly m: number;
  readonly portrait: boolean;
  /** Where a slide's sentence starts: below the window buttons or the status bar. */
  readonly top: number;
  /** The desktop app, whose window buttons sit over the top of the page. */
  readonly electron: boolean;
}

function readMobileInsets(): { readonly top: number; readonly bottom: number } {
  const raw = (
    globalThis as {
      readonly __WRAPPED_INSETS__?: { readonly top?: number; readonly bottom?: number };
    }
  ).__WRAPPED_INSETS__;
  return {
    top: typeof raw?.top === "number" && Number.isFinite(raw.top) ? raw.top : 0,
    bottom: typeof raw?.bottom === "number" && Number.isFinite(raw.bottom) ? raw.bottom : 0,
  };
}

export function metrics(w: number, h: number, electron: boolean): Vp {
  const portrait = w < h;
  const insets = readMobileInsets();
  return {
    w,
    h,
    portrait,
    electron,
    m: clamp(24, w * 0.044, 88),
    top: Math.round(
      insets.top > 0
        ? insets.top + 20
        : portrait
          ? clamp(40, h * 0.074, 80)
          : electron
            ? clamp(54, h * 0.08, 92)
            : clamp(34, h * 0.07, 80),
    ),
  };
}

const CTL_H = 36;
const TBTN = 48;

export function transportBottom(h: number) {
  const { bottom } = readMobileInsets();
  return bottom > 0 ? bottom + 14 : clamp(14, h * 0.03, 28);
}

/** The size of the sentence over the card. */
export const captionSize = ({ w, h, portrait }: Vp) =>
  Math.round(portrait ? clamp(26, w * 0.082, 52) : clamp(26, Math.min(w * 0.032, h * 0.062), 60));

export function finaleLayout(v: Vp) {
  const { w, h, m, portrait, electron } = v;
  const insets = readMobileInsets();
  const bar = !portrait && w >= 820;
  const gap = Math.round(clamp(10, h * 0.018, 18));
  const controlsBottom = transportBottom(h);
  const top = Math.round(
    (insets.top > 0 ? insets.top : electron ? 40 : clamp(16, h * 0.032, 34)) +
      gap +
      captionSize(v) * 1.1 +
      gap,
  );
  const ctlGap = 10;
  const bottom = Math.round(controlsBottom + ctlGap + (bar ? TOUCH : TOUCH * 2 + 8 + 4));
  const side = portrait ? 16 : m;
  const card = portrait ? CARD_INSET.port : CARD_INSET.land;
  const aspect = card.width / card.height;
  const cw = Math.max(120, Math.floor(Math.min(w - 2 * side, (h - top - bottom) * aspect)));
  const ch = portrait ? cw / aspect : Math.round(cw / aspect);
  const cx = (w - cw) / 2;
  const cy = Math.round(top + (h - top - bottom - ch) / 2);
  const edge = portrait
    ? cx + (cw * card.pad) / card.width
    : Math.round(Math.max(side, Math.min(cx, w / 2 - 420)));
  return { bar, cw, ch, cx, cy, edge, ctlBottom: Math.round(controlsBottom + (TBTN - CTL_H) / 2) };
}

export function smoothPath(pts: readonly (readonly [number, number])[]): string {
  // Between a steep fall and a flat stretch the curve would swing below its lowest point.
  const lowest = Math.max(...pts.map(([, y]) => y));
  const y = (value: number) => Math.min(value, lowest).toFixed(1);
  let out = `M${pts[0]![0]},${pts[0]![1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    out += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${y(p1[1] + (p2[1] - p0[1]) / 6)} ${(
      p2[0] -
      (p3[0] - p1[0]) / 6
    ).toFixed(1)},${y(p2[1] - (p3[1] - p1[1]) / 6)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return out;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
