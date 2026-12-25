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
import * as format from "./format";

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
  readonly titleIntro: string;
  readonly title: string;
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

  /* The title and the four smaller tiles. */
  const right: Rect = port
    ? { x: edge, y: hero.y + hero.h + gap, w: hero.w, h: H - edge * 2 - hero.h - gap }
    : { x: hero.x + hero.w + gap, y: edge, w: W - edge * 2 - hero.w - gap, h: hero.h };
  const rowH = (right.h - gap * 3) / 4;
  const row = (index: number) => right.y + (index + 1) * (rowH + gap);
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

  const job: Rect = { x: right.x, y: right.y, w: right.w, h: rowH };
  tile(job, "#DDFB4B");
  const jobRoom = right.w - pad * 2;
  const jobSize = fit(copy.title, 104, 700, SANS_TRACK, jobRoom);
  const jobInk = inkBounds("I", jobSize, 700).ascent;
  const jobBase = job.y + (rowH - jobInk - 46) / 2 + 46 + jobInk;
  write(
    job.x + pad,
    jobBase - jobInk - 22,
    copy.titleIntro,
    30,
    600,
    "rgba(17,18,20,.72)",
    jobRoom,
  );
  write(job.x + pad, jobBase, copy.title, jobSize, 700, "#111214", jobRoom, SANS_TRACK);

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
  const markH = rowH * 0.34;
  const scale = markH / T3_MARK.h;
  const markY = brand.y + (rowH - markH - 74) / 2;
  o.push({ k: "mark", mark: T3_MARK, x: brand.x + pad, y: markY, scale, fill: "#F4EFE6" });
  write(brand.x + pad, markY + markH + 44, copy.wrapped, 31, 600, "#F4EFE6", brand.w - pad * 2);
  write(
    brand.x + pad,
    markY + markH + 74,
    "t3.codes",
    25,
    600,
    "rgba(244,239,230,.7)",
    brand.w - pad * 2,
  );

  const secondStat = report.longestThread
    ? { value: report.longestThread.prompts, label: copy.longestThread }
    : report.settledThreads > 0
      ? { value: report.settledThreads, label: copy.threads }
      : null;
  // Without a main model the large tile already counts the prompts.
  const counted = !top && secondStat !== null;
  if (!counted) {
    stat(
      { x: right.x, y: row(1), w: secondStat ? half : right.w, h: rowH },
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
        y: row(1),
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
  const days: Rect = { x: right.x, y: row(2), w: right.w, h: rowH };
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
