/* oxlint-disable shadcn/no-unknown-classes -- Shared Wrapped editorial primitives, SVG scene renderer, layout math, and chrome */

import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { T } from "gt-react";
import type {
  ComponentProps,
  CSSProperties,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { GRAPHIC_INSET } from "./graphicCard";
import type { ModelShare, Paint, Scene } from "./horizonCard";
import type { WrappedCopy } from "./wrappedCopy";
import {
  MONO,
  SANS,
  T3_BOX,
  T3_PATH,
  exportFilename,
  formatHourLabel,
  hatchPath,
  measure,
} from "./horizonCard";

const EASE = "cubic-bezier(.22,1,.36,1)";
export const T3_VIEWBOX = `${T3_BOX.x} ${T3_BOX.y} ${T3_BOX.w} ${T3_BOX.h}`;
export const SPECTROGRAM_ROWS = [0, 1, 2, 3, 4, 5] as const;
/* The height of Button's `touch` size, and the least width of a control in the finale's grid. */
const TOUCH = 44;
const THEME_PAIR_WIDTH = 2 * TOUCH + 2;
const MIN_GRID_WIDTH = 2 * TOUCH + THEME_PAIR_WIDTH + 2 * 8;

export const HZ_CSS = `
.hz-root{position:fixed;inset:0;z-index:50;overflow:hidden;background:#07080B;color:#F5F6F8;font-family:${SANS};font-optical-sizing:auto;font-feature-settings:"cv09" 1,"cv11" 1;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
.hz-root svg{display:block}

.hz-canvas{position:absolute;inset:0;width:100vw;height:100vh;height:100dvh;container:hz / size;overflow:hidden;touch-action:pan-y;--hz-m:clamp(24px,4.4cqw,88px);background:radial-gradient(120% 80% at 50% 0%,#0D0F14 0%,#07080B 62%)}
.hz-horizon{position:absolute;left:0;top:0;width:100%;height:1px;background:#fff;pointer-events:none;transition:transform 850ms ${EASE},opacity 850ms ${EASE};will-change:transform}

.hz-beat{position:absolute;inset:0;contain:layout style paint;transform:translateZ(0)}
.hz-exit{animation:hzOut 240ms ease forwards;pointer-events:none;will-change:opacity}
.hz-abs{position:absolute}

.hz-mono{font-family:${MONO};font-feature-settings:normal;font-weight:500;text-transform:uppercase;letter-spacing:.1em;font-size:clamp(14px,1.2cqw,18px);line-height:1;color:rgba(245,246,248,.56);white-space:nowrap}
.hz-mono b{font-weight:500;color:rgba(245,246,248,.92)}
.hz-hero{font-weight:600;letter-spacing:-.05em;line-height:1;font-size:clamp(84px,min(21cqw,33cqh),400px);margin-left:-.03em;white-space:nowrap}
.hz-headline{font-weight:600;letter-spacing:-.045em;line-height:1;font-size:clamp(52px,min(12.2cqw,25cqh),300px);margin-left:-.03em;white-space:nowrap}
.hz-statement{font-weight:500;letter-spacing:-.022em;line-height:1.18;font-size:clamp(20px,min(2.7cqw,4.6cqh),50px);color:rgba(245,246,248,.62);margin:0}
.hz-statement b{font-weight:500;color:#F5F6F8}
.hz-gap{margin-top:clamp(12px,2cqh,22px)}
@container hz (aspect-ratio < 1){
  .hz-mono{font-size:clamp(10.5px,2.7cqw,13px)}
  .hz-hero{font-size:clamp(76px,min(25cqw,15cqh),170px)}
  .hz-headline{font-size:clamp(52px,min(19.5cqw,11cqh),130px)}
  .hz-statement{font-size:clamp(18px,min(5.4cqw,3.4cqh),34px)}
}

.hz-mask{display:block;overflow:hidden;padding:.06em .1em .16em 0;margin:-.06em -.1em -.16em 0}
.hz-up{display:block;transform:translate3d(0,112%,0);animation:hzUp 900ms ${EASE} var(--d,0ms) forwards;will-change:transform}
.hz-down{display:block;transform:translate3d(0,-112%,0);animation:hzUp 900ms ${EASE} var(--d,0ms) forwards;will-change:transform}
.hz-fade{opacity:0;animation:hzFade 700ms ${EASE} var(--d,0ms) forwards;will-change:transform,opacity}
.hz-in{opacity:0;animation:hzIn 600ms ease var(--d,0ms) forwards;will-change:opacity}
.hz-growx{transform:scale3d(0,1,1);transform-origin:left center;animation:hzGrowX 900ms ${EASE} var(--d,0ms) forwards;will-change:transform}
.hz-growy{transform:scale3d(1,0,1);transform-origin:center bottom;animation:hzGrowY 900ms ${EASE} var(--d,0ms) forwards;will-change:transform}
.hz-bar{position:absolute;bottom:0;transform:scale3d(1,0,1);transform-origin:center bottom;animation:hzGrowY 680ms cubic-bezier(.16,1,.3,1) var(--d,0ms) forwards;will-change:transform}
.hz-drop{opacity:0;transform:scale3d(1,0,1);transform-origin:center top;animation:hzDrop 780ms cubic-bezier(.16,1,.3,1) var(--d,0ms) forwards;will-change:transform,opacity}
.hz-pop{opacity:0;transform:scale3d(.4,.4,1);animation:hzPop 420ms ${EASE} var(--d,0ms) forwards;will-change:transform,opacity}
.hz-draw{stroke-dasharray:1;stroke-dashoffset:1;animation:hzDraw 1000ms ${EASE} var(--d,0ms) forwards}
.hz-lit{opacity:0;animation:hzLit 380ms ease-out var(--d,0ms) forwards;will-change:opacity}
.hz-scan{transform:translate3d(var(--from,-40cqw),0,0);opacity:0;animation:hzScan 820ms ${EASE} var(--d,0ms) forwards;will-change:transform,opacity}
.hz-ink{display:inline-block;padding:.05em .07em .16em 0;margin:-.05em -.07em -.16em 0;background-clip:text;-webkit-background-clip:text;color:transparent;-webkit-text-fill-color:transparent}

@keyframes hzUp{to{transform:translate3d(0,0,0)}}
@keyframes hzFade{from{opacity:0;transform:translate3d(0,10px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
@keyframes hzIn{to{opacity:1}}
@keyframes hzOut{to{opacity:0}}
@keyframes hzGrowX{to{transform:scale3d(1,1,1)}}
@keyframes hzGrowY{to{transform:scale3d(1,1,1)}}
@keyframes hzDrop{from{opacity:0;transform:scale3d(1,0,1)}25%{opacity:1}to{opacity:1;transform:scale3d(1,1,1)}}
@keyframes hzPop{to{opacity:1;transform:scale3d(1,1,1)}}
@keyframes hzDraw{to{stroke-dashoffset:0}}
@keyframes hzLit{to{opacity:1}}
@keyframes hzScan{from{opacity:0}30%{opacity:1}to{opacity:1;transform:translate3d(0,0,0)}}
@keyframes hzCard{from{opacity:0;transform:translate3d(0,26px,0) scale3d(.965,.965,1)}to{opacity:1;transform:translate3d(0,0,0) scale3d(1,1,1)}}

.hz-head{position:absolute;left:var(--hz-m);right:var(--hz-m);top:clamp(16px,3.2cqh,34px);display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:clamp(19px,1.85cqw,26px);font-weight:600;letter-spacing:-.02em;line-height:1;white-space:nowrap;z-index:25;pointer-events:none}
.hz-head.electron{top:clamp(50px,5.6cqh,60px)}
.hz-brand{display:flex;align-items:baseline;gap:.32em}
.hz-brand svg{height:.84em;width:auto;overflow:visible;flex:none}
.hz-head-right{display:flex;align-items:center;gap:12px;pointer-events:auto}
.hz-head.static .hz-head-right{pointer-events:none}
.hz-head-year-short{display:none}
@container hz (max-width: 520px){
  .hz-head{font-size:clamp(15px,4cqw,19px)}
  .hz-head-right{gap:8px}
  .hz-head-year-full{display:none}
  .hz-head-year-short{display:inline}
}

.hz-transport{position:absolute;left:50%;bottom:clamp(14px,3cqh,28px);transform:translateX(-50%);display:flex;align-items:center;gap:10px;z-index:20}
@container hz (max-width: 360px){.hz-transport{gap:6px}}
@keyframes hzPillProg{from{transform:scale3d(0,1,1)}to{transform:scale3d(1,1,1)}}
.hz-pill-prog{position:absolute;inset:0;transform-origin:left center;transform:scale3d(0,1,1);opacity:.16;pointer-events:none;will-change:transform}
.hz-pill-prog.run{animation:hzPillProg var(--dur,7000ms) linear forwards}
.hz-pill-prog.hold{animation-play-state:paused}


.hz-vessel-glass{position:absolute;inset:0;border-radius:12px 12px 0 0;border:1px solid rgba(255,255,255,.13);border-bottom:0;background:linear-gradient(180deg,rgba(255,255,255,.075),rgba(255,255,255,.02));box-shadow:inset 0 1px 0 rgba(255,255,255,.14);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
.hz-vessel-hatch{position:absolute;top:1px;bottom:0;right:1px;border-radius:0 11px 0 0;background:rgba(255,255,255,.025)}
.hz-vessel-solid{position:absolute;left:0;top:0;bottom:0;border-radius:12px 0 0 0;background:linear-gradient(180deg,#F4FFFA 0%,#A7F3D0 34%,#34D399 100%);box-shadow:0 0 26px rgba(16,185,129,.6),0 0 90px rgba(16,185,129,.38),inset 0 1px 0 #fff,inset -1px 0 0 rgba(255,255,255,.9)}

.hz-vessel-ticks{position:absolute;inset:0;border-radius:12px 12px 0 0;overflow:hidden}
.hz-stage{position:absolute;inset:0}
.hz-card-wrap{position:absolute;animation:hzCard 900ms ${EASE} 140ms both;will-change:transform,opacity}
.hz-card{position:relative;overflow:hidden;transition:transform 220ms ease-out;will-change:transform;box-shadow:0 50px 120px -40px rgba(0,0,0,.85),0 18px 40px -18px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.09)}
.hz-card svg{width:100%;height:100%}
.hz-card-sheen{position:absolute;inset:0;pointer-events:none;background:radial-gradient(520px circle at var(--px,30%) var(--py,0%),rgba(255,255,255,.07),transparent 62%)}
.hz-ctl-row{position:absolute;display:flex;align-items:center;justify-content:center;gap:8px;box-sizing:border-box}
.hz-ctl-grid{position:absolute;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;box-sizing:border-box;container:controls / inline-size}
.hz-ctl-actions{grid-column:1/-1;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:8px}
.hz-ctl-grid .hz-themes{height:${TOUCH}px}
.hz-themes{display:flex;height:36px;padding:3px;gap:2px;border-radius:12px;background:rgba(19,20,24,.78);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 10px 28px -12px rgba(0,0,0,.7)}
.hz-root .hz-themes button{flex:1;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:0 8px;border-radius:9px;font-size:11.5px;font-weight:500;color:rgba(245,246,248,.6);transition:background-color 160ms ease,color 160ms ease}
.hz-root .hz-themes button[aria-pressed="true"]{background:rgba(255,255,255,.14);color:#fff}
.hz-swatch{width:11px;height:11px;border-radius:50%;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}
@container hz (aspect-ratio < 1){
  .hz-ctl-grid{grid-template-columns:minmax(0,1fr) minmax(${THEME_PAIR_WIDTH}px,1fr) minmax(0,1fr)}
  .hz-ctl-grid .hz-themes{padding:0;border:0}
}

.hz-sm{display:none}
@media (max-width:820px){
  .hz-lg{display:none}
  .hz-sm{display:inline}
}
@container hz (max-width: 420px){
  .hz-ctl-row{gap:6px;padding:0 12px}
  .hz-root .hz-themes button{padding:0 7px}
}
@container controls (max-width: 280px){
  .hz-root .hz-themes button{padding:0 3px}
}
@media (prefers-reduced-motion:reduce){
  .hz-light,.hz-horizon,.hz-card{transition-duration:1ms}
  .hz-beat *{animation-duration:1ms !important;animation-delay:0ms !important}
}
`;

export const clamp = (lo: number, v: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const cssVars = (vars: Record<string, string | number>): CSSProperties =>
  vars as unknown as CSSProperties;
export const d = (ms: number): CSSProperties => cssVars({ "--d": `${ms}ms` });

/* Mirrors the fluid type scale in HZ_CSS so instruments can be placed around the copy. */
export interface Vp {
  readonly w: number;
  readonly h: number;
  readonly m: number;
  readonly portrait: boolean;
  readonly top: number;
  readonly hero: number;
  readonly headline: number;
  readonly statement: number;
  readonly hy: number;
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

export function metrics(w: number, h: number): Omit<Vp, "hy"> {
  const portrait = w < h;
  const insets = readMobileInsets();
  return {
    w,
    h,
    portrait,
    m: clamp(24, w * 0.044, 88),
    top: portrait
      ? insets.top > 0
        ? Math.round(insets.top + 54)
        : clamp(64, h * 0.12, 130)
      : isElectron
        ? clamp(78, h * 0.145, 168)
        : clamp(58, h * 0.125, 150),
    hero: portrait
      ? clamp(76, Math.min(w * 0.25, h * 0.15), 170)
      : clamp(84, Math.min(w * 0.21, h * 0.33), 400),
    headline: portrait
      ? clamp(52, Math.min(w * 0.195, h * 0.11), 130)
      : clamp(52, Math.min(w * 0.122, h * 0.25), 300),
    statement: portrait
      ? clamp(18, Math.min(w * 0.054, h * 0.034), 34)
      : clamp(19, Math.min(w * 0.027, h * 0.046), 52),
  };
}

const CTL_H = 36;
const TBTN = 48;

function transportBottom(h: number) {
  const { bottom } = readMobileInsets();
  return bottom > 0 ? bottom + 14 : clamp(14, h * 0.03, 28);
}

export function finaleLayout(v: Omit<Vp, "hy">) {
  const { w, h, m, portrait } = v;
  const insets = readMobileInsets();
  const bar = !portrait && w >= 820;
  const gap = Math.round(clamp(10, h * 0.018, 18));
  const controlsBottom = transportBottom(h);
  const headTop =
    insets.top > 0
      ? insets.top + 10
      : isElectron
        ? clamp(50, h * 0.056, 60)
        : clamp(16, h * 0.032, 34);
  const headH = portrait ? 30 : Math.max(clamp(14, w * 0.0125, 19), 28);
  const top = Math.round(headTop + headH + gap);
  const ctlGap = 10;
  const bottom = Math.round(controlsBottom + ctlGap + (bar ? TOUCH : TOUCH * 2 + 8 + 4));
  const side = portrait ? 16 : m;
  const card = portrait ? GRAPHIC_INSET.port : GRAPHIC_INSET.land;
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

export function horizonFor(beat: number, v: Omit<Vp, "hy">): number {
  const { h, portrait: p, top, hero, statement } = v;
  switch (beat) {
    case 0:
      return Math.round(p ? h * 0.6 : h * 0.665);
    case 1:
      return Math.round(Math.min(h * 0.74, h - (p ? transportBottom(h) + 140 : 168)));
    case 2:
      return Math.round(
        p ? h * 0.66 : Math.min(Math.max(h * 0.72, top + hero + statement * 2.2 + 120), h - 148),
      );
    case 3:
      return Math.round(h - (p ? transportBottom(h) + 140 : 148));
    case 4:
      if (p) return Math.round(Math.min(h * 0.74, h - transportBottom(h) - 158));
      return Math.round(Math.min(Math.max(h * 0.74, top + hero + statement * 1.4 + 140), h - 148));
    case 5:
      return Math.round(Math.min(h * 0.72, h - 186));
    case 6:
      return Math.round(p ? h * 0.64 : Math.min(h * 0.74, h - 168));
    case 7:
      return Math.round(
        p ? h * 0.72 : Math.min(Math.max(h * 0.74, top + hero + statement * 1.4 + 140), h - 148),
      );
    default: {
      const f = finaleLayout(v);
      return f.cy + f.ch;
    }
  }
}

export function Mask({
  ms,
  className,
  children,
}: {
  readonly ms: number;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="hz-mask">
      <span className={`hz-up ${className ?? ""}`} style={d(ms)}>
        {children}
      </span>
    </span>
  );
}

/** The copy block at the top of a slide. A phone app sets `--hz-copy-top` to clear its status bar. */
export function SlideCopy({
  portrait,
  ...props
}: Omit<ComponentProps<"div">, "className"> & { readonly portrait: boolean }) {
  return (
    <div
      {...props}
      className={cn(
        "absolute inset-x-(--hz-m)",
        portrait
          ? "top-[var(--hz-copy-top,clamp(64px,12cqh,130px))]"
          : "top-[var(--hz-copy-top,clamp(74px,12.5cqh,138px))]",
      )}
    />
  );
}

/** A solid label in the slide's own ink. */
export function SlidePill({
  portrait,
  large = false,
  delay,
  fontSize,
  children,
}: {
  readonly portrait: boolean;
  readonly large?: boolean;
  /** Fades in after this many milliseconds. */
  readonly delay?: number;
  readonly fontSize?: string;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-xl bg-(--hg-ink)",
        large
          ? portrait
            ? "h-8 px-3"
            : "h-10 px-4.5"
          : portrait
            ? "h-7 rounded-lg px-2.5"
            : "h-9 px-3.75",
        delay !== undefined && "hz-fade",
      )}
      style={delay === undefined ? undefined : d(delay)}
    >
      <span className="hz-mono text-(--hg-bg)!" style={{ fontSize }}>
        {children}
      </span>
    </span>
  );
}

export interface BeatProps {
  readonly model: WrappedStoryModel;
  readonly vp: Vp;
  readonly fontTick: number;
  readonly hideMoney: boolean;
  readonly onHold: (hold: boolean) => void;
  readonly copy: WrappedCopy;
}

export const HOUR_LABEL = formatHourLabel;
export const HOURS_24 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

export function smoothPath(pts: readonly (readonly [number, number])[]): string {
  let out = `M${pts[0]![0]},${pts[0]![1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    out += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(
      p2[0] -
      (p3[0] - p1[0]) / 6
    ).toFixed(
      1,
    )},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return out;
}

export interface ModelSegment {
  readonly model: ModelShare;
  readonly x: number;
  readonly width: number;
}

export function buildModelSegments(
  models: readonly ModelShare[],
  w: number,
  gap: number,
): readonly ModelSegment[] {
  const usable = w - gap * Math.max(0, models.length - 1);
  const out: ModelSegment[] = [];
  let cursor = 0;
  for (const entry of models) {
    const x = Math.round(cursor);
    cursor += (usable * entry.pct) / 100 + gap;
    out.push({ model: entry, x, width: Math.max(4, Math.round(cursor - gap) - x) });
  }
  return out;
}

export function resolveConduit(
  segs: readonly ModelSegment[],
  fallbackLabel: string,
  preferredRelay?: {
    readonly from: string;
    readonly to: string;
    readonly label: string;
  } | null,
): { readonly x1: number; readonly x2: number; readonly label: string } | null {
  if (segs.length < 2) return null;
  const centerOf = (provider: string) => {
    const matched = segs.filter((s) => s.model.provider === provider);
    if (matched.length === 0) return null;
    const start = matched[0]!.x;
    const end = matched[matched.length - 1]!.x + matched[matched.length - 1]!.width;
    return Math.round((start + end) / 2) + 0.5;
  };
  if (preferredRelay) {
    const x1 = centerOf(preferredRelay.from);
    const x2 = centerOf(preferredRelay.to);
    if (x1 !== null && x2 !== null && x1 !== x2) {
      return { x1, x2, label: preferredRelay.label };
    }
  }
  const claudeX = centerOf("claude");
  const codexX = centerOf("codex");
  if (claudeX !== null && codexX !== null) {
    return { x1: claudeX, x2: codexX, label: "Claude → Codex" };
  }
  const first = segs[0]!;
  const second =
    segs.find((s) => s.model.provider && s.model.provider !== first.model.provider) ?? segs[1]!;
  return {
    x1: Math.round(first.x + first.width / 2) + 0.5,
    x2: Math.round(second.x + second.width / 2) + 0.5,
    label: fallbackLabel,
  };
}

export function SceneSvg({
  scene,
  id,
  label,
}: {
  readonly scene: Scene;
  readonly id: string;
  readonly label: string;
}) {
  const defs: ReactNode[] = [];

  const use = (p: Paint | undefined, key: string): string => {
    if (!p) return "none";
    if (typeof p === "string") return p;
    const gid = `${id}-${key}`;
    const stops = p.stops.map(([at, color]) => <stop key={at} offset={at} stopColor={color} />);
    defs.push(
      p.t === "lin" ? (
        <linearGradient
          key={gid}
          id={gid}
          gradientUnits="userSpaceOnUse"
          x1={p.x0}
          y1={p.y0}
          x2={p.x1}
          y2={p.y1}
        >
          {stops}
        </linearGradient>
      ) : (
        <radialGradient
          key={gid}
          id={gid}
          gradientUnits="userSpaceOnUse"
          cx={p.cx}
          cy={p.cy}
          r={p.r}
        >
          {stops}
        </radialGradient>
      ),
    );
    return `url(#${gid})`;
  };

  const nodes: ReactNode[] = [];
  for (let i = 0; i < scene.prims.length; i++) {
    const p = scene.prims[i]!;
    const key = `${id}-p-${i}`;
    if (p.k === "rect") {
      nodes.push(
        <rect
          key={key}
          x={p.x}
          y={p.y}
          width={p.w}
          height={p.h}
          rx={Math.max(0, Math.min(p.r, p.w / 2, p.h / 2))}
          fill={use(p.fill, `${i}f`)}
          stroke={use(p.stroke, `${i}s`)}
          strokeWidth={p.stroke ? (p.sw ?? 1) : undefined}
          vectorEffect={p.stroke && !p.ss ? "non-scaling-stroke" : undefined}
        />,
      );
    } else if (p.k === "path") {
      nodes.push(
        <path
          key={key}
          d={p.d}
          fill={p.fill ? use(p.fill, `${i}f`) : "none"}
          stroke={p.stroke ? use(p.stroke, `${i}s`) : undefined}
          strokeWidth={p.stroke ? (p.sw ?? 2) : undefined}
          strokeLinejoin={p.stroke ? "round" : undefined}
          strokeLinecap={p.stroke ? "round" : undefined}
        />,
      );
    } else if (p.k === "hatch") {
      const cid = `${id}-${i}c`;
      defs.push(
        <clipPath key={cid} id={cid}>
          <rect x={p.x} y={p.y} width={p.w} height={p.h} rx={p.r} />
        </clipPath>,
      );
      nodes.push(
        <path
          key={key}
          d={hatchPath(p)}
          fill="none"
          stroke={p.stroke}
          strokeWidth={p.sw}
          clipPath={`url(#${cid})`}
        />,
      );
    } else if (p.k === "line") {
      nodes.push(
        <line
          key={key}
          x1={p.x1}
          y1={p.y1}
          x2={p.x2}
          y2={p.y2}
          stroke={p.stroke}
          strokeWidth={p.sw}
          strokeLinecap="round"
        />,
      );
    } else if (p.k === "mark") {
      nodes.push(
        <path
          key={key}
          d={T3_PATH}
          fill={p.fill}
          transform={`translate(${p.x} ${p.y}) scale(${p.scale}) translate(${-T3_BOX.x} ${-T3_BOX.y})`}
        />,
      );
    } else {
      nodes.push(
        <text
          key={key}
          x={p.x}
          y={p.y}
          fill={use(p.fill, `${i}t`)}
          fontSize={p.size}
          fontWeight={p.weight}
          letterSpacing={p.track * p.size}
          textAnchor={p.anchor}
          style={p.mono ? { fontFamily: MONO, fontFeatureSettings: "normal" } : undefined}
        >
          {p.s}
        </text>,
      );
    }
  }
  return (
    <svg
      viewBox={`0 0 ${scene.W} ${scene.H}`}
      role="img"
      aria-label={label}
      /* WebKit otherwise widens small text after layout has measured it at full size. */
      textRendering="geometricPrecision"
    >
      <defs>{defs}</defs>
      {nodes}
    </svg>
  );
}

export interface FinaleFinish<T extends string> {
  readonly id: T;
  readonly swatch: string;
}

/** Hands the card to the app around a web view, where a page cannot download a file. */
export type ShareCardImage = (png: Blob, filename: string) => Promise<void>;

export function FinaleStage<T extends string>({
  model,
  vp,
  scene,
  sceneId,
  radius,
  flat = false,
  finish,
  finishes,
  finishLabel,
  setFinish,
  exportPng,
  shareImage,
  copy,
  onBack,
  onReplay,
  onClose,
}: {
  readonly model: WrappedStoryModel;
  readonly vp: Vp;
  readonly scene: Scene;
  readonly sceneId: string;
  readonly radius: number;
  readonly flat?: boolean;
  readonly finish: T;
  readonly finishes: readonly (FinaleFinish<T> & { readonly label: string })[];
  readonly finishLabel: string;
  readonly setFinish: (next: T) => void;
  readonly exportPng: () => Promise<Blob>;
  readonly shareImage?: ShareCardImage | undefined;
  readonly copy: WrappedCopy;
  readonly onBack?: (() => void) | undefined;
  readonly onReplay?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const { w, portrait } = vp;
  const cardRef = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState<{ readonly k: "copy" | "save"; readonly ok: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const noteTimer = useRef(0);
  const { bar, cw, ch, cx, cy, edge, ctlBottom } = finaleLayout(vp);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clear export status timeout on unmount
  useEffect(() => {
    return () => window.clearTimeout(noteTimer.current);
  }, []);

  const flash = (k: "copy" | "save", ok: boolean) => {
    window.clearTimeout(noteTimer.current);
    setNote({ k, ok });
    noteTimer.current = window.setTimeout(() => setNote(null), 1800);
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const blob = await exportPng();
      if (shareImage) {
        await shareImage(blob, exportFilename(model.year));
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = exportFilename(model.year);
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
        flash("save", true);
      }
    } catch {
      flash("save", false);
    }
    setBusy(false);
  };

  const copyCard = async () => {
    if (busy) return;
    setBusy(true);
    try {
      /* Safari only accepts a clipboard write whose blob is still a promise inside the click. */
      const pending = exportPng();
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": pending })]);
      } catch {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": await pending })]);
      }
      flash("copy", true);
    } catch {
      flash("copy", false);
    }
    setBusy(false);
  };

  const canTilt = () =>
    !flat &&
    !portrait &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover:hover) and (pointer:fine)").matches;
  const tilt = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = cardRef.current;
    if (!el || !canTilt()) return;
    const box = el.getBoundingClientRect();
    const nx = clamp(-1, (e.clientX - (box.left + box.width / 2)) / (box.width / 2), 1);
    const ny = clamp(-1, (e.clientY - (box.top + box.height / 2)) / (box.height / 2), 1);
    el.style.transform = `perspective(2400px) rotateX(${(-ny * 1.6).toFixed(2)}deg) rotateY(${(nx * 1.6).toFixed(2)}deg)`;
    el.style.setProperty("--px", `${((nx + 1) * 50).toFixed(1)}%`);
    el.style.setProperty("--py", `${((ny + 1) * 50).toFixed(1)}%`);
  };
  const settle = () => {
    const el = cardRef.current;
    if (el && !flat) el.style.transform = "perspective(2400px) rotateX(0deg) rotateY(0deg)";
  };

  const wide = bar ? undefined : "hz-lg";
  const gridEdge = portrait ? Math.min(edge, (w - MIN_GRID_WIDTH) / 2) : cx;
  const labelWidth = (label: string) => measure(label, 13, 500, false, 0);
  const rowRoom = w - 2 * gridEdge;
  const saveLabel = shareImage ? copy.share : copy.savePng;
  const saveShortLabel = shareImage ? copy.share : copy.saveShort;
  const fits = (first: string) => {
    const labels = onClose
      ? [first, copy.copyShort, saveShortLabel]
      : [copy.copyShort, saveShortLabel];
    const widths = labels.map((label) => 42 + labelWidth(label));
    return onBack && onReplay
      ? Math.max(...widths) * widths.length + 8 * (widths.length - 1) <= rowRoom
      : widths.reduce((sum, width) => sum + width + 6, 60) <= rowRoom;
  };
  const size = bar ? "lg" : "touch";
  const compact = bar || fits("Close") ? 0 : 2;
  const closeBtn = onClose ? (
    <Button variant="secondary" size={size} onClick={onClose}>
      <T>Close</T>
    </Button>
  ) : null;
  const finishBtn = (
    <div className="hz-themes" role="group" aria-label={finishLabel}>
      {finishes.map((f) => (
        <button
          key={f.id}
          type="button"
          aria-label={f.label}
          aria-pressed={finish === f.id}
          onClick={() => setFinish(f.id)}
        >
          <span className="hz-swatch" style={{ background: f.swatch }} />
          <span className={wide}>{f.label}</span>
        </button>
      ))}
    </div>
  );
  const copyBtn = (
    <Button
      variant="secondary"
      size={size}
      aria-label={copy.copyImage}
      onClick={() => void copyCard()}
    >
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="8" y="8" width="12" height="12" rx="2.5" stroke="currentColor" strokeWidth="2" />
        <path
          d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"
          stroke="currentColor"
          strokeWidth="2"
        />
      </svg>
      {note?.k === "copy" ? (
        note.ok ? (
          copy.copied
        ) : (
          copy.failed
        )
      ) : bar ? (
        <span>{copy.copyImage}</span>
      ) : compact === 2 ? null : (
        <span>
          <span className="hz-sm">{copy.copyShort}</span>
          <span className="hz-lg">{copy.copyImage}</span>
        </span>
      )}
    </Button>
  );
  const saveBtn = (
    <Button variant="secondary" size={size} aria-label={saveLabel} onClick={() => void save()}>
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d={
            shareImage
              ? "M12 15V4m0 0L7.5 8.5M12 4l4.5 4.5M5 20h14"
              : "M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14"
          }
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {note?.k === "save" ? (
        note.ok ? (
          copy.saved
        ) : (
          copy.failed
        )
      ) : bar ? (
        <span>{saveLabel}</span>
      ) : compact === 2 ? null : (
        <span>
          <span className="hz-sm">{saveShortLabel}</span>
          <span className="hz-lg">{saveLabel}</span>
        </span>
      )}
    </Button>
  );

  return (
    <div className="hz-stage" onPointerMove={tilt} onPointerLeave={settle}>
      <div className="hz-card-wrap" style={{ left: cx, top: cy }}>
        <div
          ref={cardRef}
          className="hz-card"
          data-testid="hz-card"
          data-finish={finish}
          style={{ width: cw, height: ch, borderRadius: radius }}
        >
          <SceneSvg scene={scene} id={sceneId} label={copy.shareCard(model.year)} />
          {flat ? null : <div className="hz-card-sheen" />}
        </div>
      </div>

      {bar ? (
        <>
          <div
            className="hz-ctl-row hz-fade"
            data-testid="hz-ctl-left"
            style={{ left: edge, bottom: ctlBottom, ...d(620) }}
          >
            {closeBtn}
            {finishBtn}
          </div>
          <div
            className="hz-ctl-row hz-fade"
            data-testid="hz-ctl-right"
            style={{ right: edge, bottom: ctlBottom, ...d(700) }}
          >
            {copyBtn}
            {saveBtn}
          </div>
        </>
      ) : onBack && onReplay ? (
        <div
          className="hz-ctl-grid hz-fade"
          data-testid="hz-ctl-row"
          style={{ left: gridEdge, right: gridEdge, top: cy + ch + 10, ...d(620) }}
        >
          <div className="hz-ctl-actions">
            {closeBtn}
            {copyBtn}
            {saveBtn}
          </div>
          <Button variant="secondary" size={size} aria-label={copy.previous} onClick={onBack}>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="m14.5 5-7 7 7 7"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="@max-[270px]/controls:hidden">
              <T>Back</T>
            </span>
          </Button>
          {finishBtn}
          <Button variant="secondary" size={size} aria-label={copy.replay} onClick={onReplay}>
            <span className="@max-[270px]/controls:hidden">{copy.replay}</span>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 4.5v4.6h-4.6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </Button>
        </div>
      ) : (
        <div
          className="hz-ctl-row hz-fade"
          data-testid="hz-ctl-row"
          style={{ left: cx, width: cw, top: cy + ch + 12, ...d(620) }}
        >
          {closeBtn}
          {finishBtn}
          {copyBtn}
          {saveBtn}
        </div>
      )}
    </div>
  );
}

export function WrappedHead({
  year,
  live = true,
}: {
  readonly year: number;
  readonly live?: boolean | undefined;
}) {
  return (
    <header
      className={`hz-head${isElectron ? " electron" : ""}${live ? "" : " static"}`}
      data-testid={live ? "hz-head" : undefined}
    >
      <span className="hz-brand">
        <svg viewBox={T3_VIEWBOX} role="img" aria-label="T3">
          <path d={T3_PATH} fill="currentColor" />
        </svg>
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
        <span>Code</span>
      </span>
      <div className="hz-head-right">
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
        <span className="hz-head-year-full">Wrapped {year}</span>
        <span className="hz-head-year-short">{year}</span>
      </div>
    </header>
  );
}

export function initialBeat(fallback: number, count: number): number {
  if (typeof window === "undefined") return fallback;
  const raw = Number(new URLSearchParams(window.location.search).get("b"));
  return Number.isInteger(raw) && raw >= 1 && raw <= count
    ? raw - 1
    : clamp(0, fallback, count - 1);
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
