/* oxlint-disable t3code/no-untranslated-copy -- Horizon share card: one scene description, two renderers (inline SVG on screen, 2D canvas for the PNG). */

import type { UsageProviderKind } from "@t3tools/contracts";
import {
  formatWrappedShortDate,
  type WrappedHorizonModelEntry,
  type WrappedStoryModel,
} from "@t3tools/shared/wrappedStoryModel";

import { T3_WORDMARK_PATH } from "../t3WordmarkPath";

export const T3_PATH = T3_WORDMARK_PATH;

/* The T sits on y=93 and is 56 tall; the 3 overshoots that box slightly, as a round glyph should. */
export const T3_BOX = { x: 15.5309, y: 37, w: 94.3941, h: 56 } as const;

export const SANS =
  '"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';
export const MONO = '"JetBrains Mono",ui-monospace,"SF Mono",SFMono-Regular,Menlo,monospace';

export interface ModelShare {
  readonly name: string;
  readonly provider: UsageProviderKind | null;
  readonly pct: number;
  readonly color: string;
  readonly to?: string;
}

export type Stops = readonly (readonly [number, string])[];

/* Hue across the day, midnight to midnight: nocturnal indigo into the sunset and back. */
export const DAY_HUE: Stops = [
  [0, "#4C1D95"],
  [0.42, "#5B21B6"],
  [0.6, "#BE123C"],
  [0.715, "#EA580C"],
  [0.775, "#FBBF24"],
  [0.85, "#EA580C"],
  [0.93, "#BE123C"],
  [1, "#4C1D95"],
];

const clampNum = (lo: number, v: number, hi: number) => Math.min(hi, Math.max(lo, v));

function rgbOf(hex: string): [number, number, number] {
  const v = hex.replace("#", "");
  return [
    Number.parseInt(v.slice(0, 2), 16),
    Number.parseInt(v.slice(2, 4), 16),
    Number.parseInt(v.slice(4, 6), 16),
  ];
}

export function mixStops(stops: Stops, t: number, alpha = 1): string {
  const x = Math.min(1, Math.max(0, t));
  let lo = stops[0]!;
  let hi = stops[stops.length - 1]!;
  for (let i = 0; i < stops.length - 1; i++) {
    if (x >= stops[i]![0] && x <= stops[i + 1]![0]) {
      lo = stops[i]!;
      hi = stops[i + 1]!;
      break;
    }
  }
  const span = hi[0] - lo[0] || 1;
  const f = (x - lo[0]) / span;
  const a = rgbOf(lo[1]);
  const b = rgbOf(hi[1]);
  const c = [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * f));
  return `rgba(${c[0]},${c[1]},${c[2]},${alpha})`;
}

function formatCurrencyHero(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 100_000) return `$${Math.round(usd / 1_000)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

function formatCurrencyCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.round(tokens).toLocaleString("en-US");
}

export function formatHoursHero(seconds: number): {
  readonly text: string;
  readonly count: number;
  readonly unit: string;
} {
  const safe = Math.max(0, Math.round(seconds));
  if (safe >= 3600) {
    const hours = Math.round(safe / 3600);
    return { text: `${hours.toLocaleString("en-US")}h`, count: hours, unit: "h" };
  }
  if (safe >= 60) {
    const mins = Math.max(1, Math.round(safe / 60));
    return { text: `${mins}m`, count: mins, unit: "m" };
  }
  return { text: `${safe}s`, count: safe, unit: "s" };
}

function formatDurationShort(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  if (mins > 0) return `${mins}m`;
  return `${safe}s`;
}

export function formatHourLabel(hr: number): string {
  const n = ((hr % 24) + 24) % 24;
  return `${n % 12 === 0 ? 12 : n % 12} ${n < 12 ? "AM" : "PM"}`;
}

export function formatMinuteLabel(minute: number | null, fallbackHour: number): string {
  const total = minute ?? fallbackHour * 60;
  const h24 = Math.floor((((total % 1440) + 1440) % 1440) / 60);
  const mins = Math.floor(((total % 60) + 60) % 60);
  const suffix = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mins).padStart(2, "0")} ${suffix}`;
}

export function formatDateWithYear(day: string | null, year: number): string {
  if (!day) return String(year);
  const short = formatWrappedShortDate(day);
  const parsedYear = day.slice(0, 4);
  return /^\d{4}$/.test(parsedYear) ? `${short}, ${parsedYear}` : `${short}, ${year}`;
}

export function formatDateRangeShort(
  firstDay: string | null,
  lastDay: string | null,
  year: number,
): string {
  const start = formatWrappedShortDate(firstDay);
  const end = formatWrappedShortDate(lastDay);
  if (start && end && start !== end) return `${start} – ${end}`;
  return start || end || String(year);
}

export function eraLinesFor(
  era: WrappedStoryModel["era"],
  year: number,
): {
  readonly line1: string;
  readonly line2: string;
  readonly badge: string;
} {
  switch (era) {
    case "before-alpha":
      return { line1: "Before", line2: "Alpha.", badge: "BEFORE ALPHA" };
    case "alpha":
      return { line1: "Class of", line2: "Alpha.", badge: "CLASS OF ALPHA" };
    case "beta":
      return { line1: "Class of", line2: "Beta.", badge: "CLASS OF BETA" };
    default:
      return { line1: "Class of", line2: `${year}.`, badge: `CLASS OF ${year}` };
  }
}

export function timingCopyFor(timing: WrappedStoryModel["timing"]): {
  readonly line1: string;
  readonly line2: string;
  readonly full: string;
} {
  switch (timing) {
    case "early-bird":
      return { line1: "Early", line2: "Bird.", full: "Early Bird" };
    case "morning-person":
      return { line1: "Morning", line2: "Person.", full: "Morning Person" };
    case "afternoon-ace":
      return { line1: "Afternoon", line2: "Ace.", full: "Afternoon Ace" };
    case "sunset-coder":
      return { line1: "Sunset", line2: "Coder.", full: "Sunset Coder" };
    case "night-owl":
      return { line1: "Night", line2: "Owl.", full: "Night Owl" };
    case "free-spirit":
      return { line1: "Free", line2: "Spirit.", full: "Free Spirit" };
  }
}

/* The titles are names we made up, so each gets one line saying what earned it. */
export function eraReasonFor(
  era: WrappedStoryModel["era"],
  firstDay: string | null,
): { readonly lead: string; readonly since: string; readonly tail: string } | null {
  const since = formatWrappedShortDate(firstDay);
  if (!since) return null;
  switch (era) {
    case "before-alpha":
      return { lead: "Here since", since, tail: ", before the alpha opened." };
    case "alpha":
      return { lead: "Here since", since, tail: ", before the beta opened." };
    case "beta":
      return { lead: "Joined", since, tail: ", during the beta." };
    default:
      return null;
  }
}

export function timingReasonFor(timing: WrappedStoryModel["timing"]): {
  readonly lead: string;
  readonly window: string | null;
} {
  switch (timing) {
    case "early-bird":
      return { lead: "Your prompts peak", window: "before 9 AM" };
    case "morning-person":
      return { lead: "Your prompts peak", window: "between 9 AM and noon" };
    case "afternoon-ace":
      return { lead: "Your prompts peak", window: "between noon and 5 PM" };
    case "sunset-coder":
      return { lead: "Your prompts peak", window: "between 5 and 8 PM" };
    case "night-owl":
      return { lead: "Your prompts peak", window: "after 8 PM" };
    case "free-spirit":
      return { lead: "No favorite hour. You prompt around the clock.", window: null };
  }
}

export function buildFleetGroups(
  threads: number,
  subagents: number,
  maxThreads = 6,
): readonly number[] {
  const t = clampNum(1, Math.round(threads), maxThreads);
  const subs = Math.max(0, Math.round(subagents));
  if (t === 6 && subs === 11) return [3, 2, 2, 2, 1, 1];
  const cappedSubs = Math.min(subs, 14);
  const groups = Array.from({ length: t }, () => 0);
  if (cappedSubs === 0) return groups;
  const base = Math.floor(cappedSubs / t);
  let rem = cappedSubs % t;
  for (let i = 0; i < t; i++) {
    groups[i] = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem -= 1;
  }
  return groups;
}

export interface DerivedCadence {
  readonly dayCount: number;
  readonly days: readonly string[];
  readonly v: readonly number[];
  readonly top: ReadonlySet<number>;
  readonly monthStarts: readonly (readonly [number, string])[];
}

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/* Where the closing stretch that holds most of the year's activity begins. A phone is too narrow to
   show a long history without squeezing the busy days into slivers, so it shows this stretch alone. */
export function busyTailStart(bars: WrappedStoryModel["dailyBars"]): number {
  const minDays = 28;
  if (bars.length <= minDays * 1.5) return 0;
  let total = 0;
  for (const b of bars) total += b.count;
  let seen = 0;
  let start = bars.length;
  while (start > 0 && seen < total * 0.85) {
    start -= 1;
    seen += bars[start]?.count ?? 0;
  }
  start = Math.min(start, bars.length - minDays);
  /* Cutting only a sliver off the front is not worth a different chart. */
  return start < bars.length * 0.15 ? 0 : start;
}

export function deriveCadence(model: WrappedStoryModel, from = 0): DerivedCadence {
  const bars = from > 0 ? model.dailyBars.slice(from) : model.dailyBars;
  if (bars.length === 0) {
    return {
      dayCount: Math.max(1, model.activeDays),
      days: ["day-0"],
      v: [0.5],
      top: new Set([0]),
      monthStarts: [],
    };
  }
  let maxCount = 0;
  for (const b of bars) {
    if (b.count > maxCount) maxCount = b.count;
  }
  const safeMax = Math.max(1, maxCount);
  const days = bars.map((b) => b.day);
  const v = bars.map((b) => (b.count > 0 ? Math.max(0.08, b.count / safeMax) : 0.03));
  const nonZero = bars
    .map((b, i) => [b.count, i] as const)
    .filter((entry) => entry[0] > 0)
    .sort((a, b) => b[0] - a[0]);
  const topCount = Math.min(12, Math.max(1, Math.ceil(nonZero.length * 0.08)));
  const top = new Set(nonZero.slice(0, topCount).map((e) => e[1]));

  const monthStarts: [number, string][] = [];
  let prevYm = bars[0]!.day.slice(0, 7);
  for (let i = 1; i < bars.length; i++) {
    const ym = bars[i]!.day.slice(0, 7);
    if (ym !== prevYm) {
      prevYm = ym;
      const monthNum = Number.parseInt(ym.slice(5, 7), 10);
      const label = MONTH_NAMES[monthNum - 1];
      if (label) monthStarts.push([i, label]);
    }
  }
  return { dayCount: bars.length, days, v, top, monthStarts };
}

export interface DerivedPeakAxis {
  readonly pillLabel: string;
  readonly ticks: readonly (readonly [number, string, boolean])[];
}

export function derivePeakAxis(model: WrappedStoryModel, px: number, w: number): DerivedPeakAxis {
  const tickAt = (minutes: number) => Math.round(px + (minutes / 10) * 0.07 * w);
  const iso = model.peakConcurrentAt;
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) {
      const dateStr = new Intl.DateTimeFormat("en-US", {
        timeZone: model.timeZone,
        month: "short",
        day: "numeric",
      }).format(parsed);
      const fmtTime = (ms: number) =>
        new Intl.DateTimeFormat("en-US", {
          timeZone: model.timeZone,
          hour: "numeric",
          minute: "2-digit",
        }).format(ms);
      const peakLabel = fmtTime(parsed);
      const halfHour = 30 * 60 * 1000;
      const floor30 = Math.floor(parsed / halfHour) * halfHour;
      const base30 = parsed - floor30 < 15 * 60 * 1000 ? floor30 - halfHour : floor30;
      const tMinus2 = base30 - halfHour;
      const tMinus1 = base30;
      const tPlus1 =
        base30 + halfHour * 2 > parsed + 12 * 60 * 1000
          ? base30 + halfHour * 2
          : base30 + halfHour * 3;
      const nextTick = floor30 + halfHour - parsed >= 14 * 60 * 1000 ? floor30 + halfHour : tPlus1;
      const minDelta = (ms: number) => (ms - parsed) / 60_000;
      return {
        pillLabel: `Peak · ${dateStr} · ${peakLabel}`,
        ticks: [
          [tickAt(minDelta(tMinus2)), fmtTime(tMinus2), false],
          [tickAt(minDelta(tMinus1)), fmtTime(tMinus1), false],
          [Math.round(px), peakLabel, true],
          [tickAt(minDelta(nextTick)), fmtTime(nextTick), false],
        ],
      };
    }
  }
  const agents = Math.max(1, model.peakConcurrentAgents);
  return {
    pillLabel: `Peak · ${agents} ${agents === 1 ? "agent" : "agents"}`,
    ticks: [
      [tickAt(-60), "-60m", false],
      [tickAt(-30), "-30m", false],
      [Math.round(px), "Peak", true],
      [tickAt(30), "+30m", false],
    ],
  };
}

export interface DerivedValueMetrics {
  readonly hasMoney: boolean;
  readonly hasTokens: boolean;
  readonly effectiveHideMoney: boolean;
  readonly costUsd: number;
  readonly costStr: string;
  readonly uncachedUsd: number;
  readonly uncachedStr: string;
  readonly savingsUsd: number;
  readonly savingsStr: string;
  readonly tokensStr: string;
  readonly cacheHitPct: number;
  readonly billedShare: number;
  readonly billedPctStr: string;
  readonly cachedPctStr: string;
  readonly heroText: string;
}

export function deriveValueMetrics(
  model: WrappedStoryModel,
  hideMoney: boolean,
): DerivedValueMetrics {
  const hasMoney = model.costUsd > 0;
  const hasTokens = model.totalTokens > 0;
  const effectiveHideMoney = hideMoney || !hasMoney;
  const costUsd = Math.max(0, model.costUsd);
  const savingsUsd = Math.max(0, model.cacheSavingsUsd);
  const uncachedUsd = costUsd + savingsUsd;
  const cacheHitPct = Math.round(clampNum(0, model.cacheHitRate, 1) * 100);

  let labelBilledShare = 1;
  let billedShare = 1;
  if (!effectiveHideMoney && hasMoney && uncachedUsd > 0 && savingsUsd > 0) {
    labelBilledShare = clampNum(0, costUsd / uncachedUsd, 1);
    billedShare = clampNum(0.03, labelBilledShare, 0.98);
  } else if (model.cacheHitRate > 0) {
    labelBilledShare = clampNum(0, 1 - model.cacheHitRate, 1);
    billedShare = clampNum(0.03, labelBilledShare, 0.98);
  }
  const billedPct = labelBilledShare * 100;
  const cachedPct = (1 - labelBilledShare) * 100;
  const billedPctStr = billedPct < 10 ? billedPct.toFixed(1) : String(Math.round(billedPct));
  const cachedPctStr = cachedPct > 90 ? cachedPct.toFixed(1) : String(Math.round(cachedPct));

  const costStr = formatCurrencyHero(costUsd);
  const tokensStr = formatTokensCompact(model.totalTokens);
  const heroText = !effectiveHideMoney
    ? costStr
    : hasTokens
      ? tokensStr
      : model.prompts.toLocaleString("en-US");

  return {
    hasMoney,
    hasTokens,
    effectiveHideMoney,
    costUsd,
    costStr,
    uncachedUsd,
    uncachedStr: formatCurrencyCompact(uncachedUsd),
    savingsUsd,
    savingsStr: formatCurrencyCompact(savingsUsd),
    tokensStr,
    cacheHitPct,
    billedShare,
    billedPctStr,
    cachedPctStr,
    heroText,
  };
}

export function deriveModels(model: WrappedStoryModel): readonly ModelShare[] {
  return model.horizonModels.map((entry: WrappedHorizonModelEntry) => ({
    name: entry.name,
    provider: entry.provider,
    pct: entry.pct,
    color: entry.color,
    ...(entry.to ? { to: entry.to } : {}),
  }));
}

export function deriveHourly(model: WrappedStoryModel): {
  readonly hourly: readonly number[];
  readonly hourlyMax: number;
  readonly peakHour: number;
} {
  const hourly =
    model.hourly.length === 24
      ? model.hourly
      : Array.from({ length: 24 }, (_, i) => model.hourly[i] ?? 0);
  const hourlyMax = Math.max(1, ...hourly);
  const peakHour = clampNum(0, model.peakHour, 23);
  return { hourly, hourlyMax, peakHour };
}

export function deriveSoloShare(longestTurnSeconds: number): {
  readonly durationStr: string;
  readonly share: number;
  readonly pctStr: string;
} {
  const safe = Math.max(0, longestTurnSeconds);
  const share = clampNum(0, safe / (24 * 3600), 1);
  const pct = (safe / (24 * 3600)) * 100;
  const pctStr = pct >= 1 ? pct.toFixed(1) : pct > 0 ? pct.toFixed(2) : "0";
  return {
    durationStr: safe > 0 ? formatDurationShort(safe) : "0m",
    share,
    pctStr,
  };
}

export type CardLayout = "land" | "port";

export interface LinPaint {
  readonly t: "lin";
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly stops: Stops;
}
export interface RadPaint {
  readonly t: "rad";
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly stops: Stops;
}
export type Paint = string | LinPaint | RadPaint;

export type Prim =
  | {
      readonly k: "rect";
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly r: number;
      readonly fill?: Paint;
      readonly stroke?: Paint;
      readonly sw?: number;
      /* Stroke scales with the card instead of staying a device hairline. */
      readonly ss?: boolean;
    }
  | {
      readonly k: "text";
      readonly x: number;
      readonly y: number;
      readonly s: string;
      readonly size: number;
      readonly weight: number;
      readonly mono: boolean;
      readonly fill: Paint;
      readonly anchor: "start" | "middle" | "end";
      readonly track: number;
    }
  | {
      readonly k: "line";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly stroke: string;
      readonly sw: number;
    }
  | {
      readonly k: "mark";
      readonly x: number;
      readonly y: number;
      readonly scale: number;
      readonly fill: string;
    }
  | { readonly k: "path"; readonly d: string; readonly fill: string }
  | {
      /* 45° hatching clipped to a rounded rect. */
      readonly k: "hatch";
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly r: number;
      readonly pitch: number;
      readonly stroke: string;
      readonly sw: number;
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

function fontOf(size: number, weight: number, mono: boolean): string {
  return `${weight} ${size}px ${mono ? MONO : SANS}`;
}

let measureCtx: CanvasRenderingContext2D | null = null;

export function measure(
  s: string,
  size: number,
  weight: number,
  mono: boolean,
  track: number,
): number {
  if (typeof document === "undefined") return s.length * size * (mono ? 0.6 : 0.54 + track);
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return s.length * size * 0.55;
  measureCtx.font = fontOf(size, weight, mono);
  return measureCtx.measureText(s).width + track * size * s.length;
}

export interface InkBounds {
  /* From the text origin to the first ink: the glyph's left side bearing. */
  readonly left: number;
  readonly ascent: number;
  readonly descent: number;
}

/* Where a string's ink sits against its origin and baseline, so text can be aligned by what is drawn instead of by its em box. */
export function inkBounds(s: string, size: number, weight: number, mono: boolean): InkBounds {
  const estimate = {
    left: size * 0.05,
    ascent: size * 0.74,
    descent: /[gjpqy,;]/.test(s) ? size * 0.2 : 0,
  };
  if (typeof document === "undefined") return estimate;
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return estimate;
  measureCtx.font = fontOf(size, weight, mono);
  const m = measureCtx.measureText(s);
  return {
    left: -m.actualBoundingBoxLeft,
    ascent: m.actualBoundingBoxAscent,
    descent: Math.max(0, m.actualBoundingBoxDescent),
  };
}

export function fit(
  s: string,
  size: number,
  weight: number,
  mono: boolean,
  track: number,
  maxW: number,
): number {
  if (maxW <= 0) return size;
  const width = measure(s, size, weight, mono, track);
  return width <= maxW ? size : Math.max(10, Math.floor((size * maxW) / width));
}

interface TextOpts {
  readonly mono?: boolean;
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
    mono: opts.mono ?? false,
    anchor: opts.anchor ?? "start",
    track: opts.track ?? 0,
  };
}

export function hatchPath(p: {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly pitch: number;
}): string {
  let out = "";
  for (let i = -p.h; i < p.w; i += p.pitch) {
    out += `M${(p.x + i).toFixed(2)},${p.y + p.h} L${(p.x + i + p.h).toFixed(2)},${p.y} `;
  }
  return out.trim();
}

function toFill(ctx: CanvasRenderingContext2D, p: Paint): string | CanvasGradient {
  if (typeof p === "string") return p;
  const g =
    p.t === "lin"
      ? ctx.createLinearGradient(p.x0, p.y0, p.x1, p.y1)
      : ctx.createRadialGradient(p.cx, p.cy, 0, p.cx, p.cy, p.r);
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
  const mark = new Path2D(T3_PATH);
  for (const p of scene.prims) {
    if (p.k === "rect") {
      roundRect(ctx, p.x, p.y, p.w, p.h, p.r);
      if (p.fill) {
        ctx.fillStyle = toFill(ctx, p.fill);
        ctx.fill();
      }
      if (p.stroke) {
        ctx.strokeStyle = toFill(ctx, p.stroke);
        ctx.lineWidth = p.sw ?? 1;
        ctx.stroke();
      }
    } else if (p.k === "line") {
      ctx.beginPath();
      ctx.moveTo(p.x1, p.y1);
      ctx.lineTo(p.x2, p.y2);
      ctx.strokeStyle = p.stroke;
      ctx.lineWidth = p.sw;
      ctx.lineCap = "round";
      ctx.stroke();
    } else if (p.k === "path") {
      ctx.fillStyle = p.fill;
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill, not Array.prototype.fill
      ctx.fill(new Path2D(p.d));
    } else if (p.k === "hatch") {
      ctx.save();
      roundRect(ctx, p.x, p.y, p.w, p.h, p.r);
      ctx.clip();
      ctx.strokeStyle = p.stroke;
      ctx.lineWidth = p.sw;
      ctx.lineCap = "butt";
      ctx.stroke(new Path2D(hatchPath(p)));
      ctx.restore();
    } else if (p.k === "mark") {
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.scale(p.scale, p.scale);
      ctx.translate(-T3_BOX.x, -T3_BOX.y);
      ctx.fillStyle = p.fill;
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill, not Array.prototype.fill
      ctx.fill(mark);
      ctx.restore();
    } else {
      ctx.font = fontOf(p.size, p.weight, p.mono);
      (ctx as unknown as { letterSpacing: string }).letterSpacing = `${p.track * p.size}px`;
      ctx.textAlign = p.anchor === "middle" ? "center" : p.anchor === "end" ? "right" : "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = toFill(ctx, p.fill);
      ctx.fillText(p.s, p.x, p.y);
    }
  }
}

/* Fixed-seed film grain, so two exports of the same card are byte-identical. */
function drawGrain(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const n = 256;
  const tile = document.createElement("canvas");
  tile.width = n;
  tile.height = n;
  const t = tile.getContext("2d");
  if (!t) return;
  const img = t.createImageData(n, n);
  let s = 0x9e3779b9;
  for (let i = 0; i < n * n; i++) {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    const v = (s & 1) === 1 ? 255 : 0;
    img.data[i * 4] = v;
    img.data[i * 4 + 1] = v;
    img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = (s >>> 8) % 5 === 0 ? 8 : 0;
  }
  t.putImageData(img, 0, 0);
  const pattern = ctx.createPattern(tile, "repeat");
  if (!pattern) return;
  /* Grain cells are 2 device px (one design px): finer than that only bloats the PNG. */
  ctx.save();
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, w / 2, h / 2);
  ctx.restore();
}

export async function ensureHorizonFonts(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return;
  const wanted = [
    '500 32px "Inter Variable"',
    '600 32px "Inter Variable"',
    '700 32px "Inter Variable"',
    '500 32px "Inter"',
    '600 32px "Inter"',
    '700 32px "Inter"',
    '500 16px "JetBrains Mono"',
    '600 16px "JetBrains Mono"',
  ];
  await Promise.all(wanted.map((f) => document.fonts.load(f).catch(() => [])));
  await document.fonts.ready;
}

const EXPORT_W = 3200;
const EXPORT_H = 1800;

export function exportFilename(year: number): string {
  return `t3-code-wrapped-${year}.png`;
}

/* Rasterises a landscape scene at 2x. The scene is built after the fonts load, so its text fits match the screen. */
export async function exportScenePng(build: () => Scene, grain: boolean): Promise<Blob> {
  await ensureHorizonFonts();
  const canvas = document.createElement("canvas");
  canvas.width = EXPORT_W;
  canvas.height = EXPORT_H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas is unavailable");
  const scene = build();
  ctx.scale(EXPORT_W / scene.W, EXPORT_H / scene.H);
  drawScene(ctx, scene);
  if (grain) drawGrain(ctx, EXPORT_W, EXPORT_H);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))),
      "image/png",
    );
  });
}
