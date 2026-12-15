/* oxlint-disable t3code/no-untranslated-copy, shadcn/no-unknown-classes, shadcn/no-raw-colors -- Faithful 1:1 Horizon Wrapped editorial canvas with bespoke obsidian light rig, SVG instruments, and fluid container sizing */

import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";

import type { CardTheme, ModelShare, Paint, Scene } from "./horizonCard";
import {
  DAY_HUE,
  DAY_HUE_BRIGHT,
  MONO,
  SANS,
  T3_BOX,
  T3_PATH,
  buildCard,
  buildFleetGroups,
  deriveCadence,
  deriveHourly,
  deriveModels,
  derivePeakAxis,
  deriveSoloShare,
  deriveValueMetrics,
  ensureHorizonFonts,
  eraLinesFor,
  exportFilename,
  exportHorizonCardPng,
  fit,
  formatDateRangeShort,
  formatDateWithYear,
  formatHourLabel,
  formatHoursHero,
  formatMinuteLabel,
  hatchPath,
  mixStops,
  timingCopyFor,
} from "./horizonCard";

export type WrappedVersion = "horizon" | "gabriel";

const EASE = "cubic-bezier(.22,1,.36,1)";
export const T3_VIEWBOX = `${T3_BOX.x} ${T3_BOX.y} ${T3_BOX.w} ${T3_BOX.h}`;
export const SPECTROGRAM_ROWS = [0, 1, 2, 3, 4, 5] as const;

interface BeatSpec {
  readonly id: string;
  readonly accent: string;
  readonly dur: number;
  readonly line: number;
}

const BEATS: readonly BeatSpec[] = [
  { id: "cover", accent: "#FF8A3D", dur: 6000, line: 0.34 },
  { id: "origin", accent: "#60A5FA", dur: 7000, line: 0.22 },
  { id: "value", accent: "#10B981", dur: 7500, line: 0.26 },
  { id: "fleet", accent: "#38BDF8", dur: 8000, line: 0.2 },
  { id: "time", accent: "#FB7185", dur: 7500, line: 0.26 },
  { id: "rhythm", accent: "#FBBF24", dur: 8000, line: 0.3 },
  { id: "models", accent: "#D97757", dur: 8000, line: 0 },
  { id: "finale", accent: "#E2E8F0", dur: 0, line: 0 },
];
const LAST = BEATS.length - 1;

interface Light {
  readonly x: number;
  readonly y: number;
  readonly rel?: boolean;
  readonly c: string;
  readonly o: number;
  readonly s: number;
}
interface Rig {
  readonly a: Light;
  readonly b: Light;
  readonly glow: { readonly x: number; readonly c: string; readonly o: number };
}

const RIGS: readonly Rig[] = [
  {
    a: { x: 15, y: 4, rel: true, c: "#FF8A3D", o: 0.62, s: 0.92 },
    b: { x: 82, y: 6, c: "#27407A", o: 0.5, s: 1 },
    glow: { x: 22, c: "#FF8A3D", o: 0.5 },
  },
  {
    a: { x: 74, y: 16, c: "#60A5FA", o: 0.42, s: 1 },
    b: { x: 10, y: 0, rel: true, c: "#E2E8F0", o: 0.16, s: 0.8 },
    glow: { x: 55, c: "#93C5FD", o: 0.22 },
  },
  {
    a: { x: 84, y: 20, c: "#10B981", o: 0.42, s: 1 },
    b: { x: 62, y: 8, rel: true, c: "#E8D59E", o: 0.16, s: 0.8 },
    glow: { x: 8, c: "#10B981", o: 0.42 },
  },
  {
    a: { x: 62, y: -22, rel: true, c: "#38BDF8", o: 0.3, s: 0.95 },
    b: { x: 8, y: 6, c: "#818CF8", o: 0.42, s: 1 },
    glow: { x: 62, c: "#38BDF8", o: 0.24 },
  },
  {
    a: { x: 86, y: 18, c: "#FB7185", o: 0.3, s: 0.95 },
    b: { x: 12, y: 10, c: "#CBD5E1", o: 0.16, s: 0.9 },
    glow: { x: 22, c: "#CBD5E1", o: 0.2 },
  },
  {
    a: { x: 75, y: 0, rel: true, c: "#EA580C", o: 0.5, s: 0.9 },
    b: { x: 16, y: 4, c: "#4C1D95", o: 0.72, s: 1.15 },
    glow: { x: 75, c: "#BE123C", o: 0.55 },
  },
  {
    a: { x: 20, y: 20, c: "#D97757", o: 0.46, s: 1 },
    b: { x: 90, y: 0, rel: true, c: "#4F46E5", o: 0.2, s: 0.8 },
    glow: { x: 26, c: "#D97757", o: 0.3 },
  },
  {
    a: { x: 26, y: 14, c: "#8FA6C8", o: 0.26, s: 1 },
    b: { x: 80, y: 88, c: "#FF8A3D", o: 0.14, s: 0.9 },
    glow: { x: 50, c: "#E2E8F0", o: 0.08 },
  },
];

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

.hz-beat{position:absolute;inset:0}
.hz-exit{animation:hzOut 240ms ease forwards;pointer-events:none}
.hz-abs{position:absolute}

.hz-mono{font-family:${MONO};font-feature-settings:normal;font-weight:500;text-transform:uppercase;letter-spacing:.1em;font-size:clamp(10.5px,.9cqw,14px);line-height:1;color:rgba(245,246,248,.56);white-space:nowrap}
.hz-mono b{font-weight:500;color:rgba(245,246,248,.92)}
.hz-copy{position:absolute;left:var(--hz-m);right:var(--hz-m);top:clamp(58px,12.5cqh,150px)}
.hz-hero{font-weight:600;letter-spacing:-.05em;line-height:1;font-size:clamp(84px,min(21cqw,33cqh),400px);white-space:nowrap}
.hz-headline{font-weight:600;letter-spacing:-.045em;line-height:1;font-size:clamp(52px,min(12.2cqw,25cqh),300px);white-space:nowrap}
.hz-statement{font-weight:500;letter-spacing:-.022em;line-height:1.14;font-size:clamp(19px,min(2.7cqw,4.6cqh),52px);color:rgba(245,246,248,.62);margin:0}
.hz-statement b{font-weight:500;color:#F5F6F8}
.hz-gap{margin-top:clamp(6px,1.6cqh,18px)}
@container hz (aspect-ratio < 1){
  .hz-copy{top:clamp(64px,12cqh,130px)}
  .hz-hero{font-size:clamp(76px,min(25cqw,15cqh),170px)}
  .hz-headline{font-size:clamp(52px,min(19.5cqw,11cqh),130px)}
  .hz-statement{font-size:clamp(18px,min(5.4cqw,3.4cqh),34px)}
}

.hz-mask{display:block;overflow:hidden;padding:.06em .1em .16em 0;margin:-.06em -.1em -.16em 0}
.hz-up{display:block;transform:translate3d(0,112%,0);animation:hzUp 900ms ${EASE} var(--d,0ms) forwards;will-change:transform}
.hz-fade{opacity:0;animation:hzFade 700ms ${EASE} var(--d,0ms) forwards}
.hz-in{opacity:0;animation:hzIn 600ms ease var(--d,0ms) forwards}
.hz-growx{transform:scaleX(0);transform-origin:left center;animation:hzGrowX 900ms ${EASE} var(--d,0ms) forwards}
.hz-growy{transform:scaleY(0);transform-origin:center bottom;animation:hzGrowY 900ms ${EASE} var(--d,0ms) forwards}
.hz-wipe{clip-path:inset(0 100% 0 0);animation:hzWipe 1100ms ${EASE} var(--d,0ms) forwards}
.hz-pop{opacity:0;transform:scale(.4);animation:hzPop 420ms ${EASE} var(--d,0ms) forwards}
.hz-draw{stroke-dasharray:1;stroke-dashoffset:1;animation:hzDraw 1000ms ${EASE} var(--d,0ms) forwards}
.hz-lit{opacity:0;animation:hzLit 380ms ease-out var(--d,0ms) forwards}
.hz-scan{transform:translate3d(var(--from,-40cqw),0,0);opacity:0;animation:hzScan 820ms ${EASE} var(--d,0ms) forwards}
.hz-ink{display:inline-block;padding:.05em .07em .16em 0;margin:-.05em -.07em -.16em 0;background-clip:text;-webkit-background-clip:text;color:transparent;-webkit-text-fill-color:transparent}

@keyframes hzUp{to{transform:translate3d(0,0,0)}}
@keyframes hzFade{from{opacity:0;transform:translate3d(0,10px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
@keyframes hzIn{to{opacity:1}}
@keyframes hzOut{to{opacity:0}}
@keyframes hzGrowX{to{transform:scaleX(1)}}
@keyframes hzGrowY{to{transform:scaleY(1)}}
@keyframes hzWipe{to{clip-path:inset(0 0 0 0)}}
@keyframes hzPop{to{opacity:1;transform:scale(1)}}
@keyframes hzDraw{to{stroke-dashoffset:0}}
@keyframes hzLit{to{opacity:1}}
@keyframes hzScan{from{opacity:0}30%{opacity:1}to{opacity:1;transform:translate3d(0,0,0)}}
@keyframes hzRing{from{stroke-dashoffset:100}to{stroke-dashoffset:0}}
@keyframes hzCard{from{opacity:0;transform:translate3d(0,26px,0) scale(.965)}to{opacity:1;transform:translate3d(0,0,0) scale(1)}}

.hz-head{position:absolute;left:var(--hz-m);right:var(--hz-m);top:clamp(16px,3.2cqh,34px);display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:clamp(14px,1.25cqw,19px);font-weight:500;letter-spacing:-.015em;line-height:1;white-space:nowrap;z-index:25;pointer-events:none}
.hz-head.electron{top:clamp(38px,4.4cqh,46px)}
.hz-brand{display:flex;align-items:baseline;gap:.34em;font-size:clamp(19px,1.9cqw,28px);font-weight:600;letter-spacing:-.025em}
.hz-brand svg{height:.86em;width:auto;overflow:visible;flex:none}
.hz-head-right{display:flex;align-items:center;gap:12px;pointer-events:auto}
.hz-head.static .hz-head-right{pointer-events:none}
.hz-ver{display:inline-flex;align-items:center;height:28px;padding:3px;gap:2px;border-radius:999px;background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.11);box-shadow:inset 0 1px 0 rgba(255,255,255,.14);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%)}
.hz-root .hz-ver button{height:20px;padding:0 9px;border-radius:999px;display:inline-flex;align-items:center;font-size:11.5px;font-weight:500;letter-spacing:-.005em;line-height:1;color:rgba(245,246,248,.62);transition:background-color 140ms ease,color 140ms ease}
.hz-root .hz-ver button:hover{color:#fff}
.hz-root .hz-ver button[aria-pressed="true"]{background:rgba(255,255,255,.16);color:#fff}
.hz-root .hz-close{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;color:rgba(245,246,248,.84);background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.11);box-shadow:inset 0 1px 0 rgba(255,255,255,.14);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);transition:background-color 140ms ease,color 140ms ease,transform 140ms ease}
.hz-root .hz-close:hover{background:rgba(38,40,48,.78);color:#fff}
.hz-root .hz-close:active{transform:scale(.94)}
.hz-head-year-short{display:none}
@container hz (max-width: 520px){
  .hz-brand{font-size:clamp(16px,4.2cqw,20px)}
  .hz-head-right{gap:8px}
  .hz-head-year-full{display:none}
  .hz-head-year-short{display:inline}
  .hz-root .hz-ver button{padding:0 8px;font-size:11px}
}

.hz-transport{position:absolute;left:50%;bottom:clamp(14px,3cqh,28px);transform:translateX(-50%);display:flex;align-items:center;gap:14px;z-index:20}
.hz-root .hz-tbtn{position:relative;width:48px;height:48px;border-radius:50%;display:grid;place-items:center;color:#F5F6F8;background:rgba(19,20,24,.62);border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 10px 28px -10px rgba(0,0,0,.7);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);transition:background-color 160ms ease,transform 160ms ease,opacity 160ms ease}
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
.hz-card-wrap{position:absolute;animation:hzCard 900ms ${EASE} 140ms both}
.hz-card{position:relative;overflow:hidden;transition:transform 220ms ease-out;will-change:transform;box-shadow:0 50px 120px -40px rgba(0,0,0,.85),0 18px 40px -18px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.09)}
.hz-card svg{width:100%;height:100%}
.hz-card-sheen{position:absolute;inset:0;pointer-events:none;background:radial-gradient(520px circle at var(--px,30%) var(--py,0%),rgba(255,255,255,.07),transparent 62%)}
.hz-ctl-row{position:absolute;display:flex;align-items:center;justify-content:center;gap:8px;box-sizing:border-box}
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

export function metrics(w: number, h: number): Omit<Vp, "hy"> {
  const portrait = w < h;
  return {
    w,
    h,
    portrait,
    m: clamp(24, w * 0.044, 88),
    top: portrait ? clamp(64, h * 0.12, 130) : clamp(58, h * 0.125, 150),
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
  const bar = !portrait && w >= 820;
  const gap = Math.round(clamp(10, h * 0.018, 18));
  const transportBottom = clamp(14, h * 0.03, 28);
  const headTop = isElectron ? clamp(38, h * 0.044, 46) : clamp(16, h * 0.032, 34);
  const headH = portrait ? 30 : Math.max(clamp(14, w * 0.0125, 19), 28);
  const top = Math.round(headTop + headH + gap);
  const bottom = Math.round(transportBottom + TBTN + gap + (bar ? 0 : CTL_H + 10));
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
      return Math.round(Math.min(h * 0.76, h - 170));
    case 2:
      return Math.round(
        p ? h * 0.66 : Math.min(Math.max(h * 0.72, top + hero + statement * 2.4 + 120), h - 140),
      );
    case 3:
      return Math.round(h - (p ? 154 : 128));
    case 4:
      return Math.round(Math.min(Math.max(h * 0.74, top + hero + statement * 1.4 + 150), h - 140));
    case 5:
      return Math.round(h - 190);
    case 6:
      return Math.round(p ? h * 0.64 : Math.min(h * 0.745, h - 170));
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
}

/* ───────────────────────── 01 · Cover ───────────────────────── */

function CoverBeat({ model, vp }: BeatProps) {
  const { w, h, m, portrait, hy } = vp;
  const markH = Math.round(portrait ? Math.min(w * 0.46, h * 0.26) : Math.min(h * 0.34, w * 0.2));
  const markW = Math.round((markH * T3_BOX.w) / T3_BOX.h);
  const title = portrait ? clamp(22, w * 0.074, 34) : clamp(24, Math.min(w * 0.036, h * 0.06), 64);
  const gap = Math.round(markH * 0.1);
  const reflH = Math.round(markH * 0.62);
  const rangeStr = formatDateRangeShort(model.firstDay, model.lastDay, model.year);

  return (
    <>
      <div
        className="hz-abs"
        style={{
          left: m,
          top: hy - markH - gap - title * 1.16,
          fontSize: title,
          fontWeight: 500,
          letterSpacing: "-0.028em",
          lineHeight: 1,
          whiteSpace: "nowrap",
        }}
      >
        <Mask ms={140}>
          Code Wrapped <span style={{ color: "rgba(255,214,184,0.72)" }}>{model.year}</span>
        </Mask>
      </div>

      <div
        className="hz-abs"
        style={{
          left: m,
          top: hy - markH - 12,
          width: markW + 12,
          height: markH + 12,
          overflow: "hidden",
        }}
      >
        <svg
          className="hz-up"
          style={{ position: "absolute", left: 0, bottom: 0, overflow: "visible", ...d(220) }}
          width={markW}
          height={markH}
          viewBox={T3_VIEWBOX}
          role="img"
          aria-label="T3"
        >
          <defs>
            <linearGradient
              id="hzCoverInk"
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1="37"
              x2="0"
              y2="93"
            >
              <stop offset="0" stopColor="#FFFFFF" />
              <stop offset="0.6" stopColor="#FFF4EA" />
              <stop offset="1" stopColor="#FFC59A" />
            </linearGradient>
          </defs>
          <path d={T3_PATH} fill="url(#hzCoverInk)" />
        </svg>
      </div>

      <svg
        className="hz-abs hz-in"
        style={{ left: m, top: hy + 1, ...d(760) }}
        width={markW}
        height={reflH}
        viewBox={`${T3_BOX.x} 93 ${T3_BOX.w} ${(T3_BOX.h * reflH) / markH}`}
        aria-hidden="true"
      >
        <defs>
          <linearGradient
            id="hzCoverRefl"
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="93"
            x2="0"
            y2="60"
          >
            <stop offset="0" stopColor="#FFB27A" stopOpacity="0.26" />
            <stop offset="0.5" stopColor="#FFB27A" stopOpacity="0.07" />
            <stop offset="1" stopColor="#FFB27A" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={T3_PATH} fill="url(#hzCoverRefl)" transform="translate(0 186) scale(1 -1)" />
      </svg>

      <div
        className="hz-abs hz-mono hz-fade"
        style={
          portrait
            ? { left: m, top: Math.min(hy + reflH + 6, h - 108), ...d(520) }
            : { right: m, top: hy + 18, ...d(520) }
        }
      >
        {rangeStr}
      </div>
    </>
  );
}

/* ───────────────────────── 02 · Origin ───────────────────────── */

export function filterMonthLabels(
  monthStarts: readonly (readonly [number, string])[],
  pitch: number,
  portrait: boolean,
): readonly (readonly [number, string])[] {
  const out: (readonly [number, string])[] = [];
  const minSpacing = portrait ? 42 : 46;
  let lastX = -Infinity;
  for (const entry of monthStarts) {
    const x = Math.round(entry[0] * pitch);
    if (x - lastX >= minSpacing) {
      out.push(entry);
      lastX = x;
    }
  }
  return out;
}

function OriginBeat({ model, vp }: BeatProps) {
  const { w, h, m, portrait, hy, top, headline, statement } = vp;
  const cadence = deriveCadence(model);
  const era = eraLinesFor(model.era, model.year);
  const copyBottom = top + headline * (portrait ? 2 : 1) + statement * 1.5 + 18;
  const maxH = Math.round(
    clamp(60, Math.min(portrait ? h * 0.2 : h * 0.25, hy - copyBottom - 28), 260),
  );
  const pitch = w / Math.max(1, cadence.v.length);
  const nw = pitch > 10 ? 3 : pitch > 4 ? 2 : 1;
  const visibleMonths = filterMonthLabels(cadence.monthStarts, pitch, portrait);

  const startLabel = formatDateWithYear(model.firstDay, model.year);
  const endLabel = formatDateWithYear(model.lastDay, model.year);
  const spanLabel = `${cadence.dayCount} ${cadence.dayCount === 1 ? "day" : "days"}`;
  const footerMonoStyle: CSSProperties | undefined = portrait
    ? { fontSize: "10px", letterSpacing: "0.06em" }
    : undefined;

  return (
    <>
      <div className="hz-copy">
        {portrait ? (
          <div className="hz-headline">
            <Mask ms={140}>{era.line1}</Mask>
            <Mask ms={210}>
              <span
                className="hz-ink"
                style={{
                  backgroundImage: "linear-gradient(100deg,#FFFFFF 0%,#E2E8F0 40%,#60A5FA 100%)",
                }}
              >
                {era.line2}
              </span>
            </Mask>
          </div>
        ) : (
          <div className="hz-headline">
            <Mask ms={140}>
              {era.line1}{" "}
              <span
                className="hz-ink"
                style={{
                  backgroundImage: "linear-gradient(100deg,#FFFFFF 0%,#E2E8F0 40%,#60A5FA 100%)",
                }}
              >
                {era.line2}
              </span>
            </Mask>
          </div>
        )}
        <p
          className="hz-statement hz-gap hz-fade"
          style={{
            fontSize: portrait
              ? "clamp(19px, 5.4cqw, 28px)"
              : "clamp(26px, min(3cqw, 4.6cqh), 48px)",
            marginTop: "clamp(14px, 2.2cqh, 28px)",
            ...d(320),
          }}
        >
          <b>{model.threads.toLocaleString("en-US")}</b>{" "}
          {model.threads === 1 ? "thread" : "threads"} ·{" "}
          <b>{model.prompts.toLocaleString("en-US")}</b>{" "}
          {model.prompts === 1 ? "prompt" : "prompts"}.
        </p>
      </div>

      <div
        className="hz-abs hz-growy"
        style={{ left: 0, top: hy - maxH, width: w, height: maxH, ...d(380) }}
      >
        <div className="hz-wipe" style={d(380)}>
          <svg width={w} height={maxH} viewBox={`0 0 ${w} ${maxH}`} aria-hidden="true">
            <defs>
              <linearGradient id="hzNeedle" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="#E2E8F0" stopOpacity="0.95" />
                <stop offset="1" stopColor="#E2E8F0" stopOpacity="0.12" />
              </linearGradient>
              <linearGradient id="hzNeedleTop" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="#93C5FD" />
                <stop offset="1" stopColor="#60A5FA" stopOpacity="0.2" />
              </linearGradient>
            </defs>
            {cadence.v.map((v, i) => {
              const hh = Math.max(3, Math.round(v * maxH));
              const x = Math.round((i + 0.5) * pitch - nw / 2);
              const hot = cadence.top.has(i);
              const dayKey = cadence.days[i] ?? `x-${x}`;
              return (
                <rect
                  key={dayKey}
                  x={x}
                  y={maxH - hh}
                  width={nw}
                  height={hh}
                  fill={hot ? "url(#hzNeedleTop)" : "url(#hzNeedle)"}
                  opacity={hot ? 1 : 0.3 + v * 0.6}
                  shapeRendering="crispEdges"
                />
              );
            })}
            {cadence.v.map((v, i) =>
              cadence.top.has(i) ? (
                <circle
                  key={`c-${cadence.days[i] ?? i}`}
                  cx={Math.round((i + 0.5) * pitch - nw / 2) + nw / 2}
                  cy={maxH - Math.max(3, Math.round(v * maxH))}
                  r={portrait ? 1.6 : 2.6}
                  fill="#BFDBFE"
                />
              ) : null,
            )}
          </svg>
        </div>
      </div>

      <svg
        className="hz-abs hz-in"
        style={{ left: 0, top: hy, ...d(700) }}
        width={w}
        height={10}
        aria-hidden="true"
      >
        {cadence.monthStarts.map(([i, label]) => (
          <rect
            key={`tick-${i}-${label}`}
            x={Math.round(i * pitch)}
            y={0}
            width={1}
            height={8}
            fill="rgba(255,255,255,0.4)"
          />
        ))}
      </svg>
      {visibleMonths.map(([i, label]) => {
        const x = Math.round(i * pitch);
        const flip = x + 48 > w - 8;
        return (
          <div
            key={`${i}-${label}`}
            className="hz-abs hz-mono hz-in"
            style={{
              left: flip ? x - 6 : x + 7,
              top: hy + 9,
              transform: flip ? "translateX(-100%)" : "none",
              ...d(760),
            }}
          >
            {label}
          </div>
        );
      })}

      <div
        className="hz-abs hz-fade"
        style={{
          left: m,
          right: m,
          top: hy + 40,
          display: "flex",
          alignItems: "center",
          gap: portrait ? 8 : 14,
          ...d(820),
        }}
      >
        <span className="hz-mono" style={footerMonoStyle}>
          <b>{startLabel}</b>
        </span>
        <span style={{ flex: 1, height: 1, background: "rgba(255,255,255,0.14)" }} />
        <span className="hz-mono" style={{ color: "#93C5FD", ...footerMonoStyle }}>
          {spanLabel}
        </span>
        <span style={{ flex: 1, height: 1, background: "rgba(255,255,255,0.14)" }} />
        <span className="hz-mono" style={footerMonoStyle}>
          <b>{endLabel}</b>
        </span>
      </div>
    </>
  );
}

/* ───────────────────────── 03 · API Value ───────────────────────── */

const VALUE_INK = "linear-gradient(102deg,#F2FFF9 0%,#A7F3D0 30%,#34D399 58%,#E8D59E 94%)";

function ValueBeat({ model, vp, hideMoney, onOpenUsage }: BeatProps) {
  const { w, h, m, portrait, hy, hero } = vp;
  const val = deriveValueMetrics(model, hideMoney);
  const spanDays = Math.max(1, model.dailyBars.length || model.activeDays);
  const vw = Math.round(w - m * 2);
  const vh = portrait ? 114 : Math.round(clamp(84, h * 0.115, 118));
  const solid = Math.max(8, Math.round(vw * val.billedShare));
  const step = portrait ? 2 : 1;
  const ticks: number[] = [];
  for (let p = 0; p <= 100; p += step) ticks.push(p);
  const labelSize = portrait ? "clamp(10px, 2.7cqw, 12.5px)" : "clamp(14px, 1.2cqw, 18px)";
  const labelTrack = portrait ? "0.06em" : undefined;
  const fittedPortraitHero = portrait ? fit(val.heroText, hero, 600, false, -0.05, vw) : undefined;

  return (
    <>
      <div className="hz-copy">
        <div
          className="hz-hero"
          style={
            fittedPortraitHero && fittedPortraitHero < hero
              ? { fontSize: fittedPortraitHero }
              : undefined
          }
        >
          <Mask ms={140}>
            <span className="hz-ink" style={{ backgroundImage: VALUE_INK }}>
              {val.heroText}
            </span>
          </Mask>
        </div>
        <p className="hz-statement hz-gap hz-fade" style={d(300)}>
          {!val.effectiveHideMoney ? (
            <>
              of API work, for <b>{val.tokensStr}</b> tokens.
            </>
          ) : val.hasTokens ? (
            val.cacheHitPct > 0 ? (
              <>
                tokens processed · <b>{val.cacheHitPct}%</b> cache hit rate
              </>
            ) : (
              <>
                tokens processed across <b>{model.prompts.toLocaleString("en-US")}</b> prompts.
              </>
            )
          ) : (
            <>
              prompts sent across <b>{model.threads.toLocaleString("en-US")}</b> threads.
            </>
          )}
        </p>
        {model.needsUsageAccess ? (
          <div className="hz-fade" style={{ marginTop: portrait ? 12 : 16, ...d(420) }}>
            <button type="button" className="hz-usage-cta" onClick={onOpenUsage}>
              Connect usage
            </button>
          </div>
        ) : null}
      </div>

      <div
        className="hz-abs hz-fade"
        style={{
          left: m,
          right: m,
          top: hy - vh - (portrait ? 30 : 34),
          display: "flex",
          justifyContent: "space-between",
          gap: 10,
          ...d(900),
        }}
      >
        <span
          className="hz-mono"
          style={{ fontSize: labelSize, letterSpacing: labelTrack, color: "#6EE7B7" }}
        >
          {!val.effectiveHideMoney
            ? `${val.costStr} API value`
            : val.hasTokens
              ? "Fresh tokens"
              : `${model.threads.toLocaleString("en-US")} threads`}
        </span>
        <span
          className="hz-mono"
          style={{
            fontSize: labelSize,
            letterSpacing: labelTrack,
            color: "rgba(245,246,248,0.72)",
            textAlign: "right",
          }}
        >
          {!val.effectiveHideMoney
            ? `${val.uncachedStr} uncached footprint`
            : val.hasTokens
              ? "Full token footprint"
              : `${model.runs.toLocaleString("en-US")} runs`}
        </span>
      </div>

      <div className="hz-abs" style={{ left: m, top: hy - vh, width: vw, height: vh }}>
        <div className="hz-vessel-glass hz-growx" style={d(380)} />
        <div className="hz-vessel-hatch hz-in" style={{ left: solid, ...d(980) }} />
        <div className="hz-vessel-solid hz-growx" style={{ width: solid, ...d(700) }} />
        <div className="hz-vessel-ticks hz-in" style={d(860)}>
          <svg width={vw} height={vh} viewBox={`0 0 ${vw} ${vh}`} aria-hidden="true">
            {ticks.map((p) => {
              const x = Math.min(vw - 1, Math.round((p / 100) * (vw - 1)));
              const major = p % 10 === 0;
              const len = major ? 18 : p % 5 === 0 ? 11 : 6;
              const onSolid = x < solid;
              return (
                <rect
                  key={p}
                  x={x}
                  y={1}
                  width={1}
                  height={len}
                  fill={onSolid ? "rgba(4,60,44,0.5)" : `rgba(255,255,255,${major ? 0.36 : 0.16})`}
                />
              );
            })}
          </svg>
        </div>
      </div>

      <div
        className="hz-abs hz-fade"
        style={{
          left: m,
          right: m,
          top: hy + 20,
          display: "flex",
          justifyContent: "space-between",
          gap: 10,
          ...d(1040),
        }}
      >
        <span
          className="hz-mono"
          style={{ fontSize: labelSize, letterSpacing: labelTrack, color: "#6EE7B7" }}
        >
          {val.hasMoney || val.hasTokens ? `${val.billedPctStr}%` : `${model.activeDays}d`}
        </span>
        <span
          className="hz-mono"
          style={{
            fontSize: labelSize,
            letterSpacing: labelTrack,
            color: "rgba(245,246,248,0.78)",
            textAlign: "right",
          }}
        >
          {!val.effectiveHideMoney ? (
            val.savingsUsd > 0 ? (
              <>
                <b>{val.savingsStr}</b> never billed · {val.cacheHitPct}% cache
                {portrait ? "" : " hits"}
              </>
            ) : (
              <>
                <b>{val.tokensStr}</b> tokens processed · BYO sub
              </>
            )
          ) : val.hasTokens && val.cacheHitPct > 0 ? (
            <>
              <b>{val.cachedPctStr}%</b> served from prompt cache
            </>
          ) : (
            <>
              BYO subscription · <b>{spanDays}</b> {spanDays === 1 ? "day" : "days"}
            </>
          )}
        </span>
      </div>
    </>
  );
}

/* ───────────────────────── 04 · Peak Fleet ───────────────────────── */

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

function FleetBeat({ model, vp, onHold }: BeatProps) {
  const { w, m, portrait, hy, top, hero, statement } = vp;
  const [active, setActive] = useState<number | null>(null);
  const peakAgents = Math.max(1, model.peakConcurrentAgents);
  const peakThreads = Math.max(1, model.peakConcurrentThreads);
  const peakSubagents = Math.max(0, model.peakConcurrentSubagents);
  const groups = buildFleetGroups(peakThreads, peakSubagents, 6);
  const copyBottom = top + hero + (portrait ? statement * 1.3 + 12 : 0);
  const lanesTop = Math.round(copyBottom + (portrait ? 60 : 8));
  const lanesBottom = hy - 20;
  const px = Math.round(w * (portrait ? 0.58 : 0.62)) + 0.5;
  const fleet = buildFleet(groups, w, lanesTop, lanesBottom, px, portrait);
  const totalSlots = Math.max(4, groups.reduce((acc, c) => acc + c + 1, 0) + groups.length);
  const pitch = (lanesBottom - lanesTop) / totalSlots;
  const scanTop = lanesTop - 14;
  const peakAxis = derivePeakAxis(model, px, w);
  const visibleAxis = peakAxis.ticks.filter(([x, , peak], idx) => {
    if (peak) return true;
    if (portrait && idx === 0) return false;
    if (x < m + 28 || x > w - m - 28) return false;
    return Math.abs(x - px) >= (portrait ? 66 : 58);
  });
  const pillW = portrait ? 204 : 228;

  return (
    <>
      <div className="hz-copy">
        {portrait ? (
          <>
            <div className="hz-hero">
              <Mask ms={140}>{peakAgents}</Mask>
            </div>
            <p className="hz-statement hz-fade" style={{ marginTop: 4, ...d(300) }}>
              {peakAgents === 1 ? "agent at a time." : "agents at once."}
            </p>
          </>
        ) : (
          <Mask ms={140}>
            <span className="hz-hero">{peakAgents}</span>
            <span
              className="hz-statement hz-fade"
              style={{ display: "inline-block", marginLeft: "0.6em", ...d(420) }}
            >
              {peakAgents === 1 ? "agent at a time." : "agents at once."}
            </span>
          </Mask>
        )}
      </div>

      <svg
        className="hz-abs"
        style={{ left: 0, top: 0, overflow: "visible" }}
        width={w}
        height={hy}
        viewBox={`0 0 ${w} ${hy}`}
        onPointerEnter={() => onHold(true)}
        onPointerLeave={() => {
          onHold(false);
          setActive(null);
        }}
      >
        <defs>
          <linearGradient
            id="hzScan"
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1={scanTop}
            x2="0"
            y2={hy}
          >
            <stop offset="0" stopColor="#E0F2FE" stopOpacity="0.95" />
            <stop offset="1" stopColor="#38BDF8" stopOpacity="0.25" />
          </linearGradient>
          <filter id="hzGlow" x="-200%" y="-200%" width="500%" height="500%">
            <feGaussianBlur stdDeviation="4" />
          </filter>
        </defs>

        {fleet.map((g, gi) => (
          <g
            key={g.key}
            style={{
              opacity: active === null || active === gi ? 1 : 0.2,
              transition: "opacity 200ms ease",
            }}
          >
            {g.branches.map((branch) => (
              <path
                key={branch.key}
                className="hz-draw"
                d={branch.path}
                pathLength={1}
                fill="none"
                stroke="#818CF8"
                strokeWidth={active === gi ? 1.75 : 1.25}
                strokeLinecap="round"
                style={d(branch.delay)}
              />
            ))}
            <path
              className="hz-draw"
              d={g.trunk}
              pathLength={1}
              fill="none"
              stroke="#38BDF8"
              strokeWidth={active === gi ? 2.5 : 2}
              style={d(320 + gi * 50)}
            />
            {g.dots.map((dot) => (
              <circle
                key={dot.key}
                className="hz-in"
                cx={dot.x}
                cy={dot.y}
                r={portrait ? 2 : 2.5}
                fill="#07080B"
                stroke="#38BDF8"
                strokeWidth="1.5"
                style={d(900 + gi * 40)}
              />
            ))}
          </g>
        ))}

        <g className="hz-scan" style={{ ...cssVars({ "--from": `${-px}px` }), ...d(420) }}>
          <rect x={px - 0.5} y={scanTop} width={1} height={hy - scanTop} fill="url(#hzScan)" />
        </g>

        {fleet.map((g, gi) =>
          g.peaks.map((peak) => {
            const color = peak.trunk ? "#7DD3FC" : "#A5B4FC";
            return (
              <g
                key={peak.key}
                className="hz-lit"
                style={{
                  ...d(peak.delay),
                  ...(active !== null && active !== gi ? { filter: "opacity(0.25)" } : {}),
                }}
              >
                <circle
                  cx={peak.x}
                  cy={peak.y}
                  r={peak.trunk ? 7 : 5.5}
                  fill={color}
                  opacity="0.55"
                  filter="url(#hzGlow)"
                />
                <circle cx={peak.x} cy={peak.y} r={peak.trunk ? 3.6 : 2.8} fill="#FFFFFF" />
                <circle
                  cx={peak.x}
                  cy={peak.y}
                  r={peak.trunk ? 5.6 : 4.6}
                  fill="none"
                  stroke={color}
                  strokeWidth="1"
                  opacity="0.8"
                />
              </g>
            );
          }),
        )}

        {fleet.map((g, gi) => (
          <rect
            key={`hit-${g.key}`}
            x={0}
            y={g.y - pitch * 0.6}
            width={w}
            height={g.yEnd - g.y + pitch * 1.2}
            fill="transparent"
            style={{ cursor: "pointer" }}
            onPointerEnter={(e: ReactPointerEvent<SVGRectElement>) => {
              if (e.pointerType === "mouse") setActive(gi);
            }}
            onClick={() => setActive((cur) => (cur === gi ? null : gi))}
          />
        ))}
      </svg>

      <div
        className="hz-abs hz-fade"
        style={{
          left: clamp(m, px - pillW / 2, w - m - pillW),
          top: scanTop - 30,
          width: pillW,
          display: "flex",
          justifyContent: "center",
          ...d(1100),
        }}
      >
        <span className="hz-pill">
          <span className="hz-mono">{peakAxis.pillLabel}</span>
        </span>
      </div>

      <svg
        className="hz-abs hz-in"
        style={{ left: 0, top: hy, ...d(800) }}
        width={w}
        height={8}
        aria-hidden="true"
      >
        {visibleAxis.map(([x, label, peak]) => (
          <rect
            key={`ax-${x}-${label}`}
            x={x}
            y={0}
            width={1}
            height={7}
            fill={peak ? "#7DD3FC" : "rgba(255,255,255,0.36)"}
          />
        ))}
      </svg>
      {visibleAxis.map(([x, label, peak]) => (
        <div
          key={`${x}-${label}`}
          className="hz-abs hz-mono hz-in"
          style={{
            left: x,
            top: hy + 12,
            transform: "translateX(-50%)",
            color: peak ? "#7DD3FC" : undefined,
            ...d(860),
          }}
        >
          {label}
        </div>
      ))}

      <div
        className="hz-abs hz-fade"
        style={{
          left: m,
          top: hy + 38,
          display: "flex",
          alignItems: "center",
          gap: 10,
          ...d(1000),
        }}
      >
        {active === null ? (
          <>
            <span style={{ width: 18, height: 2, background: "#38BDF8" }} />
            <span className="hz-mono">
              <b>{String(peakThreads).padStart(2, "0")}</b>{" "}
              {peakThreads === 1 ? "thread" : "threads"}
            </span>
            {peakSubagents > 0 ? (
              <>
                <span className="hz-mono" style={{ opacity: 0.5 }}>
                  ·
                </span>
                <span style={{ width: 18, height: 1.25, background: "#818CF8" }} />
                <span className="hz-mono">
                  <b>{String(peakSubagents).padStart(2, "0")}</b>{" "}
                  {peakSubagents === 1 ? "subagent" : "subagents"}
                </span>
              </>
            ) : null}
          </>
        ) : (
          <>
            <span style={{ width: 18, height: 2, background: "#38BDF8" }} />
            <span className="hz-mono">
              <b>Thread {String(active + 1).padStart(2, "0")}</b>
            </span>
            <span className="hz-mono" style={{ opacity: 0.5 }}>
              ·
            </span>
            <span style={{ width: 18, height: 1.25, background: "#818CF8" }} />
            <span className="hz-mono">
              <b>{String(groups[active] ?? 0).padStart(2, "0")}</b>{" "}
              {groups[active] === 1 ? "subagent" : "subagents"}
            </span>
          </>
        )}
      </div>
    </>
  );
}

/* ───────────────────────── 05 · Agent Time ───────────────────────── */

function TimeBeat({ model, vp }: BeatProps) {
  const { w, h, m, portrait, hy, top, hero, statement } = vp;
  const heroInfo = formatHoursHero(model.activeAgentSeconds);
  const soloInfo = deriveSoloShare(model.longestTurnSeconds);
  const stops = Math.max(0, model.interruptedRuns);
  const dotCount = Math.min(stops, 200);
  const dotIds = Array.from({ length: dotCount }, (_, idx) => idx);

  const rw = Math.round(w - m * 2);
  const seg = Math.round(rw * soloInfo.share);
  const sub = portrait ? 2 : 4;
  const ticks: number[] = [];
  for (let i = 0; i <= 24 * sub; i++) ticks.push(i);

  const big = portrait ? clamp(44, w * 0.13, 68) : clamp(64, Math.min(w * 0.072, h * 0.125), 132);
  const solo = portrait ? clamp(34, w * 0.095, 50) : clamp(44, Math.min(w * 0.052, h * 0.088), 86);
  const labelSize = portrait ? "clamp(11px, 2.9cqw, 14px)" : "clamp(14px, 1.15cqw, 17px)";
  const copyBottom = top + hero + statement * 1.3 + 14;

  const cols = portrait ? 20 : 18;
  let gap = portrait ? 4 : w > 1700 ? 8 : 7;
  const maxMatrixW = portrait ? rw : Math.min(w * 0.4, rw * 0.43);
  let cell = Math.max(8, Math.floor((maxMatrixW + gap) / cols) - gap);
  if (portrait && dotCount > 0) {
    const rows = Math.ceil(dotCount / cols);
    const matrixTop = Math.round(copyBottom + 20);
    const soloTop = hy - 40 - solo - 28;
    const availGridH = Math.max(36, soloTop - matrixTop - big - Math.round(big * 0.24) - 18);
    const maxCellByH = Math.floor((availGridH + gap) / rows) - gap;
    if (maxCellByH < cell) {
      gap = 3;
      cell = Math.max(5, Math.floor((availGridH + gap) / rows) - gap);
    }
  }
  const matrixW = cols * (cell + gap) - gap;

  return (
    <>
      <div className="hz-copy">
        <div className="hz-hero">
          <Mask ms={140}>{heroInfo.text}</Mask>
        </div>
        <p className="hz-statement hz-gap hz-fade" style={d(300)}>
          worked autonomously.
        </p>
      </div>

      <div
        className="hz-abs"
        style={
          portrait
            ? { left: m, top: Math.round(copyBottom + 20), width: matrixW }
            : { right: m, top: Math.round(top + hero * 0.06), width: matrixW }
        }
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: "0.9em" }}>
          <span
            className="hz-fade"
            style={{
              fontSize: big,
              fontWeight: 600,
              letterSpacing: "-0.045em",
              lineHeight: 1,
              color: "#FDA4AF",
              ...d(380),
            }}
          >
            {stops.toLocaleString("en-US")}×
          </span>
          <span
            className="hz-mono hz-fade"
            style={{ fontSize: labelSize, color: "rgba(245,246,248,0.72)", ...d(460) }}
          >
            Stop pressed
          </span>
        </div>
        {dotCount > 0 ? (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: `repeat(${cols}, ${cell}px)`,
              gap,
              marginTop: Math.round(big * 0.28),
            }}
          >
            {dotIds.map((dotId) => (
              <span
                key={`stop-${dotId}`}
                className="hz-pop"
                style={{
                  width: cell,
                  height: cell,
                  borderRadius: Math.max(2, Math.round(cell * 0.2)),
                  background: "#FB7185",
                  boxShadow: "inset 0 1px 0 rgba(255,255,255,0.28)",
                  ...d(480 + (dotId % cols) * 16 + Math.floor(dotId / cols) * 55),
                }}
              />
            ))}
          </div>
        ) : (
          <div
            className="hz-mono hz-fade"
            style={{ marginTop: 12, color: "rgba(245,246,248,0.5)", ...d(520) }}
          >
            Uninterrupted · let every run finish
          </div>
        )}
      </div>

      <div
        className="hz-abs"
        style={{
          left: m,
          bottom: h - hy + 40,
          display: "flex",
          flexDirection: portrait ? "column" : "row",
          alignItems: portrait ? "flex-start" : "baseline",
          gap: portrait ? 8 : "1em",
        }}
      >
        <span
          className="hz-fade"
          style={{
            fontSize: solo,
            fontWeight: 600,
            letterSpacing: "-0.04em",
            lineHeight: 1,
            ...d(760),
          }}
        >
          {soloInfo.durationStr}
        </span>
        <span
          className="hz-mono hz-fade"
          style={{ fontSize: labelSize, color: "rgba(245,246,248,0.72)", ...d(840) }}
        >
          {model.longestTurnSeconds > 0 ? (
            <>
              Longest solo run · <b>{soloInfo.pctStr}%</b> of a day
            </>
          ) : (
            "Longest solo run"
          )}
        </span>
      </div>

      <svg
        className="hz-abs hz-in"
        style={{ left: m, top: hy - 20, overflow: "visible", ...d(520) }}
        width={rw}
        height={20}
        viewBox={`0 0 ${rw} 20`}
        aria-hidden="true"
      >
        {ticks.map((t) => {
          const hour = t % sub === 0;
          const six = t % (sub * 6) === 0;
          const len = six ? 16 : hour ? 10 : 4;
          const x = Math.min(rw - 1, Math.round((t / (24 * sub)) * (rw - 1)));
          return (
            <rect
              key={`tick-${t}`}
              x={x}
              y={20 - len}
              width={1}
              height={len}
              fill={`rgba(255,255,255,${six ? 0.6 : hour ? 0.34 : 0.15})`}
            />
          );
        })}
      </svg>
      {seg > 0 ? (
        <>
          <div
            className="hz-abs hz-growx"
            style={{
              left: m,
              top: hy - 2,
              width: seg,
              height: 3,
              background: "linear-gradient(90deg,#94A3B8,#F8FAFC)",
              boxShadow: "0 0 18px rgba(226,232,240,.75),0 0 60px rgba(203,213,225,.4)",
              ...d(700),
            }}
          />
          <div
            className="hz-abs hz-in"
            style={{
              left: m + seg - 1,
              top: hy - 30,
              width: 1,
              height: 36,
              background: "#F8FAFC",
              ...d(1300),
            }}
          />
        </>
      ) : null}
      {[0, 6, 12, 18, 24].map((hr) => (
        <div
          key={hr}
          className="hz-abs hz-mono hz-in"
          style={{
            left: m + Math.round((hr / 24) * (rw - 1)),
            top: hy + 14,
            transform: hr === 0 ? "none" : hr === 24 ? "translateX(-100%)" : "translateX(-50%)",
            ...d(900),
          }}
        >
          {hr}h
        </div>
      ))}
    </>
  );
}

/* ───────────────────────── 06 · Rhythm ───────────────────────── */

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

function RhythmBeat({ model, vp, onHold }: BeatProps) {
  const { w, h, m, portrait, hy, top, headline } = vp;
  const [scrub, setScrub] = useState<number | null>(null);
  const { hourly, hourlyMax, peakHour } = deriveHourly(model);
  const timing = timingCopyFor(model.timing);
  const medianStr = formatMinuteLabel(model.medianPromptMinute, peakHour);
  const side = clamp(30, Math.min(portrait ? w * 0.115 : w * 0.06, h * 0.14), 120);
  const copyBottom = portrait ? top + headline * 2 + 18 + side + 12 : top + headline + 44;
  const pillHeadroom = portrait ? 96 : 44;
  const rh = Math.round(
    clamp(76, Math.min(portrait ? h * 0.24 : h * 0.36, hy - copyBottom - pillHeadroom), 420),
  );
  const xAt = (hr: number) => ((hr + 0.5) / 24) * w;
  const yAt = (v: number) => hy - (v / hourlyMax) * rh;
  const wrap = ((hourly[0] ?? 0) + (hourly[23] ?? 0)) / 2;
  const pts: [number, number][] = [
    [0, yAt(wrap)],
    ...hourly.map((v, i) => [xAt(i), yAt(v)] as [number, number]),
    [w, yAt(wrap)],
  ];
  const line = smoothPath(pts);
  const area = `${line} L${w},${hy} L0,${hy} Z`;
  const rows = SPECTROGRAM_ROWS.length;
  const rowPitch = portrait ? 7 : 8;
  const colW = w / 24;
  const peakX = Math.round(xAt(peakHour)) + 0.5;
  const peakY = yAt(hourly[peakHour] ?? 0);
  const hueStops = (stops: typeof DAY_HUE) =>
    stops.map(([at, color]) => <stop key={at} offset={at} stopColor={color} />);
  const pickHour = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    setScrub(clamp(0, Math.floor(((e.clientX - box.left) / box.width) * 24), 23));
  };
  const scrubX = scrub === null ? 0 : Math.round(xAt(scrub)) + 0.5;
  const pillW = portrait ? 172 : 196;

  return (
    <>
      <div
        className="hz-abs hz-in"
        style={{
          left: xAt(peakHour + 0.8) - w * 0.3,
          top: hy - rh * 1.5,
          width: w * 0.6,
          height: rh * 1.5,
          background:
            "radial-gradient(closest-side at 50% 100%,rgba(251,191,36,.36) 0%,rgba(234,88,12,.2) 38%,rgba(190,18,60,.1) 68%,transparent 100%)",
          pointerEvents: "none",
          ...d(300),
        }}
      />

      <div
        className="hz-copy"
        style={
          portrait
            ? undefined
            : {
                display: "flex",
                justifyContent: "space-between",
                alignItems: "baseline",
                gap: "clamp(16px, 2.4cqw, 40px)",
              }
        }
      >
        <div
          className="hz-headline"
          style={portrait ? undefined : { fontSize: "clamp(44px,min(7.2cqw,16cqh),190px)" }}
        >
          {portrait ? (
            <>
              <Mask ms={140}>{timing.line1}</Mask>
              <Mask ms={210}>{timing.line2}</Mask>
            </>
          ) : (
            <Mask ms={140}>
              {timing.line1} {timing.line2}
            </Mask>
          )}
        </div>
        <div style={portrait ? { marginTop: 18 } : { textAlign: "right" }}>
          <div
            style={{
              fontSize: portrait ? side : "clamp(44px,min(7.2cqw,16cqh),190px)",
              fontWeight: 600,
              letterSpacing: "-0.045em",
              lineHeight: portrait ? 1 : 0.94,
              whiteSpace: "nowrap",
            }}
          >
            <Mask ms={260}>
              <span
                className="hz-ink"
                style={{
                  backgroundImage: "linear-gradient(100deg,#FDE68A 0%,#FB923C 55%,#F43F5E 100%)",
                }}
              >
                {medianStr}
              </span>
            </Mask>
          </div>
        </div>
      </div>

      <div
        className="hz-abs hz-growy"
        style={{ left: 0, top: hy - rh - 6, width: w, height: rh + 6, ...d(360) }}
      >
        <svg
          width={w}
          height={rh + 6}
          viewBox={`0 ${hy - rh - 6} ${w} ${rh + 6}`}
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="hzDay" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={w} y2="0">
              {hueStops(DAY_HUE)}
            </linearGradient>
            <linearGradient
              id="hzDayLine"
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1="0"
              x2={w}
              y2="0"
            >
              {hueStops(DAY_HUE_BRIGHT)}
            </linearGradient>
            <linearGradient
              id="hzRidgeFade"
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1={hy - rh}
              x2="0"
              y2={hy}
            >
              <stop offset="0" stopColor="#fff" stopOpacity="0.95" />
              <stop offset="1" stopColor="#fff" stopOpacity="0.16" />
            </linearGradient>
            <mask
              id="hzRidgeMask"
              maskUnits="userSpaceOnUse"
              x="0"
              y={hy - rh - 6}
              width={w}
              height={rh + 6}
            >
              <rect x="0" y={hy - rh - 6} width={w} height={rh + 6} fill="url(#hzRidgeFade)" />
            </mask>
            <filter id="hzRidgeGlow" x="-5%" y="-40%" width="110%" height="180%">
              <feGaussianBlur stdDeviation="7" />
            </filter>
          </defs>
          <path d={area} fill="url(#hzDay)" mask="url(#hzRidgeMask)" opacity="0.8" />
          <path
            d={line}
            fill="none"
            stroke="url(#hzDayLine)"
            strokeWidth="5"
            opacity="0.7"
            filter="url(#hzRidgeGlow)"
          />
          <path
            d={line}
            fill="none"
            stroke="url(#hzDayLine)"
            strokeWidth="2"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div
        className="hz-abs hz-wipe"
        style={{ left: 0, top: hy + 4, width: w, height: rows * rowPitch, ...d(620) }}
      >
        <svg
          width={w}
          height={rows * rowPitch}
          viewBox={`0 0 ${w} ${rows * rowPitch}`}
          aria-hidden="true"
        >
          {HOURS_24.map((hr) => {
            const v = hourly[hr] ?? 0;
            return SPECTROGRAM_ROWS.map((r) => {
              const t = clamp(0, (v / hourlyMax) * 1.16 - r / rows, 1);
              if (t <= 0.02) return null;
              const cw = Math.max(2, Math.round(colW * (0.8 - 0.09 * r)));
              const lit = scrub === hr;
              return (
                <rect
                  key={`spec-${hr}-${r}`}
                  x={Math.round(hr * colW + (colW - cw) / 2)}
                  y={r * rowPitch + 2}
                  width={cw}
                  height={3}
                  rx={1.5}
                  fill={mixStops(
                    DAY_HUE_BRIGHT,
                    (hr + 0.5) / 24,
                    lit ? 1 : Math.pow(t, 0.8) * (1 - r * 0.11),
                  )}
                />
              );
            });
          })}
        </svg>
      </div>

      <div
        className="hz-abs hz-fade"
        style={{
          left: peakX - 0.5,
          top: peakY - 58,
          width: 1,
          height: 50,
          background: "linear-gradient(180deg,rgba(253,230,138,.9),rgba(253,230,138,0))",
          opacity: scrub === null ? 1 : 0,
          ...d(1080),
        }}
      />
      <div
        className="hz-abs hz-fade"
        style={{
          left: clamp(m, peakX - 70, w - m - 140),
          top: peakY - 88,
          width: 140,
          display: "flex",
          justifyContent: "center",
          visibility: scrub === null ? "visible" : "hidden",
          ...d(1080),
        }}
      >
        <span className="hz-pill">
          <span className="hz-mono" style={{ color: "#FDE68A" }}>
            Peak · {HOUR_LABEL(peakHour)}
          </span>
        </span>
      </div>

      {scrub !== null ? (
        <>
          <div
            className="hz-abs"
            style={{
              left: scrubX - 0.5,
              top: hy - rh - 34,
              width: 1,
              height: rh + 34 + rows * rowPitch + 4,
              background: "rgba(255,255,255,.55)",
              pointerEvents: "none",
            }}
          />
          <div
            className="hz-abs"
            style={{
              left: clamp(m, scrubX - pillW / 2, w - m - pillW),
              top: hy - rh - 64,
              width: pillW,
              display: "flex",
              justifyContent: "center",
              pointerEvents: "none",
            }}
          >
            <span className="hz-pill">
              <span className="hz-mono">
                {HOUR_LABEL(scrub)} · {hourly[scrub] ?? 0}{" "}
                {(hourly[scrub] ?? 0) === 1 ? "prompt" : "prompts"}
              </span>
            </span>
          </div>
        </>
      ) : null}

      {[0, 6, 12, 18, 23].map((hr) => (
        <div
          key={hr}
          className="hz-abs hz-mono hz-in"
          style={{
            left: hr === 0 ? m : hr === 23 ? w - m : xAt(hr),
            top: hy + rows * rowPitch + 16,
            transform: hr === 0 ? "none" : hr === 23 ? "translateX(-100%)" : "translateX(-50%)",
            ...d(900),
          }}
        >
          {HOUR_LABEL(hr)}
        </div>
      ))}

      <div
        className="hz-abs"
        data-hz-noswipe
        style={{
          left: 0,
          top: hy - rh - 30,
          width: w,
          height: rh + 30 + rows * rowPitch + 8,
          touchAction: "none",
          cursor: "crosshair",
        }}
        onPointerEnter={() => onHold(true)}
        onPointerDown={pickHour}
        onPointerMove={pickHour}
        onPointerLeave={() => {
          onHold(false);
          setScrub(null);
        }}
        onPointerCancel={() => {
          onHold(false);
          setScrub(null);
        }}
      />
    </>
  );
}

/* ───────────────────────── 07 · Model Lineup ───────────────────────── */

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
): { readonly x1: number; readonly x2: number; readonly label: string } | null {
  if (segs.length < 2) return null;
  const claude = segs.filter((s) => s.model.provider === "claude");
  const codex = segs.filter((s) => s.model.provider === "codex");
  if (claude.length > 0 && codex.length > 0) {
    const cStart = claude[0]!.x;
    const cEnd = claude[claude.length - 1]!.x + claude[claude.length - 1]!.width;
    const xStart = codex[0]!.x;
    const xEnd = codex[codex.length - 1]!.x + codex[codex.length - 1]!.width;
    return {
      x1: Math.round((cStart + cEnd) / 2) + 0.5,
      x2: Math.round((xStart + xEnd) / 2) + 0.5,
      label: "Claude → Codex",
    };
  }
  const first = segs[0]!;
  const second =
    segs.find((s) => s.model.provider && s.model.provider !== first.model.provider) ?? segs[1]!;
  return {
    x1: Math.round(first.x + first.width / 2) + 0.5,
    x2: Math.round(second.x + second.width / 2) + 0.5,
    label: "Provider handoffs",
  };
}

function ModelsBeat({ model, vp, onOpenUsage }: BeatProps) {
  const { w, h, m, portrait, hy, top } = vp;
  const models = deriveModels(model);
  const topModel = models[0];
  const runnerUps = models.slice(1);
  const segs = buildModelSegments(models, w, 3);

  const stripH = portrait ? 10 : 12;
  const yTop = hy + stripH / 2 + 6;
  const yRun = hy + stripH / 2 + 28.5;
  const r = 8;
  const handoffs = Math.max(0, model.providerHandoffs);
  const conduit = handoffs > 0 ? resolveConduit(segs) : null;

  const iw = w - m * 2;
  const baseLeadSize = portrait
    ? clamp(54, w * 0.155, 88)
    : clamp(76, Math.min(w * 0.115, h * 0.21), 210);
  const leadSize = topModel
    ? fit(topModel.name, baseLeadSize, 600, false, -0.048, portrait ? iw : iw * 0.72)
    : baseLeadSize;
  const leadPct = portrait
    ? clamp(42, w * 0.12, 68)
    : clamp(64, Math.min(w * 0.088, h * 0.165), 164);
  const runnerPctSize = portrait
    ? clamp(28, w * 0.078, 42)
    : clamp(34, Math.min(w * 0.036, h * 0.068), 64);
  const runnerNameSize = portrait
    ? clamp(15, w * 0.042, 20)
    : clamp(17, Math.min(w * 0.0175, h * 0.032), 28);
  const ledgerBottom = h - hy + stripH / 2 + (portrait ? 26 : 44);
  const topInk =
    topModel && topModel.provider !== "claude" && topModel.provider !== null
      ? `linear-gradient(100deg,#FFFFFF 0%,${topModel.to ?? topModel.color} 52%,${topModel.color} 100%)`
      : "linear-gradient(100deg,#FFF3EB 0%,#F0AE8E 46%,#D97757 100%)";
  const pctInk =
    topModel && topModel.provider !== "claude" && topModel.provider !== null
      ? `linear-gradient(180deg,${topModel.to ?? "#FFFFFF"} 0%,${topModel.color} 100%)`
      : "linear-gradient(180deg,#F8B99D 0%,#D97757 100%)";

  const dir = conduit ? (conduit.x2 >= conduit.x1 ? 1 : -1) : 1;
  const conduitPath = conduit
    ? `M${conduit.x1},${yTop} V${yRun - r} Q${conduit.x1},${yRun} ${conduit.x1 + dir * r},${yRun} H${conduit.x2 - dir * r} Q${conduit.x2},${yRun} ${conduit.x2},${yRun - r} V${yTop + 4}`
    : "";

  return (
    <>
      <div
        className="hz-abs"
        style={{
          left: m,
          right: m,
          top: portrait ? Math.round(top + 8) : Math.round(top + 4),
        }}
      >
        <div
          className="hz-mono hz-fade"
          style={{
            fontSize: portrait ? "12px" : "clamp(12px, 1cqw, 15px)",
            color: "rgba(240,174,142,0.85)",
            marginBottom: portrait ? 10 : 14,
            ...d(80),
          }}
        >
          {topModel ? "Most-used model" : "Model telemetry"}
        </div>
        {topModel ? (
          <div
            style={{
              display: "flex",
              flexDirection: portrait ? "column" : "row",
              justifyContent: "space-between",
              alignItems: portrait ? "flex-start" : "baseline",
              gap: portrait ? 4 : 24,
            }}
          >
            <div
              style={{
                fontSize: leadSize,
                fontWeight: 600,
                letterSpacing: "-0.048em",
                lineHeight: 0.94,
                marginLeft: "-0.05em",
                whiteSpace: "nowrap",
              }}
            >
              <Mask ms={140}>
                <span className="hz-ink" style={{ backgroundImage: topInk }}>
                  {topModel.name}
                </span>
              </Mask>
            </div>
            <div
              style={{
                fontSize: leadPct,
                fontWeight: 600,
                letterSpacing: "-0.045em",
                lineHeight: 0.94,
                fontVariantNumeric: "tabular-nums",
                whiteSpace: "nowrap",
              }}
            >
              <Mask ms={220}>
                <span className="hz-ink" style={{ backgroundImage: pctInk }}>
                  {topModel.pct}%
                </span>
              </Mask>
            </div>
          </div>
        ) : (
          <div>
            <div className="hz-headline">
              <Mask ms={140}>No model data.</Mask>
            </div>
            {model.needsUsageAccess ? (
              <div className="hz-fade" style={{ marginTop: 18, ...d(320) }}>
                <button type="button" className="hz-usage-cta" onClick={onOpenUsage}>
                  Connect usage
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {runnerUps.length > 0 ? (
        <div
          className="hz-abs"
          style={{
            left: m,
            right: m,
            bottom: ledgerBottom,
            display: "grid",
            gridTemplateColumns: portrait
              ? `repeat(${Math.min(2, runnerUps.length)}, minmax(0, 1fr))`
              : `repeat(${runnerUps.length}, minmax(0, 1fr))`,
            gap: portrait ? "18px 16px" : "clamp(18px, 2.4cqw, 40px)",
          }}
        >
          {runnerUps.map((entry, idx) => {
            const muted = entry.provider === null;
            return (
              <div key={entry.name} className="hz-fade" style={d(340 + idx * 75)}>
                <div
                  style={{
                    fontSize: runnerPctSize,
                    fontWeight: 600,
                    letterSpacing: "-0.04em",
                    lineHeight: 1,
                    fontVariantNumeric: "tabular-nums",
                    color: entry.to ?? (muted ? "#A1A1AA" : entry.color),
                  }}
                >
                  {entry.pct}%
                </div>
                <div
                  style={{
                    fontSize: runnerNameSize,
                    fontWeight: 500,
                    letterSpacing: "-0.022em",
                    lineHeight: 1.2,
                    color: muted ? "rgba(245,246,248,0.68)" : "rgba(245,246,248,0.92)",
                    marginTop: portrait ? 5 : 8,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {entry.name}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {segs.map(({ model: entry, x, width }, i) => (
        <div
          key={entry.name}
          className="hz-abs hz-growx"
          style={{
            left: x,
            top: hy - stripH / 2,
            width,
            height: stripH,
            borderRadius: 2,
            background: entry.to
              ? `linear-gradient(90deg,${entry.color},${entry.to})`
              : entry.color,
            boxShadow: "inset 0 1px 0 rgba(255,255,255,0.28)",
            ...d(480 + i * 90),
          }}
        />
      ))}

      {conduit ? (
        <>
          <svg
            className="hz-abs"
            style={{ left: 0, top: 0, pointerEvents: "none" }}
            width={w}
            height={h}
            viewBox={`0 0 ${w} ${h}`}
            aria-hidden="true"
          >
            <defs>
              <linearGradient
                id="hzConduit"
                gradientUnits="userSpaceOnUse"
                x1={conduit.x1}
                y1="0"
                x2={conduit.x2}
                y2="0"
              >
                <stop offset="0" stopColor="#D97757" />
                <stop offset="1" stopColor="#10B981" />
              </linearGradient>
            </defs>
            <path
              className="hz-draw"
              d={conduitPath}
              pathLength={1}
              fill="none"
              stroke="url(#hzConduit)"
              strokeWidth="1.5"
              style={d(1000)}
            />
            <path
              className="hz-in"
              d={`M${conduit.x2 - 5},${yTop + 6} L${conduit.x2},${yTop} L${conduit.x2 + 5},${yTop + 6} Z`}
              fill="#10B981"
              style={d(1500)}
            />
            <circle
              className="hz-in"
              cx={conduit.x1}
              cy={yTop}
              r="3"
              fill="#D97757"
              style={d(1000)}
            />
          </svg>
          <div
            className="hz-abs hz-mono hz-in"
            style={{
              left: clamp(m + 110, (conduit.x1 + conduit.x2) / 2, w - m - 110),
              top: yRun + 14,
              transform: "translateX(-50%)",
              fontSize: portrait ? "11px" : "clamp(12px, 1.05cqw, 15px)",
              color: "rgba(245,246,248,0.72)",
              ...d(1180),
            }}
          >
            <b>{conduit.label}</b> · {handoffs.toLocaleString("en-US")}×{" "}
            {handoffs === 1 ? "handoff" : "handoffs"}
          </div>
        </>
      ) : handoffs > 0 ? (
        <div
          className="hz-abs hz-mono hz-in"
          style={{
            left: w / 2,
            top: yTop + 18,
            transform: "translateX(-50%)",
            fontSize: portrait ? "11px" : "clamp(12px, 1.05cqw, 15px)",
            color: "rgba(245,246,248,0.72)",
            ...d(1000),
          }}
        >
          <b>{handoffs.toLocaleString("en-US")}×</b> provider{" "}
          {handoffs === 1 ? "handoff" : "handoffs"}
        </div>
      ) : null}
    </>
  );
}

/* ───────────────────────── 08 · Finale ───────────────────────── */

function SceneSvg({
  scene,
  id,
  year,
}: {
  readonly scene: Scene;
  readonly id: string;
  readonly year: number;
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
    <svg
      viewBox={`0 0 ${scene.W} ${scene.H}`}
      role="img"
      aria-label={`T3 Code Wrapped ${year} share card`}
    >
      <defs>{defs}</defs>
      {nodes}
    </svg>
  );
}

export interface FinaleFinish<T extends string> {
  readonly id: T;
  readonly label: string;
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
  readonly finishes: readonly FinaleFinish<T>[];
  readonly finishLabel: string;
  readonly setFinish: (next: T) => void;
  readonly exportPng: () => Promise<Blob>;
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

  const copy = async () => {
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
  const hideBtn = hasMoney ? (
    <button
      type="button"
      className="hz-ctl"
      aria-label="Hide $"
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
      Hide $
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
    <button type="button" className="hz-ctl" aria-label="Copy Image" onClick={() => void copy()}>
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
          "Copied"
        ) : (
          "Failed"
        )
      ) : (
        <span>
          Copy<span className={wide}> Image</span>
        </span>
      )}
    </button>
  );
  const saveBtn = (
    <button type="button" className="hz-ctl" aria-label="Save PNG" onClick={() => void save()}>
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
          "Saved"
        ) : (
          "Failed"
        )
      ) : (
        <span>
          Save<span className={wide}> PNG</span>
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
          <SceneSvg scene={scene} id={sceneId} year={model.year} />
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
      ) : (
        <div
          className="hz-ctl-row hz-fade"
          data-testid="hz-ctl-row"
          style={{ left: 0, width: w, top: cy + ch + 10, ...d(620) }}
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

const HORIZON_FINISHES: readonly FinaleFinish<CardTheme>[] = [
  { id: "obsidian", label: "Obsidian", swatch: "#0B0C10" },
  { id: "titanium", label: "Titanium", swatch: "linear-gradient(135deg,#FFFFFF,#C9CCD2)" },
];

function FinaleBeat({
  model,
  vp,
  fontTick,
  hideMoney,
  setHideMoney,
  theme,
  setTheme,
}: BeatProps & {
  readonly setHideMoney: (next: boolean) => void;
  readonly theme: CardTheme;
  readonly setTheme: (next: CardTheme) => void;
}) {
  const layout = vp.portrait ? "port" : "land";
  const scene = buildCard(model, layout, theme, hideMoney, fontTick);
  const { cw } = finaleLayout(vp);
  return (
    <FinaleStage
      model={model}
      vp={vp}
      scene={scene}
      sceneId={`hzc-${layout}-${theme}-${hideMoney ? "h" : "s"}`}
      radius={Math.round((cw * (vp.portrait ? 44 : 46)) / scene.W)}
      hideMoney={hideMoney}
      setHideMoney={setHideMoney}
      finish={theme}
      finishes={HORIZON_FINISHES}
      finishLabel="Card finish"
      setFinish={setTheme}
      exportPng={() => exportHorizonCardPng(model, theme, hideMoney)}
    />
  );
}

/* ───────────────────────── Shell ───────────────────────── */

export function WrappedHead({
  year,
  version,
  live = true,
  onSwitchVersion,
  onClose,
}: {
  readonly year: number;
  readonly version: WrappedVersion;
  readonly live?: boolean | undefined;
  readonly onSwitchVersion?: ((v: WrappedVersion) => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const tab = live ? undefined : -1;
  return (
    <header
      className={`hz-head${isElectron ? " electron" : ""}${live ? "" : " static"}`}
      data-testid={live ? "hz-head" : undefined}
    >
      <span className="hz-brand">
        <svg viewBox={T3_VIEWBOX} role="img" aria-label="T3">
          <path d={T3_PATH} fill="currentColor" />
        </svg>
        <span>Code</span>
      </span>
      <div className="hz-head-right">
        <div className="hz-ver" role="group" aria-label="Wrapped theme">
          <button
            type="button"
            tabIndex={tab}
            aria-pressed={version === "horizon"}
            onClick={() => onSwitchVersion?.("horizon")}
          >
            Horizon
          </button>
          <button
            type="button"
            tabIndex={tab}
            aria-pressed={version === "gabriel"}
            onClick={() => onSwitchVersion?.("gabriel")}
          >
            Graphic
          </button>
        </div>
        <span className="hz-head-year-full">Wrapped {year}</span>
        <span className="hz-head-year-short">{year}</span>
        <button
          type="button"
          className="hz-close"
          tabIndex={tab}
          aria-label="Close Wrapped"
          onClick={onClose}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M6 6l12 12M18 6 6 18"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </header>
  );
}

export function initialBeat(fallback = 0): number {
  if (typeof window === "undefined") return fallback;
  const raw = Number(new URLSearchParams(window.location.search).get("b"));
  return Number.isInteger(raw) && raw >= 1 && raw <= BEATS.length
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

interface Mounted {
  readonly i: number;
  readonly run: number;
}

export function HorizonWrapped({
  model,
  initialBeatIndex = 0,
  hideMoney,
  setHideMoney,
  onBeatChange,
  onSwitchVersion,
  onClose,
  onOpenUsage,
}: {
  readonly model: WrappedStoryModel;
  readonly initialBeatIndex?: number | undefined;
  readonly hideMoney: boolean;
  readonly setHideMoney: (next: boolean) => void;
  readonly onBeatChange?: ((beat: number) => void) | undefined;
  readonly onSwitchVersion: (v: WrappedVersion) => void;
  readonly onClose: () => void;
  readonly onOpenUsage: () => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() =>
    typeof window !== "undefined"
      ? { w: window.innerWidth, h: Math.max(320, window.innerHeight) }
      : { w: 1440, h: 900 },
  );
  const [cur, setCur] = useState<Mounted>(() => ({ i: initialBeat(initialBeatIndex), run: 1 }));
  const [old, setOld] = useState<Mounted | null>(null);
  const [paused, setPaused] = useState(prefersReducedMotion);
  const [hold, setHold] = useState(false);
  const [theme, setTheme] = useState<CardTheme>("obsidian");
  const [fontTick, setFontTick] = useState(0);
  const exitTimer = useRef(0);
  const swipe = useRef<{ x: number; y: number; t: number } | null>(null);

  const goTo = useStableCallback((next: number) => {
    const to = clamp(0, next, LAST);
    if (to === cur.i) return;
    window.clearTimeout(exitTimer.current);
    setOld(cur);
    setCur({ i: to, run: cur.run + 1 });
    setHold(false);
    onBeatChange?.(to);
    exitTimer.current = window.setTimeout(() => setOld(null), 280);
  });

  const handleToggleSpace = useStableCallback(() => {
    if (cur.i === LAST) {
      setPaused(false);
      goTo(0);
    } else {
      setPaused((p) => !p);
    }
  });

  const handleClose = useStableCallback(onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync layout metrics with canvas container dimensions via observeResize
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    return observeResize(el, read);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measure canvas/SVG text fits once document.fonts finishes loading and clear exit timer on unmount
  useEffect(() => {
    let alive = true;
    void ensureHorizonFonts().then(() => {
      if (alive) setFontTick((n) => n + 1);
    });
    return () => {
      alive = false;
      window.clearTimeout(exitTimer.current);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind global keyboard navigation shortcuts while mounted
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goTo(cur.i + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goTo(cur.i - 1);
      } else if (e.key === " ") {
        e.preventDefault();
        handleToggleSpace();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cur.i, goTo, handleClose, handleToggleSpace]);

  const base = metrics(size.w, size.h);
  const vpFor = (i: number): Vp => ({ ...base, hy: horizonFor(i, base) });
  const vp = vpFor(cur.i);
  const spec = BEATS[cur.i]!;
  const rig = RIGS[cur.i]!;
  const isLast = cur.i === LAST;
  const span = Math.max(size.w, size.h);
  const hyPct = (vp.hy / size.h) * 100;

  const lightStyle = (l: Light): CSSProperties => {
    const dia = span * 1.05 * l.s;
    const x = (l.x / 100) * size.w;
    const y = ((l.rel ? hyPct + l.y : l.y) / 100) * size.h;
    return cssVars({
      width: dia,
      height: dia,
      transform: `translate3d(${(x - dia / 2).toFixed(1)}px,${(y - dia / 2).toFixed(1)}px,0)`,
      opacity: l.o,
      "--hz-c": l.c,
    });
  };
  const glowW = size.w * 1.15;
  const glowH = size.h * 0.52;
  const glowStyle = cssVars({
    width: glowW,
    height: glowH,
    transform: `translate3d(${((rig.glow.x / 100) * size.w - glowW / 2).toFixed(1)}px,${(vp.hy - glowH / 2).toFixed(1)}px,0)`,
    opacity: rig.glow.o,
    "--hz-c": rig.glow.c,
  });

  const renderBeat = (i: number) => {
    const props: BeatProps = {
      model,
      vp: vpFor(i),
      fontTick,
      hideMoney,
      onHold: setHold,
      onOpenUsage,
    };
    switch (i) {
      case 0:
        return <CoverBeat {...props} />;
      case 1:
        return <OriginBeat {...props} />;
      case 2:
        return <ValueBeat {...props} />;
      case 3:
        return <FleetBeat {...props} />;
      case 4:
        return <TimeBeat {...props} />;
      case 5:
        return <RhythmBeat {...props} />;
      case 6:
        return <ModelsBeat {...props} />;
      default:
        return (
          <FinaleBeat {...props} setHideMoney={setHideMoney} theme={theme} setTheme={setTheme} />
        );
    }
  };

  const mounted = old ? [old, cur] : [cur];

  return (
    <div className="hz-root">
      <style>{HZ_CSS}</style>

      <div
        ref={canvasRef}
        className="hz-canvas"
        data-beat={spec.id}
        data-testid="hz-canvas"
        onPointerDown={(e) => {
          const el = e.target as HTMLElement;
          swipe.current =
            el.closest && el.closest("[data-hz-noswipe],button")
              ? null
              : { x: e.clientX, y: e.clientY, t: performance.now() };
        }}
        onPointerUp={(e) => {
          const s = swipe.current;
          swipe.current = null;
          if (!s) return;
          const dx = e.clientX - s.x;
          const dy = e.clientY - s.y;
          if (
            Math.abs(dx) > 44 &&
            Math.abs(dx) > Math.abs(dy) * 1.3 &&
            performance.now() - s.t < 900
          ) {
            goTo(cur.i + (dx < 0 ? 1 : -1));
          }
        }}
        onPointerCancel={() => {
          swipe.current = null;
        }}
      >
        <div className="hz-rig" aria-hidden="true">
          <div className="hz-light" style={lightStyle(rig.b)} />
          <div className="hz-light" style={lightStyle(rig.a)} />
          <div className="hz-light" style={glowStyle} />
        </div>
        <div className="hz-vig" />
        <div
          className="hz-horizon"
          style={{
            transform: `translate3d(0,${vp.hy}px,0)`,
            opacity: spec.line,
          }}
        />

        {mounted.map((entry) => (
          <div
            key={`${entry.i}-${entry.run}`}
            className={entry === cur ? "hz-beat" : "hz-beat hz-exit"}
            data-testid={entry === cur ? "hz-beat" : undefined}
          >
            {renderBeat(entry.i)}
          </div>
        ))}

        <div className="hz-grain" aria-hidden="true" />

        <WrappedHead
          year={model.year}
          version="horizon"
          onSwitchVersion={onSwitchVersion}
          onClose={onClose}
        />

        <div className="hz-transport" data-testid="hz-transport">
          <button
            type="button"
            className="hz-tbtn"
            aria-label="Previous"
            disabled={cur.i === 0}
            onClick={() => goTo(cur.i - 1)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="m14.5 5-7 7 7 7"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          <button
            type="button"
            className="hz-tbtn"
            aria-label={isLast ? "Replay" : paused ? "Play" : "Pause"}
            onClick={handleToggleSpace}
          >
            <svg className="hz-ring-svg" viewBox="0 0 48 48" fill="none" aria-hidden="true">
              <circle cx="24" cy="24" r="23" stroke="rgba(255,255,255,0.1)" strokeWidth="2" />
              <circle
                key={`${cur.i}-${cur.run}`}
                data-testid="hz-ring"
                className={`hz-ring ${isLast ? "done" : "run"}${paused || hold ? " hold" : ""}`}
                cx="24"
                cy="24"
                r="23"
                pathLength={100}
                stroke={spec.accent}
                strokeWidth="2"
                strokeLinecap="round"
                style={cssVars({ "--dur": `${spec.dur}ms` })}
                onAnimationEnd={isLast ? undefined : () => goTo(cur.i + 1)}
              />
            </svg>
            {isLast ? (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 4.5v4.6h-4.6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : paused ? (
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M8 5.2v13.6a.9.9 0 0 0 1.36.78l11.1-6.8a.9.9 0 0 0 0-1.56L9.36 4.42A.9.9 0 0 0 8 5.2Z" />
              </svg>
            ) : (
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <rect x="6.5" y="5" width="3.8" height="14" rx="1.1" />
                <rect x="13.7" y="5" width="3.8" height="14" rx="1.1" />
              </svg>
            )}
          </button>

          <button
            type="button"
            className="hz-tbtn"
            aria-label="Next"
            disabled={isLast}
            onClick={() => goTo(cur.i + 1)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="m9.5 5 7 7-7 7"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
