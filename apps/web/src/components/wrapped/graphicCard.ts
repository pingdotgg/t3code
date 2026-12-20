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
  formatMinuteLabel,
  inkBounds,
  measure,
  mixStops,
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
const CORAL = "#FB7185";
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

function formatCompactDuration(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h <= 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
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

  if (!hasPrs && !hasLines && model.topProjects.length === 0) {
    tileValue(k, R, model, hideMoney);
    return;
  }

  block(k, R, EMERALD);

  const monoS = port ? 26 : 17;
  const kicker = c.cardWhatShipped;
  const kickerBase = y + pad + inkBounds(kicker, monoS, 600, true).ascent;
  flush(o, x + pad, kickerBase, kicker, monoS, 600, MINT, { mono: true, track: 0.1 });

  const pillH = port ? 54 : 48;
  const pillY = y + h - pad - pillH;
  const namedProjects = model.topProjects.filter(
    (p) => p.title.trim().length > 0 && p.title.trim().toLowerCase() !== "no project",
  );
  const effectiveProjects = namedProjects.length > 0 ? namedProjects : model.topProjects;
  const topProject = effectiveProjects[0] ?? null;
  const barH = port ? 44 : 58;
  const barY = pillY - (port ? 14 : 18) - barH;
  const capS = port ? 22 : 14.5;
  const capY = barY - (port ? 14 : 13);

  const hero = hasPrs
    ? model.mergedPullRequests.toLocaleString("en-US")
    : hasLines
      ? `+${formatCompactCount(model.linesAdded)}`
      : model.runs.toLocaleString("en-US");
  const heroS = fit(hero, port ? 178 : 168, 700, false, -0.06, iw);

  const linesPair = `+${formatCompactCount(model.linesAdded)}/−${formatCompactCount(model.linesDeleted)}`;
  const subline = hasPrs
    ? hasLines
      ? `${c.prsMergedUnit(model.mergedPullRequests)} · ${linesPair}`
      : c.prsMergedUnit(model.mergedPullRequests)
    : hasLines
      ? `${c.linesUnit} · −${formatCompactCount(model.linesDeleted)}`
      : c.runs(model.runs);
  const subS = fit(subline, port ? 36 : 28, 600, false, -0.022, iw);

  const heroInk = inkBounds(hero, heroS, 700, false);
  const bases = stack([heroInk, inkBounds(subline, subS, 600, false)], [port ? 32 : 28]);
  const capTop = capY - inkBounds("TOP", capS, 600, true).ascent;
  const blockTop = kickerBase + (capTop - kickerBase - (bases[1] ?? 0)) / 2;
  flush(o, x + pad, blockTop + (bases[0] ?? 0), hero, heroS, 700, PAPER, { track: -0.06 });
  flush(o, x + pad, blockTop + (bases[1] ?? 0), subline, subS, 600, cream(0.84), {
    track: -0.022,
  });

  // Top projects horizontal share bar (uses true project count and full run total)
  const topProjSum = effectiveProjects.reduce((sum, p) => sum + p.runs, 0);
  const totalProjRuns = Math.max(model.runs, topProjSum, 1);
  const projectCount = Math.max(model.totalProjects, effectiveProjects.length);
  const leftCap = topProject
    ? topProject.title.toUpperCase()
    : `${model.activeDays.toLocaleString("en-US")} DAYS`;
  const rightCap =
    projectCount > 1
      ? `${projectCount} PROJECTS`
      : model.netDeletingPullRequests > 0
        ? `${model.netDeletingPullRequests} NET-DELETING`
        : `${model.threads.toLocaleString("en-US")} THREADS`;
  flush(o, x + pad, capY, leftCap, capS, 600, MINT, { mono: true, track: 0.08 });
  o.push(
    text(x + pad + iw + capS * 0.08, capY, rightCap, capS, 600, cream(0.76), {
      mono: true,
      track: 0.08,
      anchor: "end",
    }),
  );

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
  const topShare = topProject ? Math.max(0.18, Math.min(1, topProject.runs / totalProjRuns)) : 1;
  const fillW = Math.max(24, Math.min(iw - 4, (iw - 4) * topShare));
  o.push({
    k: "rect",
    x: x + pad + 2,
    y: barY + 2,
    w: fillW,
    h: barH - 4,
    r: 9,
    fill: MINT,
  });
  if (effectiveProjects.length > 1) {
    const insideLabel = `${Math.round(topShare * 100)}%`;
    const insideS = port ? 22 : 17;
    if (fillW > measure(insideLabel, insideS, 700, true, 0.04) + 24) {
      o.push(
        text(
          x + pad + 2 + fillW / 2,
          barY + barH / 2 + insideS * 0.36,
          insideLabel,
          insideS,
          700,
          EMERALD,
          {
            mono: true,
            anchor: "middle",
          },
        ),
      );
    }
  }

  // Bottom pill: Top project or shipping highlight
  o.push({ k: "rect", x: x + pad, y: pillY, w: iw, h: pillH, r: 10, fill: PAPER });
  const pillParts: string[] = [];
  if (topProject) pillParts.push(c.cardTopProject(topProject.title));
  if (model.netDeletingPullRequests > 0) {
    pillParts.push(`${model.netDeletingPullRequests} net-deleting`);
  } else if (model.mobilePrompts > 0) {
    pillParts.push(`${model.mobilePrompts.toLocaleString("en-US")} mobile`);
  }
  const pillText = pillParts.length > 0 ? pillParts.join(" · ") : `${model.activeDays} active days`;
  const pillS = fit(pillText, port ? 22 : 17, 600, true, 0.04, iw - 28);
  o.push(
    text(x + pad + iw / 2, pillY + pillH / 2 + pillS * 0.36, pillText, pillS, 600, EMERALD, {
      mono: true,
      track: 0.04,
      anchor: "middle",
    }),
  );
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

interface SmallSizes {
  readonly hero: number;
  readonly title: number;
  readonly detail: number;
  /* From the title's baseline to the detail's ink top. */
  readonly gap: number;
}

const smallSizes = (port: boolean): SmallSizes =>
  port
    ? { hero: 112, title: 33, detail: 25, gap: 23 }
    : { hero: 124, title: 27, detail: 20, gap: 19 };

/* 04 · Peak fleet: 1-to-N radial horizon fan matching FleetBeat. */
function tilePeak(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, o, port } = k;
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const peakAgents = Math.max(1, model.peakConcurrentAgents);
  const peakThreads = Math.max(1, model.peakConcurrentThreads);
  const peakSubagents = Math.max(0, model.peakConcurrentSubagents);

  block(k, R, COBALT);

  const fanMaxW = Math.max(110, Math.round((w - PAD * 2) * 0.56));
  const fanRx = Math.round(fanMaxW / 2);
  const fanRy = Math.round(Math.min(port ? 116 : 126, h * 0.44));
  const fanCx = x + w - PAD - fanRx;
  const fanHy = y + PAD + fanRy + 6;

  const heroStr = String(peakAgents);
  const heroMaxW = Math.max(90, fanCx - fanRx - (x + PAD) - 18);
  const heroS = fit(heroStr, z.hero, 700, false, -0.06, heroMaxW);
  const heroBase = y + PAD + inkBounds(heroStr, heroS, 700, false).ascent;
  flush(o, x + PAD, heroBase, heroStr, heroS, 700, "#FFFFFF", { track: -0.06 });
  const detail =
    peakSubagents > 0
      ? `${c.threads(peakThreads)} · ${c.subagents(peakSubagents)}`
      : c.threadsAtOnce(peakThreads);
  const detailS = fit(detail, z.detail, 600, false, -0.01, w - PAD * 2);
  const detailBase = y + h - PAD;
  const titleBase = detailBase - inkBounds(detail, detailS, 600, false).ascent - z.gap;
  flush(o, x + PAD, titleBase, c.peakAgents(peakAgents), z.title, 600, "#FFFFFF", {
    track: -0.024,
  });
  flush(o, x + PAD, detailBase, detail, detailS, 600, white(0.8), { track: -0.01 });

  const rayCount = Math.min(peakAgents, 26);
  const spanDeg = rayCount <= 1 ? 0 : Math.min(168, Math.max(60, (rayCount - 1) * 14));
  const spanRad = (spanDeg * Math.PI) / 180;
  const splitColors = peakThreads >= 2 && peakSubagents >= 2;
  const subRayCount = splitColors
    ? Math.max(1, Math.round((peakSubagents / peakAgents) * rayCount))
    : 0;
  const sw = Math.max(2, Math.min(5, Math.round((14 / Math.sqrt(rayCount)) * 2) / 2));

  /* Mini horizon baseline under the radial fan */
  o.push({
    k: "line",
    x1: fanCx - fanRx,
    y1: fanHy,
    x2: fanCx + fanRx,
    y2: fanHy,
    stroke: white(0.35),
    sw: 2,
  });

  for (let i = 0; i < rayCount; i++) {
    const theta = rayCount <= 1 ? 0 : -spanRad / 2 + (i / (rayCount - 1)) * spanRad;
    const wave = 0.82 + 0.18 * Math.abs(Math.cos(i * 1.15));
    const dx = fanRx * Math.sin(theta);
    const dy = fanRy * Math.cos(theta);
    const x1 = fanCx + dx * 0.16;
    const y1 = fanHy - dy * 0.16;
    const x2 = fanCx + dx * wave;
    const y2 = fanHy - dy * wave;
    const isSub = subRayCount > 0 && i >= rayCount - subRayCount;
    o.push({
      k: "line",
      x1,
      y1,
      x2,
      y2,
      stroke: isSub ? SKY : "#FFFFFF",
      sw,
    });
    dot(o, x2, y2, Math.max(2, sw * 0.65), SKY);
  }
  dot(o, fanCx, fanHy, port ? 6.5 : 7.5, SKY);
}

/* 07 · Model lineup. */
function tileModel(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, o, port, light } = k;
  const { x, y, w, h } = R;
  const iw = w - PAD * 2;
  const models = deriveModels(model);
  const top = models[0];
  /* On the paper frame the paper tile would vanish, so it steps up to white. */
  block(k, R, light ? "#FFFFFF" : PAPER, light ? ink(0.1) : undefined);

  const heroName = top?.name ?? "--";
  const heroS = fit(heroName, port ? 98 : 108, 700, false, -0.055, iw);
  const topInk = top ? graphicModelInk(top.provider, 0)[1] : TERRACOTTA;
  const sh = port ? 20 : 18;
  const sy = y + h - PAD - sh;
  const shareLabel = top
    ? model.modelUsesTokens
      ? c.shareOfTokens(top.pct)
      : c.shareOfPrompts(top.pct)
    : c.cardNoModelData;
  const shareS = fit(shareLabel, port ? 34 : 30, 600, false, -0.024, iw);
  /* The name's top sits on the tile's top line, as the fleet count does beside it; its share
     follows directly under, and the spectrum stands on the bottom line. */
  const bases = stack(
    [inkBounds(heroName, heroS, 700, false), inkBounds(shareLabel, shareS, 600, false)],
    [port ? 22 : 18],
  );
  flush(o, x + PAD, y + PAD + (bases[0] ?? 0), heroName, heroS, 700, topInk, { track: -0.055 });
  flush(o, x + PAD, y + PAD + (bases[1] ?? 0), shareLabel, shareS, 600, PAPER_INK, {
    track: -0.024,
  });
  if (models.length > 0) {
    const gap = 4;
    const usable = Math.max(0, iw - gap * (models.length - 1));
    const minSeg = Math.min(8, Math.floor(usable / models.length));
    const extra = Math.max(0, usable - minSeg * models.length);
    const totalPct = models.reduce((acc, m) => acc + Math.max(0, m.pct), 0) || 100;
    let cx = x + PAD;
    models.forEach((m, i) => {
      const sw = minSeg + (extra * Math.max(0, m.pct)) / totalPct;
      const segW =
        i === models.length - 1
          ? Math.max(0, x + PAD + iw - cx)
          : Math.max(0, Math.min(sw, x + PAD + iw - cx));
      o.push({
        k: "rect",
        x: cx,
        y: sy,
        w: segW,
        h: sh,
        r: 4,
        fill: graphicModelInk(m.provider, i)[0],
      });
      cx += segW + gap;
    });
  } else {
    o.push({ k: "rect", x: x + PAD, y: sy, w: iw, h: sh, r: 4, fill: ink(0.12) });
  }
}

interface TimeLockup {
  readonly hero: string;
  readonly heroS: number;
  readonly detail: string;
  readonly detailS: number;
  readonly detailInk: InkBounds;
  readonly stops: number;
  /* The hero's ink top, its baseline and the detail line's baseline. */
  readonly top: number;
  readonly heroBase: number;
  readonly detailBase: number;
}

/* The agent-time lockup, centred in its tile. The brand tile beside it stands on the same lines. */
function timeLockup(c: WrappedCopy, port: boolean, R: Rect, model: WrappedStoryModel): TimeLockup {
  const iw = R.w - PAD * 2;
  const hero = formatHoursHero(model.activeAgentSeconds).text;
  const solo = deriveSoloShare(model.longestTurnSeconds);
  const stops = Math.max(0, model.interruptedRuns);
  const heroS = fit(hero, port ? 132 : 148, 700, false, -0.06, iw);
  const hasBusiestHour = model.busiestHourAgentSeconds > 3600;
  const peakHrStr = hasBusiestHour ? formatCompactDuration(model.busiestHourAgentSeconds) : null;
  const parallelRatio =
    model.wallClockActiveSeconds > 0 && model.activeAgentSeconds > model.wallClockActiveSeconds
      ? (model.activeAgentSeconds / model.wallClockActiveSeconds).toFixed(1)
      : null;
  const detail =
    peakHrStr && stops > 0
      ? c.peakHourWithStops(peakHrStr, stops.toLocaleString("en-US"))
      : peakHrStr && parallelRatio
        ? c.peakHourParallel(peakHrStr, parallelRatio)
        : stops > 0
          ? c.soloWithStops(solo.durationStr, stops.toLocaleString("en-US"))
          : c.longestSolo(solo.durationStr);
  const showStopSquare = stops > 0;
  const detailS = fit(
    detail,
    port ? 32 : 28,
    600,
    false,
    -0.015,
    showStopSquare ? iw - (port ? 36 : 32) : iw,
  );
  const detailInk = inkBounds(detail, detailS, 600, false);
  const bases = stack([inkBounds(hero, heroS, 700, false), detailInk], [port ? 28 : 26]);
  const top = R.y + (R.h - (bases[1] ?? 0)) / 2;
  return {
    hero,
    heroS,
    detail,
    detailS,
    detailInk,
    stops,
    top,
    heroBase: top + (bases[0] ?? 0),
    detailBase: top + (bases[1] ?? 0),
  };
}

/* 01 · Cover: the mark as this tile's hero, set like the figures around it. */
function tileBrand(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port } = k;
  const { x, w } = R;
  /* The badge is the era title on one line, capitalised, without its closing full stop. */
  const era = {
    badge: `${k.c.eraLine1(model.era)} ${k.c.eraLine2(model.era, model.year)}`
      .replace(/[.。]$/u, "")
      .toUpperCase(),
  };
  block(k, R, INK, "rgba(129,140,248,0.42)");

  /* The mark is as tall as the agent-time figure beside it and stands on its baseline; the
     wordline shares that tile's second baseline. */
  const lines = timeLockup(k.c, port, R, model);
  const mh = lines.heroBase - lines.top;
  const mw = (mh * T3_BOX.w) / T3_BOX.h;
  o.push({ k: "mark", x: x + PAD, y: lines.top, scale: mh / T3_BOX.h, fill: "#FFFFFF" });

  const name = "Code Wrapped";
  const year = String(model.year);
  const iw = w - PAD * 2;
  const lineS = fit(`${name} ${year}`, port ? 32 : 28, 600, false, -0.015, iw);
  const nameX = flush(o, x + PAD, lines.detailBase, name, lineS, 600, white(0.82), {
    track: -0.015,
  });
  o.push(
    text(
      nameX + measure(`${name} `, lineS, 600, false, -0.015),
      lines.detailBase,
      year,
      lineS,
      600,
      "#818CF8",
      { track: -0.015 },
    ),
  );

  /* The era tag sits in the corner beside the mark, its caps on the mark's top line. Where the
     tile is too narrow for it on one line, it breaks before its last word and keeps its size. */
  const room = iw - mw - 20;
  const nominal = port ? 21 : 15;
  const cut = era.badge.lastIndexOf(" ");
  const tag =
    cut < 0 || measure(era.badge, nominal, 600, true, 0.16) <= room
      ? [era.badge]
      : [era.badge.slice(0, cut), era.badge.slice(cut + 1)];
  const tagS = Math.min(...tag.map((line) => fit(line, nominal, 600, true, 0.16, room)));
  const tagTop = lines.top + inkBounds(era.badge, tagS, 600, true).ascent;
  tag.forEach((line, i) => {
    o.push(
      text(
        x + w - PAD + tagS * 0.16,
        tagTop + i * Math.round(tagS * 1.5),
        line,
        tagS,
        600,
        white(0.6),
        {
          mono: true,
          anchor: "end",
          track: 0.16,
        },
      ),
    );
  });
}

/* 05 · Agent time. */
function tileTime(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port, light } = k;
  const { x } = R;
  const lines = timeLockup(k.c, port, R, model);

  block(k, R, OBSIDIAN, light ? undefined : white(0.08));
  flush(o, x + PAD, lines.heroBase, lines.hero, lines.heroS, 700, "#FFFFFF", { track: -0.06 });
  const detailX = flush(
    o,
    x + PAD,
    lines.detailBase,
    lines.detail,
    lines.detailS,
    600,
    white(0.82),
    {
      track: -0.015,
    },
  );
  if (lines.stops > 0) {
    /* The stop square is as tall as the line and stands on its baseline. */
    const sq = Math.round(lines.detailInk.ascent);
    o.push({
      k: "rect",
      x: detailX + measure(lines.detail, lines.detailS, 600, false, -0.015) + lines.detailS * 0.34,
      y: lines.detailBase - sq,
      w: sq,
      h: sq,
      r: 3,
      fill: CORAL,
    });
  }
}

/* 06 · Rhythm: the day as flat bars on its own horizon rule. */
function tileRhythm(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { c, o, port, light } = k;
  const { x, y, w, h } = R;
  const pad = PAD;
  const bw = port ? 300 : 452;
  const bx = x + w - pad - bw;
  const { hourly, hourlyMax, peakHour } = deriveHourly(model);
  const timing = { full: k.c.archetypeTitle(model.behaviorArchetype) };
  const medianStr = formatMinuteLabel(model.medianPromptMinute, peakHour);
  const peakStr = formatHourLabel(peakHour);

  block(k, R, GOLDEN, light ? espresso(0.1) : undefined);

  const leftColW = bx - x - pad - 34;
  const heroS = fit(timing.full, port ? 92 : 108, 700, false, -0.055, leftColW);
  const peakTail = c.peakTail(peakStr);
  const fullSub = `${medianStr} ${peakTail}`;
  const subS = fit(fullSub, port ? 34 : 33, 600, false, -0.024, leftColW);
  const bases = stack(
    [inkBounds(timing.full, heroS, 700, false), inkBounds(fullSub, subS, 600, false)],
    [port ? 26 : 24],
  );
  const top = y + (h - (bases[1] ?? 0)) / 2;
  const subY = top + (bases[1] ?? 0);
  flush(o, x + pad, top + (bases[0] ?? 0), timing.full, heroS, 700, ESPRESSO, { track: -0.055 });
  const subX = flush(o, x + pad, subY, medianStr, subS, 600, SUNSET, { track: -0.024 });
  const lead = measure(medianStr, subS, 600, false, -0.024);
  o.push(
    text(subX + lead + subS * 0.26, subY, peakTail, subS, 600, espresso(0.68), {
      track: -0.024,
    }),
  );

  /* The chart, from its tallest bar to its axis labels, sits midway in the tile like the text. */
  const axisS = port ? 19 : 13;
  const axisDrop = port ? 34 : 26;
  const maxBar = port ? 116 : 162;
  const ruleY = y + (h - (maxBar + axisDrop)) / 2 + maxBar;
  const pitch = bw / 24;
  const barW = Math.round(pitch * 0.68);
  hourly.forEach((v, i) => {
    const bh = Math.max(6, (v / hourlyMax) * maxBar);
    o.push({
      k: "rect",
      x: bx + i * pitch + (pitch - barW) / 2,
      y: ruleY - bh,
      w: barW,
      h: bh,
      r: 3,
      fill: mixStops(DAY_HUE, (i + 0.5) / 24, 1),
    });
  });
  o.push({ k: "rect", x: bx, y: ruleY, w: bw, h: 3, r: 0, fill: ESPRESSO });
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
  label(bx - inkBounds("12A", axisS, 600, true).left, "12A", "start");
  label(bx + 6 * pitch, "6A", "middle");
  label(bx + 12 * pitch, "12P", "middle");
  label(bx + 18 * pitch, "6P", "middle");
  label(bx + bw + axisS * 0.06, "11P", "end");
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
    ? k.c.cardByoValue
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
    !val.effectiveHideMoney && model.cacheSavingsUsd >= 1
      ? "cached"
      : val.hasTokens
        ? "cached"
        : k.c.threadsUnit(model.threads);

  const baseNs = port ? 88 : 104;
  const baseLs = port ? 32 : 32;
  const maxPairW = port ? w * 0.46 - pad - 12 : w - pad * 2;
  const pairWidth = (val: string, unit: string, ns: number, ls: number) =>
    measure(val, ns, 700, false, -0.055) + ns * 0.14 + measure(unit, ls, 600, false, -0.02);
  const widest = Math.max(
    pairWidth(primaryVal, primaryUnit, baseNs, baseLs),
    pairWidth(secondaryVal, secondaryUnit, baseNs, baseLs),
  );
  const scale = widest > maxPairW ? maxPairW / widest : 1;
  const ns = Math.floor(baseNs * scale);
  const ls = Math.floor(baseLs * scale);

  const stat = (sx: number, base: number, value: string, unit: string) => {
    const origin = flush(o, sx, base, value, ns, 700, PAPER_INK, { track: -0.055 });
    const vw = measure(value, ns, 700, false, -0.055);
    o.push(text(origin + vw + ns * 0.14, base, unit, ls, 600, ink(0.66), { track: -0.02 }));
  };
  const capH = inkBounds(primaryVal, ns, 700, false).ascent;
  if (port) {
    const base = y + (h + capH) / 2;
    stat(x + pad, base, primaryVal, primaryUnit);
    /* The second figure starts on the left edge of the right-hand column of tiles above. */
    stat(x + (w + TILE_GAP) / 2 + pad, base, secondaryVal, secondaryUnit);
  } else {
    const rowGap = Math.round(ns * 1.06);
    const firstBase = y + (h - (capH + rowGap)) / 2 + capH;
    stat(x + pad, firstBase, primaryVal, primaryUnit);
    stat(x + pad, firstBase + rowGap, secondaryVal, secondaryUnit);
  }
}

/* Design-space insets, so the on-screen frame radius can stay concentric with the tiles. */
export const GRAPHIC_INSET = { land: { pad: 16, r: 20 }, port: { pad: 18, r: 30 } } as const;

export function buildGraphicCardScene(
  model: WrappedStoryModel,
  layout: CardLayout,
  frame: GraphicFrame,
  hideMoney: boolean,
  copy: WrappedCopy,
  _fontTick = 0,
): Scene {
  const port = layout === "port";
  const W = port ? 900 : 1600;
  const H = port ? 1548 : 900;
  const o: Prim[] = [];
  const light = frame === "light";
  const k: Kit = { c: copy, o, port, light, r: GRAPHIC_INSET[layout].r };

  o.push({ k: "rect", x: 0, y: 0, w: W, h: H, r: 0, fill: light ? PAPER : INK });

  if (port) {
    tileShippedHero(k, { x: 18, y: 18, w: 864, h: 516 }, model, hideMoney);
    tilePeak(k, { x: 18, y: 548, w: 425, h: 264 }, model);
    tileModel(k, { x: 457, y: 548, w: 425, h: 264 }, model);
    tileBrand(k, { x: 18, y: 826, w: 425, h: 264 }, model);
    tileTime(k, { x: 457, y: 826, w: 425, h: 264 }, model);
    tileRhythm(k, { x: 18, y: 1104, w: 864, h: 248 }, model);
    tileTotals(k, { x: 18, y: 1366, w: 864, h: 164 }, model, hideMoney);
  } else {
    tileShippedHero(k, { x: 16, y: 16, w: 560, h: 574 }, model, hideMoney);
    tilePeak(k, { x: 590, y: 16, w: 490, h: 280 }, model);
    tileModel(k, { x: 1094, y: 16, w: 490, h: 280 }, model);
    tileBrand(k, { x: 590, y: 310, w: 490, h: 280 }, model);
    tileTime(k, { x: 1094, y: 310, w: 490, h: 280 }, model);
    tileRhythm(k, { x: 16, y: 604, w: 1064, h: 280 }, model);
    tileTotals(k, { x: 1094, y: 604, w: 490, h: 280 }, model, hideMoney);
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
