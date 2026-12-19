/* oxlint-disable shadcn/no-unknown-classes -- Shared Wrapped editorial primitives, SVG scene renderer, layout math, and chrome */

import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { T } from "gt-react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";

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
const BEAT_COUNT = 9;
const LAST = BEAT_COUNT - 1;

const GRAIN_URL =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3CfeComponentTransfer%3E%3CfeFuncA type='linear' slope='0' intercept='1'/%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Crect width='240' height='240' filter='url(%23n)'/%3E%3C/svg%3E\")";

export const HZ_CSS = `
@property --hz-c{syntax:"<color>";inherits:false;initial-value:rgba(0,0,0,0)}

.hz-root{position:fixed;inset:0;z-index:50;overflow:hidden;background:#07080B;color:#F5F6F8;font-family:${SANS};font-optical-sizing:auto;font-feature-settings:"cv09" 1,"cv11" 1;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
.hz-root button{font:inherit;color:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer}
.hz-root svg{display:block}

.hz-canvas{position:absolute;inset:0;width:100vw;height:100vh;height:100dvh;container:hz / size;overflow:hidden;touch-action:pan-y;--hz-m:clamp(24px,4.4cqw,88px);background:radial-gradient(120% 80% at 50% 0%,#0D0F14 0%,#07080B 62%)}
.hz-rig,.hz-vig,.hz-grain{position:absolute;inset:0;pointer-events:none}
.hz-light{position:absolute;left:0;top:0;border-radius:50%;background:radial-gradient(closest-side,var(--hz-c) 0%,color-mix(in oklab,var(--hz-c) 58%,transparent) 30%,color-mix(in oklab,var(--hz-c) 24%,transparent) 58%,color-mix(in oklab,var(--hz-c) 6%,transparent) 82%,transparent 100%);transition:transform 850ms ${EASE},opacity 850ms ${EASE},--hz-c 850ms ${EASE};will-change:transform,opacity}
.hz-vig{background:radial-gradient(120% 100% at 50% 45%,transparent 52%,rgba(0,0,0,.42) 100%)}
.hz-grain{background-image:${GRAIN_URL};background-size:240px 240px;opacity:.035;mix-blend-mode:overlay;z-index:30}
.hz-horizon{position:absolute;left:0;top:0;width:100%;height:1px;background:#fff;pointer-events:none;transition:transform 850ms ${EASE},opacity 850ms ${EASE};will-change:transform}

.hz-beat{position:absolute;inset:0;contain:layout style paint;transform:translateZ(0)}
.hz-exit{animation:hzOut 240ms ease forwards;pointer-events:none;will-change:opacity}
.hz-abs{position:absolute}

.hz-mono{font-family:${MONO};font-feature-settings:normal;font-weight:500;text-transform:uppercase;letter-spacing:.1em;font-size:clamp(14px,1.2cqw,18px);line-height:1;color:rgba(245,246,248,.56);white-space:nowrap}
.hz-mono b{font-weight:500;color:rgba(245,246,248,.92)}
.hz-copy{position:absolute;left:var(--hz-m);right:var(--hz-m);top:clamp(74px,12.5cqh,138px)}
.hz-hero{font-weight:600;letter-spacing:-.05em;line-height:1;font-size:clamp(84px,min(21cqw,33cqh),400px);margin-left:-.03em;white-space:nowrap}
.hz-headline{font-weight:600;letter-spacing:-.045em;line-height:1;font-size:clamp(52px,min(12.2cqw,25cqh),300px);margin-left:-.03em;white-space:nowrap}
.hz-statement{font-weight:500;letter-spacing:-.022em;line-height:1.18;font-size:clamp(20px,min(2.7cqw,4.6cqh),50px);color:rgba(245,246,248,.62);margin:0}
.hz-statement b{font-weight:500;color:#F5F6F8}
.hz-gap{margin-top:clamp(12px,2cqh,22px)}
@container hz (aspect-ratio < 1){
  .hz-copy{top:clamp(64px,12cqh,130px)}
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
@keyframes hzRing{from{stroke-dashoffset:100}to{stroke-dashoffset:0}}
@keyframes hzCard{from{opacity:0;transform:translate3d(0,26px,0) scale3d(.965,.965,1)}to{opacity:1;transform:translate3d(0,0,0) scale3d(1,1,1)}}

.hz-head{position:absolute;left:var(--hz-m);right:var(--hz-m);top:clamp(16px,3.2cqh,34px);display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:clamp(19px,1.85cqw,26px);font-weight:600;letter-spacing:-.02em;line-height:1;white-space:nowrap;z-index:25;pointer-events:none}
.hz-head.electron{top:clamp(50px,5.6cqh,60px)}
.hz-brand{display:flex;align-items:baseline;gap:.32em}
.hz-brand svg{height:.84em;width:auto;overflow:visible;flex:none}
.hz-head-right{display:flex;align-items:center;gap:12px;pointer-events:auto}
.hz-head.static .hz-head-right{pointer-events:none}
.hz-ver{display:inline-flex;align-items:center;height:28px;padding:3px;gap:2px;border-radius:999px;background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.11);box-shadow:inset 0 1px 0 rgba(255,255,255,.14);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%)}
.hz-root .hz-ver button{height:20px;padding:0 9px;border-radius:999px;display:inline-flex;align-items:center;font-size:11.5px;font-weight:500;letter-spacing:-.005em;line-height:1;color:rgba(245,246,248,.62);transition:background-color 140ms ease,color 140ms ease}
.hz-root .hz-ver button:hover{color:#fff}
.hz-root .hz-ver button[aria-pressed="true"]{background:rgba(255,255,255,.16);color:#fff}
.hz-root .hz-close{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;color:rgba(245,246,248,.84);background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.11);box-shadow:inset 0 1px 0 rgba(255,255,255,.14);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);transition:background-color 140ms ease,color 140ms ease,transform 140ms ease}
.hz-root .hz-close:hover{background:rgba(38,40,48,.78);color:#fff}
.hz-root .hz-close:active{transform:scale(.94)}
.hz-head-year-short{display:none}
@container hz (max-width: 520px){
  .hz-head{font-size:clamp(15px,4cqw,19px)}
  .hz-head-right{gap:8px}
  .hz-head-year-full{display:none}
  .hz-head-year-short{display:inline}
  .hz-root .hz-ver button{padding:0 8px;font-size:11px}
}

.hz-transport{position:absolute;left:50%;bottom:clamp(14px,3cqh,28px);transform:translateX(-50%);display:flex;align-items:center;gap:10px;z-index:20}
.hz-root .hz-tbtn{position:relative;overflow:hidden;height:44px;padding:0 20px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;gap:7px;font-size:14px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;color:#F5F6F8;background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 10px 28px -10px rgba(0,0,0,.7);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);transition:background-color 160ms ease,transform 160ms ease,opacity 160ms ease}
@container hz (max-width: 360px){.hz-transport{gap:6px}.hz-root .hz-tbtn{height:40px;padding:0 13px;font-size:13px;gap:5px}}
@keyframes hzPillProg{from{transform:scale3d(0,1,1)}to{transform:scale3d(1,1,1)}}
.hz-pill-prog{position:absolute;inset:0;transform-origin:left center;transform:scale3d(0,1,1);opacity:.16;pointer-events:none;will-change:transform}
.hz-pill-prog.run{animation:hzPillProg var(--dur,7000ms) linear forwards}
.hz-pill-prog.hold{animation-play-state:paused}
.hz-root .hz-tbtn:hover{background:rgba(38,40,48,.72)}
.hz-root .hz-tbtn:active{transform:scale(.95)}
.hz-root .hz-tbtn:disabled{opacity:.36;cursor:default}
.hz-root .hz-tbtn:focus-visible,.hz-root .hz-ctl:focus-visible,.hz-root .hz-ver button:focus-visible,.hz-root .hz-close:focus-visible{outline:2px solid rgba(255,255,255,.7);outline-offset:2px}
.hz-ring-svg{position:absolute;inset:-1px;width:48px;height:48px;transform:rotate(-90deg);pointer-events:none}
.hz-ring{stroke-dasharray:100 100;stroke-dashoffset:100}
.hz-ring.run{animation:hzRing var(--dur,7000ms) linear forwards}
.hz-ring.done{stroke-dashoffset:0}
.hz-ring.hold{animation-play-state:paused}

.hz-pill{display:inline-flex;align-items:center;height:26px;padding:0 11px;border-radius:999px;background:rgba(19,20,24,.7);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px)}
.hz-pill .hz-mono{color:rgba(245,246,248,.86)}
.hz-root .hz-usage-cta{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 13px;border-radius:999px;font-size:12px;font-weight:500;letter-spacing:-.005em;color:#F5F6F8;background:rgba(16,185,129,.22);border:1px solid rgba(110,231,183,.38);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);transition:background-color 140ms ease,transform 140ms ease}
.hz-root .hz-usage-cta:hover{background:rgba(16,185,129,.34)}
.hz-root .hz-usage-cta:active{transform:scale(.97)}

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
.hz-ctl-grid{position:absolute;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;box-sizing:border-box}
.hz-ctl-grid .hz-ctl,.hz-ctl-grid .hz-themes{width:100%;height:40px;padding:0 10px;border-radius:12px}
.hz-ctl-grid .hz-themes{padding:3px}
.hz-root .hz-ctl{height:38px;padding:0 13px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;gap:8px;font-size:12.5px;font-weight:500;letter-spacing:-.005em;white-space:nowrap;color:rgba(245,246,248,.9);background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 10px 28px -12px rgba(0,0,0,.7);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);transition:background-color 160ms ease,transform 160ms ease}
.hz-root .hz-ctl:hover{background:rgba(38,40,48,.72)}
.hz-root .hz-ctl:active{transform:scale(.97)}
.hz-root .hz-ctl[aria-pressed="true"]{background:rgba(245,246,248,.92);color:#0B0C10;border-color:transparent}
.hz-themes{display:flex;height:38px;padding:3px;gap:2px;border-radius:12px;background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 10px 28px -12px rgba(0,0,0,.7);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%)}
.hz-root .hz-themes button{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:0 8px;border-radius:9px;font-size:11.5px;font-weight:500;color:rgba(245,246,248,.6);transition:background-color 160ms ease,color 160ms ease}
.hz-root .hz-themes button[aria-pressed="true"]{background:rgba(255,255,255,.14);color:#fff}
.hz-swatch{width:11px;height:11px;border-radius:50%;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}

.hz-sm{display:none}
@media (max-width:820px){
  .hz-lg{display:none}
  .hz-sm{display:inline}
}
@container hz (max-width: 420px){
  .hz-ctl-row{gap:6px;padding:0 12px}
  .hz-root .hz-ctl{padding:0 10px;gap:6px;font-size:12px}
  .hz-root .hz-themes button{padding:0 7px}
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

const CARD_ASPECT = { land: 1600 / 900, port: 900 / 1548 } as const;
const CTL_H = 38;
const TBTN = 48;

export function finaleLayout(v: Omit<Vp, "hy">) {
  const { w, h, m, portrait } = v;
  const insets = readMobileInsets();
  const bar = !portrait && w >= 820;
  const gap = Math.round(clamp(10, h * 0.018, 18));
  const transportBottom = insets.bottom > 0 ? insets.bottom + 14 : clamp(14, h * 0.03, 28);
  const headTop =
    insets.top > 0
      ? insets.top + 10
      : isElectron
        ? clamp(50, h * 0.056, 60)
        : clamp(16, h * 0.032, 34);
  const headH = portrait ? 30 : Math.max(clamp(14, w * 0.0125, 19), 28);
  const top = Math.round(headTop + headH + gap);
  const ctlGap = 10;
  const bottom = Math.round(transportBottom + (bar ? 44 + ctlGap : 40 * 2 + 8 + ctlGap + 4));
  const side = portrait ? 16 : m;
  const aspect = portrait ? CARD_ASPECT.port : CARD_ASPECT.land;
  const cw = Math.max(120, Math.floor(Math.min(w - 2 * side, (h - top - bottom) * aspect)));
  const ch = Math.round(cw / aspect);
  const cx = Math.round((w - cw) / 2);
  const cy = Math.round(top + (h - top - bottom - ch) / 2);
  const edge = Math.round(Math.max(side, Math.min(cx, w / 2 - 420)));
  return { bar, cw, ch, cx, cy, edge, ctlBottom: Math.round(transportBottom + (TBTN - CTL_H) / 2) };
}

export function horizonFor(beat: number, v: Omit<Vp, "hy">): number {
  const { h, portrait: p, top, hero, statement } = v;
  switch (beat) {
    case 0:
      return Math.round(p ? h * 0.6 : h * 0.665);
    case 1:
      return Math.round(Math.min(h * 0.74, h - 168));
    case 2:
      return Math.round(
        p ? h * 0.66 : Math.min(Math.max(h * 0.72, top + hero + statement * 2.2 + 120), h - 148),
      );
    case 3:
      return Math.round(h - (p ? 158 : 148));
    case 4:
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

export interface BeatProps {
  readonly model: WrappedStoryModel;
  readonly vp: Vp;
  readonly fontTick: number;
  readonly hideMoney: boolean;
  readonly onHold: (hold: boolean) => void;
  readonly onOpenUsage: () => void;
  readonly copy: WrappedCopy;
}

const TRUNK_START = [-0.02, 0.07, -0.02, 0.15, 0.24, -0.02, 0.11, -0.02] as const;
const TRUNK_END = [1.02, 0.94, 1.02, 0.87, 1.02, 0.8, 0.96, 1.02] as const;
const GROUP_JITTER = [0, 0.02, -0.015, 0.028, 0.01, -0.02, 0.014, -0.01] as const;

export interface FleetPeakNode {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly trunk: boolean;
  readonly delay: number;
}

export interface FleetGroup {
  readonly key: string;
  readonly trunk: string;
  readonly y: number;
  readonly yEnd: number;
  readonly branches: readonly {
    readonly key: string;
    readonly path: string;
    readonly delay: number;
  }[];
  readonly dots: readonly { readonly key: string; readonly x: number; readonly y: number }[];
  readonly peaks: readonly FleetPeakNode[];
}

export function buildFleet(
  groups: readonly number[],
  w: number,
  top: number,
  bottom: number,
  px: number,
  portrait: boolean,
): readonly FleetGroup[] {
  const safeGroups = groups.length > 0 ? groups : [0];
  const gapU = 0.8;
  const totalLines = safeGroups.reduce((sum, count) => sum + count + 1, 0);
  const totalUnits = Math.max(1, totalLines - 1 + (safeGroups.length - 1) * gapU);
  const pitch = totalLines <= 1 ? 0 : (bottom - top) / totalUnits;
  const cw = portrait ? 20 : clamp(26, w * 0.03, 52);
  const out: FleetGroup[] = [];
  let u = 0;
  let litIndex = 0;
  safeGroups.forEach((count, g) => {
    const yT =
      totalLines <= 1 ? Math.round((top + bottom) / 2) + 0.5 : Math.round(top + u * pitch) + 0.5;
    const xs = TRUNK_START[g % TRUNK_START.length]! * w;
    const xe = TRUNK_END[g % TRUNK_END.length]! * w;
    const jitter = GROUP_JITTER[g % GROUP_JITTER.length]! * w;
    const dots: { readonly key: string; readonly x: number; readonly y: number }[] = [];
    const peaks: FleetPeakNode[] = [
      { key: `p-${g}-t`, x: px, y: yT, trunk: true, delay: 1020 + litIndex++ * 34 },
    ];
    if (xs > 0) dots.push({ key: `d-${g}-s`, x: xs, y: yT });
    if (xe < w) dots.push({ key: `d-${g}-e`, x: xe, y: yT });
    const branches: { readonly key: string; readonly path: string; readonly delay: number }[] = [];
    let yEnd = yT;
    for (let k = 0; k < count; k++) {
      const yB = Math.round(top + (u + k + 1) * pitch) + 0.5;
      yEnd = yB;
      const xf = Math.round(px - w * (0.26 - 0.06 * k) + jitter);
      const runsOff = g === 0 && k === count - 1;
      const xm = Math.round(px + w * (0.1 + 0.07 * k) + jitter * 0.6);
      const fork = `M${xf},${yT} C${xf + cw / 2},${yT} ${xf + cw / 2},${yB} ${xf + cw},${yB}`;
      branches.push({
        key: `b-${g}-${k}`,
        path: runsOff
          ? `${fork} H${w * 1.02}`
          : `${fork} H${xm - cw} C${xm - cw / 2},${yB} ${xm - cw / 2},${yT} ${xm},${yT}`,
        delay: 420 + g * 50 + k * 40,
      });
      dots.push({ key: `d-${g}-f-${k}`, x: xf, y: yT });
      if (!runsOff) dots.push({ key: `d-${g}-m-${k}`, x: xm, y: yT });
      peaks.push({ key: `p-${g}-${k}`, x: px, y: yB, trunk: false, delay: 1020 + litIndex++ * 34 });
    }
    out.push({ key: `g-${g}`, trunk: `M${xs},${yT} H${xe}`, y: yT, yEnd, branches, dots, peaks });
    u += count + 1 + gapU;
  });
  return out;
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

function SceneSvg({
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
      nodes.push(<path key={key} d={p.d} fill={p.fill} />);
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
    <svg viewBox={`0 0 ${scene.W} ${scene.H}`} role="img" aria-label={label}>
      <defs>{defs}</defs>
      {nodes}
    </svg>
  );
}

export interface FinaleFinish<T extends string> {
  readonly id: T;
  readonly swatch: string;
}

export function FinaleStage<T extends string>({
  model,
  vp,
  scene,
  sceneId,
  radius,
  flat = false,
  hideMoney,
  setHideMoney,
  finish,
  finishes,
  finishLabel,
  setFinish,
  exportPng,
  copy,
  onBack,
  onReplay,
}: {
  readonly model: WrappedStoryModel;
  readonly vp: Vp;
  readonly scene: Scene;
  readonly sceneId: string;
  readonly radius: number;
  readonly flat?: boolean;
  readonly hideMoney: boolean;
  readonly setHideMoney: (next: boolean) => void;
  readonly finish: T;
  readonly finishes: readonly (FinaleFinish<T> & { readonly label: string })[];
  readonly finishLabel: string;
  readonly setFinish: (next: T) => void;
  readonly exportPng: () => Promise<Blob>;
  readonly copy: WrappedCopy;
  readonly onBack?: (() => void) | undefined;
  readonly onReplay?: (() => void) | undefined;
}) {
  const { w, portrait } = vp;
  const cardRef = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState<{ readonly k: "copy" | "save"; readonly ok: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const noteTimer = useRef(0);
  const { bar, cw, ch, cx, cy, edge, ctlBottom } = finaleLayout(vp);
  const hasMoney = model.costUsd > 0;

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
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = exportFilename(model.year);
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      flash("save", true);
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
  /* On a phone the four controls share one row. A longer language first drops the word from
     "Hide $", then shows Copy and Save as icons, so the row never runs off the screen. */
  const labelWidth = (label: string) => measure(label, 12, 500, false, -0.005);
  const control = (label: string | null) => (label === null ? 37 : 43 + labelWidth(label));
  const rowWidth = (hide: string, pair: boolean) =>
    (hasMoney ? control(hide) + 6 : 0) +
    60 +
    6 +
    control(pair ? copy.copyShort : null) +
    6 +
    control(pair ? copy.saveShort : null);
  const rowRoom = w - 24;
  const compact = bar
    ? 0
    : rowWidth(copy.hideMoney, true) <= rowRoom
      ? 0
      : rowWidth("$", true) <= rowRoom
        ? 1
        : 2;
  const hideBtn = hasMoney ? (
    <button
      type="button"
      className="hz-ctl"
      aria-label={copy.hideMoney}
      aria-pressed={hideMoney}
      onClick={() => setHideMoney(!hideMoney)}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M3 12s3.3-6 9-6 9 6 9 6-3.3 6-9 6-9-6-9-6Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="2.6" stroke="currentColor" strokeWidth="2" />
        {hideMoney ? (
          <path d="M4 4l16 16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        ) : null}
      </svg>
      {compact > 0 ? "$" : copy.hideMoney}
    </button>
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
    <button
      type="button"
      className="hz-ctl"
      aria-label={copy.copyImage}
      onClick={() => void copyCard()}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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
    </button>
  );
  const saveBtn = (
    <button type="button" className="hz-ctl" aria-label={copy.savePng} onClick={() => void save()}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14"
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
        <span>{copy.savePng}</span>
      ) : compact === 2 ? null : (
        <span>
          <span className="hz-sm">{copy.saveShort}</span>
          <span className="hz-lg">{copy.savePng}</span>
        </span>
      )}
    </button>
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
            {hideBtn}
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
          style={{ left: cx, width: cw, top: cy + ch + 10, ...d(620) }}
        >
          {hideBtn ?? <div />}
          {copyBtn}
          {saveBtn}
          <button type="button" className="hz-ctl" aria-label={copy.previous} onClick={onBack}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="m14.5 5-7 7 7 7"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>
              <T>Back</T>
            </span>
          </button>
          {finishBtn}
          <button type="button" className="hz-ctl" aria-label={copy.replay} onClick={onReplay}>
            <span>{copy.replay}</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 4.5v4.6h-4.6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      ) : (
        <div
          className="hz-ctl-row hz-fade"
          data-testid="hz-ctl-row"
          style={{ left: cx, width: cw, top: cy + ch + 12, ...d(620) }}
        >
          {hideBtn}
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

export function initialBeat(fallback = 0): number {
  if (typeof window === "undefined") return fallback;
  const raw = Number(new URLSearchParams(window.location.search).get("b"));
  return Number.isInteger(raw) && raw >= 1 && raw <= BEAT_COUNT
    ? raw - 1
    : clamp(0, fallback, LAST);
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
