import type { WrappedReport } from "@t3tools/shared/wrappedReport";

import { FAMILIES, familyColor, familyLogo, familyName, shownFamilies } from "./wrappedFamilies.ts";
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
  formatHourLabel,
  type Rect,
  type Scene,
  T3_MARK,
  text,
} from "./wrappedScene.ts";
import * as format from "./wrappedFormat.ts";

export interface ShareCardCopy {
  readonly locale: string;
  readonly mainModel: string;
  readonly mainModelDays: string;
  readonly prompts: string;
  readonly longestThread: string;
  readonly threads: string;
  readonly agents: string;
  readonly agentsRank: string | null;
  readonly activeDays: string;
  readonly wrapped: string;
  readonly workdayHours: string;
  readonly busiestHour: string;
}

const SANS_TRACK = -0.05;
const NAME_TRACK = -0.045;
/** Inter's capitals as a part of the font size, to set "Code" as tall as the T3 beside it. */
const CAP_HEIGHT = 0.727;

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

  /* The name along the top, so a stranger knows what the numbers are about. */
  const band = port ? 92 : 72;
  const capH = port ? 45 : 36;
  const nameInk = frame === "light" ? "#0B0D12" : "#F4EFE6";
  const nameDim = frame === "light" ? "rgba(11,13,18,.62)" : "rgba(244,239,230,.66)";
  const nameSize = capH / CAP_HEIGHT;
  const nameBase = edge + (band - capH) / 2 - 7 + capH;
  const markScale = capH / T3_MARK.h;
  const codeX = edge + 8 + T3_MARK.w * markScale + capH * 0.3;
  o.push({
    k: "mark",
    mark: T3_MARK,
    x: edge + 8,
    y: nameBase - capH,
    scale: markScale,
    fill: nameInk,
  });
  o.push(text(codeX, nameBase, "Code", nameSize, 600, nameInk, { track: NAME_TRACK }));
  o.push(
    text(W - edge - 8, nameBase, copy.wrapped, port ? 40 : 34, 600, nameDim, {
      anchor: "end",
      track: -0.035,
    }),
  );

  /* Main model and the year in Claude and Codex. */
  const hero: Rect = port
    ? { x: edge, y: edge + band, w: W - edge * 2, h: 600 }
    : { x: edge, y: edge + band, w: 790, h: H - edge * 2 - band };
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
  // A name without a "p" or "y" keeps some of the room one would take.
  const below = Math.max(titleBounds.descent, titleSize * 0.13);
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
    write(hero.x + pad, titleBase + below + 46, copy.mainModelDays, 34, 600, "#F4EFE6", heroW);
  }
  const chartTop = titleBase + (top ? below + 88 : 56);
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

  /* The smaller tiles. A short history has no busiest hour yet, and the other rows share its room. */
  const right: Rect = port
    ? { x: edge, y: hero.y + hero.h + gap, w: hero.w, h: H - edge - hero.y - hero.h - gap }
    : { x: hero.x + hero.w + gap, y: hero.y, w: W - edge * 2 - hero.w - gap, h: hero.h };
  const rows = report.hours ? 4 : 3;
  const rowH = (right.h - gap * (rows - 1)) / rows;
  const row = (index: number) => right.y + index * (rowH + gap);
  const half = (right.w - gap) / 2;

  const stat = (R: Rect, fill: string, value: string, unit: string, color: string, dim: string) => {
    tile(R, fill);
    const room = R.w - pad * 2;
    const size = fit(value, Math.min(128, R.h * 0.62), 700, SANS_TRACK, room);
    const { ascent } = inkBounds("0", size, 700);
    const { descent } = inkBounds(value, size, 700);
    const unitSize = fit(unit, 32, 600, -0.025, room);
    const drop = Math.max(48, descent + 40);
    const base = R.y + (R.h - ascent - drop - 4) / 2 + ascent;
    write(R.x + pad, base, value, size, 700, color, room, SANS_TRACK);
    write(R.x + pad, base + drop, unit, unitSize, 600, dim, room);
  };

  const { workday, hours } = report;
  const agents: Rect = { x: right.x, y: row(0), w: workday ? half * 1.12 : right.w, h: rowH };
  stat(
    agents,
    "#153CC6",
    format.count(Math.max(1, report.peakAgents), copy.locale),
    copy.agents,
    "#FFFFFF",
    "rgba(255,255,255,.86)",
  );
  if (copy.agentsRank) {
    const size = fit(copy.agentsRank, 38, 700, -0.03, agents.w * 0.42);
    o.push(
      text(agents.x + agents.w - pad, agents.y + pad + 28, copy.agentsRank, size, 700, "#7DE3FF", {
        anchor: "end",
        track: -0.03,
      }),
    );
  }
  if (workday) {
    const x = agents.x + agents.w + gap;
    stat(
      { x, y: row(0), w: right.x + right.w - x, h: rowH },
      "#FFB8DA",
      format.count(Math.round(workday.agentHours), copy.locale),
      copy.workdayHours,
      "#2B0A1E",
      "rgba(43,10,30,.78)",
    );
  }

  /* The busiest hour, and a bar for each hour of the day. */
  if (hours) {
    const R: Rect = { x: right.x, y: row(1), w: right.w, h: rowH };
    tile(R, "#DDFB4B");
    const value = formatHourLabel(hours.busiest, copy.locale);
    const wordsW = right.w * 0.32;
    const size = fit(value, 104, 700, SANS_TRACK, wordsW);
    const hourCap = inkBounds("0", size, 700).ascent;
    const hourBase = R.y + (rowH - hourCap - 48) / 2 + hourCap;
    write(R.x + pad, hourBase, value, size, 700, "#111214", wordsW, SANS_TRACK);
    write(R.x + pad, hourBase + 46, copy.busiestHour, 30, 600, "rgba(17,18,20,.72)", wordsW);
    const x0 = R.x + pad + wordsW + 34;
    const step = (R.x + R.w - pad - x0 + 5) / 24;
    const room = rowH - 52;
    const most = Math.max(...hours.prompts);
    hours.prompts.forEach((prompts, hour) => {
      const height = Math.max(5, (prompts / most) * room);
      o.push({
        k: "rect",
        x: x0 + hour * step,
        y: R.y + 26 + room - height,
        w: step - 5,
        h: height,
        r: 4,
        fill: hour === hours.busiest ? "#3D1BA8" : "rgba(17,18,20,.82)",
      });
    });
  }

  const secondStat = report.longestThread
    ? { value: report.longestThread.prompts, label: copy.longestThread }
    : report.settledThreads > 0
      ? { value: report.settledThreads, label: copy.threads }
      : null;
  // Without a main model the large tile already counts the prompts.
  const counted = !top && secondStat !== null;
  if (!counted) {
    stat(
      { x: right.x, y: row(rows - 2), w: secondStat ? half : right.w, h: rowH },
      "#B81D0C",
      format.count(report.prompts, copy.locale),
      copy.prompts,
      "#FFF6EC",
      "rgba(255,246,236,.88)",
    );
  }
  if (secondStat) {
    stat(
      {
        x: counted ? right.x : right.x + half + gap,
        y: row(rows - 2),
        w: counted ? right.w : half,
        h: rowH,
      },
      "#CFF3E1",
      format.count(secondStat.value, copy.locale),
      secondStat.label,
      "#04261C",
      "rgba(4,38,28,.76)",
    );
  }

  /* A square for every day since the first prompt, darker on busier ones. */
  const days: Rect = { x: right.x, y: row(rows - 1), w: right.w, h: rowH };
  tile(days, "#FFF3E2");
  const total = format.count(report.daily.length, copy.locale);
  const totalSize = fit(total, 104, 700, SANS_TRACK, right.w * 0.26);
  const cap = inkBounds("0", totalSize, 700).ascent;
  const base = days.y + (rowH - cap - 48) / 2 + cap;
  write(days.x + pad, base, total, totalSize, 700, "#191412", right.w * 0.26, SANS_TRACK);
  const unitSize = write(
    days.x + pad,
    base + 46,
    copy.activeDays,
    30,
    600,
    "rgba(25,20,18,.74)",
    right.w * 0.26,
  );
  const first = report.daily[0];
  if (first) {
    const dayOf = (day: string) => Math.round(Date.parse(day) / 86_400_000);
    // Day 0 was a Thursday, so this is the Monday of the first week.
    const monday = dayOf(first.day) - ((dayOf(first.day) + 3) % 7);
    const weeks = Math.floor((dayOf(report.daily.at(-1)!.day) - monday) / 7) + 1;
    const columns = Math.max(18, weeks);
    const labelW = Math.max(
      measure(total, totalSize, 700, SANS_TRACK),
      measure(copy.activeDays, unitSize, 600, -0.025),
    );
    const x0 = days.x + pad + labelW + 40;
    const pitch = Math.min((days.x + days.w - pad - x0) / columns, (rowH - 52) / 7);
    const left = days.x + days.w - pad - pitch * columns;
    const top = days.y + (rowH - pitch * 7) / 2;
    const sorted = report.daily.map(({ prompts }) => prompts).sort((x, y) => x - y);
    const byDay = new Map(report.daily.map(({ day, prompts }) => [dayOf(day), prompts]));
    const shades = ["#FFC98A", "#FB923C", "#DC4A0B", "#7C2408"];
    for (let index = 0; index < columns * 7; index += 1) {
      const prompts = byDay.get(monday + index);
      const rank = prompts === undefined ? 0 : sorted.findLastIndex((x) => x <= prompts) + 1;
      o.push({
        k: "rect",
        x: left + Math.floor(index / 7) * pitch,
        y: top + (index % 7) * pitch,
        w: pitch * 0.84,
        h: pitch * 0.84,
        r: pitch * 0.2,
        fill:
          rank === 0
            ? "rgba(25,20,18,.08)"
            : shades[Math.min(3, Math.ceil((rank / sorted.length) * 4) - 1)]!,
      });
    }
  }
  return { W, H, prims: o };
}

export const exportShareCard = (...args: Parameters<typeof buildShareCard>) =>
  exportScenePng(() => buildShareCard(...args));
