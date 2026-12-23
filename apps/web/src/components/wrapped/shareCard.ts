import type { WrappedReport } from "@t3tools/shared/wrappedReport";

import { FAMILIES, familyColor, familyLogo, familyName, shownFamilies } from "./families";
import {
  CARD_INSET,
  type CardFrame,
  type CardLayout,
  exportScenePng,
  fit,
  inkBounds,
  measure,
  type Mark,
  type Prim,
  type Rect,
  type Scene,
  T3_MARK,
  text,
} from "./scene";
import { smoothPath } from "./stage";
import * as format from "./format";

export interface ShareCardCopy {
  readonly locale: string;
  readonly mainModel: string;
  readonly mainModelDays: string;
  readonly prompts: string;
  readonly threads: string;
  readonly agents: string;
  readonly agentsRank: string | null;
  readonly firstPrompt: string;
  readonly busiest: string;
  readonly busiestHour: string;
  readonly wrapped: string;
}

const SANS_TRACK = -0.05;

/** The image people post. It names public models only: no projects, computers or money. */
export function buildShareCard(
  report: WrappedReport,
  layout: CardLayout,
  frame: CardFrame,
  copy: ShareCardCopy,
): Scene {
  const port = layout === "port";
  const { width: W, height: H, pad: edge, r } = CARD_INSET[layout];
  const gap = 14;
  const pad = port ? 38 : 34;
  const o: Prim[] = [];
  const tile = (R: Rect, fill: string) =>
    o.push({ k: "rect", x: R.x, y: R.y, w: R.w, h: R.h, r, fill });
  const ink = (x: number, s: string, size: number, weight: number) =>
    x - inkBounds(s, size, weight).left;
  const drawLogo = (mark: Mark, x: number, y: number, size: number, fill: string) => {
    const scale = size / Math.max(mark.w, mark.h);
    const [left, top] = [(size - mark.w * scale) / 2, (size - mark.h * scale) / 2];
    o.push({ k: "mark", mark, x: x + left, y: y + top, scale, fill });
  };
  const write = (
    x: number,
    base: number,
    s: string,
    size: number,
    weight: number,
    fill: string,
    maxW: number,
    track = -0.025,
  ) => {
    const fitted = fit(s, size, weight, track, maxW);
    o.push(text(ink(x, s, fitted, weight), base, s, fitted, weight, fill, { track }));
    return fitted;
  };

  o.push({
    k: "rect",
    x: 0,
    y: 0,
    w: W,
    h: H,
    r: 0,
    fill: frame === "light" ? "#F4F2EC" : "#07080B",
  });

  /* Main model and the year in Claude and Codex. */
  const hero: Rect = port
    ? { x: edge, y: edge, w: W - edge * 2, h: 640 }
    : { x: edge, y: edge, w: 790, h: H - edge * 2 };
  tile(hero, "#13161F");
  const heroW = hero.w - pad * 2;
  const top = report.mainModel?.ranking[0];
  const title = top?.model.name ?? format.count(report.prompts, copy.locale);
  const logo = top ? familyLogo(top.model.family) : null;
  // The logo is as tall as a capital, with a gap after it.
  const beside = (size: number) => (logo ? size * 0.92 : 0);
  const alone = fit(title, port ? 150 : 148, 700, SANS_TRACK, heroW);
  const together = measure(title, alone, 700, SANS_TRACK) + beside(alone);
  const titleSize = Math.min(alone, Math.floor((alone * heroW) / together));
  const titleBounds = inkBounds(title, titleSize, 700);
  const titleBase = hero.y + pad + 34 + 26 + titleBounds.ascent;
  write(
    hero.x + pad,
    hero.y + pad + 24,
    top ? copy.mainModel : copy.prompts,
    30,
    600,
    "rgba(244,239,230,.72)",
    heroW,
  );
  const titleColor = top ? familyColor(top.model.family, true) : "#F4EFE6";
  if (logo)
    drawLogo(logo, hero.x + pad, titleBase - titleSize * 0.745, titleSize * 0.76, titleColor);
  write(
    hero.x + pad + beside(titleSize),
    titleBase,
    title,
    titleSize,
    700,
    titleColor,
    heroW - beside(titleSize),
    SANS_TRACK,
  );
  if (top) {
    write(
      hero.x + pad,
      titleBase + titleBounds.descent + 46,
      copy.mainModelDays,
      34,
      600,
      "#F4EFE6",
      heroW,
    );
  }
  const chartTop = titleBase + (top ? titleBounds.descent + 88 : 56);
  const chartBottom = hero.y + hero.h - pad - 34;
  const families = report.families;
  if (families) {
    let lx = hero.x + pad;
    for (const family of shownFamilies(families)) {
      const mark = familyLogo(family);
      if (!mark) continue;
      const label = familyName(family);
      const width = 35 + measure(label, 25, 600, -0.02);
      if (lx + width > hero.x + pad + heroW) break;
      drawLogo(mark, lx, chartTop - 1, 26, familyColor(family, true));
      o.push(
        text(lx + 35, chartTop + 21, label, 25, 600, "rgba(244,239,230,.86)", { track: -0.02 }),
      );
      lx += width + 30;
    }
    const y0 = chartTop + 44;
    const room = chartBottom - y0;
    const step = (heroW + 8) / families.length;
    const every = Math.ceil(76 / step);
    families.forEach(({ start, shares }, index) => {
      const x = hero.x + pad + index * step;
      let y = chartBottom;
      if (shares) {
        for (const family of FAMILIES) {
          const height = (shares[family] ?? 0) * room;
          if (height < 1) continue;
          y -= height;
          o.push({
            k: "rect",
            x,
            y: y + 2,
            w: step - 8,
            h: Math.max(1, height - 4),
            r: 7,
            fill: familyColor(family, true),
          });
        }
      }
      if (index % every === 0) {
        const label =
          report.unit === "month"
            ? format.shortMonth(start, copy.locale)
            : format.shortDay(start, copy.locale);
        o.push(
          text(x + (step - 8) / 2, chartBottom + 34, label, 22, 600, "rgba(244,239,230,.66)", {
            anchor: "middle",
            track: -0.01,
          }),
        );
      }
    });
  } else {
    /* Too short a history for a mix still has active days to show. */
    const most = Math.max(1, ...report.daily.map((day) => day.prompts));
    const step = (heroW + 6) / Math.max(14, report.daily.length);
    report.daily.forEach(({ prompts }, index) => {
      const height = Math.max(8, (prompts / most) * (chartBottom - chartTop));
      o.push({
        k: "rect",
        x: hero.x + pad + index * step,
        y: chartBottom - height,
        w: Math.max(2, step - 6),
        h: height,
        r: 6,
        fill: "#F08A5D",
      });
    });
  }

  /* The four smaller tiles. */
  const right: Rect = port
    ? { x: edge, y: hero.y + hero.h + gap, w: hero.w, h: H - edge * 2 - hero.h - gap }
    : { x: hero.x + hero.w + gap, y: edge, w: W - edge * 2 - hero.w - gap, h: hero.h };
  const rowH = (right.h - gap * 2) / 3;
  const row = (index: number) => right.y + index * (rowH + gap);
  const half = (right.w - gap) / 2;

  const stat = (R: Rect, fill: string, value: string, unit: string, color: string, dim: string) => {
    tile(R, fill);
    const room = R.w - pad * 2;
    const size = fit(value, 128, 700, SANS_TRACK, room);
    const { ascent } = inkBounds("0", size, 700);
    const { descent } = inkBounds(value, size, 700);
    const unitSize = fit(unit, 32, 600, -0.025, room);
    const drop = Math.max(48, descent + 40);
    const base = R.y + (R.h - ascent - drop - 4) / 2 + ascent;
    write(R.x + pad, base, value, size, 700, color, room, SANS_TRACK);
    write(R.x + pad, base + drop, unit, unitSize, 600, dim, room);
  };

  const wide = half * 1.18;
  const agents: Rect = { x: right.x, y: row(0), w: wide, h: rowH };
  stat(
    agents,
    "#153CC6",
    format.count(Math.max(1, report.peakAgents), copy.locale),
    copy.agents,
    "#FFFFFF",
    "rgba(255,255,255,.86)",
  );
  if (copy.agentsRank) {
    const size = fit(copy.agentsRank, 38, 700, -0.03, wide * 0.42);
    o.push(
      text(agents.x + agents.w - pad, agents.y + pad + 28, copy.agentsRank, size, 700, "#7DE3FF", {
        anchor: "end",
        track: -0.03,
      }),
    );
  }

  const brand: Rect = { x: right.x + wide + gap, y: row(0), w: right.w - wide - gap, h: rowH };
  tile(brand, frame === "light" ? "#0B0D12" : "#1B1E29");
  const markH = rowH * 0.36;
  const scale = markH / T3_MARK.h;
  const markY = brand.y + (rowH - markH - 88) / 2;
  o.push({ k: "mark", mark: T3_MARK, x: brand.x + pad, y: markY, scale, fill: "#F4EFE6" });
  write(brand.x + pad, markY + markH + 50, copy.wrapped, 31, 600, "#F4EFE6", brand.w - pad * 2);
  write(
    brand.x + pad,
    markY + markH + 86,
    "t3.codes",
    25,
    600,
    "rgba(244,239,230,.7)",
    brand.w - pad * 2,
  );

  const settled = report.settledThreads > 0;
  // Without a main model the large tile already counts the prompts.
  const counted = !top && settled;
  if (!counted) {
    stat(
      { x: right.x, y: row(1), w: settled ? half : right.w, h: rowH },
      "#B81D0C",
      format.count(report.prompts, copy.locale),
      copy.prompts,
      "#FFF6EC",
      "rgba(255,246,236,.88)",
    );
  }
  if (settled) {
    stat(
      {
        x: counted ? right.x : right.x + half + gap,
        y: row(1),
        w: counted ? right.w : half,
        h: rowH,
      },
      "#CFF3E1",
      format.count(report.settledThreads, copy.locale),
      copy.threads,
      "#04261C",
      "rgba(4,38,28,.76)",
    );
  }

  const day: Rect = { x: right.x, y: row(2), w: right.w, h: rowH };
  tile(day, "#FFF3E2");
  const hours = report.hours;
  if (hours) {
    const labelW = right.w * 0.36;
    const size = fit(copy.busiestHour, 92, 700, SANS_TRACK, labelW);
    const cap = inkBounds("0", size, 700).ascent;
    const base = day.y + (rowH - cap - 48) / 2 + cap;
    write(day.x + pad, base, copy.busiestHour, size, 700, "#191412", labelW, SANS_TRACK);
    write(day.x + pad, base + 46, copy.busiest, 30, 600, "rgba(25,20,18,.74)", labelW);
    const x0 = day.x + pad + labelW + 34;
    const x1 = day.x + day.w - pad;
    const y1 = day.y + rowH - pad;
    const most = Math.max(...hours.prompts);
    const points = hours.prompts.map(
      (value, at) =>
        [x0 + ((x1 - x0) * at) / 23, y1 - Math.max(3, (value / most) * (rowH - pad * 2))] as const,
    );
    o.push({
      k: "path",
      d: `${smoothPath(points)} V${y1} H${x0} Z`,
      fill: {
        x0,
        y0: 0,
        x1,
        y1: 0,
        stops: [
          [0, "#4C1D95"],
          [0.25, "#6D28D9"],
          [0.45, "#BE123C"],
          [0.62, "#EA580C"],
          [0.76, "#FBBF24"],
          [0.88, "#EA580C"],
          [1, "#4C1D95"],
        ],
      },
    });
  } else if (report.since) {
    stat(
      day,
      "#FFF3E2",
      format.longDay(report.since, copy.locale),
      copy.firstPrompt,
      "#191412",
      "rgba(25,20,18,.74)",
    );
  }
  return { W, H, prims: o };
}

export const exportShareCard = (...args: Parameters<typeof buildShareCard>) =>
  exportScenePng(() => buildShareCard(...args));
