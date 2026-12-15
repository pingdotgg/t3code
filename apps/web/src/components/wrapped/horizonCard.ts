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

export const DAY_HUE_BRIGHT: Stops = [
  [0, "#7357E6"],
  [0.42, "#8B5CF6"],
  [0.6, "#F43F5E"],
  [0.715, "#FB923C"],
  [0.775, "#FDE68A"],
  [0.85, "#FB923C"],
  [0.93, "#F43F5E"],
  [1, "#7357E6"],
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

function hexA(hex: string, alpha: number): string {
  const [r, g, b] = rgbOf(hex);
  return `rgba(${r},${g},${b},${Math.round(alpha * 1000) / 1000})`;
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

export function formatDateRangeUpper(
  firstDay: string | null,
  lastDay: string | null,
  year: number,
): string {
  const short = formatDateRangeShort(firstDay, lastDay, year);
  return (firstDay || lastDay ? `${short}, ${year}` : String(year)).toUpperCase();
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

export function deriveCadence(model: WrappedStoryModel): DerivedCadence {
  const bars = model.dailyBars;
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

  let billedShare = 1;
  if (hasMoney && uncachedUsd > 0 && savingsUsd > 0) {
    billedShare = clampNum(0.03, costUsd / uncachedUsd, 0.98);
  } else if (model.cacheHitRate > 0) {
    billedShare = clampNum(0.03, 1 - model.cacheHitRate, 0.98);
  }
  const billedPct = billedShare * 100;
  const cachedPct = (1 - billedShare) * 100;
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

export type CardTheme = "obsidian" | "titanium";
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

interface Theme {
  readonly dark: boolean;
  readonly bg0: string;
  readonly bg1: string;
  readonly bgGlow: string;
  readonly tileTop: string;
  readonly tileBot: string;
  readonly line: string;
  readonly rim: string;
  readonly ink: string;
  readonly ink2: string;
  readonly ink3: string;
  readonly track: string;
  readonly pill: string;
  readonly wash: number;
}

const OBSIDIAN: Theme = {
  dark: true,
  bg0: "#0C0D11",
  bg1: "#07080B",
  bgGlow: "rgba(96,116,160,0.22)",
  tileTop: "#17181D",
  tileBot: "#111216",
  line: "rgba(255,255,255,0.09)",
  rim: "rgba(255,255,255,0.16)",
  ink: "#F5F6F8",
  ink2: "rgba(245,246,248,0.62)",
  ink3: "rgba(245,246,248,0.48)",
  track: "rgba(255,255,255,0.09)",
  pill: "rgba(255,255,255,0.055)",
  wash: 0.2,
};

const TITANIUM: Theme = {
  dark: false,
  bg0: "#ECEDF0",
  bg1: "#D2D4D9",
  bgGlow: "rgba(255,255,255,0.85)",
  tileTop: "#FDFDFE",
  tileBot: "#F2F3F5",
  line: "rgba(11,12,16,0.10)",
  rim: "rgba(255,255,255,0.95)",
  ink: "#0B0C10",
  ink2: "rgba(11,12,16,0.64)",
  ink3: "rgba(11,12,16,0.5)",
  track: "rgba(11,12,16,0.09)",
  pill: "rgba(11,12,16,0.045)",
  wash: 0.13,
};

const lin = (x0: number, y0: number, x1: number, y1: number, stops: Stops): LinPaint => ({
  t: "lin",
  x0,
  y0,
  x1,
  y1,
  stops,
});
const rad = (cx: number, cy: number, r: number, stops: Stops): RadPaint => ({
  t: "rad",
  cx,
  cy,
  r,
  stops,
});

let measureCtx: CanvasRenderingContext2D | null = null;

function fontOf(size: number, weight: number, mono: boolean): string {
  return `${weight} ${size}px ${mono ? MONO : SANS}`;
}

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

function tileBase(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  wash: { readonly fx: number; readonly fy: number; readonly color: string; readonly a?: number },
) {
  const { x, y, w, h } = R;
  const a = (wash.a ?? 1) * th.wash;
  o.push({
    k: "rect",
    x,
    y,
    w,
    h,
    r,
    fill: lin(x, y, x, y + h, [
      [0, th.tileTop],
      [1, th.tileBot],
    ]),
  });
  o.push({
    k: "rect",
    x,
    y,
    w,
    h,
    r,
    fill: rad(x + w * wash.fx, y + h * wash.fy, Math.max(w, h) * 0.92, [
      [0, hexA(wash.color, a)],
      [0.5, hexA(wash.color, a * 0.3)],
      [1, hexA(wash.color, 0)],
    ]),
  });
  o.push({
    k: "rect",
    x: x + 0.5,
    y: y + 0.5,
    w: w - 1,
    h: h - 1,
    r: r - 0.5,
    stroke: th.line,
    sw: 1,
  });
  o.push({
    k: "rect",
    x: x + 0.5,
    y: y + 0.5,
    w: w - 1,
    h: h - 1,
    r: r - 0.5,
    stroke: lin(x, y, x, y + r * 2.4, [
      [0, th.rim],
      [1, "rgba(255,255,255,0)"],
    ]),
    sw: 1,
  });
}

function tileValue(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
  hideMoney: boolean,
) {
  const { x, y, w, h } = R;
  const pad = port ? 40 : 34;
  const iw = w - pad * 2;
  const val = deriveValueMetrics(model, hideMoney);
  const spanDays = Math.max(1, model.dailyBars.length || model.activeDays);
  tileBase(o, th, R, r, { fx: 0.12, fy: 0.08, color: "#10B981", a: 1.15 });

  const monoS = port ? 26 : 17;
  const kicker = !val.effectiveHideMoney
    ? "API-EQUIVALENT VALUE"
    : val.hasTokens
      ? "TOKENS PROCESSED"
      : "PROMPTS SENT";
  o.push(
    text(x + pad, y + pad + monoS * 0.74, kicker, monoS, 500, th.ink3, {
      mono: true,
      track: 0.1,
    }),
  );

  const hero = val.heroText;
  const heroS = fit(hero, port ? 190 : 146, 600, false, -0.05, iw);
  const heroBase = y + (port ? 252 : 276);
  const heroW = measure(hero, heroS, 600, false, -0.05);
  const hx = x + pad - heroS * 0.035;
  o.push(
    text(
      hx,
      heroBase,
      hero,
      heroS,
      600,
      lin(
        hx,
        heroBase - heroS * 0.72,
        hx + heroW,
        heroBase,
        th.dark
          ? [
              [0, "#F2FFF9"],
              [0.36, "#A7F3D0"],
              [0.64, "#34D399"],
              [1, "#E8D59E"],
            ]
          : [
              [0, "#065F46"],
              [0.55, "#047857"],
              [1, "#8A6A1F"],
            ],
      ),
      { track: -0.05 },
    ),
  );
  const subline = !val.effectiveHideMoney
    ? `${val.tokensStr} tokens processed`
    : val.hasTokens
      ? val.cacheHitPct > 0
        ? `${val.cacheHitPct}% prompt cache hit rate`
        : `${model.prompts.toLocaleString("en-US")} prompts sent`
      : `${model.threads.toLocaleString("en-US")} threads started`;
  const subS = fit(subline, port ? 40 : 30, 500, false, -0.015, iw);
  o.push(
    text(x + pad, heroBase + (port ? 62 : 58), subline, subS, 500, th.ink2, { track: -0.015 }),
  );

  const pillH = port ? 56 : 48;
  const pillY = y + h - pad - pillH;
  const barH = port ? 12 : 10;
  const barY = pillY - 24 - barH;
  const solid = Math.max(barH, iw * val.billedShare);
  o.push({ k: "rect", x: x + pad, y: barY, w: iw, h: barH, r: barH / 2, fill: th.track });
  o.push({
    k: "rect",
    x: x + pad,
    y: barY,
    w: solid,
    h: barH,
    r: barH / 2,
    fill: lin(
      x + pad,
      0,
      x + pad + solid,
      0,
      th.dark
        ? [
            [0, "#D1FAE5"],
            [1, "#34D399"],
          ]
        : [
            [0, "#10B981"],
            [1, "#047857"],
          ],
    ),
  });

  o.push({ k: "rect", x: x + pad, y: pillY, w: iw, h: pillH, r: pillH / 2, fill: th.pill });
  o.push({
    k: "rect",
    x: x + pad + 0.5,
    y: pillY + 0.5,
    w: iw - 1,
    h: pillH - 1,
    r: pillH / 2,
    stroke: th.line,
    sw: 1,
  });
  const pillText = !val.effectiveHideMoney
    ? val.savingsUsd > 0
      ? `${val.cacheHitPct}% cache · ${val.savingsStr} saved · BYO sub`
      : `${val.tokensStr} tokens · BYO sub`
    : `BYO subscription · ${spanDays} ${spanDays === 1 ? "day" : "days"}`;
  const pillS = fit(pillText, port ? 24 : 15.5, 500, true, 0.04, iw - 44);
  o.push(
    text(x + w / 2, pillY + pillH / 2 + pillS * 0.36, pillText, pillS, 500, th.ink2, {
      mono: true,
      track: 0.04,
      anchor: "middle",
    }),
  );
}

interface SmallSizes {
  readonly pad: number;
  readonly hero: number;
  readonly heroBase: number;
  readonly title: number;
  readonly titleUp: number;
  readonly detail: number;
  readonly detailUp: number;
}

const smallSizes = (port: boolean): SmallSizes =>
  port
    ? { pad: 30, hero: 112, heroBase: 118, title: 33, titleUp: 78, detail: 25, detailUp: 36 }
    : { pad: 30, hero: 118, heroBase: 116, title: 27, titleUp: 70, detail: 20, detailUp: 36 };

function tilePeak(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
) {
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const peakAgents = Math.max(1, model.peakConcurrentAgents);
  const peakThreads = Math.max(1, model.peakConcurrentThreads);
  const peakSubagents = Math.max(0, model.peakConcurrentSubagents);

  tileBase(o, th, R, r, { fx: 0.9, fy: 0.05, color: "#38BDF8" });

  const r1 = port ? 25 : 30;
  const r2 = port ? 46 : 55;
  const cx = x + w - z.pad - r2 - 8;
  const cy = y + z.pad + r2 + 8;

  const heroStr = String(peakAgents);
  const heroMaxW = cx - r2 - (x + z.pad) - 16;
  const heroS = fit(heroStr, z.hero, 600, false, -0.05, heroMaxW);
  o.push(
    text(x + z.pad - heroS * 0.045, y + z.heroBase, heroStr, heroS, 600, th.ink, {
      track: -0.05,
    }),
  );
  o.push(
    text(
      x + z.pad,
      y + h - z.titleUp,
      peakAgents === 1 ? "Peak agent" : "Peak agents",
      z.title,
      500,
      th.ink,
      { track: -0.02 },
    ),
  );
  const detail =
    peakSubagents > 0
      ? `${peakThreads} ${peakThreads === 1 ? "thread" : "threads"} · ${peakSubagents} ${peakSubagents === 1 ? "subagent" : "subagents"}`
      : `${peakThreads} ${peakThreads === 1 ? "thread" : "threads"} at once`;
  const detailS = fit(detail, z.detail, 500, false, -0.005, w - z.pad * 2);
  o.push(text(x + z.pad, y + h - z.detailUp, detail, detailS, 500, th.ink2, { track: -0.005 }));

  /* Two orbits: thread ticks inside, subagent ticks outside. */
  const rings = peakSubagents > 0 ? [r1, r2] : [r1];
  for (const rr of rings) {
    o.push({
      k: "rect",
      x: cx - rr,
      y: cy - rr,
      w: rr * 2,
      h: rr * 2,
      r: rr,
      stroke: th.line,
      sw: 1,
    });
  }
  const tick = (count: number, radius: number, len: number, stroke: string, sw: number) => {
    for (let i = 0; i < count; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
      o.push({
        k: "line",
        x1: cx + Math.cos(a) * (radius - len),
        y1: cy + Math.sin(a) * (radius - len),
        x2: cx + Math.cos(a) * (radius + len),
        y2: cy + Math.sin(a) * (radius + len),
        stroke,
        sw,
      });
    }
  };
  tick(Math.min(12, peakThreads), r1, port ? 5 : 6, th.dark ? "#38BDF8" : "#0284C7", 3);
  if (peakSubagents > 0) {
    tick(Math.min(18, peakSubagents), r2, port ? 4 : 5, th.dark ? "#818CF8" : "#4F46E5", 2);
  }
}

function tileModel(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
) {
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const iw = w - z.pad * 2;
  const models = deriveModels(model);
  const top = models[0];
  const washColor = top?.color ?? "#D97757";
  tileBase(o, th, R, r, { fx: 0.85, fy: 0, color: washColor, a: 1.1 });

  const heroName = top?.name ?? "--";
  const heroS = fit(heroName, port ? 86 : 82, 600, false, -0.045, iw);
  const heroW = measure(heroName, heroS, 600, false, -0.045);
  const heroStops: Stops =
    top && top.provider !== "claude" && top.provider !== null
      ? th.dark
        ? [
            [0, "#FFFFFF"],
            [0.55, top.to ?? top.color],
            [1, top.color],
          ]
        : [
            [0, top.color],
            [1, top.to ?? top.color],
          ]
      : th.dark
        ? [
            [0, "#FAD9C8"],
            [0.5, "#E8956F"],
            [1, "#D97757"],
          ]
        : [
            [0, "#C2603F"],
            [1, "#9A4528"],
          ];
  o.push(
    text(
      x + z.pad - heroS * 0.03,
      y + z.heroBase,
      heroName,
      heroS,
      600,
      lin(x + z.pad, y + z.heroBase - heroS * 0.72, x + z.pad + heroW, y + z.heroBase, heroStops),
      { track: -0.045 },
    ),
  );
  const shareLabel = top ? `${top.pct}% of prompts` : "No model data";
  const shareS = fit(shareLabel, z.title, 500, false, -0.02, iw);
  o.push(text(x + z.pad, y + h - z.titleUp, shareLabel, shareS, 500, th.ink, { track: -0.02 }));

  const sh = port ? 10 : 8;
  const sy = y + h - z.detailUp - sh + 2;
  if (models.length > 0) {
    const gap = 3;
    const usable = iw - gap * (models.length - 1);
    let cx = x + z.pad;
    for (const m of models) {
      const sw = Math.max(sh, (usable * m.pct) / 100);
      o.push({
        k: "rect",
        x: cx,
        y: sy,
        w: Math.max(0, Math.min(sw, x + z.pad + iw - cx)),
        h: sh,
        r: sh / 2,
        fill: m.to
          ? lin(cx, 0, cx + sw, 0, [
              [0, m.color],
              [1, m.to],
            ])
          : m.color,
      });
      cx += sw + gap;
    }
  } else {
    o.push({ k: "rect", x: x + z.pad, y: sy, w: iw, h: sh, r: sh / 2, fill: th.track });
  }
}

function tileBrand(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
) {
  const { x, y, w, h } = R;
  const era = eraLinesFor(model.era, model.year);
  tileBase(o, th, R, r, { fx: 0.5, fy: 0, color: th.dark ? "#94A3B8" : "#FFFFFF", a: 0.7 });
  const mh = port ? 66 : 62;
  const mw = (mh * T3_BOX.w) / T3_BOX.h;
  const top = y + (port ? 50 : 52);
  o.push({ k: "mark", x: x + w / 2 - mw / 2, y: top, scale: mh / T3_BOX.h, fill: th.ink });
  const nameBase = top + mh + (port ? 50 : 48);
  o.push(
    text(x + w / 2, nameBase, "T3 Code", port ? 38 : 30, 600, th.ink, {
      anchor: "middle",
      track: -0.025,
    }),
  );
  o.push(
    text(
      x + w / 2,
      nameBase + (port ? 38 : 32),
      `Wrapped ${model.year}`,
      port ? 31 : 24,
      500,
      th.ink2,
      {
        anchor: "middle",
        track: -0.015,
      },
    ),
  );
  const badgeS = fit(era.badge, port ? 22 : 15, 500, true, 0.16, w - 40);
  o.push(
    text(x + w / 2, y + h - (port ? 30 : 32), era.badge, badgeS, 500, th.ink3, {
      mono: true,
      anchor: "middle",
      track: 0.16,
    }),
  );
}

function tileTime(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
) {
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const iw = w - z.pad * 2;
  const heroInfo = formatHoursHero(model.activeAgentSeconds);
  const solo = deriveSoloShare(model.longestTurnSeconds);
  const stops = Math.max(0, model.interruptedRuns);

  tileBase(o, th, R, r, { fx: 0.95, fy: 0, color: "#FB7185", a: 0.85 });
  const heroS = fit(heroInfo.text, z.hero, 600, false, -0.05, iw);
  o.push(
    text(x + z.pad - heroS * 0.02, y + z.heroBase, heroInfo.text, heroS, 600, th.ink, {
      track: -0.05,
    }),
  );
  o.push(text(x + z.pad, y + h - z.titleUp, "Agent time", z.title, 500, th.ink, { track: -0.02 }));
  const detail =
    stops > 0
      ? `${solo.durationStr} solo · ${stops.toLocaleString("en-US")}×`
      : `${solo.durationStr} longest solo`;
  const detailS = fit(detail, z.detail, 500, false, -0.005, stops > 0 ? iw - z.detail * 1.1 : iw);
  o.push(text(x + z.pad, y + h - z.detailUp, detail, detailS, 500, th.ink2, { track: -0.005 }));
  if (stops > 0) {
    const dw = measure(detail, detailS, 500, false, -0.005);
    const sq = detailS * 0.7;
    o.push({
      k: "rect",
      x: x + z.pad + dw + detailS * 0.28,
      y: y + h - z.detailUp - sq + detailS * 0.01,
      w: sq,
      h: sq,
      r: sq * 0.2,
      fill: th.dark ? "#FB7185" : "#E11D48",
    });
  }
}

function tileRhythm(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
) {
  const { x, y, w, h } = R;
  const pad = 30;
  const bw = port ? 270 : 430;
  const bx = x + w - pad - bw;
  const { hourly, hourlyMax, peakHour } = deriveHourly(model);
  const timing = timingCopyFor(model.timing);
  const medianStr = formatMinuteLabel(model.medianPromptMinute, peakHour);
  const peakStr = formatHourLabel(peakHour);

  tileBase(o, th, R, r, {
    fx: (bx - x + bw * ((peakHour + 0.5) / 24)) / w,
    fy: 1,
    color: "#F59E0B",
    a: 1.2,
  });

  const leftColW = bx - x - pad - 30;
  const heroS = fit(timing.full, port ? 84 : 88, 600, false, -0.045, leftColW);
  const heroBase = y + (port ? 106 : 116);
  const heroW = measure(timing.full, heroS, 600, false, -0.045);
  o.push(
    text(
      x + pad - heroS * 0.03,
      heroBase,
      timing.full,
      heroS,
      600,
      lin(
        x + pad,
        heroBase,
        x + pad + heroW,
        heroBase - heroS * 0.4,
        th.dark
          ? [
              [0, "#FDE68A"],
              [0.45, "#FB923C"],
              [0.82, "#F43F5E"],
              [1, "#A78BFA"],
            ]
          : [
              [0, "#B45309"],
              [0.5, "#EA580C"],
              [0.85, "#BE123C"],
              [1, "#6D28D9"],
            ],
      ),
      { track: -0.045 },
    ),
  );
  const subText = `${medianStr} · ${peakStr} peak`;
  const subS = fit(subText, port ? 32 : 27, 500, false, -0.02, leftColW);
  o.push(text(x + pad, y + h - (port ? 44 : 42), subText, subS, 500, th.ink, { track: -0.02 }));

  const baseY = y + h - (port ? 60 : 58);
  const maxBar = port ? 118 : 150;
  const pitch = bw / 24;
  const barW = Math.round(pitch * 0.58);
  const hue = th.dark ? DAY_HUE_BRIGHT : DAY_HUE;
  hourly.forEach((v, i) => {
    const t = v / hourlyMax;
    const bh = Math.max(barW, t * maxBar);
    o.push({
      k: "rect",
      x: bx + i * pitch + (pitch - barW) / 2,
      y: baseY - bh,
      w: barW,
      h: bh,
      r: barW / 2,
      fill: mixStops(hue, (i + 0.5) / 24, 0.4 + 0.6 * t),
    });
  });
  const axisS = port ? 19 : 13;
  const axisY = baseY + (port ? 32 : 26);
  const label = (i: number, s: string, anchor: "start" | "middle" | "end") =>
    o.push(
      text(bx + (i + 0.5) * pitch, axisY, s, axisS, 500, th.ink3, {
        mono: true,
        anchor,
        track: 0.06,
      }),
    );
  label(0, "12A", "middle");
  label(6, "6A", "middle");
  label(12, "12P", "middle");
  label(18, "6P", "middle");
  label(23, "11P", "middle");
}

function tileTotals(
  o: Prim[],
  th: Theme,
  R: Rect,
  r: number,
  port: boolean,
  model: WrappedStoryModel,
) {
  const { x, y, w, h } = R;
  const pad = 30;
  tileBase(o, th, R, r, { fx: 0.08, fy: 0, color: "#60A5FA", a: 0.9 });
  const promptsStr = model.prompts.toLocaleString("en-US");
  const threadsStr = model.threads.toLocaleString("en-US");

  const baseNs = port ? 80 : 70;
  const baseLs = port ? 30 : 24;
  const maxPairW = port ? w * 0.46 - pad - 12 : w - pad * 2;
  const pairWidth = (val: string, unit: string, ns: number, ls: number) =>
    measure(val, ns, 600, false, -0.045) + ns * 0.16 + measure(unit, ls, 500, false, -0.015);
  const widest = Math.max(
    pairWidth(promptsStr, "prompts", baseNs, baseLs),
    pairWidth(threadsStr, "threads", baseNs, baseLs),
  );
  const scale = widest > maxPairW ? maxPairW / widest : 1;
  const ns = Math.floor(baseNs * scale);
  const ls = Math.floor(baseLs * scale);

  const stat = (sx: number, base: number, value: string, unit: string) => {
    o.push(text(sx - ns * 0.02, base, value, ns, 600, th.ink, { track: -0.045 }));
    const vw = measure(value, ns, 600, false, -0.045);
    o.push(text(sx + vw + ns * 0.16, base, unit, ls, 500, th.ink2, { track: -0.015 }));
  };
  if (port) {
    stat(x + pad, y + 92, promptsStr, "prompts");
    stat(x + w * 0.54, y + 92, threadsStr, "threads");
  } else {
    stat(x + pad, y + 100, promptsStr, "prompts");
    stat(x + pad, y + 178, threadsStr, "threads");
  }
  const rangeStr = formatDateRangeUpper(model.firstDay, model.lastDay, model.year);
  const rangeS = fit(rangeStr, port ? 22 : 15, 500, true, 0.1, w - pad * 2);
  o.push(
    text(x + pad, y + h - (port ? 30 : 32), rangeStr, rangeS, 500, th.ink3, {
      mono: true,
      track: 0.1,
    }),
  );
}

export function buildCard(
  model: WrappedStoryModel,
  layout: CardLayout,
  theme: CardTheme,
  hideMoney: boolean,
  _fontTick = 0,
): Scene {
  const th = theme === "obsidian" ? OBSIDIAN : TITANIUM;
  const port = layout === "port";
  const W = port ? 900 : 1600;
  const H = port ? 1548 : 900;
  const o: Prim[] = [];

  o.push({
    k: "rect",
    x: 0,
    y: 0,
    w: W,
    h: H,
    r: 0,
    fill: lin(0, 0, W * 0.35, H, [
      [0, th.bg0],
      [1, th.bg1],
    ]),
  });
  o.push({
    k: "rect",
    x: 0,
    y: 0,
    w: W,
    h: H,
    r: 0,
    fill: rad(W * 0.16, 0, W * 0.85, [
      [0, th.bgGlow],
      [1, th.bgGlow.replace(/[\d.]+\)$/, "0)")],
    ]),
  });

  const r = port ? 34 : 28;
  if (port) {
    tileValue(o, th, { x: 26, y: 26, w: 848, h: 480 }, r, true, model, hideMoney);
    tilePeak(o, th, { x: 26, y: 520, w: 417, h: 278 }, r, true, model);
    tileModel(o, th, { x: 457, y: 520, w: 417, h: 278 }, r, true, model);
    tileBrand(o, th, { x: 26, y: 812, w: 417, h: 278 }, r, true, model);
    tileTime(o, th, { x: 457, y: 812, w: 417, h: 278 }, r, true, model);
    tileRhythm(o, th, { x: 26, y: 1104, w: 848, h: 236 }, r, true, model);
    tileTotals(o, th, { x: 26, y: 1354, w: 848, h: 168 }, r, true, model);
  } else {
    tileValue(o, th, { x: 26, y: 26, w: 548, h: 561 }, r, false, model, hideMoney);
    tilePeak(o, th, { x: 588, y: 26, w: 486, h: 274 }, r, false, model);
    tileModel(o, th, { x: 1088, y: 26, w: 486, h: 274 }, r, false, model);
    tileBrand(o, th, { x: 588, y: 314, w: 486, h: 273 }, r, false, model);
    tileTime(o, th, { x: 1088, y: 314, w: 486, h: 273 }, r, false, model);
    tileRhythm(o, th, { x: 26, y: 601, w: 1048, h: 273 }, r, false, model);
    tileTotals(o, th, { x: 1088, y: 601, w: 486, h: 273 }, r, false, model);
  }
  return { W, H, prims: o };
}

/* The hatch lines of a hatch prim, as one path. Both renderers clip it to the prim's rounded rect. */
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

export function exportHorizonCardPng(
  model: WrappedStoryModel,
  theme: CardTheme,
  hideMoney: boolean,
): Promise<Blob> {
  return exportScenePng(() => buildCard(model, "land", theme, hideMoney), true);
}
