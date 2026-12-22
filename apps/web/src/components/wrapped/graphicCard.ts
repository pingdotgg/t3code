/* Horizon Graphic share card: flat colour blocks, one per chapter. Same scene format as horizonCard, so it shares both renderers. */

import type { UsageProviderKind } from "@t3tools/contracts";
import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";

import type { CardLayout, InkBounds, Paint, Prim, Rect, Scene } from "./horizonCard";
import type { WrappedCopy } from "./wrappedCopy";
import {
  DAY_HUE,
  T3_BOX,
  deriveHourly,
  deriveModels,
  deriveSoloShare,
  deriveValueMetrics,
  exportScenePng,
  fit,
  formatHourLabel,
  formatHoursHero,
  inkBounds,
  measure,
  splitTitle,
  text,
} from "./horizonCard";

export type GraphicFrame = "dark" | "light";

const INK = "#0B0D12";
const PAPER = "#F4F2EC";
const PAPER_INK = "#0E1015";
const EMERALD = "#04392C";
const MINT = "#6EE7B7";
const COBALT = "#153CC6";
const SKY = "#7DE3FF";
const TERRACOTTA = "#C85A36";
const OBSIDIAN = "#13161F";
const GOLDEN = "#FFF3E2";
const ESPRESSO = "#191412";
const SUNSET = "#D9480F";
const BONE = "#E8E3D8";

const cream = (a: number) => `rgba(244,242,236,${a})`;
const white = (a: number) => `rgba(255,255,255,${a})`;
const ink = (a: number) => `rgba(14,16,21,${a})`;
const espresso = (a: number) => `rgba(25,20,18,${a})`;

function formatCompactCount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${Math.round(abs / 1_000)}K`;
  if (abs >= 1_000) return `${(abs / 1_000).toFixed(1)}K`;
  return abs.toLocaleString("en-US");
}

function formatUnitUsd(value: number): string {
  if (value >= 100) return `$${Math.round(value).toLocaleString("en-US")}`;
  if (value >= 1) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(2)}`;
}

/* Provider colours retuned for paper: [spectrum strip, ledger numeral]. */
export function graphicModelInk(
  provider: UsageProviderKind | null,
  rank: number,
): readonly [string, string] {
  if (provider === "claude") {
    return rank === 0 ? [TERRACOTTA, TERRACOTTA] : ["#E9A07C", "#D4744B"];
  }
  if (provider === "antigravity") return ["#2F5BFF", "#2F5BFF"];
  if (provider === "codex") return ["#0E9F6E", "#0B8A5F"];
  if (provider === "cursor") return ["#7C3AED", "#6D28D9"];
  if (provider === "grok") return ["#D97706", "#B45309"];
  if (provider === "opencode" || provider === "pi" || provider === "muse") {
    return ["#0284C7", "#0369A1"];
  }
  return ["#9A9EA6", "#7B8089"];
}

interface Kit {
  readonly c: WrappedCopy;
  readonly o: Prim[];
  readonly port: boolean;
  readonly light: boolean;
  readonly r: number;
}

function block(k: Kit, R: Rect, fill: string, hairline?: string) {
  k.o.push({ k: "rect", x: R.x, y: R.y, w: R.w, h: R.h, r: k.r, fill });
  if (hairline) {
    k.o.push({
      k: "rect",
      x: R.x + 1,
      y: R.y + 1,
      w: R.w - 2,
      h: R.h - 2,
      r: k.r - 1,
      stroke: hairline,
      sw: 2,
      ss: true,
    });
  }
}

function leftRounded(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h / 2);
  return `M${x + rr},${y} H${x + w} V${y + h} H${x + rr} A${rr},${rr} 0 0 1 ${x},${y + h - rr} V${y + rr} A${rr},${rr} 0 0 1 ${x + rr},${y} Z`;
}

/* Every tile keeps its content this far from its edges, so edges line up from tile to tile. */
const PAD = 30;
/* The gutter between tiles. */
const TILE_GAP = 14;
/* The least air between one line's descender and the next line's ink. */
const CLEAR = 12;

/* Left-aligned text whose ink, not its side bearing, starts at x. Returns the text origin. */
function flush(
  o: Prim[],
  x: number,
  base: number,
  s: string,
  size: number,
  weight: number,
  fill: Paint,
  opts: { readonly track?: number; readonly mono?: boolean } = {},
): number {
  const origin = x - inkBounds(s, size, weight, opts.mono ?? false).left;
  o.push(text(origin, base, s, size, weight, fill, opts));
  return origin;
}

/* Baselines of a tight stack of lines, measured down from the first line's ink top. Each gap runs
   from one baseline to the next line's ink top and widens to clear a descender. */
function stack(lines: readonly InkBounds[], gaps: readonly number[]): readonly number[] {
  const bases: number[] = [];
  let cursor = 0;
  let descent = 0;
  lines.forEach((line, i) => {
    if (i > 0) cursor += Math.max(gaps[i - 1] ?? 0, descent + CLEAR);
    cursor += line.ascent;
    descent = line.descent;
    bases.push(cursor);
  });
  return bases;
}

const dot = (o: Prim[], cx: number, cy: number, radius: number, fill: string) =>
  o.push({
    k: "rect",
    x: cx - radius,
    y: cy - radius,
    w: radius * 2,
    h: radius * 2,
    r: radius,
    fill,
  });

/* 01 · Hero Shipped tile: PRs merged, shipped lines, and top projects. */
function tileShippedHero(k: Kit, R: Rect, model: WrappedStoryModel, hideMoney: boolean) {
  const { c, o, port } = k;
  const { x, y, w, h } = R;
  const pad = PAD;
  const iw = w - pad * 2;
  const hasPrs = model.mergedPullRequests > 0;
  const hasLines = model.linesAdded > 0 || model.linesDeleted > 0;

  if (!hasPrs && !hasLines && model.runs === 0) {
    block(k, R, EMERALD);
    const lines = [
      model.threads > 0 ? c.threads(model.threads) : null,
      model.prompts > 0 ? c.prompts(model.prompts) : null,
    ].filter((line) => line !== null);
    const size = Math.min(...lines.map((line) => fit(line, 142, 700, false, -0.055, iw)));
    lines.forEach((line, index) => {
      const base = y + h / 2 + (index - (lines.length - 1) / 2) * size * 1.2 + size * 0.34;
      flush(o, x + pad, base, line, size, 700, index === 0 ? PAPER : MINT, { track: -0.055 });
    });
    return;
  }
  if (!hasPrs && !hasLines && model.topProjects.length === 0) {
    tileValue(k, R, model, hideMoney);
    return;
  }

  block(k, R, EMERALD);

  const monoS = port ? 28 : 18;
  const kicker = c.cardWhatShipped;
  const kickerBase = y + pad + inkBounds(kicker, monoS, 600, true).ascent;
  flush(o, x + pad, kickerBase, kicker, monoS, 600, MINT, { mono: true, track: 0.1 });

  const namedProjects = model.topProjects.filter(
    (p) => p.title.trim().length > 0 && p.title.trim().toLowerCase() !== "no project",
  );
  const effectiveProjects = namedProjects.length > 0 ? namedProjects : model.topProjects;
  const topProject = effectiveProjects[0] ?? null;
  const barH = 48;
  const barY = y + h - pad - barH;
  const capY = barY - (port ? 18 : 15);
  const projectCount = Math.max(model.totalProjects, effectiveProjects.length);
  const leftCap = topProject ? topProject.title : c.days(model.activeDays);
  const rightCap = projectCount > 1 ? c.cardProjects(projectCount) : c.threads(model.threads);
  const rightS = port ? 28 : 21;
  const rightW = measure(rightCap, rightS, 600, false, -0.015);
  const leftS = fit(leftCap, rightS, 600, false, -0.015, iw - rightW - 24);
  const capTop = capY - inkBounds("H", rightS, 600, false).ascent;

  const hero = hasPrs
    ? model.mergedPullRequests.toLocaleString("en-US")
    : hasLines
      ? `+${formatCompactCount(model.linesAdded)}`
      : (model.prompts || model.runs).toLocaleString("en-US");
  const linesPair = `+${formatCompactCount(model.linesAdded)}/−${formatCompactCount(model.linesDeleted)}`;
  const subline = hasPrs
    ? hasLines
      ? `${c.prsMergedUnit(model.mergedPullRequests)} · ${linesPair}`
      : c.prsMergedUnit(model.mergedPullRequests)
    : hasLines
      ? `${c.linesUnit} · −${formatCompactCount(model.linesDeleted)}`
      : model.prompts > 0
        ? c.promptsUnit(model.prompts)
        : c.runs(model.runs);

  /* The year behind the number: beside it on a phone, under it on a wide card. */
  const months = model.monthlyOutput.map((month) =>
    hasPrs ? month.mergedPullRequests : month.runs,
  );
  const hasMonths = months.filter((count) => count > 0).length > 1;
  const chartW = port && hasMonths ? 316 : 0;
  const heroS = fit(hero, port ? 270 : 224, 700, false, -0.06, iw - (chartW > 0 ? chartW + 44 : 0));
  const subS = fit(
    subline,
    port ? 42 : 33,
    600,
    false,
    -0.022,
    iw - (chartW > 0 ? chartW + 28 : 0),
  );
  const heroInk = inkBounds(hero, heroS, 700, false);
  const bases = stack([heroInk, inkBounds(subline, subS, 600, false)], [port ? 36 : 28]);
  const blockTop =
    port || !hasMonths ? kickerBase + (capTop - kickerBase - (bases[1] ?? 0)) / 2 : kickerBase + 32;
  const heroBase = blockTop + (bases[0] ?? 0);
  const subBase = blockTop + (bases[1] ?? 0);
  flush(o, x + pad, heroBase, hero, heroS, 700, PAPER, { track: -0.06 });
  flush(o, x + pad, subBase, subline, subS, 600, cream(0.84), { track: -0.022 });
  if (hasMonths) {
    monthBars(
      k,
      port
        ? { x: x + pad + iw - chartW, y: blockTop, w: chartW, h: heroBase - blockTop }
        : { x: x + pad, y: subBase + 34, w: iw, h: capTop - subBase - 34 - 62 },
      months,
    );
  }

  const topProjSum = effectiveProjects.reduce((sum, p) => sum + p.runs, 0);
  const totalProjRuns = Math.max(model.runs, topProjSum, 1);
  flush(o, x + pad, capY, leftCap, leftS, 600, MINT, { track: -0.015 });
  o.push(
    text(x + pad + iw, capY, rightCap, rightS, 600, cream(0.76), { track: -0.015, anchor: "end" }),
  );
  o.push({ k: "rect", x: x + pad, y: barY, w: iw, h: barH, r: 12, fill: cream(0.14) });
  const topShare = topProject ? Math.max(0.18, Math.min(1, topProject.runs / totalProjRuns)) : 1;
  const fillW = iw * topShare;
  o.push({ k: "rect", x: x + pad, y: barY, w: fillW, h: barH, r: 12, fill: MINT });
  if (effectiveProjects.length > 1) {
    const share = `${Math.round(topShare * 100)}%`;
    const shareS = port ? 28 : 22;
    o.push(
      text(x + pad + 18, barY + barH / 2 + shareS * 0.36, share, shareS, 700, EMERALD, {
        track: -0.02,
      }),
    );
  }
}

/* One bar per month, January to December. The busiest month is the bright one. */
function monthBars(k: Kit, R: Rect, months: readonly number[]) {
  const { c, o, port } = k;
  const max = Math.max(1, ...months);
  const gap = port ? 7 : 9;
  const barW = (R.w - gap * (months.length - 1)) / months.length;
  months.forEach((count, i) => {
    const barH = Math.max(6, R.h * (count / max));
    o.push({
      k: "rect",
      x: R.x + i * (barW + gap),
      y: R.y + R.h - barH,
      w: barW,
      h: barH,
      r: Math.min(6, barH / 2),
      fill: count === max ? MINT : count > 0 ? "rgba(110,231,183,0.42)" : cream(0.16),
    });
  });
  const name = new Intl.DateTimeFormat(c.locale, { month: "short", timeZone: "UTC" });
  const size = port ? 26 : 19;
  const base = R.y + R.h + (port ? 14 : 12) + size * 0.73;
  const label = (month: number, x: number, anchor: "start" | "end") =>
    o.push(
      text(x, base, name.format(Date.UTC(2026, month, 1)), size, 600, cream(0.64), { anchor }),
    );
  label(0, R.x, "start");
  label(11, R.x + R.w, "end");
}

/* 01b · API value: the cache vessel from the value chapter, in miniature. */
function tileValue(k: Kit, R: Rect, model: WrappedStoryModel, hideMoney: boolean) {
  const { c, o, port } = k;
  const { x, y, w, h } = R;
  const pad = PAD;
  const iw = w - pad * 2;
  const val = deriveValueMetrics(model, hideMoney);
  const spanDays = Math.max(1, model.dailyBars.length || model.activeDays);
  block(k, R, EMERALD);

  const monoS = port ? 26 : 17;
  const kicker = !val.effectiveHideMoney
    ? c.cardApiValue
    : val.hasTokens
      ? c.cardTokensProcessed
      : c.cardPromptsSent;
  const kickerBase = y + pad + inkBounds(kicker, monoS, 600, true).ascent;
  flush(o, x + pad, kickerBase, kicker, monoS, 600, MINT, { mono: true, track: 0.1 });

  const pillH = port ? 54 : 48;
  const pillY = y + h - pad - pillH;
  const barH = port ? 48 : 78;
  const barY = pillY - (port ? 14 : 18) - barH;
  const solid = Math.max(24, Math.min(iw, iw * val.billedShare));
  const capS = port ? 22 : 14.5;
  const capY = barY - (port ? 14 : 13);
  const leftCap =
    val.hasMoney || val.hasTokens
      ? c.cardFresh(val.billedPctStr)
      : c.cardThreads(String(model.threads));
  const rightCap =
    val.hasMoney || val.hasTokens
      ? c.cardCached(val.cachedPctStr)
      : c.cardRuns(model.runs.toLocaleString("en-US"));
  flush(o, x + pad, capY, leftCap, capS, 600, MINT, { mono: true, track: 0.08 });
  /* Tracking also trails the last letter; adding it back lands the ink on the bar's right edge. */
  o.push(
    text(x + pad + iw + capS * 0.08, capY, rightCap, capS, 600, cream(0.76), {
      mono: true,
      track: 0.08,
      anchor: "end",
    }),
  );

  const hero = val.heroText;
  const heroS = fit(hero, port ? 178 : 164, 700, false, -0.06, iw);
  const subline = !val.effectiveHideMoney
    ? c.tokensProcessed(val.tokensStr)
    : val.hasTokens
      ? c.tokensProcessedBare
      : c.threadsStarted(model.threads.toLocaleString("en-US"));
  const subS = fit(subline, port ? 38 : 30, 600, false, -0.022, iw);
  /* The digits set the hero's top line; a currency sign overshoots it. The hero and its line sit
     midway between the kicker and the bar's captions. */
  const heroInk = {
    ...inkBounds(hero, heroS, 700, false),
    ascent: inkBounds(hero.replace(/^\D+/, "") || hero, heroS, 700, false).ascent,
  };
  const bases = stack([heroInk, inkBounds(subline, subS, 600, false)], [port ? 36 : 32]);
  const capTop = capY - inkBounds(leftCap, capS, 600, true).ascent;
  const blockTop = kickerBase + (capTop - kickerBase - (bases[1] ?? 0)) / 2;
  flush(o, x + pad, blockTop + (bases[0] ?? 0), hero, heroS, 700, PAPER, { track: -0.06 });
  flush(o, x + pad, blockTop + (bases[1] ?? 0), subline, subS, 600, cream(0.76), {
    track: -0.022,
  });

  o.push({
    k: "rect",
    x: x + pad + 1,
    y: barY + 1,
    w: iw - 2,
    h: barH - 2,
    r: 11,
    stroke: PAPER,
    sw: 2,
    ss: true,
  });
  o.push({ k: "path", d: leftRounded(x + pad, barY, solid, barH, 12), fill: MINT });
  const savedChamberW = iw - solid;
  if (savedChamberW >= (port ? 180 : 140)) {
    const chamberLabel = !val.effectiveHideMoney
      ? val.savingsUsd > 0
        ? c.amountSaved(val.savingsStr)
        : null
      : val.hasTokens && val.cacheHitPct > 0
        ? c.amountSaved(`${val.cachedPctStr}%`)
        : null;
    if (chamberLabel) {
      const chamberS = fit(chamberLabel, port ? 28 : 22, 700, false, -0.03, savedChamberW - 24);
      o.push(
        text(
          x + pad + solid + savedChamberW / 2,
          barY + barH / 2 + chamberS * 0.35,
          chamberLabel,
          chamberS,
          700,
          MINT,
          { anchor: "middle", track: -0.03 },
        ),
      );
    }
  }

  o.push({ k: "rect", x: x + pad, y: pillY, w: iw, h: pillH, r: 12, fill: PAPER });
  const pillText = !val.effectiveHideMoney
    ? val.savingsUsd > 0
      ? model.mergedPullRequests >= 5 && val.costUsd > 0
        ? c.costPerPrByo(formatUnitUsd(val.costUsd / model.mergedPullRequests), val.savingsStr)
        : model.prompts > 0 && val.costUsd > 0
          ? c.costPerPromptByo(formatUnitUsd(val.costUsd / model.prompts), val.savingsStr)
          : c.cacheSavedByo(val.cacheHitPct, val.savingsStr)
      : c.tokensByo(val.tokensStr)
    : val.hasTokens && val.cacheHitPct > 0
      ? c.cacheHitRateByo(val.cacheHitPct)
      : c.byoDays(spanDays);
  const pillS = fit(pillText, port ? 25 : 15.5, 600, true, 0.04, iw - 40);
  o.push(
    text(x + w / 2, pillY + pillH / 2 + pillS * 0.36, pillText, pillS, 600, EMERALD, {
      mono: true,
      track: 0.04,
      anchor: "middle",
    }),
  );
}

/* The four small tiles share one grid: a figure on the top line, a title and a detail line on the
   bottom, so all four line up across and down. */
interface SmallGrid {
  readonly top: number;
  /* The figure's ink height and the type size that gives it. */
  readonly figure: number;
  readonly figureS: number;
  readonly titleS: number;
  readonly titleBase: number;
  readonly detailS: number;
  readonly detailH: number;
  readonly detailBase: number;
}

function smallGrid(port: boolean, R: Rect): SmallGrid {
  const [titleS, detailS, maxFigureS] = port ? [36, 28, 152] : [32, 24, 176];
  const cap = (size: number) => inkBounds("H", size, 700, false).ascent;
  const top = R.y + PAD;
  const detailBase = R.y + R.h - PAD;
  const detailH = cap(detailS);
  const titleBase = detailBase - detailH - 20;
  const room = titleBase - cap(titleS) - 24 - top;
  const figureS = Math.min(maxFigureS, Math.floor((room / cap(100)) * 100));
  return { top, figure: cap(figureS), figureS, titleS, titleBase, detailS, detailH, detailBase };
}

function smallFigure(k: Kit, R: Rect, g: SmallGrid, s: string, fill: string, maxW: number) {
  const size = fit(s, g.figureS, 700, false, -0.06, maxW);
  /* A shrunk figure stays on the shared baseline; a descender lifts it clear of the title. */
  const titleTop = g.titleBase - inkBounds("H", g.titleS, 600, false).ascent;
  const base = Math.min(
    g.top + g.figure,
    titleTop - CLEAR - inkBounds(s, size, 700, false).descent,
  );
  flush(k.o, R.x + PAD, base, s, size, 700, fill, { track: -0.06 });
  return measure(s, size, 700, false, -0.06);
}

function smallTitle(k: Kit, R: Rect, g: SmallGrid, s: string, fill: string) {
  const size = fit(s, g.titleS, 600, false, -0.024, R.w - PAD * 2);
  flush(k.o, R.x + PAD, g.titleBase, s, size, 600, fill, { track: -0.024 });
}

function smallDetail(k: Kit, R: Rect, g: SmallGrid, s: string, fill: string) {
  const size = fit(s, g.detailS, 600, false, -0.015, R.w - PAD * 2);
  flush(k.o, R.x + PAD, g.detailBase, s, size, 600, fill, { track: -0.015 });
}

/* 04 · Peak fleet: a dot for every agent, threads in white and subagents in sky. */
function tilePeak(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, o, port } = k;
  const g = smallGrid(port, R);
  const threads = Math.max(1, model.peakConcurrentThreads);
  const subagents = Math.max(0, model.peakConcurrentSubagents);
  const agents = Math.max(1, model.peakConcurrentAgents);
  block(k, R, COBALT);

  const iw = R.w - PAD * 2;
  const figureW = smallFigure(k, R, g, String(agents), "#FFFFFF", iw * 0.6);
  smallTitle(k, R, g, c.peakAgents(agents), "#FFFFFF");
  smallDetail(
    k,
    R,
    g,
    subagents > 0 ? `${c.threads(threads)} · ${c.subagents(subagents)}` : c.threadsAtOnce(threads),
    white(0.8),
  );

  /* As few rows as fit beside the figure, never fewer than three, from its top line to its base. */
  const count = Math.min(agents, 60);
  const room = iw - figureW - 32;
  let rows = 3;
  let pitch = g.figure / (rows - 0.32);
  while (Math.ceil(count / rows) * pitch > room && rows < 8) {
    rows += 1;
    pitch = g.figure / (rows - 0.32);
  }
  const cols = Math.ceil(count / rows);
  const radius = pitch * 0.34;
  const x0 = R.x + R.w - PAD - radius - (cols - 1) * pitch;
  for (let i = 0; i < count; i++) {
    const cx = x0 + (i % cols) * pitch;
    const cy = g.top + radius + Math.floor(i / cols) * pitch;
    dot(o, cx, cy, radius, i < threads ? "#FFFFFF" : SKY);
  }
}

/* 07 · Model lineup. */
function tileModel(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, o, port, light } = k;
  const { x, w } = R;
  const iw = w - PAD * 2;
  const g = smallGrid(port, R);
  const models = deriveModels(model);
  const top = models[0]!;
  /* On the paper frame the paper tile would vanish, so it steps up to white. */
  block(k, R, light ? "#FFFFFF" : PAPER, light ? ink(0.1) : undefined);

  smallFigure(k, R, g, top.name, graphicModelInk(top.provider, 0)[1], iw);
  smallTitle(
    k,
    R,
    g,
    model.modelUsesTokens ? c.shareOfTokens(top.pct) : c.shareOfPrompts(top.pct),
    PAPER_INK,
  );

  const sh = Math.round(g.detailH);
  const sy = g.detailBase - sh;
  const gap = 4;
  const usable = Math.max(0, iw - gap * (models.length - 1));
  const minSeg = Math.min(8, Math.floor(usable / models.length));
  const extra = Math.max(0, usable - minSeg * models.length);
  const totalPct = models.reduce((acc, m) => acc + Math.max(0, m.pct), 0) || 100;
  let cx = x + PAD;
  models.forEach((m, i) => {
    const sw = minSeg + (extra * Math.max(0, m.pct)) / totalPct;
    const left = Math.max(0, x + PAD + iw - cx);
    const segW = i === models.length - 1 ? left : Math.min(sw, left);
    o.push({
      k: "rect",
      x: cx,
      y: sy,
      w: segW,
      h: sh,
      r: 5,
      fill: graphicModelInk(m.provider, i)[0],
    });
    cx += segW + gap;
  });
}

/* 01 · Cover: the mark as this tile's hero, set like the figures around it. */
function tileBrand(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port } = k;
  const { x, w } = R;
  const g = smallGrid(port, R);
  block(k, R, INK, "rgba(129,140,248,0.42)");
  o.push({ k: "mark", x: x + PAD, y: g.top, scale: g.figure / T3_BOX.h, fill: "#FFFFFF" });

  const name = "Code Wrapped";
  const year = String(model.year);
  const iw = w - PAD * 2;
  const lineS = fit(`${name} ${year}`, g.titleS, 600, false, -0.024, iw);
  const nameX = flush(o, x + PAD, g.titleBase, name, lineS, 600, "#FFFFFF", { track: -0.024 });
  o.push(
    text(
      nameX + measure(`${name} `, lineS, 600, false, -0.024),
      g.titleBase,
      year,
      lineS,
      600,
      "#818CF8",
      { track: -0.024 },
    ),
  );
  smallDetail(k, R, g, "t3.codes", white(0.72));

  if (model.era !== null) {
    const markW = (g.figure / T3_BOX.h) * T3_BOX.w;
    const badge = Math.min(Math.round(g.figure * 0.88), Math.max(42, Math.floor(iw - markW - 24)));
    const bx = x + w - PAD - badge;
    const by = g.top + (g.figure - badge) / 2;
    const cx = bx + badge / 2;
    const cy = by + badge / 2;
    o.push({
      k: "rect",
      x: bx,
      y: by,
      w: badge,
      h: badge,
      r: badge / 2,
      fill: "rgba(129,140,248,0.12)",
      stroke: "rgba(129,140,248,0.34)",
      sw: 2,
      ss: true,
    });
    if (model.era === "before-alpha") {
      const r = badge * 0.28;
      const ir = r * 0.34;
      const d = `M${cx},${cy - r} Q${cx + ir},${cy - ir} ${cx + r},${cy} Q${cx + ir},${cy + ir} ${cx},${cy + r} Q${cx - ir},${cy + ir} ${cx - r},${cy} Q${cx - ir},${cy - ir} ${cx},${cy - r} Z`;
      o.push({ k: "path", d, fill: "#818CF8" });
    } else {
      const glyph = model.era === "beta" ? "β" : "α";
      const gs = Math.round(badge * 0.56);
      const gb = inkBounds(glyph, gs, 600, false);
      const gy = cy + (gb.ascent - gb.descent) / 2;
      o.push(text(cx, gy, glyph, gs, 600, "#818CF8", { anchor: "middle" }));
    }
  }
}

/* 05 · Agent time. */
function tileTime(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, port, light } = k;
  const g = smallGrid(port, R);
  block(k, R, OBSIDIAN, light ? undefined : white(0.08));
  smallFigure(k, R, g, formatHoursHero(model.activeAgentSeconds).text, "#FFFFFF", R.w - PAD * 2);
  smallTitle(k, R, g, c.cardAgentWork, "#FFFFFF");
  if (model.longestTurnSeconds > 0) {
    const longest = deriveSoloShare(model.longestTurnSeconds).durationStr;
    smallDetail(k, R, g, c.longestSolo(longest), white(0.72));
  }
}

function smoothClampedCurve(
  pts: readonly (readonly [number, number])[],
  minY: number,
  maxY: number,
): string {
  if (pts.length < 2) return "";
  const clampY = (val: number) => Math.max(minY, Math.min(maxY, val));
  let out = `M${pts[0]![0].toFixed(1)},${pts[0]![1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = clampY(p1[1] + (p2[1] - p0[1]) / 6);
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = clampY(p2[1] - (p3[1] - p1[1]) / 6);
    out += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return out;
}

/* 06 · Rhythm: the day as a smooth gradient horizon curve matching RhythmBeat. */
function tileRhythm(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, o, port, light } = k;
  const { x, y, w, h } = R;
  const pad = PAD;
  const bw = port ? 344 : 470;
  const bx = x + w - pad - bw;
  const { hourly, hourlyMax, peakHour } = deriveHourly(model);

  block(k, R, GOLDEN, light ? espresso(0.1) : undefined);

  /* A long title goes on two lines before it shrinks. */
  const title = c.archetypeTitle(model.behaviorArchetype);
  const leftColW = bx - x - pad - 36;
  const maxS = port ? 92 : 108;
  const oneLineS = fit(title, maxS, 700, false, -0.055, leftColW);
  const { line1, line2 } = splitTitle(title);
  const titleLines = oneLineS < maxS * 0.8 && line2 !== "" ? [line1, line2] : [title];
  const heroS = Math.min(
    ...titleLines.map((line) =>
      fit(line, titleLines.length > 1 ? maxS * 0.76 : maxS, 700, false, -0.055, leftColW),
    ),
  );
  const peak = c.peakAt(formatHourLabel(peakHour, c.locale));
  const subS = fit(peak, port ? 36 : 34, 600, false, -0.024, leftColW);
  const bases = stack(
    [
      ...titleLines.map((line) => inkBounds(line, heroS, 700, false)),
      inkBounds(peak, subS, 600, false),
    ],
    [...titleLines.slice(1).map(() => heroS * 0.24), port ? 28 : 26],
  );
  const top = y + (h - (bases.at(-1) ?? 0)) / 2;
  titleLines.forEach((line, i) => {
    flush(o, x + pad, top + (bases[i] ?? 0), line, heroS, 700, ESPRESSO, { track: -0.055 });
  });
  flush(o, x + pad, top + (bases.at(-1) ?? 0), peak, subS, 600, SUNSET, { track: -0.024 });

  /* Smooth 24-hour area curve resting on its horizon rule, matching RhythmBeat. */
  const axisS = port ? 24 : 18;
  const axisDrop = port ? 38 : 32;
  const maxBar = port ? 138 : 168;
  const ruleY = y + (h - (maxBar + axisDrop)) / 2 + maxBar;
  const pitch = bw / 24;
  const xAt = (hr: number) => bx + ((hr + 0.5) / 24) * bw;
  const yAt = (v: number) => ruleY - (v / hourlyMax) * maxBar;
  const wrap = ((hourly[0] ?? 0) + (hourly[23] ?? 0)) / 2;
  const pts: [number, number][] = [
    [bx, yAt(wrap)],
    ...hourly.map((v, i) => [xAt(i), yAt(v)] as [number, number]),
    [bx + bw, yAt(wrap)],
  ];
  const line = smoothClampedCurve(pts, ruleY - maxBar, ruleY);
  const area = `${line} L${(bx + bw).toFixed(1)},${ruleY.toFixed(1)} L${bx.toFixed(1)},${ruleY.toFixed(1)} Z`;
  o.push({
    k: "path",
    d: area,
    fill: { t: "lin", x0: bx, y0: ruleY, x1: bx + bw, y1: ruleY, stops: DAY_HUE },
  });
  o.push({
    k: "path",
    d: line,
    stroke: ESPRESSO,
    sw: port ? 3.5 : 4,
  });
  o.push({ k: "rect", x: bx, y: ruleY, w: bw, h: 3, r: 0, fill: ESPRESSO });
  const peakY = yAt(hourly[peakHour] ?? 0);
  dot(o, xAt(peakHour), peakY, port ? 11 : 12, GOLDEN);
  dot(o, xAt(peakHour), peakY, port ? 7 : 8, SUNSET);
  /* The end labels sit flush with the rule; the rest sit on their hour's start, which keeps the
     five evenly spaced. */
  const label = (lx: number, s: string, anchor: "start" | "middle" | "end") =>
    o.push(
      text(lx, ruleY + axisDrop, s, axisS, 600, espresso(0.64), {
        mono: true,
        anchor,
        track: 0.06,
      }),
    );
  const [first, morning, noon, evening, last] = c.locale.startsWith("en")
    ? (["12A", "6A", "12P", "6P", "11P"] as const)
    : (["0", "6", "12", "18", "23"] as const);
  label(bx - inkBounds(first, axisS, 600, true).left, first, "start");
  label(bx + 6 * pitch, morning, "middle");
  label(bx + 12 * pitch, noon, "middle");
  label(bx + 18 * pitch, evening, "middle");
  label(bx + bw + axisS * 0.06, last, "end");
}

/* 02 · Compact BYO Value / Tokens tile (respects Hide $). */
function tileTotals(k: Kit, R: Rect, model: WrappedStoryModel, hideMoney: boolean) {
  const { o, port, light } = k;
  const { x, y, w, h } = R;
  const pad = PAD;
  block(k, R, BONE, light ? ink(0.1) : undefined);

  const val = deriveValueMetrics(model, hideMoney);
  const primaryVal = !val.effectiveHideMoney
    ? val.heroText
    : val.hasTokens
      ? val.tokensStr
      : model.prompts.toLocaleString("en-US");
  const primaryUnit = !val.effectiveHideMoney
    ? k.c.cardApiValueUnit
    : val.hasTokens
      ? k.c.tokensProcessedBare
      : k.c.promptsUnit(model.prompts);
  const secondaryVal =
    !val.effectiveHideMoney && val.savingsUsd >= 1
      ? val.savingsStr
      : val.hasTokens
        ? `${val.cachedPctStr}%`
        : model.threads.toLocaleString("en-US");
  const secondaryUnit =
    !val.effectiveHideMoney && val.savingsUsd >= 1
      ? k.c.cardCacheSavedUnit
      : val.hasTokens
        ? k.c.cardCachedUnit
        : k.c.threadsUnit(model.threads);

  /* Each figure stands over its unit. */
  const sideBySide = port || w > 1000;
  const colW = sideBySide ? (w - TILE_GAP) / 2 - pad * 2 : w - pad * 2;
  const baseNs = port ? 92 : 86;
  const ns = Math.min(
    fit(primaryVal, baseNs, 700, false, -0.055, colW),
    fit(secondaryVal, baseNs, 700, false, -0.055, colW),
  );
  const baseLs = port ? 30 : 27;
  const ls = Math.min(
    fit(primaryUnit, baseLs, 600, false, -0.02, colW),
    fit(secondaryUnit, baseLs, 600, false, -0.02, colW),
  );
  const capH = inkBounds("0", ns, 700, false).ascent;
  const unitDrop = (port ? 25 : 22) + inkBounds("H", ls, 600, false).ascent;
  const stat = (sx: number, base: number, value: string, unit: string) => {
    flush(o, sx, base, value, ns, 700, PAPER_INK, { track: -0.055 });
    flush(o, sx, base + unitDrop, unit, ls, 600, ink(0.66), { track: -0.02 });
  };
  if (sideBySide) {
    const base = y + (h - capH - unitDrop) / 2 + capH;
    stat(x + pad, base, primaryVal, primaryUnit);
    /* The second figure starts on the left edge of the right-hand column of tiles above. */
    stat(x + (w + TILE_GAP) / 2 + pad, base, secondaryVal, secondaryUnit);
  } else {
    const rowGap = 26;
    const row = capH + unitDrop;
    const firstBase = y + (h - row * 2 - rowGap) / 2 + capH;
    stat(x + pad, firstBase, primaryVal, primaryUnit);
    stat(x + pad, firstBase + row + rowGap, secondaryVal, secondaryUnit);
  }
}

/* Design-space insets, so the on-screen frame radius can stay concentric with the tiles. */
export const GRAPHIC_INSET = {
  land: { pad: 16, r: 20, width: 1600, height: 900 },
  port: { pad: 18, r: 30, width: 900, height: 1548 },
} as const;

export function buildGraphicCardScene(
  model: WrappedStoryModel,
  layout: CardLayout,
  frame: GraphicFrame,
  hideMoney: boolean,
  copy: WrappedCopy,
  _fontTick = 0,
): Scene {
  const port = layout === "port";
  const { width: W, height: H } = GRAPHIC_INSET[layout];
  const o: Prim[] = [];
  const light = frame === "light";
  const k: Kit = { c: copy, o, port, light, r: GRAPHIC_INSET[layout].r };

  o.push({ k: "rect", x: 0, y: 0, w: W, h: H, r: 0, fill: light ? PAPER : INK });

  const hasRhythm = model.slideIds.includes("rhythm");
  const hasTotals = model.runs > 0 || model.totalTokens > 0 || (!hideMoney && model.costUsd > 0);
  const tiles = [
    ...(model.slideIds.includes("fleet") ? [tilePeak] : []),
    ...(model.slideIds.includes("models") ? [tileModel] : []),
    tileBrand,
    ...(model.slideIds.includes("time") ? [tileTime] : []),
  ];
  const hero = port
    ? { x: 18, y: 18, w: 864, h: 516 }
    : { x: 16, y: 16, w: 560, h: hasTotals ? 574 : 868 };
  tileShippedHero(k, hero, model, hideMoney);
  const grid = port
    ? { x: 18, y: 548, w: 864, h: hasRhythm ? 542 : hasTotals ? 804 : 982 }
    : { x: 590, y: 16, w: 994, h: hasTotals ? 574 : 868 };
  const rows = tiles.length > 1 ? 2 : 1;
  const height = (grid.h - (rows - 1) * TILE_GAP) / rows;
  tiles.forEach((draw, index) => {
    const row = tiles.length > 2 ? Math.floor(index / 2) : index;
    const wide = tiles.length <= 2 || (tiles.length === 3 && index === 2);
    const width = wide ? grid.w : (grid.w - TILE_GAP) / 2;
    const x = grid.x + (!wide && index % 2 === 1 ? width + TILE_GAP : 0);
    draw(k, { x, y: grid.y + row * (height + TILE_GAP), w: width, h: height }, model);
  });
  if (hasRhythm) {
    tileRhythm(
      k,
      port ? { x: 18, y: 1104, w: 864, h: 248 } : { x: 16, y: 604, w: 1064, h: 280 },
      model,
    );
  }
  if (hasTotals) {
    const totals = port
      ? { x: 18, y: 1366, w: 864, h: 164 }
      : hasRhythm
        ? { x: 1094, y: 604, w: 490, h: 280 }
        : { x: 16, y: 604, w: 1568, h: 280 };
    tileTotals(k, totals, model, hideMoney);
  }
  return { W, H, prims: o };
}

/* No film grain here: the card is flat colour. */
export function exportGraphicCardPng(
  model: WrappedStoryModel,
  layout: "land" | "port",
  frame: GraphicFrame,
  hideMoney: boolean,
  copy: WrappedCopy,
): Promise<Blob> {
  return exportScenePng(() => buildGraphicCardScene(model, layout, frame, hideMoney, copy), false);
}
