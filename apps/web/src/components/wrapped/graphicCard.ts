/* Horizon Graphic share card: flat colour blocks, one per chapter. Same scene format as horizonCard, so it shares both renderers. */

import type { UsageProviderKind } from "@t3tools/contracts";
import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";

import type { CardLayout, Prim, Rect, Scene } from "./horizonCard";
import {
  DAY_HUE,
  T3_BOX,
  buildFleetGroups,
  deriveHourly,
  deriveModels,
  deriveSoloShare,
  deriveValueMetrics,
  eraLinesFor,
  exportScenePng,
  fit,
  formatHourLabel,
  formatHoursHero,
  formatMinuteLabel,
  measure,
  mixStops,
  text,
  timingCopyFor,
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

/* 01 · API value: the cache vessel from the value chapter, in miniature. */
function tileValue(k: Kit, R: Rect, model: WrappedStoryModel, hideMoney: boolean) {
  const { o, port } = k;
  const { x, y, w, h } = R;
  const pad = port ? 40 : 36;
  const iw = w - pad * 2;
  const val = deriveValueMetrics(model, hideMoney);
  const spanDays = Math.max(1, model.dailyBars.length || model.activeDays);
  block(k, R, EMERALD);

  const monoS = port ? 26 : 17;
  const kicker = !val.effectiveHideMoney
    ? "API-EQUIVALENT VALUE"
    : val.hasTokens
      ? "TOKENS PROCESSED"
      : "PROMPTS SENT";
  o.push(
    text(x + pad, y + pad + monoS * 0.74, kicker, monoS, 600, MINT, {
      mono: true,
      track: 0.1,
    }),
  );

  const hero = val.heroText;
  const heroS = fit(hero, port ? 178 : 164, 700, false, -0.06, iw);
  const heroBase = y + (port ? 236 : 244);
  o.push(text(x + pad - heroS * 0.04, heroBase, hero, heroS, 700, PAPER, { track: -0.06 }));
  const subline = !val.effectiveHideMoney
    ? `${val.tokensStr} tokens processed`
    : val.hasTokens
      ? "tokens processed"
      : `${model.threads.toLocaleString("en-US")} threads started`;
  const subS = fit(subline, port ? 38 : 30, 600, false, -0.022, iw);
  o.push(
    text(x + pad, heroBase + (port ? 64 : 54), subline, subS, 600, cream(0.76), { track: -0.022 }),
  );

  const pillH = port ? 54 : 48;
  const pillY = y + h - pad - pillH;
  const barH = port ? 48 : 78;
  const barY = pillY - (port ? 14 : 18) - barH;
  const solid = Math.max(24, Math.min(iw, iw * val.billedShare));
  const capS = port ? 22 : 14.5;
  const capY = barY - (port ? 14 : 13);
  const leftCap =
    val.hasMoney || val.hasTokens ? `${val.billedPctStr}% FRESH` : `${model.threads} THREADS`;
  const rightCap =
    val.hasMoney || val.hasTokens
      ? `${val.cachedPctStr}% CACHED`
      : `${model.runs.toLocaleString("en-US")} RUNS`;
  o.push(text(x + pad, capY, leftCap, capS, 600, MINT, { mono: true, track: 0.08 }));
  o.push(
    text(x + pad + iw, capY, rightCap, capS, 600, cream(0.76), {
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
  o.push({ k: "path", d: leftRounded(x + pad, barY, solid, barH, 12), fill: MINT });
  const savedChamberW = iw - solid;
  if (savedChamberW >= (port ? 180 : 140)) {
    const chamberLabel = !val.effectiveHideMoney
      ? val.savingsUsd > 0
        ? `${val.savingsStr} saved`
        : null
      : val.hasTokens && val.cacheHitPct > 0
        ? `${val.cachedPctStr}% saved`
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
      ? `${val.cacheHitPct}% cache · ${val.savingsStr} saved · BYO sub`
      : `${val.tokensStr} tokens · BYO sub`
    : val.hasTokens && val.cacheHitPct > 0
      ? `${val.cacheHitPct}% prompt cache hit rate · BYO sub`
      : `BYO subscription · ${spanDays} ${spanDays === 1 ? "day" : "days"}`;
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
    ? { pad: 30, hero: 112, heroBase: 114, title: 33, titleUp: 76, detail: 25, detailUp: 34 }
    : { pad: 30, hero: 124, heroBase: 120, title: 27, titleUp: 70, detail: 20, detailUp: 36 };

/* 04 · Peak fleet: thread lanes, each carrying its subagents. */
function tilePeak(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port } = k;
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const peakAgents = Math.max(1, model.peakConcurrentAgents);
  const peakThreads = Math.max(1, model.peakConcurrentThreads);
  const peakSubagents = Math.max(0, model.peakConcurrentSubagents);
  const lanes = buildFleetGroups(peakThreads, peakSubagents, 6);
  const maxSubsInLane = Math.max(0, ...lanes);

  block(k, R, COBALT);

  const pitch = port ? 25 : 27;
  const baseStep = port ? 34 : 40;
  const baseLead = port ? 40 : 46;
  const rT = port ? 7.5 : 8.5;
  const rS = port ? 5.5 : 6.5;
  const rawSpan = maxSubsInLane > 0 ? baseLead + baseStep * (maxSubsInLane - 1) + rS : rT * 2;
  const maxDiagramW = Math.max(80, w - z.pad * 2 - 124);
  const diagramScale = rawSpan > maxDiagramW ? maxDiagramW / rawSpan : 1;
  const step = baseStep * diagramScale;
  const lead = baseLead * diagramScale;
  const diagramSpan = maxSubsInLane > 0 ? lead + step * (maxSubsInLane - 1) + rS : rT * 2;
  const x0 = x + w - z.pad - diagramSpan;
  const lanesH = (lanes.length - 1) * pitch;
  const y0 =
    y + z.pad + rT + 2 + Math.max(0, ((5 * pitch - lanesH) / 2) * (lanes.length < 6 ? 0.6 : 0));

  const heroStr = String(peakAgents);
  const heroMaxW = Math.max(90, x0 - (x + z.pad) - 18);
  const heroS = fit(heroStr, z.hero, 700, false, -0.06, heroMaxW);
  o.push(
    text(x + z.pad - heroS * 0.05, y + z.heroBase, heroStr, heroS, 700, "#FFFFFF", {
      track: -0.06,
    }),
  );
  o.push(
    text(
      x + z.pad,
      y + h - z.titleUp,
      peakAgents === 1 ? "Peak agent" : "Peak agents",
      z.title,
      600,
      "#FFFFFF",
      { track: -0.024 },
    ),
  );
  const detail =
    peakSubagents > 0
      ? `${peakThreads} ${peakThreads === 1 ? "thread" : "threads"} · ${peakSubagents} ${peakSubagents === 1 ? "subagent" : "subagents"}`
      : `${peakThreads} ${peakThreads === 1 ? "thread" : "threads"} at once`;
  const detailS = fit(detail, z.detail, 600, false, -0.01, w - z.pad * 2);
  o.push(text(x + z.pad, y + h - z.detailUp, detail, detailS, 600, white(0.8), { track: -0.01 }));

  lanes.forEach((subs, i) => {
    const cy = y0 + i * pitch;
    if (subs > 0) {
      o.push({
        k: "line",
        x1: x0,
        y1: cy,
        x2: x0 + lead + step * (subs - 1),
        y2: cy,
        stroke: SKY,
        sw: 3,
      });
      for (let s = 0; s < subs; s++) dot(o, x0 + lead + step * s, cy, rS, SKY);
    }
    dot(o, x0, cy, rT, "#FFFFFF");
  });
}

/* 07 · Model lineup. */
function tileModel(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port, light } = k;
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const iw = w - z.pad * 2;
  const models = deriveModels(model);
  const top = models[0];
  /* On the paper frame the paper tile would vanish, so it steps up to white. */
  block(k, R, light ? "#FFFFFF" : PAPER, light ? ink(0.1) : undefined);

  const heroName = top?.name ?? "--";
  const heroS = fit(heroName, port ? 88 : 94, 700, false, -0.055, iw);
  const topInk = top ? graphicModelInk(top.provider, 0)[1] : TERRACOTTA;
  const heroY = y + z.heroBase;
  o.push(
    text(x + z.pad - heroS * 0.04, heroY, heroName, heroS, 700, topInk, {
      track: -0.055,
    }),
  );

  const sh = port ? 20 : 18;
  const sy = y + h - z.pad - sh;
  const shareLabel = top
    ? `${top.pct}% of ${model.modelUsesTokens ? "tokens" : "prompts"}`
    : "No model data";
  const shareS = fit(shareLabel, z.title, 600, false, -0.024, iw);
  const shareY = Math.round((heroY + sy) / 2 + shareS * 0.24);
  o.push(
    text(x + z.pad, shareY, shareLabel, shareS, 600, PAPER_INK, {
      track: -0.024,
    }),
  );
  if (models.length > 0) {
    const gap = 4;
    const usable = Math.max(0, iw - gap * (models.length - 1));
    const minSeg = Math.min(8, Math.floor(usable / models.length));
    const extra = Math.max(0, usable - minSeg * models.length);
    const totalPct = models.reduce((acc, m) => acc + Math.max(0, m.pct), 0) || 100;
    let cx = x + z.pad;
    models.forEach((m, i) => {
      const sw = minSeg + (extra * Math.max(0, m.pct)) / totalPct;
      const segW =
        i === models.length - 1
          ? Math.max(0, x + z.pad + iw - cx)
          : Math.max(0, Math.min(sw, x + z.pad + iw - cx));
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
    o.push({ k: "rect", x: x + z.pad, y: sy, w: iw, h: sh, r: 4, fill: ink(0.12) });
  }
}

/* 01 · Cover: the mark standing on the cobalt horizon. */
function tileBrand(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port } = k;
  const { x, y, w, h } = R;
  const era = eraLinesFor(model.era, model.year);
  block(k, R, INK, "rgba(129,140,248,0.42)");
  const mh = port ? 64 : 62;
  const mw = (mh * T3_BOX.w) / T3_BOX.h;
  const top = y + (port ? 44 : 48);
  o.push({ k: "mark", x: x + w / 2 - mw / 2, y: top, scale: mh / T3_BOX.h, fill: "#FFFFFF" });
  const nameBase = top + mh + (port ? 48 : 44);
  o.push(
    text(x + w / 2, nameBase, "T3 Code", port ? 37 : 30, 600, "#FFFFFF", {
      anchor: "middle",
      track: -0.028,
    }),
  );
  o.push(
    text(
      x + w / 2,
      nameBase + (port ? 38 : 32),
      `Wrapped ${model.year}`,
      port ? 30 : 24,
      500,
      white(0.68),
      {
        anchor: "middle",
        track: -0.018,
      },
    ),
  );
  const badgeS = fit(era.badge, port ? 21 : 15, 600, true, 0.16, w - 40);
  o.push(
    text(x + w / 2, y + h - (port ? 28 : 30), era.badge, badgeS, 600, white(0.6), {
      mono: true,
      anchor: "middle",
      track: 0.16,
    }),
  );
}

/* 05 · Agent time. */
function tileTime(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port, light } = k;
  const { x, y, w, h } = R;
  const z = smallSizes(port);
  const iw = w - z.pad * 2;
  const heroInfo = formatHoursHero(model.activeAgentSeconds);
  const solo = deriveSoloShare(model.longestTurnSeconds);
  const stops = Math.max(0, model.interruptedRuns);

  block(k, R, OBSIDIAN, light ? undefined : white(0.08));
  const heroS = fit(heroInfo.text, z.hero, 700, false, -0.06, iw);
  const heroY = y + z.heroBase;
  const titleY = y + h - z.titleUp;
  const detailY = y + h - z.detailUp;
  o.push(
    text(x + z.pad - heroS * 0.03, heroY, heroInfo.text, heroS, 700, "#FFFFFF", {
      track: -0.06,
    }),
  );
  o.push(text(x + z.pad, titleY, "Agent time", z.title, 600, "#FFFFFF", { track: -0.024 }));
  const detail =
    stops > 0
      ? `${solo.durationStr} solo · ${stops.toLocaleString("en-US")}×`
      : `${solo.durationStr} longest solo`;
  const detailS = fit(detail, z.detail, 600, false, -0.01, stops > 0 ? iw - z.detail * 1.15 : iw);
  o.push(text(x + z.pad, detailY, detail, detailS, 600, white(0.72), { track: -0.01 }));
  if (stops > 0) {
    const dw = measure(detail, detailS, 600, false, -0.01);
    const sq = Math.round(detailS * 0.76);
    o.push({
      k: "rect",
      x: x + z.pad + dw + detailS * 0.34,
      y: detailY - sq + 1,
      w: sq,
      h: sq,
      r: 3,
      fill: CORAL,
    });
  }
}

/* 06 · Rhythm: the day as flat bars on its own horizon rule. */
function tileRhythm(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port, light } = k;
  const { x, y, w, h } = R;
  const pad = 30;
  const bw = port ? 300 : 452;
  const bx = x + w - pad - bw;
  const { hourly, hourlyMax, peakHour } = deriveHourly(model);
  const timing = timingCopyFor(model.timing);
  const medianStr = formatMinuteLabel(model.medianPromptMinute, peakHour);
  const peakStr = formatHourLabel(peakHour);

  block(k, R, GOLDEN, light ? espresso(0.1) : undefined);

  const leftColW = bx - x - pad - 34;
  const eyeS = port ? 18 : 14;
  const heroS = fit(timing.full, port ? 84 : 96, 700, false, -0.055, leftColW);
  const fullSub = `${medianStr} · ${peakStr} peak`;
  const subS = fit(fullSub, port ? 31 : 28, 600, false, -0.024, leftColW);
  const eyeCap = Math.round(eyeS * 0.76);
  const heroCap = Math.round(heroS * 0.72);
  const subCap = Math.round(subS * 0.74);
  const gap1 = port ? 18 : 16;
  const gap2 = port ? 22 : 20;
  const stackH = eyeCap + gap1 + heroCap + gap2 + subCap;
  const eyeY = y + Math.round((h - stackH) / 2) + eyeCap;
  const heroY = eyeY + gap1 + heroCap;
  const subY = heroY + gap2 + subCap;
  o.push(
    text(x + pad, eyeY, "CODING RHYTHM", eyeS, 600, espresso(0.55), {
      mono: true,
      track: 0.14,
    }),
  );
  o.push(
    text(x + pad - heroS * 0.04, heroY, timing.full, heroS, 700, ESPRESSO, {
      track: -0.055,
    }),
  );
  o.push(text(x + pad, subY, medianStr, subS, 600, SUNSET, { track: -0.024 }));
  const lead = measure(medianStr, subS, 600, false, -0.024);
  o.push(
    text(x + pad + lead + subS * 0.26, subY, `· ${peakStr} peak`, subS, 600, espresso(0.68), {
      track: -0.024,
    }),
  );

  const axisS = port ? 19 : 13;
  const ruleY = y + h - (port ? 62 : 58);
  const maxBar = port ? 116 : 162;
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
  const label = (i: number, s: string) =>
    o.push(
      text(bx + (i + 0.5) * pitch, ruleY + (port ? 34 : 26), s, axisS, 600, espresso(0.64), {
        mono: true,
        anchor: "middle",
        track: 0.06,
      }),
    );
  label(0, "12A");
  label(6, "6A");
  label(12, "12P");
  label(18, "6P");
  label(23, "11P");
}

/* 02 · Origin. */
function tileTotals(k: Kit, R: Rect, model: WrappedStoryModel) {
  const { o, port, light } = k;
  const { x, y, w, h } = R;
  const pad = 30;
  block(k, R, BONE, light ? ink(0.1) : undefined);

  const promptsStr = model.prompts.toLocaleString("en-US");
  const threadsStr = model.threads.toLocaleString("en-US");
  const baseNs = port ? 82 : 92;
  const baseLs = port ? 30 : 28;
  const maxPairW = port ? w * 0.46 - pad - 12 : w - pad * 2;
  const pairWidth = (val: string, unit: string, ns: number, ls: number) =>
    measure(val, ns, 700, false, -0.055) + ns * 0.14 + measure(unit, ls, 600, false, -0.02);
  const widest = Math.max(
    pairWidth(promptsStr, "prompts", baseNs, baseLs),
    pairWidth(threadsStr, "threads", baseNs, baseLs),
  );
  const scale = widest > maxPairW ? maxPairW / widest : 1;
  const ns = Math.floor(baseNs * scale);
  const ls = Math.floor(baseLs * scale);

  const stat = (sx: number, base: number, value: string, unit: string) => {
    o.push(text(sx - ns * 0.03, base, value, ns, 700, PAPER_INK, { track: -0.055 }));
    const vw = measure(value, ns, 700, false, -0.055);
    o.push(text(sx + vw + ns * 0.14, base, unit, ls, 600, ink(0.66), { track: -0.02 }));
  };
  if (port) {
    stat(x + pad, y + h * 0.62, promptsStr, "prompts");
    stat(x + w * 0.54, y + h * 0.62, threadsStr, "threads");
  } else {
    const capH = Math.round(ns * 0.72);
    const rowGap = Math.round(ns * 1.06);
    const firstBase = y + Math.round((h - (capH + rowGap)) / 2) + capH;
    stat(x + pad, firstBase, promptsStr, "prompts");
    stat(x + pad, firstBase + rowGap, threadsStr, "threads");
  }
}

/* Design-space insets, so the on-screen frame radius can stay concentric with the tiles. */
export const GRAPHIC_INSET = { land: { pad: 16, r: 20 }, port: { pad: 18, r: 30 } } as const;

export function buildGraphicCardScene(
  model: WrappedStoryModel,
  layout: CardLayout,
  frame: GraphicFrame,
  hideMoney: boolean,
  _fontTick = 0,
): Scene {
  const port = layout === "port";
  const W = port ? 900 : 1600;
  const H = port ? 1548 : 900;
  const o: Prim[] = [];
  const light = frame === "light";
  const k: Kit = { o, port, light, r: GRAPHIC_INSET[layout].r };

  o.push({ k: "rect", x: 0, y: 0, w: W, h: H, r: 0, fill: light ? PAPER : INK });

  if (port) {
    tileValue(k, { x: 18, y: 18, w: 864, h: 516 }, model, hideMoney);
    tilePeak(k, { x: 18, y: 548, w: 425, h: 264 }, model);
    tileModel(k, { x: 457, y: 548, w: 425, h: 264 }, model);
    tileBrand(k, { x: 18, y: 826, w: 425, h: 264 }, model);
    tileTime(k, { x: 457, y: 826, w: 425, h: 264 }, model);
    tileRhythm(k, { x: 18, y: 1104, w: 864, h: 248 }, model);
    tileTotals(k, { x: 18, y: 1366, w: 864, h: 164 }, model);
  } else {
    tileValue(k, { x: 16, y: 16, w: 560, h: 574 }, model, hideMoney);
    tilePeak(k, { x: 590, y: 16, w: 490, h: 280 }, model);
    tileModel(k, { x: 1094, y: 16, w: 490, h: 280 }, model);
    tileBrand(k, { x: 590, y: 310, w: 490, h: 280 }, model);
    tileTime(k, { x: 1094, y: 310, w: 490, h: 280 }, model);
    tileRhythm(k, { x: 16, y: 604, w: 1064, h: 280 }, model);
    tileTotals(k, { x: 1094, y: 604, w: 490, h: 280 }, model);
  }
  return { W, H, prims: o };
}

/* No film grain here: the card is flat colour. */
export function exportGraphicCardPng(
  model: WrappedStoryModel,
  frame: GraphicFrame,
  hideMoney: boolean,
): Promise<Blob> {
  return exportScenePng(() => buildGraphicCardScene(model, "land", frame, hideMoney), false);
}
