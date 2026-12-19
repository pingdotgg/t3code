/* oxlint-disable shadcn/no-unknown-classes, shadcn/no-raw-colors -- Faithful 1:1 Horizon Graphic Wrapped with color-blocked chapters, 480ms clip-path curtain wipes, and auto-inverting chrome */

import { type WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { T, Var } from "gt-react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";

import type { GraphicFrame } from "./graphicCard";
import {
  GRAPHIC_INSET,
  buildGraphicCardScene,
  exportGraphicCardPng,
  graphicModelInk,
} from "./graphicCard";
import {
  DAY_HUE,
  T3_BOX,
  T3_PATH,
  busyTailStart,
  deriveCadence,
  deriveHourly,
  deriveModels,
  derivePeakAxis,
  deriveSoloShare,
  deriveValueMetrics,
  ensureHorizonFonts,
  fit,
  formatDateRangeShort,
  formatHoursHero,
  formatMinuteLabel,
  inkBounds,
  measure,
  mixStops,
  splitTitle,
} from "./horizonCard";
import { useWrappedCopy, type WrappedCopy } from "./wrappedCopy";
import type { BeatProps, FinaleFinish, Vp } from "./wrappedShared";
import {
  FinaleStage,
  HOURS_24,
  HOUR_LABEL,
  HZ_CSS,
  Mask,
  SPECTROGRAM_ROWS,
  T3_VIEWBOX,
  WrappedHead,
  buildModelSegments,
  clamp,
  cssVars,
  d,
  finaleLayout,
  horizonFor,
  initialBeat,
  metrics,
  prefersReducedMotion,
  resolveConduit,
  smoothPath,
} from "./wrappedShared";

interface Slide {
  readonly id: string;
  readonly dur: number;
  readonly bg: string;
  readonly ink: string;
  readonly dim: string;
  readonly accent: string;
  readonly dark: boolean;
}

const SLIDES: readonly Slide[] = [
  {
    id: "cover",
    dur: 3500,
    bg: "#0B0D12",
    ink: "#F4EFE6",
    dim: "rgba(244,239,230,.66)",
    accent: "#818CF8",
    dark: true,
  },
  {
    id: "origin",
    dur: 7000,
    bg: "#F3F0E8",
    ink: "#0E1015",
    dim: "rgba(14,16,21,.64)",
    accent: "#153CC6",
    dark: false,
  },
  {
    id: "value",
    dur: 7500,
    bg: "#04392C",
    ink: "#F6F1E1",
    dim: "rgba(246,241,225,.72)",
    accent: "#7CF3C2",
    dark: true,
  },
  {
    id: "fleet",
    dur: 8000,
    bg: "#153CC6",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.78)",
    accent: "#7DE3FF",
    dark: true,
  },
  {
    id: "time",
    dur: 7500,
    bg: "#0F1117",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.66)",
    accent: "#FB7185",
    dark: true,
  },
  {
    id: "rhythm",
    dur: 8000,
    bg: "#FFF3E2",
    ink: "#191412",
    dim: "rgba(25,20,18,.66)",
    accent: "#EA580C",
    dark: false,
  },
  {
    id: "models",
    dur: 8000,
    bg: "#F4F2EC",
    ink: "#0E1015",
    dim: "rgba(14,16,21,.64)",
    accent: "#C85A36",
    dark: false,
  },
  {
    id: "leverage",
    dur: 7500,
    bg: "#BF1E0E",
    ink: "#FFF6EC",
    dim: "rgba(255,246,236,.86)",
    accent: "#160A08",
    dark: true,
  },
  {
    id: "finale",
    dur: 0,
    bg: "#191C25",
    ink: "#F5F6F8",
    dim: "rgba(245,246,248,.62)",
    accent: "#E2E8F0",
    dark: true,
  },
];
const LAST = SLIDES.length - 1;
const FULL_ORDER: readonly number[] = [0, 1, 7, 3, 4, 6, 2, 5, 8];
/* A recap built only from hosts older than Wrapped has usage but no threads or runs, so it keeps
   the two slides usage alone can fill: API value and models. */
const USAGE_ONLY_ORDER: readonly number[] = [2, 6];
const MONTH_SHORT = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
] as const;

function truncateLabel(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function formatCompactLines(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return n.toLocaleString("en-US");
}

function formatHourMinutes(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function providerDisplayName(provider: string): string {
  switch (provider) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "antigravity":
      return "Antigravity";
    case "grok":
      return "Grok";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "muse":
      return "Muse Code";
    default:
      return provider;
  }
}

const slideVars = (s: Slide): CSSProperties =>
  cssVars({
    "--hg-bg": s.bg,
    "--hg-ink": s.ink,
    "--hg-dim": s.dim,
    "--hg-accent": s.accent,
    "--hg-chrome": s.dark ? "#F5F6F8" : "#111318",
  });

const CURTAIN = "480ms cubic-bezier(0.22,1,0.36,1)";
const MINT = "#7CF3C2";
const CREAM = "#F6F1E1";

const HG_CSS = `
.hg-root .hz-canvas{background:var(--hg-bg);color:var(--hg-ink)}
.hg-root .hz-hero{font-weight:700;letter-spacing:-.06em}
.hg-root .hz-headline{font-weight:700;letter-spacing:-.056em}
.hg-root .hz-statement{font-weight:600;letter-spacing:-.026em;color:var(--hg-dim)}
.hg-root .hz-statement b{font-weight:600;color:var(--hg-ink)}
.hg-root .hz-mono{font-weight:600;color:var(--hg-dim)}
.hg-root .hz-mono b{font-weight:600;color:var(--hg-ink)}
.hg-num{font-variant-numeric:tabular-nums}

.hg-rule{position:absolute;left:0;width:100%;background:var(--hg-ink)}
.hg-pill{display:inline-flex;align-items:center;height:36px;padding:0 15px;border-radius:10px;background:var(--hg-ink)}
@container hz (aspect-ratio < 1){.hg-pill{height:28px;padding:0 10px;border-radius:8px}}
.hg-root .hg-pill .hz-mono{color:var(--hg-bg)}
.hg-root .hz-usage-cta{background:var(--hg-ink);color:var(--hg-bg);border:0;font-weight:600;backdrop-filter:none;-webkit-backdrop-filter:none}
.hg-root .hz-usage-cta:hover{opacity:.88}

.hg-chrome{position:absolute;inset:0;z-index:20;pointer-events:none;color:var(--hg-chrome)}
.hg-root .hg-chrome .hz-transport{pointer-events:auto}
.hg-root .hg-chrome .hz-tbtn{color:var(--hg-chrome);background:color-mix(in srgb,var(--hg-bg) 86%,var(--hg-chrome));border:0;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.hg-root .hg-chrome .hz-tbtn:hover{background:color-mix(in srgb,var(--hg-bg) 76%,var(--hg-chrome))}
.hg-root .hg-chrome .hz-tbtn:focus-visible{outline:2px solid var(--hg-chrome);outline-offset:2px}
.hg-root .hg-chrome .hz-ring-svg{inset:0}
.hg-root .hg-chrome .hz-ver{background:color-mix(in srgb,var(--hg-bg) 84%,var(--hg-chrome));border:0;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.hg-root .hg-chrome .hz-ver button{color:var(--hg-dim);font-weight:600}
.hg-root .hg-chrome .hz-ver button:hover{color:var(--hg-chrome)}
.hg-root .hg-chrome .hz-ver button[aria-pressed="true"]{background:var(--hg-chrome);color:var(--hg-bg)}
.hg-root .hg-chrome .hz-close{color:var(--hg-chrome);background:color-mix(in srgb,var(--hg-bg) 84%,var(--hg-chrome));border:0;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.hg-root .hg-chrome .hz-close:hover{background:color-mix(in srgb,var(--hg-bg) 72%,var(--hg-chrome))}
.hg-root .hg-chrome .hz-ver button:focus-visible,.hg-root .hg-chrome .hz-close:focus-visible{outline-color:var(--hg-chrome)}

.hg-vessel{position:absolute;inset:0;border-radius:12px 12px 0 0;overflow:hidden}
.hg-vessel-wall{position:absolute;inset:0;border-radius:12px 12px 0 0;border:2px solid ${CREAM};border-bottom:0}
.hg-vessel-lift{position:absolute;inset:0;transform:translate3d(0,100%,0);animation:hgLift 640ms cubic-bezier(.22,1,.36,1) var(--d,0ms) forwards;will-change:transform}
.hg-vessel-solid{position:absolute;inset:0;background:${MINT};transform:translate3d(-100%,0,0);animation:hgFill 760ms cubic-bezier(.22,1,.36,1) var(--d,0ms) forwards;will-change:transform}
.hg-vessel-saved{position:absolute;top:0;bottom:0;right:0;background:rgba(124,243,194,0.13);transform-origin:left center;transform:scaleX(0);animation:hgSaved 860ms cubic-bezier(.22,1,.36,1) var(--d,0ms) forwards;will-change:transform}
@keyframes hgLift{to{transform:translate3d(0,0,0)}}
@keyframes hgFill{to{transform:translate3d(var(--rest,0px),0,0)}}
@keyframes hgSaved{to{transform:scaleX(1)}}

.hg-root .hz-card{box-shadow:0 0 0 1px rgba(255,255,255,.1)}
.hg-root .hz-ctl,.hg-root .hz-themes{background:color-mix(in srgb,var(--hg-bg) 84%,var(--hg-chrome));border:0;border-radius:10px;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
.hg-root .hz-ctl{font-weight:600;color:var(--hg-chrome)}
.hg-root .hz-ctl:hover{background:color-mix(in srgb,var(--hg-bg) 72%,var(--hg-chrome))}
.hg-root .hz-ctl[aria-pressed="true"]{background:var(--hg-chrome);color:var(--hg-bg)}
.hg-root .hz-themes button{border-radius:7px;font-weight:600}
.hg-root .hz-themes button[aria-pressed="true"]{background:var(--hg-chrome);color:var(--hg-bg)}
.hg-root .hz-swatch{box-shadow:inset 0 0 0 1px rgba(128,132,144,.7)}

.hg-curtain{position:absolute;inset:0;z-index:35;overflow:hidden;pointer-events:none;contain:layout style paint;will-change:transform}
.hg-curtain-inner{position:absolute;inset:0;background:var(--hg-bg);will-change:transform}
.hg-curtain.next{animation:hgNext ${CURTAIN} forwards}
.hg-curtain.next .hg-curtain-inner{animation:hgNextInner ${CURTAIN} forwards}
.hg-curtain.prev{animation:hgPrev ${CURTAIN} forwards}
.hg-curtain.prev .hg-curtain-inner{animation:hgPrevInner ${CURTAIN} forwards}
.hg-root .hg-curtain .hz-transport{pointer-events:none}
@keyframes hgNext{from{transform:translate3d(0,0,0)}to{transform:translate3d(100%,0,0)}}
@keyframes hgNextInner{from{transform:translate3d(0,0,0)}to{transform:translate3d(-100%,0,0)}}
@keyframes hgPrev{from{transform:translate3d(0,0,0)}to{transform:translate3d(-100%,0,0)}}
@keyframes hgPrevInner{from{transform:translate3d(0,0,0)}to{transform:translate3d(100%,0,0)}}
@media (prefers-reduced-motion:reduce){
  .hg-curtain,.hg-curtain-inner{animation-duration:1ms !important}
}
`;

function Count({
  to,
  ms = 140,
  dur = 950,
  fmt,
}: {
  readonly to: number;
  readonly ms?: number;
  readonly dur?: number;
  readonly fmt?: (v: number) => string;
}) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const formatValue = useStableCallback((value: number) =>
    fmt ? fmt(value) : Math.round(value).toLocaleString("en-US"),
  );
  const initialVal = prefersReducedMotion() ? to : 0;
  const initialText = fmt ? fmt(initialVal) : Math.round(initialVal).toLocaleString("en-US");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drive one-shot 120fps requestAnimationFrame count-up directly on the DOM text node without React re-renders
  useEffect(() => {
    const el = spanRef.current;
    if (!el) return;
    if (prefersReducedMotion()) {
      el.textContent = formatValue(to);
      return;
    }
    let raf = 0;
    let start = 0;
    let lastText = el.textContent ?? "";
    const tick = (now: number) => {
      if (!start) start = now;
      const t = clamp(0, (now - start - ms) / dur, 1);
      const nextText = formatValue(to * (1 - Math.pow(1 - t, 4)));
      if (nextText !== lastText) {
        lastText = nextText;
        el.textContent = nextText;
      }
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, ms, dur, formatValue]);

  return <span ref={spanRef}>{initialText}</span>;
}

/* ───────────────────────── 01 · Cover ───────────────────────── */

const NIGHT_ACCENT = "#818CF8";
const NIGHT_HORIZON_RULE =
  "linear-gradient(90deg, rgba(49,46,129,0.5) 0%, #6366F1 28%, #8B5CF6 62%, rgba(30,41,59,0.4) 100%)";

function CoverBeat({ model, vp }: BeatProps) {
  const { w, h, m, portrait, hy } = vp;
  const markH = Math.round(portrait ? Math.min(w * 0.5, h * 0.27) : Math.min(h * 0.38, w * 0.23));
  const scale = markH / T3_BOX.h;
  const markW = Math.round(T3_BOX.w * scale);
  const title = portrait ? clamp(24, w * 0.08, 36) : clamp(26, Math.min(w * 0.04, h * 0.066), 70);
  const gap = Math.round(markH * 0.11);
  const depth = Math.min(markH * 0.65, h - hy - 104);
  const rangeStr = formatDateRangeShort(model.firstDay, model.lastDay, model.year);

  return (
    <>
      <div
        className="hz-abs"
        style={{
          left: m,
          top: hy - markH - gap - title * 1.16,
          fontSize: title,
          fontWeight: 600,
          letterSpacing: "-0.032em",
          lineHeight: 1,
          whiteSpace: "nowrap",
        }}
      >
        <Mask ms={140}>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
          Code Wrapped <span style={{ color: NIGHT_ACCENT }}>{model.year}</span>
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
          style={{ position: "absolute", left: 0, bottom: 0, overflow: "visible", ...d(200) }}
          width={markW}
          height={markH}
          viewBox={T3_VIEWBOX}
          role="img"
          aria-label="T3"
        >
          <path d={T3_PATH} fill="#F4EFE6" />
        </svg>
      </div>

      <div
        className="hz-abs hz-in"
        style={{
          left: 0,
          right: 0,
          top: hy,
          bottom: 0,
          background:
            "radial-gradient(90% 75% at 36% 0%, rgba(129,140,248,0.28) 0%, rgba(109,40,217,0.16) 38%, rgba(15,23,42,0.08) 72%, rgba(11,13,18,0) 100%), linear-gradient(180deg, rgba(79,70,229,0.34) 0%, rgba(67,56,202,0.2) 22%, rgba(30,27,75,0.26) 56%, rgba(11,13,18,0.96) 100%)",
          pointerEvents: "none",
          ...d(160),
        }}
      />

      <div
        className="hz-abs"
        style={{
          left: m,
          top: hy,
          width: markW + 12,
          height: depth,
          overflow: "hidden",
          WebkitMaskImage:
            "linear-gradient(180deg, rgba(0,0,0,0.58) 0%, rgba(0,0,0,0.24) 55%, rgba(0,0,0,0) 100%)",
          maskImage:
            "linear-gradient(180deg, rgba(0,0,0,0.58) 0%, rgba(0,0,0,0.24) 55%, rgba(0,0,0,0) 100%)",
        }}
      >
        <svg
          className="hz-down"
          style={{ position: "absolute", left: 0, top: 0, ...d(200) }}
          width={markW}
          height={markH}
          aria-hidden="true"
        >
          <path
            d={T3_PATH}
            fill="#E8E4F8"
            transform={`translate(${-T3_BOX.x * scale} ${(T3_BOX.y + T3_BOX.h) * scale}) scale(${scale} ${-scale})`}
          />
        </svg>
      </div>

      <div
        className="hz-abs hz-growx"
        style={{
          left: 0,
          top: hy,
          width: w,
          height: 2,
          background: NIGHT_HORIZON_RULE,
          ...d(80),
        }}
      />

      <div
        className="hz-abs hz-mono hz-fade"
        style={
          portrait
            ? {
                left: m,
                right: m,
                top: Math.min(hy + depth + 16, h - 134),
                display: "flex",
                flexDirection: "column",
                gap: 6,
                ...d(620),
              }
            : {
                right: m,
                bottom: h - hy + 16,
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-end",
                gap: 8,
                ...d(620),
              }
        }
      >
        {model.environmentLabels.length > 0 ? (
          <div
            style={{
              color: "rgba(244,239,230,0.7)",
              lineHeight: 1.4,
              whiteSpace: portrait ? "normal" : "nowrap",
            }}
          >
            {Array.from(new Set(model.environmentLabels)).join(", ")}
          </div>
        ) : null}
        <b>{rangeStr}</b>
      </div>
    </>
  );
}

/* ───────────────────────── 02 · Origin ───────────────────────── */

const COBALT = "#153CC6";

function OriginBeat({ model, vp, copy }: BeatProps) {
  const { w, h, m, portrait, hy, top, headline, statement } = vp;
  const iw = w - m * 2;
  const rule = portrait ? 4 : 5;
  const namedProjects = model.topProjects.filter(
    (p) => p.title.trim().length > 0 && p.title.trim().toLowerCase() !== "no project",
  );
  const effectiveProjects = namedProjects.length > 0 ? namedProjects : model.topProjects;
  const projects = effectiveProjects.slice(0, portrait ? 3 : 4);
  const topProject = projects[0] ?? null;
  const runnerUps = projects.slice(1);
  const notablePrs = model.notablePullRequests.slice(0, portrait ? 1 : 2);
  const topProjSum = effectiveProjects.reduce((sum, p) => sum + p.runs, 0);
  const totalRuns = Math.max(model.runs, topProjSum, 1);
  const projectCount = Math.max(model.totalProjects, effectiveProjects.length);
  const topPct = topProject ? Math.round((topProject.runs / totalRuns) * 100) : 0;

  const zoomFrom = portrait ? busyTailStart(model.dailyBars) : 0;
  const cadence = deriveCadence(model, zoomFrom);

  const heroTitle = topProject
    ? truncateLabel(topProject.title, portrait ? 14 : 20)
    : `${copy.eraLine1(model.era)} ${copy.eraLine2(model.era, model.year)}`;
  const pctStr = topProject ? `${topPct}%` : "";
  const titleBase = portrait ? headline : clamp(64, Math.min(w * 0.105, h * 0.21), 240);
  const titleRoom =
    portrait || !pctStr
      ? iw
      : iw - measure(pctStr, titleBase, 700, false, -0.055) - clamp(20, w * 0.028, 48);
  const titleSize = fit(`${heroTitle}.`, titleBase, 700, false, -0.056, titleRoom);

  const copyBottom = top + titleSize + statement * (portrait ? 2.2 : 1.5) + 26;
  const maxH = Math.round(
    clamp(72, Math.min(portrait ? h * 0.2 : h * 0.27, hy - copyBottom - 22), 250),
  );
  const pitch = w / Math.max(1, cadence.v.length);
  const half = (x: number) => Math.round(x * 2) / 2;
  const bw = pitch >= 4 ? Math.round(pitch * 0.64) : Math.max(1, half(pitch * 0.64));

  const runnerPctSize = portrait
    ? "clamp(20px, 5.8cqw, 28px)"
    : "clamp(26px, min(3.1cqw, 5.4cqh), 46px)";
  const runnerNameSize = portrait
    ? "clamp(12px, 3.3cqw, 15px)"
    : "clamp(14px, min(1.4cqw, 2.4cqh), 20px)";

  return (
    <>
      <div
        className="hz-copy"
        style={
          portrait
            ? undefined
            : {
                display: "flex",
                justifyContent: "space-between",
                alignItems: "baseline",
                gap: "clamp(20px, 2.8cqw, 48px)",
              }
        }
      >
        <div style={portrait ? undefined : { flex: "1 1 auto", minWidth: 0 }}>
          <div className="hz-headline" style={{ fontSize: titleSize }}>
            <Mask ms={140}>
              {heroTitle}
              <span style={{ color: COBALT }}>.</span>
            </Mask>
          </div>
          <p className="hz-statement hz-gap hz-fade" style={{ textWrap: "balance", ...d(280) }}>
            {topProject ? (
              projectCount > 1 ? (
                <T>
                  <b>
                    <Var>{topProject.runs.toLocaleString("en-US")}</Var>
                  </b>{" "}
                  runs on your #1 project (
                  <b>
                    <Var>{projectCount}</Var>
                  </b>{" "}
                  projects total).
                </T>
              ) : (
                <T>
                  <b>
                    <Var>{topProject.threads.toLocaleString("en-US")}</Var>
                  </b>{" "}
                  threads ·{" "}
                  <b>
                    <Var>{topProject.runs.toLocaleString("en-US")}</Var>
                  </b>{" "}
                  runs this year.
                </T>
              )
            ) : (
              <>
                <b className="hg-num">
                  <Count to={model.threads} ms={320} />
                </b>{" "}
                {copy.threadsUnit(model.threads)} ·{" "}
                <b className="hg-num">
                  <Count to={model.prompts} ms={320} />
                </b>{" "}
                {copy.promptsUnit(model.prompts)}.
              </>
            )}
          </p>
        </div>
        {!portrait && topProject ? (
          <div
            className="hg-num"
            style={{
              fontSize: titleBase,
              fontWeight: 700,
              letterSpacing: "-0.055em",
              lineHeight: 0.94,
              color: COBALT,
              whiteSpace: "nowrap",
            }}
          >
            <Mask ms={220}>
              <Count to={topPct} ms={260} dur={900} />%
            </Mask>
          </div>
        ) : null}
      </div>

      <div
        className="hz-abs"
        aria-hidden="true"
        style={{
          left: 0,
          top: hy - maxH,
          width: w,
          height: maxH,
          contain: "layout style paint",
        }}
      >
        {cadence.v.map((v, i) => {
          const hh = Math.max(4, Math.round(v * maxH));
          const dayKey = cadence.days[i] ?? `bar-${i}`;
          const waveDelay = 200 + Math.round((i / Math.max(1, cadence.v.length - 1)) * 320);
          return (
            <div
              key={dayKey}
              className="hz-bar"
              style={{
                left: half(i * pitch + (pitch - bw) / 2),
                width: bw,
                height: hh,
                background: cadence.top.has(i) ? COBALT : "#0E1015",
                ...d(waveDelay),
              }}
            />
          );
        })}
      </div>

      <div className="hg-rule hz-growx" style={{ top: hy, height: rule, ...d(240) }} />

      <div
        className="hz-abs"
        style={{
          left: m,
          right: m,
          top: hy + rule + (portrait ? 16 : 22),
          display: "flex",
          flexDirection: "column",
          gap: portrait ? 14 : 20,
        }}
      >
        {runnerUps.length > 0 ? (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: portrait
                ? `repeat(${Math.min(2, runnerUps.length)}, minmax(0, 1fr))`
                : `repeat(${runnerUps.length}, minmax(0, 1fr))`,
              gap: portrait ? "12px 14px" : "clamp(18px, 2.4cqw, 40px)",
            }}
          >
            {runnerUps.map((proj, idx) => {
              const pct = Math.max(1, Math.round((proj.runs / totalRuns) * 100));
              return (
                <div
                  key={proj.projectId}
                  className="hz-fade"
                  style={{ display: "flex", alignItems: "baseline", gap: 10, ...d(520 + idx * 75) }}
                >
                  <span
                    className="hg-num"
                    style={{
                      fontSize: runnerPctSize,
                      fontWeight: 700,
                      letterSpacing: "-0.05em",
                      lineHeight: 1,
                      color: "#0E1015",
                    }}
                  >
                    <Count to={pct} ms={560 + idx * 75} dur={650} />%
                  </span>
                  <span
                    style={{
                      fontSize: runnerNameSize,
                      fontWeight: 600,
                      letterSpacing: "-0.024em",
                      color: "rgba(14,16,21,0.62)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      minWidth: 0,
                    }}
                  >
                    {proj.title}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        {!portrait && notablePrs.length > 0 ? (
          <div
            className="hz-fade"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              paddingTop: runnerUps.length > 0 ? 8 : 0,
              ...d(780),
            }}
          >
            {notablePrs.map((pr, idx) => (
              <div
                key={`${pr.repository ?? ""}-${pr.number ?? idx}-${pr.title}`}
                className="hz-mono"
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  gap: 16,
                  fontSize: "clamp(12px, 1.05cqw, 15px)",
                  color: "rgba(14,16,21,0.72)",
                }}
              >
                <span
                  style={{
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    minWidth: 0,
                  }}
                >
                  <b style={{ color: COBALT }}>
                    {pr.number !== null ? `#${pr.number}` : <T>TOP PR</T>}
                  </b>{" "}
                  · {truncateLabel(pr.title, 68)}
                </span>
                {pr.linesAdded > 0 || pr.linesDeleted > 0 ? (
                  <span style={{ flexShrink: 0, color: "#0E1015", fontWeight: 600 }}>
                    +{formatCompactLines(pr.linesAdded)} / −{formatCompactLines(pr.linesDeleted)}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        ) : !portrait && model.deepestThread ? (
          <div
            className="hz-mono hz-fade"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "baseline",
              gap: 16,
              paddingTop: runnerUps.length > 0 ? 8 : 0,
              fontSize: "clamp(12px, 1.05cqw, 15px)",
              color: "rgba(14,16,21,0.72)",
              ...d(780),
            }}
          >
            <span
              style={{
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
              }}
            >
              <b style={{ color: COBALT }}>
                <T>DEEPEST THREAD</T>
              </b>{" "}
              · {truncateLabel(model.deepestThread.title, 56)}
            </span>
            <span style={{ flexShrink: 0, color: "#0E1015", fontWeight: 600 }}>
              {model.deepestThread.runs.toLocaleString("en-US")} runs
            </span>
          </div>
        ) : null}
      </div>
    </>
  );
}

/* A bold figure's first glyph has its own side bearing ("1", "4" and "7" sit further in than "$").
   This pulls the figure left by exactly that much, so its ink starts on the gutter like the line
   under it. */
function inkInset(text: string): CSSProperties {
  const bearing = inkBounds(text.slice(0, 1), 100, 700, false).left / 100;
  return { marginLeft: `${(-bearing).toFixed(3)}em` };
}

/* ───────────────────────── 03 · API Value ───────────────────────── */

function ValueBeat({ model, vp, hideMoney, onOpenUsage, copy }: BeatProps) {
  const { w, h, m, portrait, hy, hero } = vp;
  const val = deriveValueMetrics(model, hideMoney);
  const spanDays = Math.max(1, model.dailyBars.length || model.activeDays);
  const rule = portrait ? 4 : 5;
  const wall = 2;
  const vw = Math.round(w - m * 2);
  const vh = Math.round(portrait ? clamp(118, h * 0.2, 176) : clamp(96, h * 0.14, 144));
  const solid = Math.max(14, Math.round(vw * val.billedShare));
  const ticks: number[] = [];
  for (let p = 5; p < 100; p += 5) ticks.push(p);
  const labelSize = portrait ? "clamp(10px, 2.7cqw, 12.5px)" : "clamp(14px, 1.2cqw, 18px)";
  const labelTrack = portrait ? "0.06em" : undefined;
  const fittedPortraitHero = portrait ? fit(val.heroText, hero, 700, false, -0.06, vw) : undefined;

  return (
    <>
      <div className="hz-copy">
        <div
          className="hz-hero"
          style={{
            ...inkInset(val.heroText),
            ...(fittedPortraitHero && fittedPortraitHero < hero
              ? { fontSize: fittedPortraitHero }
              : {}),
          }}
        >
          <Mask ms={140}>
            {!val.effectiveHideMoney ? (
              val.costUsd < 100_000 ? (
                <>
                  $<Count to={Math.round(val.costUsd)} ms={200} />
                </>
              ) : (
                val.costStr
              )
            ) : val.hasTokens ? (
              val.tokensStr
            ) : (
              <Count to={model.prompts} ms={200} />
            )}
          </Mask>
        </div>
        <p className="hz-statement hz-gap hz-fade" style={d(300)}>
          {!val.effectiveHideMoney ? (
            model.mergedPullRequests >= 5 ? (
              <T>
                of API work,{" "}
                <b>
                  $<Var>{Math.max(1, Math.round(val.costUsd / model.mergedPullRequests))}</Var>
                </b>{" "}
                blended per merged PR across{" "}
                <b>
                  <Var>{val.tokensStr}</Var>
                </b>{" "}
                tokens.
              </T>
            ) : model.prompts > 0 ? (
              <T>
                of API work,{" "}
                <b>
                  $<Var>{(val.costUsd / model.prompts).toFixed(2)}</Var>
                </b>{" "}
                per prompt across{" "}
                <b>
                  <Var>{val.tokensStr}</Var>
                </b>{" "}
                tokens.
              </T>
            ) : (
              <T>
                of API work, for{" "}
                <b>
                  <Var>{val.tokensStr}</Var>
                </b>{" "}
                tokens.
              </T>
            )
          ) : val.hasTokens ? (
            val.cacheHitPct > 0 ? (
              <T>
                tokens processed ·{" "}
                <b>
                  <Var>{val.cacheHitPct}</Var>%
                </b>{" "}
                cache hit rate
              </T>
            ) : (
              <T>
                tokens processed across{" "}
                <b>
                  <Var>{model.prompts.toLocaleString("en-US")}</Var>
                </b>{" "}
                prompts.
              </T>
            )
          ) : (
            <T>
              prompts sent across{" "}
              <b>
                <Var>{model.threads.toLocaleString("en-US")}</Var>
              </b>{" "}
              threads.
            </T>
          )}
        </p>
        {model.needsUsageAccess ? (
          <div className="hz-fade" style={{ marginTop: portrait ? 12 : 16, ...d(420) }}>
            <button type="button" className="hz-usage-cta" onClick={onOpenUsage}>
              {copy.connectUsage}
            </button>
          </div>
        ) : null}
      </div>

      <div
        className="hz-abs"
        style={{
          left: m,
          right: m,
          top: hy - vh - (portrait ? 30 : 36),
          display: "flex",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <span
          className="hz-mono hz-fade"
          style={{ fontSize: labelSize, letterSpacing: labelTrack, color: MINT, ...d(920) }}
        >
          {!val.effectiveHideMoney
            ? copy.apiValue(val.costStr)
            : val.hasTokens
              ? copy.freshTokens
              : copy.threads(model.threads)}
        </span>
        <span
          className="hz-mono hz-fade"
          style={{
            fontSize: labelSize,
            letterSpacing: labelTrack,
            color: CREAM,
            textAlign: "right",
            ...d(1640),
          }}
        >
          {!val.effectiveHideMoney
            ? copy.uncachedFootprint(val.uncachedStr)
            : val.hasTokens
              ? copy.fullTokenFootprint
              : copy.runs(model.runs)}
        </span>
      </div>

      <div
        className="hz-abs"
        style={{ left: m, top: hy - vh, width: vw, height: vh, overflow: "hidden" }}
      >
        <div className="hg-vessel-lift" style={d(420)}>
          <div className="hg-vessel-wall" />
          <div className="hg-vessel">
            {vw - solid > 4 ? (
              <div className="hg-vessel-saved" style={{ left: solid, ...d(1460) }} />
            ) : null}
            <svg width={vw} height={vh} viewBox={`0 0 ${vw} ${vh}`} aria-hidden="true">
              {ticks.map((p) => {
                const x = Math.min(vw - wall, Math.round((p / 100) * (vw - wall)));
                const major = p % 10 === 0;
                return (
                  <rect
                    key={p}
                    x={x}
                    y={0}
                    width={major ? 2 : 1}
                    height={major ? 18 : 9}
                    fill={CREAM}
                    opacity={major ? 1 : 0.5}
                  />
                );
              })}
            </svg>
            <div
              className="hg-vessel-solid"
              style={cssVars({ "--d": "820ms", "--rest": `${solid - vw}px` })}
            />
            {vw - solid >= (portrait ? 140 : 220) &&
            ((!val.effectiveHideMoney && val.savingsUsd > 0) ||
              (val.effectiveHideMoney && val.hasTokens && val.cacheHitPct > 0)) ? (
              <div
                className="hz-abs hz-fade"
                style={{
                  left: solid,
                  right: 0,
                  top: 0,
                  bottom: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  paddingTop: 12,
                  pointerEvents: "none",
                  ...d(1720),
                }}
              >
                <span
                  style={{
                    fontSize: portrait ? "clamp(18px, 5cqw, 26px)" : "clamp(22px, 2.2cqw, 34px)",
                    fontWeight: 700,
                    letterSpacing: "-0.03em",
                    color: CREAM,
                    textAlign: "center",
                  }}
                >
                  <T>
                    <span style={{ color: MINT }}>
                      <Var>{!val.effectiveHideMoney ? val.savingsStr : `${val.cachedPctStr}%`}</Var>
                    </span>{" "}
                    saved by cache
                  </T>
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="hg-rule hz-growx" style={{ top: hy, height: rule, ...d(240) }} />

      <div
        className="hz-abs"
        style={{
          left: m,
          right: m,
          top: hy + rule + 18,
          display: "flex",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <span
          className="hz-mono hz-fade"
          style={{ fontSize: labelSize, letterSpacing: labelTrack, color: MINT, ...d(920) }}
        >
          {val.hasMoney || val.hasTokens ? `${val.billedPctStr}%` : `${model.activeDays}d`}
        </span>
        <span
          className="hz-mono hz-fade"
          style={{
            fontSize: labelSize,
            letterSpacing: labelTrack,
            textAlign: "right",
            ...d(1640),
          }}
        >
          {!val.effectiveHideMoney ? (
            val.savingsUsd > 0 ? (
              portrait ? (
                <T>
                  <b>
                    <Var>{val.savingsStr}</Var>
                  </b>{" "}
                  never billed · <Var>{val.cacheHitPct}</Var>% cache
                </T>
              ) : (
                <T>
                  <b>
                    <Var>{val.savingsStr}</Var>
                  </b>{" "}
                  never billed · <Var>{val.cacheHitPct}</Var>% cache hits
                </T>
              )
            ) : (
              <T>
                <b>
                  <Var>{val.tokensStr}</Var>
                </b>{" "}
                tokens processed · BYO sub
              </T>
            )
          ) : val.hasTokens && val.cacheHitPct > 0 ? (
            <T>
              <b>
                <Var>{val.cachedPctStr}</Var>%
              </b>{" "}
              served from prompt cache
            </T>
          ) : (
            <>
              {copy.byoSubscription} · <b>{spanDays}</b> {copy.daysUnit(spanDays)}
            </>
          )}
        </span>
      </div>
    </>
  );
}

/* ───────────────────────── 04 · Peak Fleet ───────────────────────── */

const SKY = "#7DE3FF";

function formatPeakParts(
  iso: string | null,
  timeZone: string,
): {
  readonly shortDate: string;
  readonly weekdayDate: string;
  readonly timeStr: string;
} | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const shortDate = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
  }).format(ms);
  const weekdayDate = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  })
    .format(ms)
    .toUpperCase();
  const timeStr = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).format(ms);
  return { shortDate, weekdayDate, timeStr };
}

function FleetBeat({ model, vp, copy }: BeatProps) {
  const { w, h, m, portrait, hy, top, hero, statement } = vp;
  const peakAgents = Math.max(1, model.peakConcurrentAgents);
  const peakThreads = Math.max(1, model.peakConcurrentThreads);
  const peakSubagents = Math.max(0, model.peakConcurrentSubagents);
  const rule = portrait ? 4 : 5;
  const rw = Math.round(w - m * 2);
  const fleetHero = portrait ? hero : Math.round(hero * 0.86);
  const statNum = clamp(44, Math.min(w * 0.056, h * 0.092), 92);
  const copyBottom = top + fleetHero + (portrait ? 6 : 10) + statement * (portrait ? 2.4 : 1.4);
  const peakParts = formatPeakParts(model.peakConcurrentAt, model.timeZone);
  const peakAxis = derivePeakAxis(model, w / 2, w, copy);
  const agentsLine = copy.agentsAtOnce(peakAgents);
  const labelSize = portrait ? "clamp(11px, 2.9cqw, 14px)" : "clamp(11px, 0.95cqw, 14px)";

  const avgConcurrency =
    model.wallClockActiveSeconds > 60 ? model.activeAgentSeconds / model.wallClockActiveSeconds : 1;
  const showInnerArc = peakAgents >= 3 && avgConcurrency >= 1.15;

  const availH = Math.max(104, hy - copyBottom - (portrait ? 22 : 24));
  const rx = Math.round(rw / 2);
  const ry = Math.round(availH);
  const cx = Math.round(w / 2);
  const rayCount = Math.min(peakAgents, 48);
  const spanDeg = rayCount <= 1 ? 0 : clamp(64, (rayCount - 1) * 14, 170);
  const spanRad = (spanDeg * Math.PI) / 180;
  const approxArc = spanRad * Math.sqrt((rx * rx + ry * ry) / 2);
  const arcPitch = rayCount <= 1 ? 24 : approxArc / Math.max(1, rayCount - 1);
  const rayW = clamp(2.5, Math.round(arcPitch * 0.24 * 2) / 2, 8);
  const innerFrac = 0.14;
  const hubR = Math.round(clamp(8, ry * 0.055, 16));
  const splitColors = peakThreads >= 2 && peakSubagents >= 2;
  const subRayCount = splitColors
    ? Math.max(1, Math.round((peakSubagents / peakAgents) * rayCount))
    : 0;
  const mid = (rayCount - 1) / 2;

  const ellipseArc = (ex: number, ey: number, deg = 176) => {
    const half = ((deg / 2) * Math.PI) / 180;
    const x1 = cx - ex * Math.sin(half);
    const y1 = hy - ey * Math.cos(half);
    const x2 = cx + ex * Math.sin(half);
    const y2 = hy - ey * Math.cos(half);
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${ex.toFixed(1)} ${ey.toFixed(1)} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  };
  const innerArcScale = clamp(0.28, avgConcurrency / peakAgents, 0.82);

  const rays = Array.from({ length: rayCount }, (_, i) => {
    const theta = rayCount <= 1 ? 0 : -spanRad / 2 + (i / (rayCount - 1)) * spanRad;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    const wave = 0.84 + 0.16 * Math.abs(Math.cos(i * 1.15));
    const dxFull = rx * sinT;
    const dyFull = ry * cosT;
    const fullLen = Math.hypot(dxFull, dyFull);
    const angleDeg = (Math.atan2(dxFull, dyFull) * 180) / Math.PI;
    const startLen = fullLen * innerFrac;
    const beamLen = Math.max(14, fullLen * wave - startLen);
    const tipX = cx + dxFull * wave;
    const tipY = hy - dyFull * wave;
    const rimX = cx + dxFull;
    const rimY = hy - dyFull;
    const startX = cx + dxFull * innerFrac;
    const startY = hy - dyFull * innerFrac;
    const distFromCenter = mid > 0 ? Math.abs(i - mid) / mid : 0;
    const delay = 260 + Math.round(distFromCenter * 320);
    const isSub = subRayCount > 0 && i >= rayCount - subRayCount;
    return {
      i,
      angleDeg,
      fullLen,
      startLen,
      beamLen,
      startX,
      startY,
      rimX,
      rimY,
      tipX,
      tipY,
      delay,
      isSub,
      opacity: 0.78 + 0.22 * wave,
    };
  });

  const showFanOutTop = model.maxSubagentFanOut >= 2;
  const showWorktreesTop = !showFanOutTop && model.worktreeThreads >= 2;
  const showPortraitFanOut = portrait && showFanOutTop;
  const showFooterWorktrees = model.worktreeThreads >= 2 && !showWorktreesTop;
  const showFooterSteers = model.liveSteers >= 2 && !(showPortraitFanOut && showFooterWorktrees);
  const hasRightFooter = showPortraitFanOut || showFooterWorktrees || showFooterSteers;

  return (
    <>
      <div className="hz-copy">
        <div
          className="hz-hero"
          style={{ ...(portrait ? {} : { fontSize: fleetHero }), ...inkInset(String(peakAgents)) }}
        >
          <Mask ms={140}>
            <Count to={peakAgents} ms={200} dur={800} />
          </Mask>
        </div>
        <p
          className="hz-statement hz-fade"
          style={{
            marginTop: portrait ? 6 : 10,
            maxWidth: portrait ? undefined : Math.max(380, Math.round(w - m * 2 - 260)),
            ...d(300),
          }}
        >
          {peakAgents >= 2 ? (
            peakParts ? (
              <T>
                <b>agents running in parallel at your peak</b>, on <Var>{peakParts.shortDate}</Var>{" "}
                at <Var>{peakParts.timeStr}</Var>.
              </T>
            ) : (
              <T>
                <b>agents running in parallel at your peak.</b> All driven by one person.
              </T>
            )
          ) : (
            <b>{agentsLine}</b>
          )}
        </p>
      </div>

      {!portrait && (showFanOutTop || showWorktreesTop) ? (
        <div
          className="hz-abs hz-fade"
          style={{
            right: m,
            top: Math.round(top + fleetHero * 0.08),
            textAlign: "right",
            ...d(420),
          }}
        >
          {showFanOutTop ? (
            <>
              <div
                className="hg-num"
                style={{
                  fontSize: statNum,
                  fontWeight: 700,
                  letterSpacing: "-0.055em",
                  lineHeight: 0.94,
                }}
              >
                1→
                <span style={{ color: SKY }}>
                  <Count to={model.maxSubagentFanOut} ms={380} dur={700} />
                </span>
              </div>
              <div className="hz-mono" style={{ marginTop: 8, fontSize: labelSize }}>
                <T>FROM A SINGLE PROMPT</T>
              </div>
            </>
          ) : (
            <>
              <div
                className="hg-num"
                style={{
                  fontSize: statNum,
                  fontWeight: 700,
                  letterSpacing: "-0.055em",
                  lineHeight: 0.94,
                  color: SKY,
                }}
              >
                <Count to={model.worktreeThreads} ms={380} dur={700} />
              </div>
              <div className="hz-mono" style={{ marginTop: 8, fontSize: labelSize }}>
                <T>ISOLATED WORKTREES</T>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* Side-to-side Horizon Radar: 1-to-N radial sweep spanning m..w-m directly on hy */}
      <div
        className="hz-abs"
        aria-hidden="true"
        style={{
          left: 0,
          top: 0,
          width: w,
          height: hy,
          overflow: "hidden",
          contain: "layout style paint",
        }}
      >
        <svg
          width={w}
          height={hy}
          viewBox={`0 0 ${w} ${hy}`}
          className="hz-abs"
          style={{ inset: 0 }}
        >
          <defs>
            <radialGradient id="hg-fleet-dome" cx="50%" cy="100%" r="100%">
              <stop offset="0%" stopColor={SKY} stopOpacity="0.22" />
              <stop offset="55%" stopColor={SKY} stopOpacity="0.06" />
              <stop offset="100%" stopColor={SKY} stopOpacity="0" />
            </radialGradient>
          </defs>
          <ellipse
            className="hz-in"
            cx={cx}
            cy={hy}
            rx={rx}
            ry={ry}
            fill="url(#hg-fleet-dome)"
            style={d(220)}
          />
          {rayCount >= 2 ? (
            <>
              <path
                className="hz-in"
                d={ellipseArc(rx, ry)}
                fill="none"
                stroke="rgba(255,255,255,0.22)"
                strokeWidth="1.25"
                style={d(580)}
              />
              <path
                className="hz-in"
                d={ellipseArc(rx * 0.66, ry * 0.66)}
                fill="none"
                stroke="rgba(255,255,255,0.11)"
                strokeWidth="1"
                style={d(620)}
              />
            </>
          ) : null}
          {showInnerArc ? (
            <path
              className="hz-in"
              d={ellipseArc(rx * innerArcScale, ry * innerArcScale)}
              fill="none"
              stroke={SKY}
              strokeOpacity="0.48"
              strokeWidth="1.25"
              strokeDasharray="3 5"
              style={d(680)}
            />
          ) : null}
          {rays.map((ray) => (
            <line
              key={`guide-${ray.i}`}
              className="hz-in"
              x1={ray.startX}
              y1={ray.startY}
              x2={ray.rimX}
              y2={ray.rimY}
              stroke="rgba(255,255,255,0.11)"
              strokeWidth="1"
              style={d(ray.delay + 120)}
            />
          ))}
          {rays.map((ray) => (
            <circle
              key={`tip-${ray.i}`}
              className="hz-in"
              cx={ray.tipX}
              cy={ray.tipY}
              r={Math.max(2.2, rayW * 0.65)}
              fill={SKY}
              style={d(ray.delay + 260)}
            />
          ))}
          <circle
            className="hz-in"
            cx={cx}
            cy={hy}
            r={hubR * 1.9}
            fill="rgba(125,227,255,0.2)"
            style={d(200)}
          />
          <circle className="hz-in" cx={cx} cy={hy} r={hubR} fill={SKY} style={d(220)} />
        </svg>

        {rays.map((ray) => (
          <div
            key={ray.i}
            style={{
              position: "absolute",
              left: cx - rayW / 2,
              bottom: 0,
              width: rayW,
              height: Math.ceil(ray.fullLen),
              transformOrigin: "center bottom",
              transform: `rotate(${ray.angleDeg.toFixed(2)}deg)`,
              pointerEvents: "none",
            }}
          >
            <div
              className="hz-bar"
              style={{
                position: "absolute",
                left: 0,
                bottom: Math.round(ray.startLen),
                width: rayW,
                height: Math.round(ray.beamLen),
                borderRadius: rayW / 2,
                background: ray.isSub ? SKY : "#FFFFFF",
                opacity: ray.opacity,
                ...d(ray.delay),
              }}
            />
          </div>
        ))}
      </div>

      <div className="hg-rule hz-growx" style={{ top: hy, height: rule, ...d(240) }} />

      <div
        className="hz-abs hz-fade"
        style={{
          left: m,
          right: m,
          top: hy + rule + 18,
          display: portrait ? "flex" : "grid",
          flexDirection: portrait ? "column" : undefined,
          gridTemplateColumns: portrait ? undefined : "1fr auto 1fr",
          alignItems: portrait ? "flex-start" : "baseline",
          gap: portrait ? 8 : 16,
          ...d(740),
        }}
      >
        <span className="hz-mono" style={{ fontSize: labelSize, color: SKY }}>
          {peakParts
            ? copy.peakAt(`${peakParts.weekdayDate} · ${peakParts.timeStr.toUpperCase()}`)
            : peakAxis.pillLabel}
        </span>
        {!portrait ? (
          <span
            className="hz-mono"
            style={{
              fontSize: labelSize,
              color: "rgba(255,255,255,0.58)",
              textAlign: "center",
            }}
          >
            <T>YOU</T>
          </span>
        ) : null}
        {hasRightFooter ? (
          <span
            className="hz-mono"
            style={{
              fontSize: labelSize,
              color: "rgba(255,255,255,0.78)",
              textAlign: portrait ? "left" : "right",
            }}
          >
            {showPortraitFanOut ? (
              <T>
                1→<Var>{model.maxSubagentFanOut}</Var> FROM ONE PROMPT
              </T>
            ) : null}
            {showPortraitFanOut && (showFooterWorktrees || showFooterSteers) ? " · " : null}
            {showFooterWorktrees ? (
              <T>
                <b>
                  <Var>{model.worktreeThreads.toLocaleString("en-US")}</Var>
                </b>{" "}
                WORKTREES
              </T>
            ) : null}
            {showFooterWorktrees && showFooterSteers ? " · " : null}
            {showFooterSteers ? (
              <T>
                <b>
                  <Var>{model.liveSteers.toLocaleString("en-US")}</Var>
                </b>{" "}
                LIVE STEERS
              </T>
            ) : null}
          </span>
        ) : !portrait ? (
          <span />
        ) : null}
      </div>
    </>
  );
}

/* ───────────────────────── 05 · Agent Time ───────────────────────── */

const CORAL = "#FB7185";

function TimeBeat({ model, vp, copy }: BeatProps) {
  const { w, h, m, portrait, hy, top, hero } = vp;
  const heroInfo = formatHoursHero(model.activeAgentSeconds);
  const hasBusiestHour = model.busiestHourAgentSeconds > 3600;
  const busiestHourStr = formatHourMinutes(model.busiestHourAgentSeconds);
  const parallelism =
    model.wallClockActiveSeconds > 60
      ? Math.max(1, model.activeAgentSeconds / model.wallClockActiveSeconds)
      : 1;
  const parallelismStr = parallelism.toFixed(1);
  const soloInfo = deriveSoloShare(model.longestTurnSeconds);
  const stops = Math.max(0, model.interruptedRuns);
  const fullDays = model.activeAgentSeconds / 86_400;
  const workWeeks = model.activeAgentSeconds / (40 * 3600);
  const daysStr = fullDays.toFixed(1);
  const weeksStr = workWeeks.toFixed(1);
  const busiestHourDateStr = (() => {
    if (!model.busiestHourAt) return null;
    const ms = Date.parse(model.busiestHourAt);
    if (!Number.isFinite(ms)) return null;
    return new Intl.DateTimeFormat("en-US", {
      timeZone: model.timeZone,
      month: "short",
      day: "numeric",
      hour: "numeric",
    }).format(ms);
  })();

  const rule = portrait ? 4 : 5;
  const rw = Math.round(w - m * 2);
  /* A phone's ruler zooms to the shortest scale the longest run fits, so the bar fills most of the
     width instead of a corner of a 24-hour day. */
  const longestHours = model.longestTurnSeconds / 3600;
  const scale = portrait ? ([4, 8, 12].find((hours) => longestHours <= hours * 0.85) ?? 24) : 24;
  const major = scale / 4;
  const seg = Math.round(rw * (scale === 24 ? soloInfo.share : Math.min(1, longestHours / scale)));
  const sub = portrait ? 2 : 4;
  const ticks: number[] = [];
  for (let i = 0; i <= scale * sub; i++) ticks.push(i);

  const solo = portrait ? clamp(46, w * 0.16, 76) : clamp(40, Math.min(w * 0.046, h * 0.078), 78);
  const timeHeroText = hasBusiestHour ? busiestHourStr : `${heroInfo.count}${heroInfo.unit}`;
  const timeHeroSize = !portrait && timeHeroText.length >= 6 ? Math.round(hero * 0.78) : hero;
  const statNum = clamp(40, Math.min(w * 0.048, h * 0.082), 82);
  const labelSize = portrait ? "clamp(11px, 2.9cqw, 14px)" : "clamp(11px, 0.95cqw, 14px)";
  /* The sentence itself is markup, so its width is judged from its label plus the share figure and
     about twelve more letters, which is what "of a day" takes. */
  const soloLabelWraps =
    portrait &&
    measure(
      `${copy.longestSoloRun} · ${soloInfo.pctStr}% ${"x".repeat(12)}`.toUpperCase(),
      clamp(11, w * 0.029, 14),
      500,
      true,
      0.1,
    ) >
      w - m * 2;

  return (
    <>
      <div className="hz-copy">
        <div
          className="hz-hero"
          style={{
            ...inkInset(hasBusiestHour ? busiestHourStr : String(heroInfo.count)),
            fontSize: timeHeroSize,
          }}
        >
          <Mask ms={140}>
            {hasBusiestHour ? (
              busiestHourStr
            ) : (
              <>
                <Count to={heroInfo.count} ms={200} />
                {heroInfo.unit}
              </>
            )}
          </Mask>
        </div>
        <p
          className="hz-statement hz-gap hz-fade"
          style={{
            ...d(300),
            maxWidth: portrait ? undefined : Math.max(420, Math.round(w - m * 2 - 220)),
          }}
        >
          {hasBusiestHour ? (
            model.busiestHourAgentSeconds >= 28_800 ? (
              busiestHourDateStr ? (
                <T>
                  of agent work in <b>one hour</b>, a full workday in 60 minutes (
                  <Var>{busiestHourDateStr}</Var>).
                </T>
              ) : (
                <T>
                  of agent work in <b>one hour</b>, a full workday in 60 minutes.
                </T>
              )
            ) : busiestHourDateStr ? (
              <T>
                of agent work compressed into <b>one hour</b> (<Var>{busiestHourDateStr}</Var>).
              </T>
            ) : (
              <T>
                of agent work compressed into <b>one 60-minute hour</b>.
              </T>
            )
          ) : (
            copy.workedAutonomously
          )}
        </p>
      </div>

      {!portrait && model.activeAgentSeconds >= 3600 ? (
        <div
          className="hz-abs hz-fade"
          style={{
            right: m,
            top: Math.round(top + timeHeroSize * 0.06),
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 18,
            ...d(420),
          }}
        >
          <div style={{ textAlign: "right" }}>
            <div
              className="hg-num"
              style={{
                fontSize: statNum,
                fontWeight: 700,
                letterSpacing: "-0.055em",
                lineHeight: 0.94,
              }}
            >
              {hasBusiestHour ? heroInfo.text : `${daysStr}d`}
            </div>
            <div className="hz-mono" style={{ marginTop: 6, fontSize: labelSize }}>
              {hasBusiestHour ? <T>AGENT TIME ALL YEAR</T> : copy.fullDays}
            </div>
          </div>
          <div style={{ textAlign: "right" }}>
            <div
              className="hg-num"
              style={{
                fontSize: statNum,
                fontWeight: 700,
                letterSpacing: "-0.055em",
                lineHeight: 0.94,
              }}
            >
              {hasBusiestHour ? `${parallelismStr}×` : `${weeksStr}w`}
            </div>
            <div className="hz-mono" style={{ marginTop: 6, fontSize: labelSize }}>
              {hasBusiestHour ? <T>PARALLELISM</T> : copy.workWeeks}
            </div>
          </div>
        </div>
      ) : null}

      <div
        className="hz-abs"
        style={{
          left: m,
          right: m,
          bottom: h - hy + 46,
          display: "flex",
          flexDirection: portrait ? "column" : "row",
          justifyContent: "space-between",
          alignItems: portrait ? "flex-start" : "baseline",
          gap: portrait ? 16 : 24,
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: portrait ? "column" : "row",
            alignItems: portrait ? "flex-start" : "baseline",
            gap: portrait ? 6 : "1em",
          }}
        >
          <span
            className="hz-fade"
            style={{
              fontSize: solo,
              fontWeight: 700,
              letterSpacing: "-0.05em",
              lineHeight: 1,
              ...inkInset(soloInfo.durationStr),
              ...d(760),
            }}
          >
            {soloInfo.durationStr}
          </span>
          <span
            className="hz-mono hz-fade"
            style={{
              fontSize: labelSize,
              /* A longer language takes a second line on a phone instead of running off it. */
              ...(soloLabelWraps ? { whiteSpace: "normal", lineHeight: 1.5 } : {}),
              ...d(840),
            }}
          >
            {model.longestTurnSeconds > 0 ? (
              <T>
                Longest solo run ·{" "}
                <b>
                  <Var>{soloInfo.pctStr}</Var>%
                </b>{" "}
                of a day
              </T>
            ) : (
              copy.longestSoloRun
            )}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "baseline", gap: "0.75em" }}>
          <span
            className="hz-fade hg-num"
            style={{
              fontSize: solo,
              fontWeight: 700,
              letterSpacing: "-0.05em",
              lineHeight: 1,
              color: CORAL,
              ...inkInset(String(stops)),
              ...d(860),
            }}
          >
            <Count to={stops} ms={880} />×
          </span>
          <span className="hz-mono hz-fade" style={{ fontSize: labelSize, ...d(920) }}>
            <b>{stops === 0 ? copy.uninterrupted : copy.stopPressed}</b>
          </span>
        </div>
      </div>

      <svg
        className="hz-abs hz-in"
        style={{ left: m, top: hy - 22, overflow: "visible", ...d(520) }}
        width={rw}
        height={22}
        viewBox={`0 0 ${rw} 22`}
        aria-hidden="true"
      >
        {ticks.map((t) => {
          const hour = t % sub === 0;
          const six = t % (sub * major) === 0;
          const len = six ? 20 : hour ? 12 : 5;
          const thick = six ? 2 : 1;
          const x = Math.min(rw - thick, Math.round((t / (scale * sub)) * (rw - thick)));
          return (
            <rect
              key={`tick-${t}`}
              x={x}
              y={22 - len}
              width={thick}
              height={len}
              fill="#FFFFFF"
              opacity={six ? 1 : hour ? 0.6 : 0.3}
            />
          );
        })}
      </svg>
      <div
        className="hz-abs"
        style={{ left: 0, top: hy, width: w, height: rule, background: "#2C303B" }}
      />
      {seg > 0 ? (
        <>
          <div
            className="hz-abs hz-growx"
            style={{
              left: m,
              top: hy - 3,
              width: seg,
              height: rule + 3,
              background: "#FFFFFF",
              ...d(700),
            }}
          />
          <div
            className="hz-abs hz-in"
            style={{
              left: m + seg - 2,
              top: hy - 34,
              width: 2,
              height: 34 + rule,
              background: "#FFFFFF",
              ...d(1300),
            }}
          />
        </>
      ) : null}
      {[0, major, major * 2, major * 3, scale].map((hr) => (
        <div
          key={hr}
          className="hz-abs hz-mono hz-in"
          style={{
            left: m + Math.round((hr / scale) * (rw - 1)),
            top: hy + rule + 12,
            transform: hr === 0 ? "none" : hr === scale ? "translateX(-100%)" : "translateX(-50%)",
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

const ESPRESSO = "#191412";
const SUNSET_INK = "linear-gradient(100deg,#F59E0B 0%,#F4511E 48%,#D81B60 100%)";

function RhythmBeat({ model, vp, onHold, copy }: BeatProps) {
  const { w, h, m, portrait, hy, top, headline, statement } = vp;
  const [scrub, setScrub] = useState<number | null>(null);
  const { hourly, hourlyMax, peakHour } = deriveHourly(model);
  const title = copy.archetypeTitle(model.behaviorArchetype);
  const timing = splitTitle(title);
  const medianStr = formatMinuteLabel(model.medianPromptMinute, peakHour);
  const rule = portrait ? 4 : 5;
  const side = clamp(30, Math.min(portrait ? w * 0.115 : w * 0.06, h * 0.14), 120);
  /* A translated title can be wider than the English one; it shrinks to its room, never clips.
     On a wide screen that room is what the clock beside it leaves. */
  const titleBase = portrait ? headline : clamp(44, Math.min(w * 0.072, h * 0.16), 190);
  const titleLines = portrait
    ? timing.line2
      ? [timing.line1, `${timing.line2}${copy.titleStop}`]
      : [`${timing.line1}${copy.titleStop}`]
    : [`${title}${copy.titleStop}`];
  const titleRoom = portrait
    ? w - m * 2
    : w - m * 2 - measure(medianStr, titleBase, 700, false, -0.055) - clamp(16, w * 0.024, 40);
  const titleSize = Math.min(
    ...titleLines.map((line) => fit(line, titleBase, 700, false, -0.056, titleRoom)),
  );
  /* On a phone the reason wraps onto a second line. */
  const reasonH = statement * 1.3 * (portrait ? 2 : 1) + 14;
  const copyBottom =
    (portrait ? top + headline * 2 + 18 + side + 12 : top + headline + 44) + reasonH;
  const pillHeadroom = portrait ? 84 : 44;
  const rh = Math.round(
    clamp(76, Math.min(portrait ? h * 0.235 : h * 0.36, hy - copyBottom - pillHeadroom), 420),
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
  const rowH = portrait ? 3 : 4;
  const rowPitch = portrait ? 7 : 9;
  const below = rule + 6;
  const colW = w / 24;
  const peakX = Math.round(xAt(peakHour));
  const peakY = yAt(hourly[peakHour] ?? 0);
  const pickHour = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    setScrub(clamp(0, Math.floor(((e.clientX - box.left) / box.width) * 24), 23));
  };
  const scrubX = scrub === null ? 0 : Math.round(xAt(scrub));
  const pillW = portrait ? 180 : 204;

  return (
    <>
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
        <div style={portrait ? undefined : { flex: "1 1 auto", minWidth: 0 }}>
          <div
            className="hz-headline"
            style={
              titleSize < titleBase
                ? { fontSize: titleSize }
                : portrait
                  ? undefined
                  : { fontSize: "clamp(44px,min(7.2cqw,16cqh),190px)" }
            }
          >
            {portrait ? (
              <>
                <Mask ms={140}>{titleLines[0]}</Mask>
                {titleLines[1] ? <Mask ms={210}>{titleLines[1]}</Mask> : null}
              </>
            ) : (
              <Mask ms={140}>{titleLines[0]}</Mask>
            )}
          </div>
          <p className="hz-statement hz-gap hz-fade" style={{ textWrap: "balance", ...d(300) }}>
            {copy.archetypeTagline(model.behaviorArchetype)}
          </p>
          <p className="hz-mono hz-fade" style={{ marginTop: 10, ...d(420) }}>
            {[
              model.peakConcurrentAgents >= 2 ? `${model.peakConcurrentAgents} peak agents` : null,
              model.subagentsSpawned > 0
                ? `${model.subagentsSpawned.toLocaleString("en-US")} subagents`
                : null,
              model.mobilePrompts > 0
                ? `${model.mobilePrompts.toLocaleString("en-US")} from phone`
                : null,
              model.liveSteers > 0
                ? `${model.liveSteers.toLocaleString("en-US")} live steers`
                : null,
            ]
              .filter(Boolean)
              .slice(0, portrait ? 2 : 3)
              .join(" · ")}
          </p>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: portrait ? "flex-start" : "flex-end",
            ...(portrait ? { marginTop: 18 } : {}),
          }}
        >
          <div
            style={{
              fontSize: portrait ? side : "clamp(44px,min(7.2cqw,16cqh),190px)",
              fontWeight: 700,
              letterSpacing: "-0.055em",
              lineHeight: portrait ? 1 : 0.94,
              whiteSpace: "nowrap",
            }}
          >
            <Mask ms={260}>
              <span className="hz-ink" style={{ backgroundImage: SUNSET_INK }}>
                {medianStr}
              </span>
            </Mask>
          </div>
          <span className="hz-mono hz-fade" style={{ marginTop: 6, ...d(340) }}>
            <T>Median prompt time</T>
          </span>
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
            <linearGradient id="hgDay" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={w} y2="0">
              {DAY_HUE.map(([at, color]) => (
                <stop key={at} offset={at} stopColor={color} />
              ))}
            </linearGradient>
          </defs>
          <path d={area} fill="url(#hgDay)" />
          <path
            d={line}
            fill="none"
            stroke={ESPRESSO}
            strokeWidth={portrait ? 2.5 : 3.5}
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div className="hg-rule hz-growx" style={{ top: hy, height: rule, ...d(240) }} />

      <div
        className="hz-abs hz-drop"
        style={{ left: 0, top: hy + below, width: w, height: rows * rowPitch, ...d(540) }}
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
              return (
                <rect
                  key={`spec-${hr}-${r}`}
                  x={Math.round(hr * colW + (colW - cw) / 2)}
                  y={r * rowPitch}
                  width={cw}
                  height={rowH}
                  rx={rowH / 2}
                  fill={scrub === hr ? ESPRESSO : mixStops(DAY_HUE, (hr + 0.5) / 24, 1)}
                />
              );
            });
          })}
        </svg>
      </div>

      <div
        className="hz-abs hz-fade"
        style={{
          left: peakX - 1,
          top: peakY - 46,
          width: 2,
          height: 38,
          background: ESPRESSO,
          visibility: scrub === null ? "visible" : "hidden",
          ...d(1080),
        }}
      />
      <div
        className="hz-abs hz-fade"
        style={{
          left: clamp(m, peakX - 70, w - m - 140),
          top: peakY - 74,
          width: 140,
          display: "flex",
          justifyContent: "center",
          visibility: scrub === null ? "visible" : "hidden",
          ...d(1080),
        }}
      >
        <span className="hg-pill">
          <span className="hz-mono">{copy.peakAt(HOUR_LABEL(peakHour))}</span>
        </span>
      </div>

      {scrub !== null ? (
        <>
          <div
            className="hz-abs"
            style={{
              left: scrubX - 1,
              top: hy - rh - 34,
              width: 2,
              height: rh + 34 + below + rows * rowPitch,
              background: ESPRESSO,
              pointerEvents: "none",
            }}
          />
          <div
            className="hz-abs"
            style={{
              left: clamp(m, scrubX - pillW / 2, w - m - pillW),
              top: hy - rh - 62,
              width: pillW,
              display: "flex",
              justifyContent: "center",
              pointerEvents: "none",
            }}
          >
            <span className="hg-pill">
              <span className="hz-mono">
                {HOUR_LABEL(scrub)} · {copy.prompts(hourly[scrub] ?? 0)}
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
            /* The end labels sit on the gutters; the rest sit on their hour's start, which keeps the
               five evenly spaced. */
            left: hr === 0 ? m : hr === 23 ? w - m : (hr / 24) * w,
            top: hy + below + rows * rowPitch + 12,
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
          height: rh + 30 + below + rows * rowPitch + 8,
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

const TERRACOTTA = "#C85A36";

function ModelsBeat({ model, vp, onOpenUsage, copy }: BeatProps) {
  const { w, h, m, portrait, hy, headline } = vp;
  const models = deriveModels(model);
  const topModel = models[0];
  const runnerUps = models.slice(1);
  const segs = buildModelSegments(models, w, portrait ? 3 : 4);

  const stripH = portrait ? 18 : 26;
  const yBottom = hy - stripH / 2 - 8;
  const yArch = hy - stripH / 2 - 34;
  const r = 9;
  const topRelay = model.providerRelays[0] ?? null;
  const totalRelays = model.providerRelays.reduce((sum, entry) => sum + entry.count, 0);
  const handoffs = totalRelays > 0 ? totalRelays : Math.max(0, model.providerHandoffs);
  const conduit =
    topRelay !== null
      ? resolveConduit(segs, copy.providerHandoffs, {
          from: topRelay.from,
          to: topRelay.to,
          label: `${providerDisplayName(topRelay.from)} → ${providerDisplayName(topRelay.to)}`,
        })
      : null;

  const iw = w - m * 2;
  const titleBase = portrait ? headline : clamp(64, Math.min(w * 0.105, h * 0.21), 240);
  const pctStr = topModel ? `${topModel.pct}%` : "";
  const pctGap = clamp(20, w * 0.028, 48);
  const leadSize = topModel
    ? fit(
        topModel.name,
        titleBase,
        700,
        false,
        -0.055,
        portrait ? iw : Math.max(120, iw - measure(pctStr, titleBase, 700, false, -0.055) - pctGap),
      )
    : titleBase;
  const leadPct = portrait ? Math.round(leadSize * 0.84) : leadSize;
  const topAccent = topModel ? graphicModelInk(topModel.provider, 0)[1] : TERRACOTTA;

  const dir = conduit ? (conduit.x2 >= conduit.x1 ? 1 : -1) : 1;
  const conduitLabel =
    topRelay !== null
      ? dir === 1
        ? `${providerDisplayName(topRelay.from)} → ${providerDisplayName(topRelay.to)}`
        : `${providerDisplayName(topRelay.to)} ← ${providerDisplayName(topRelay.from)}`
      : "";
  const conduitCount = topRelay?.count ?? handoffs;
  const conduitPath = conduit
    ? `M${conduit.x1},${yBottom} V${yArch + r} Q${conduit.x1},${yArch} ${conduit.x1 + dir * r},${yArch} H${conduit.x2 - dir * r} Q${conduit.x2},${yArch} ${conduit.x2},${yArch + r} V${yBottom - 6}`
    : "";

  return (
    <>
      <div className="hz-copy">
        {topModel ? (
          <>
            <div
              style={{
                display: "flex",
                flexDirection: portrait ? "column" : "row",
                justifyContent: "space-between",
                alignItems: portrait ? "flex-start" : "baseline",
                gap: portrait ? Math.round(leadSize * 0.18) : pctGap,
              }}
            >
              <div
                style={{
                  fontSize: leadSize,
                  fontWeight: 700,
                  letterSpacing: "-0.055em",
                  lineHeight: 0.94,
                  marginLeft: "-0.03em",
                  whiteSpace: "nowrap",
                  color: topAccent,
                }}
              >
                <Mask ms={140}>{topModel.name}</Mask>
              </div>
              <div
                className="hg-num"
                style={{
                  fontSize: leadPct,
                  fontWeight: 700,
                  letterSpacing: "-0.055em",
                  lineHeight: 0.94,
                  whiteSpace: "nowrap",
                  color: "#0E1015",
                  ...(portrait ? inkInset(String(topModel.pct)) : {}),
                }}
              >
                <Mask ms={220}>
                  <Count to={topModel.pct} ms={300} />%
                </Mask>
              </div>
            </div>
            <p className="hz-statement hz-gap hz-fade" style={{ textWrap: "balance", ...d(340) }}>
              <b>
                <T>Your most used model.</T>
              </b>
              {handoffs > 0 ? (
                <>
                  <br />
                  <T>
                    You handed work between providers{" "}
                    <b>
                      <Var>{handoffs.toLocaleString("en-US")}</Var> times
                    </b>
                    .
                  </T>
                </>
              ) : null}
            </p>
          </>
        ) : (
          <div>
            <div className="hz-headline">
              <Mask ms={140}>{copy.noModelData}</Mask>
            </div>
            {model.needsUsageAccess ? (
              <div className="hz-fade" style={{ marginTop: 18, ...d(320) }}>
                <button type="button" className="hz-usage-cta" onClick={onOpenUsage}>
                  {copy.connectUsage}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {conduit ? (
        <>
          <svg
            className="hz-abs"
            style={{ left: 0, top: 0, pointerEvents: "none" }}
            width={w}
            height={hy}
            viewBox={`0 0 ${w} ${hy}`}
            aria-hidden="true"
          >
            <path
              className="hz-draw"
              d={conduitPath}
              pathLength={1}
              fill="none"
              stroke="#0E1015"
              strokeWidth="2"
              style={d(920)}
            />
            <path
              className="hz-in"
              d={`M${conduit.x2 - 6},${yBottom - 8} L${conduit.x2},${yBottom} L${conduit.x2 + 6},${yBottom - 8} Z`}
              fill="#0E1015"
              style={d(1380)}
            />
            <circle
              className="hz-in"
              cx={conduit.x1}
              cy={yBottom}
              r="4"
              fill="#0E1015"
              style={d(920)}
            />
          </svg>
          {portrait ? (
            <div
              className="hz-abs hz-mono hz-in"
              style={{
                left: m,
                right: m,
                top: yArch - 20,
                display: "flex",
                justifyContent: "space-between",
                ...d(1100),
              }}
            >
              <b>{conduitLabel}</b>
              <span>{copy.handoffs(conduitCount)}</span>
            </div>
          ) : (
            <div
              className="hz-abs hz-mono hz-in"
              style={{
                left: clamp(m + 120, (conduit.x1 + conduit.x2) / 2, w - m - 120),
                top: yArch - 24,
                transform: "translateX(-50%)",
                fontSize: "clamp(12px, 1.05cqw, 15px)",
                ...d(1100),
              }}
            >
              <b>{conduitLabel}</b> · {copy.handoffs(conduitCount)}
            </div>
          )}
        </>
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
            background: graphicModelInk(entry.provider, i)[0],
            ...d(480 + i * 90),
          }}
        />
      ))}

      {runnerUps.length > 0 ? (
        <div
          className="hz-abs"
          style={{
            left: m,
            right: m,
            top: hy + stripH / 2 + (portrait ? 18 : 24),
            display: portrait ? "grid" : "flex",
            ...(portrait
              ? { gridTemplateColumns: `repeat(${Math.min(2, runnerUps.length)}, minmax(0, 1fr))` }
              : { alignItems: "baseline", flexWrap: "nowrap" }),
            gap: portrait ? "12px 16px" : "clamp(28px, 4cqw, 64px)",
          }}
        >
          {runnerUps.map((entry, idx) => (
            <div
              key={entry.name}
              className="hz-fade"
              style={{
                display: "flex",
                alignItems: "baseline",
                gap: portrait ? 8 : 10,
                minWidth: 0,
                ...d(560 + idx * 75),
              }}
            >
              <span
                className="hg-num"
                style={{
                  fontSize: portrait
                    ? "clamp(20px, 5.8cqw, 28px)"
                    : "clamp(26px, min(3.1cqw, 5.4cqh), 46px)",
                  fontWeight: 700,
                  letterSpacing: "-0.045em",
                  lineHeight: 1,
                  color: "#0E1015",
                }}
              >
                <Count to={entry.pct} ms={620 + idx * 75} dur={650} />%
              </span>
              <span
                style={{
                  fontSize: portrait
                    ? "clamp(14px, 3.8cqw, 18px)"
                    : "clamp(15px, min(1.5cqw, 2.5cqh), 22px)",
                  fontWeight: 600,
                  letterSpacing: "-0.02em",
                  color:
                    entry.provider === null
                      ? "rgba(14,16,21,0.58)"
                      : graphicModelInk(entry.provider, idx + 1)[1],
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {entry.provider === null ? copy.others : entry.name}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/* ───────────────────────── 08 · Leverage ───────────────────────── */

const VERMILION_INK = "#FFF6EC";
const VERMILION_OBSIDIAN = "#160A08";

function formatCompactActions(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  return n.toLocaleString("en-US");
}

function LeverageBeat({ model, vp, copy }: BeatProps) {
  const { w, m, portrait, hy, top, hero, statement } = vp;
  const iw = w - m * 2;
  const rule = portrait ? 4 : 5;

  const hasMergedPrs = model.mergedPullRequests > 0;
  const hasLines = model.linesAdded > 0 || model.linesDeleted > 0;
  const hasToolCalls = model.toolCalls > 0;
  const heroValue = hasMergedPrs
    ? model.mergedPullRequests
    : hasLines
      ? model.linesAdded
      : hasToolCalls
        ? model.toolCalls
        : model.runs;
  const isCompact = !hasMergedPrs && heroValue >= 1_000_000;
  const heroStr = hasMergedPrs
    ? heroValue.toLocaleString("en-US")
    : hasLines
      ? `+${formatCompactLines(heroValue)}`
      : isCompact
        ? formatCompactActions(heroValue)
        : heroValue.toLocaleString("en-US");
  const heroSize = fit(heroStr, hero, 700, false, -0.055, portrait ? iw : iw * 0.6);

  const rawRatio = hasToolCalls && model.prompts > 0 ? model.toolCalls / model.prompts : 0;
  const showRatio = hasToolCalls && rawRatio >= 1.5;
  const ratioRounded = Math.round(rawRatio);
  const portraitStatementLines = hasMergedPrs
    ? hasLines && model.netDeletingPullRequests > 0
      ? 5.6
      : hasLines
        ? 3.8
        : 2.5
    : 3.0;
  const copyBottom = top + heroSize + statement * (portrait ? portraitStatementLines : 1.5) + 24;

  const mergeRatePct =
    hasMergedPrs && model.linkedPullRequests >= model.mergedPullRequests
      ? Math.round((model.mergedPullRequests / model.linkedPullRequests) * 100)
      : null;
  const spanWeeks = Math.max(1, (model.dailyBars.length || model.activeDays) / 7);
  const prsPerWeekStr =
    hasMergedPrs && (model.dailyBars.length >= 7 || model.activeDays >= 7)
      ? (model.mergedPullRequests / spanWeeks).toFixed(1).replace(/\.0$/, "")
      : null;

  const payoffPill =
    mergeRatePct !== null && showRatio
      ? copy.mergeRateLeverage(mergeRatePct, ratioRounded.toLocaleString("en-US"))
      : mergeRatePct !== null
        ? copy.mergeRateOnly(mergeRatePct)
        : showRatio
          ? copy.actionsPerPromptPill(ratioRounded.toLocaleString("en-US"))
          : model.linkedPullRequests > 0
            ? copy.pullRequests(model.linkedPullRequests)
            : model.subagentsSpawned > 0
              ? copy.subagents(model.subagentsSpawned)
              : null;

  const monthly = model.monthlyOutput;
  const useMonthlyPrs = monthly.some((b) => b.mergedPullRequests > 0);
  const allVals = monthly.map((b) => (useMonthlyPrs ? b.mergedPullRequests : b.runs));
  const firstNonZero = allVals.findIndex((v) => v > 0);
  let lastNonZero = allVals.length - 1;
  while (lastNonZero > 0 && (allVals[lastNonZero] ?? 0) === 0) lastNonZero -= 1;
  const windowStart =
    firstNonZero >= 0 ? Math.max(0, Math.min(firstNonZero, Math.max(0, lastNonZero - 3))) : 0;
  const windowEnd = firstNonZero >= 0 ? Math.max(lastNonZero, Math.min(11, windowStart + 3)) : 11;
  const visibleMonths = Array.from(
    { length: windowEnd - windowStart + 1 },
    (_, offset) => windowStart + offset,
  );
  const peakMonthIdx = model.mostProductiveMonthIndex ?? windowEnd;
  const maxMonthVal = Math.max(1, ...visibleMonths.map((i) => allVals[i] ?? 0));
  const peakMonthVal = allVals[peakMonthIdx] ?? 0;
  const peakMonthPill =
    peakMonthVal > 0
      ? copy.peakMonthPill(
          MONTH_SHORT[peakMonthIdx] ?? "DEC",
          useMonthlyPrs
            ? `${peakMonthVal.toLocaleString("en-US")} PRs`
            : `${peakMonthVal.toLocaleString("en-US")} runs`,
        )
      : payoffPill;

  const monthChartW = Math.round(portrait ? iw : clamp(340, iw * 0.44, 620));
  const monthChartH = Math.round(
    portrait ? clamp(72, hy - copyBottom - 54, 210) : clamp(220, hy - top - 78, 380),
  );
  const monthChartX = w - m - monthChartW;
  const monthChartTop = hy - monthChartH;
  const monthPitch = monthChartW / Math.max(1, visibleMonths.length);
  const monthBarW = Math.max(12, Math.round(monthPitch * 0.68));

  return (
    <>
      <div className="hz-copy" style={portrait ? undefined : { maxWidth: Math.round(iw * 0.52) }}>
        <div
          className="hz-hero"
          style={{
            fontSize: heroSize,
            ...inkInset(hasLines && !hasMergedPrs ? heroStr : String(heroValue)),
          }}
        >
          <Mask ms={140}>
            {hasLines && !hasMergedPrs ? (
              heroStr
            ) : isCompact ? (
              heroStr
            ) : (
              <Count to={heroValue} ms={200} dur={1200} />
            )}
          </Mask>
        </div>
        <p className="hz-statement hz-gap hz-fade" style={d(320)}>
          {hasMergedPrs ? (
            <>
              {model.mergedPullRequests === 1 ? (
                <T>PR merged this year.</T>
              ) : prsPerWeekStr ? (
                <T>
                  PRs merged this year (~<Var>{prsPerWeekStr}</Var>/week).
                </T>
              ) : (
                <T>PRs merged this year.</T>
              )}
              {hasLines ? (
                <>
                  <br />
                  <span className="hz-fade" style={{ whiteSpace: "nowrap", ...d(900) }}>
                    <T>
                      <b>
                        +<Var>{formatCompactLines(model.linesAdded)}</Var>
                      </b>{" "}
                      /{" "}
                      <b>
                        −<Var>{formatCompactLines(model.linesDeleted)}</Var>
                      </b>{" "}
                      lines.
                    </T>
                  </span>
                </>
              ) : null}
              {model.netDeletingPullRequests > 0 ? (
                <>
                  <br />
                  <span className="hz-fade" style={d(1300)}>
                    <T>
                      <b>
                        <Var>{model.netDeletingPullRequests.toLocaleString("en-US")}</Var>
                      </b>{" "}
                      deleted more code than they added.
                    </T>
                  </span>
                </>
              ) : showRatio ? (
                <>
                  <br />
                  <span className="hz-fade" style={d(1300)}>
                    <T>
                      <b>
                        <Var>{ratioRounded.toLocaleString("en-US")}</Var>
                      </b>{" "}
                      agent actions per prompt.
                    </T>
                  </span>
                </>
              ) : null}
            </>
          ) : hasLines ? (
            <>
              <T>
                lines added,{" "}
                <b>
                  −<Var>{formatCompactLines(model.linesDeleted)}</Var>
                </b>{" "}
                deleted.
              </T>
              {showRatio ? (
                <>
                  {portrait ? <br /> : " "}
                  <span className="hz-fade" style={d(1300)}>
                    <T>
                      <b>
                        <Var>{ratioRounded.toLocaleString("en-US")}</Var>
                      </b>{" "}
                      agent actions per prompt.
                    </T>
                  </span>
                </>
              ) : null}
            </>
          ) : hasToolCalls ? (
            <>
              {copy.actionsTaken}
              {showRatio ? (
                <>
                  {portrait ? <br /> : " "}
                  <span className="hz-fade" style={d(1700)}>
                    <T>
                      <b>
                        <Var>{ratioRounded.toLocaleString("en-US")}</Var>
                      </b>{" "}
                      for every prompt.
                    </T>
                  </span>
                </>
              ) : null}
            </>
          ) : model.threads === 1 ? (
            <T>
              agent runs across <b>1</b> thread.
            </T>
          ) : (
            <T>
              agent runs across{" "}
              <b>
                <Var>{model.threads.toLocaleString("en-US")}</Var>
              </b>{" "}
              threads.
            </T>
          )}
        </p>
      </div>

      <div
        className="hz-abs hz-growy"
        style={{
          left: monthChartX,
          top: monthChartTop,
          width: monthChartW,
          height: monthChartH,
          ...d(560),
        }}
      >
        <svg
          width={monthChartW}
          height={monthChartH}
          viewBox={`0 0 ${monthChartW} ${monthChartH}`}
          aria-hidden="true"
        >
          {visibleMonths.map((monthIdx, slot) => {
            const val = allVals[monthIdx] ?? 0;
            const bh = val > 0 ? Math.max(12, Math.round((val / maxMonthVal) * monthChartH)) : 4;
            const isPeak = monthIdx === peakMonthIdx && val > 0;
            return (
              <rect
                key={MONTH_SHORT[monthIdx]}
                x={Math.round(slot * monthPitch + (monthPitch - monthBarW) / 2)}
                y={monthChartH - bh}
                width={monthBarW}
                height={bh}
                fill={isPeak ? VERMILION_INK : VERMILION_OBSIDIAN}
                opacity={val > 0 ? (isPeak ? 1 : 0.78) : 0.24}
              />
            );
          })}
        </svg>
      </div>

      {peakMonthPill ? (
        <div
          className="hz-abs hz-fade"
          style={{
            right: m,
            top: monthChartTop - (portrait ? 44 : 54),
            ...d(1200),
          }}
        >
          <span
            className="hg-pill"
            style={
              portrait
                ? { height: 32, padding: "0 12px" }
                : { height: 40, padding: "0 18px", borderRadius: 12 }
            }
          >
            <span
              className="hz-mono"
              style={{
                fontSize: portrait ? "clamp(10.5px, 2.7cqw, 13px)" : "clamp(13px, 1.15cqw, 17px)",
              }}
            >
              {peakMonthPill}
            </span>
          </span>
        </div>
      ) : null}

      <div className="hg-rule hz-growx" style={{ top: hy, height: rule, ...d(240) }} />

      <div
        className="hz-abs hz-mono hz-fade"
        style={{
          left: monthChartX,
          width: monthChartW,
          top: hy + rule + 12,
          display: "grid",
          gridTemplateColumns: `repeat(${visibleMonths.length}, 1fr)`,
          textAlign: "center",
          fontSize: portrait ? "10.5px" : "clamp(12px, 1.05cqw, 15px)",
          ...d(900),
        }}
      >
        {visibleMonths.map((monthIdx) => {
          const label = MONTH_SHORT[monthIdx] ?? "";
          const showFull = visibleMonths.length <= 7;
          return (
            <span
              key={label}
              style={{
                opacity: monthIdx === peakMonthIdx ? 1 : 0.7,
                fontWeight: monthIdx === peakMonthIdx ? 700 : 500,
              }}
            >
              {showFull ? label : label[0]}
            </span>
          );
        })}
      </div>

      {payoffPill ? (
        <div
          className="hz-abs hz-mono hz-fade"
          style={{
            left: m,
            top: portrait ? hy + rule + 34 : hy + rule + 14,
            fontSize: portrait ? "clamp(11px, 2.8cqw, 12.5px)" : "clamp(13px, 1.1cqw, 16px)",
            ...d(1350),
          }}
        >
          {payoffPill}
        </div>
      ) : null}
    </>
  );
}

/* ───────────────────────── 09 · Finale ───────────────────────── */

const FRAMES: readonly FinaleFinish<GraphicFrame>[] = [
  { id: "dark", swatch: "#0B0D12" },
  { id: "light", swatch: "#F4F2EC" },
];

function FinaleBeat({
  model,
  vp,
  fontTick,
  hideMoney,
  setHideMoney,
  frame,
  setFrame,
  copy,
  onBack,
  onReplay,
}: BeatProps & {
  readonly setHideMoney: (next: boolean) => void;
  readonly frame: GraphicFrame;
  readonly setFrame: (next: GraphicFrame) => void;
  readonly onBack: () => void;
  readonly onReplay: () => void;
}) {
  const layout = vp.portrait ? "port" : "land";
  const scene = buildGraphicCardScene(model, layout, frame, hideMoney, copy, fontTick);
  const { cw } = finaleLayout(vp);
  const inset = GRAPHIC_INSET[layout];
  return (
    <FinaleStage
      model={model}
      vp={vp}
      scene={scene}
      sceneId={`hgc-${layout}-${frame}-${hideMoney ? "h" : "s"}`}
      radius={Math.min(24, Math.round(((inset.pad + inset.r) * cw) / scene.W))}
      flat
      hideMoney={hideMoney}
      setHideMoney={setHideMoney}
      finish={frame}
      finishes={FRAMES.map((entry) => ({
        ...entry,
        label: entry.id === "dark" ? copy.frameDark : copy.frameLight,
      }))}
      finishLabel={copy.cardFrame}
      setFinish={setFrame}
      exportPng={() => exportGraphicCardPng(model, layout, frame, hideMoney, copy)}
      copy={copy}
      onBack={onBack}
      onReplay={onReplay}
    />
  );
}

function horizonG(beat: number, v: Omit<Vp, "hy">): number {
  const hy = horizonFor(beat, v);
  if (beat === 2) return v.portrait ? Math.round(v.h * 0.7) : Math.min(hy + 36, v.h - 150);
  return hy;
}

/* ───────────────────────── Chrome ───────────────────────── */

/* Rendered twice during a wipe: live on the incoming slide, and as a still inside the curtain in the outgoing ink. */
function Chrome({
  year,
  index,
  run,
  live,
  paused,
  hold,
  isFirst,
  isLast,
  hideTransport = false,
  copy,
  onStep,
  onToggle,
  onAutoAdvance,
}: {
  readonly year: number;
  readonly index: number;
  readonly run: number;
  readonly live: boolean;
  readonly paused: boolean;
  readonly hold: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly hideTransport?: boolean | undefined;
  readonly copy: WrappedCopy;
  readonly onStep?: ((delta: number) => void) | undefined;
  readonly onToggle?: (() => void) | undefined;
  readonly onAutoAdvance?: (() => void) | undefined;
}) {
  const slide = SLIDES[index]!;
  const tab = live ? undefined : -1;

  return (
    <div className="hg-chrome" aria-hidden={live ? undefined : "true"}>
      {index > 0 ? <WrappedHead year={year} live={live} /> : null}

      {hideTransport ? null : (
        <div className="hz-transport" data-testid={live ? "hz-transport" : undefined}>
          <button
            type="button"
            className="hz-tbtn"
            style={isLast ? { minWidth: 118 } : undefined}
            aria-label={copy.previous}
            tabIndex={tab}
            disabled={isFirst}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onStep?.(-1)}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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

          {!isLast ? (
            <button
              type="button"
              className="hz-tbtn"
              aria-label={paused ? copy.play : copy.pause}
              aria-pressed={paused}
              tabIndex={tab}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onToggle}
            >
              <span
                key={`${index}-${run}`}
                data-testid={live ? "hz-ring" : undefined}
                className={`hz-pill-prog${live ? " run" : ""}${paused || hold ? " hold" : ""}`}
                style={{
                  background: slide.accent,
                  ...cssVars({ "--dur": `${slide.dur}ms` }),
                }}
                onAnimationEnd={live ? onAutoAdvance : undefined}
              />
              {paused ? (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M8 5.2v13.6a.9.9 0 0 0 1.36.78l11.1-6.8a.9.9 0 0 0 0-1.56L9.36 4.42A.9.9 0 0 0 8 5.2Z" />
                </svg>
              ) : (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <rect x="6.5" y="5" width="3.8" height="14" rx="1.1" />
                  <rect x="13.7" y="5" width="3.8" height="14" rx="1.1" />
                </svg>
              )}
              <span>{paused ? copy.play : copy.pause}</span>
            </button>
          ) : null}

          {isLast ? (
            <button
              type="button"
              className="hz-tbtn"
              style={{ minWidth: 118 }}
              aria-label={copy.replay}
              tabIndex={tab}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onToggle}
            >
              <span>{copy.replay}</span>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 4.5v4.6h-4.6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="hz-tbtn"
              aria-label={copy.next}
              tabIndex={tab}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onStep?.(1)}
            >
              <span>{copy.next}</span>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="m9.5 5 7 7-7 7"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Shell ───────────────────────── */

interface Mounted {
  readonly i: number;
  readonly run: number;
}

interface Curtain {
  readonly from: number;
  readonly dir: "next" | "prev";
  readonly key: number;
}

export function HorizonGabrielWrapped({
  model,
  initialBeatIndex = 0,
  hideMoney,
  setHideMoney,
  onBeatChange,
  onToneChange,
  onClose,
  onOpenUsage,
}: {
  readonly model: WrappedStoryModel;
  readonly initialBeatIndex?: number | undefined;
  readonly hideMoney: boolean;
  readonly setHideMoney: (next: boolean) => void;
  readonly onBeatChange?: ((beat: number) => void) | undefined;
  readonly onToneChange?: ((dark: boolean) => void) | undefined;
  readonly onClose: () => void;
  readonly onOpenUsage: () => void;
}) {
  const copy = useWrappedCopy();
  const canvasRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() =>
    typeof window !== "undefined"
      ? { w: window.innerWidth, h: Math.max(320, window.innerHeight) }
      : { w: 1440, h: 900 },
  );
  const order = model.isUsageOnly
    ? USAGE_ONLY_ORDER
    : model.isShortHistory
      ? FULL_ORDER.filter((id) => id !== 5)
      : FULL_ORDER;
  const firstBeat = order[0] ?? 0;
  const lastBeat = order.at(-1) ?? LAST;
  const [cur, setCur] = useState<Mounted>(() => {
    const requested = initialBeat(initialBeatIndex);
    if (initialBeatIndex === 1 && order.length > 1 && !model.isUsageOnly) {
      return { i: order[1]!, run: 1 };
    }
    return { i: order.includes(requested) ? requested : firstBeat, run: 1 };
  });
  const [curtain, setCurtain] = useState<Curtain | null>(null);
  const [paused, setPaused] = useState(prefersReducedMotion);
  const [hold, setHold] = useState(false);
  const [frame, setFrame] = useState<GraphicFrame>("dark");
  const [fontTick, setFontTick] = useState(0);
  const swipe = useRef<{ x: number; y: number; t: number } | null>(null);

  const goTo = useStableCallback((next: number) => {
    const to = clamp(0, next, LAST);
    if (to === cur.i) return;
    setCurtain(
      prefersReducedMotion()
        ? null
        : { from: cur.i, dir: to > cur.i ? "next" : "prev", key: cur.run },
    );
    setCur({ i: to, run: cur.run + 1 });
    setHold(false);
    onBeatChange?.(to);
  });

  const step = useStableCallback((delta: number) => {
    const at = order.indexOf(cur.i);
    goTo(order[clamp(0, (at === -1 ? 0 : at) + delta, order.length - 1)] ?? firstBeat);
  });

  const toggle = useStableCallback(() => {
    if (cur.i === lastBeat) {
      setPaused(false);
      goTo(firstBeat);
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measure canvas/SVG text fits once document.fonts finishes loading
  useEffect(() => {
    let alive = true;
    void ensureHorizonFonts().then(() => {
      if (alive) setFontTick((n) => n + 1);
    });
    return () => {
      alive = false;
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
        step(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        step(-1);
      } else if (e.key === " " || e.code === "Space") {
        /* A control reached with Tab keeps its own Space. Pointer clicks never leave focus on one
           (see the root's onClick), so for everyone else Space is play/pause. */
        if (document.activeElement?.closest("button, a[href], input, select, textarea")) return;
        e.preventDefault();
        e.stopPropagation();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [step, handleClose, toggle]);

  const base = metrics(size.w, size.h);
  const vp: Vp = { ...base, hy: horizonG(cur.i, base) };
  const slide = SLIDES[cur.i]!;

  const notifyTone = useStableCallback((dark: boolean) => {
    onToneChange?.(dark);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync native mobile status bar contrast with active slide background
  useEffect(() => {
    notifyTone(slide.dark);
  }, [slide.dark, notifyTone]);
  const props: BeatProps = {
    model,
    vp,
    fontTick,
    hideMoney,
    onHold: setHold,
    onOpenUsage,
    copy,
  };

  const beat = () => {
    switch (cur.i) {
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
      case 7:
        return <LeverageBeat {...props} />;
      default:
        return (
          <FinaleBeat
            {...props}
            setHideMoney={setHideMoney}
            frame={frame}
            setFrame={setFrame}
            onBack={() => step(-1)}
            onReplay={toggle}
          />
        );
    }
  };

  return (
    <div
      className="hz-root hg-root"
      onClick={(e) => {
        /* A pointer click (detail > 0) must not leave a control focused, or the next Space would
           press it again and draw its focus ring. */
        if (e.detail > 0 && document.activeElement instanceof HTMLButtonElement) {
          document.activeElement.blur();
        }
      }}
    >
      <style>{HZ_CSS + HG_CSS}</style>

      <div
        ref={canvasRef}
        className="hz-canvas"
        data-beat={slide.id}
        data-tone={slide.dark ? "dark" : "light"}
        data-testid="hz-canvas"
        style={slideVars(slide)}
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
            step(dx < 0 ? 1 : -1);
          }
        }}
        onPointerCancel={() => {
          swipe.current = null;
        }}
      >
        <div key={`${cur.i}-${cur.run}`} className="hz-beat" data-testid="hz-beat">
          {beat()}
        </div>

        <Chrome
          year={model.year}
          index={cur.i}
          run={cur.run}
          live
          paused={paused}
          hold={hold}
          isFirst={cur.i === firstBeat}
          isLast={cur.i === lastBeat}
          hideTransport={cur.i === lastBeat && !finaleLayout(vp).bar}
          copy={copy}
          onStep={step}
          onToggle={toggle}
          onAutoAdvance={() => step(1)}
        />

        {curtain ? (
          <div
            key={curtain.key}
            className={`hg-curtain ${curtain.dir}`}
            data-testid="hg-curtain"
            style={slideVars(SLIDES[curtain.from]!)}
            onAnimationEnd={(e) => {
              if (e.target === e.currentTarget) setCurtain(null);
            }}
          >
            <div className="hg-curtain-inner">
              <Chrome
                year={model.year}
                index={curtain.from}
                run={curtain.key}
                live={false}
                paused={paused}
                hold
                isFirst={curtain.from === firstBeat}
                isLast={curtain.from === lastBeat}
                copy={copy}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
