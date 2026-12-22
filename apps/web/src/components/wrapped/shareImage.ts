import type { WrappedFamily, WrappedSummary } from "@t3tools/contracts";

import { FAMILY_COLORS, FAMILY_NAMES, NAMED_FAMILIES } from "./models";

/** 4:5, the tallest shape that feeds show in full. */
const WIDTH = 1080;
const HEIGHT = 1350;
const MARGIN = 84;
const INNER = WIDTH - 2 * MARGIN;
const STAT_ROW = 170;

const BACKGROUND = "#232040";
const INK = "#f4f3fa";
const SOFT = "#b7b3d2";
const HIGHLIGHT = "#ffe095";

export interface ShareImageText {
  readonly title: string;
  readonly mainModel: {
    readonly name: string;
    readonly family: WrappedFamily;
    line: string;
  } | null;
  readonly periodLabels: ReadonlyArray<string>;
  /** Up to four, two per row. */
  readonly stats: ReadonlyArray<{ value: string; label: string; rank: string | null }>;
}

/** Draws the image people post. Canvas, because an SVG image cannot use the page's fonts. */
export async function drawShareImage(
  summary: WrappedSummary,
  text: ShareImageText,
  logos: ReadonlyMap<string, SVGSVGElement>,
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext("2d");
  if (!context) return canvas;
  const bodyFont = getComputedStyle(document.body).fontFamily;
  const displayFont = `"Funnel Display Variable", ${bodyFont}`;
  // Without this the first drawing can use a fallback font. A blocked font keeps that fallback.
  await document.fonts.load(`500 100px ${displayFont}`).catch(() => []);

  const write = (
    value: string,
    x: number,
    y: number,
    options: {
      readonly size: number;
      readonly color?: string;
      readonly weight?: number;
      readonly display?: boolean;
      readonly align?: CanvasTextAlign;
      readonly maxWidth?: number;
    },
  ) => {
    const { color = SOFT, weight = 400, display = false, align = "left", maxWidth } = options;
    let { size } = options;
    context.fillStyle = color;
    context.textAlign = align;
    const setFont = () => {
      context.font = `${weight} ${size}px ${display ? displayFont : bodyFont}`;
      context.letterSpacing = display ? `${-0.025 * size}px` : "0px";
      return context.measureText(value).width;
    };
    let width = setFont();
    while (maxWidth !== undefined && width > maxWidth && size > 18) {
      size -= 2;
      width = setFont();
    }
    context.fillText(value, x, y);
    return width;
  };
  const drawLogo = (family: WrappedFamily, x: number, y: number, size: number) => {
    const logo = logos.get(family);
    if (!logo) return;
    const { x: left, y: top, width } = logo.viewBox.baseVal;
    context.save();
    context.translate(x, y);
    context.scale(size / width, size / width);
    context.translate(-left, -top);
    context.fillStyle = FAMILY_COLORS[family];
    for (const path of logo.querySelectorAll("path")) {
      const shape = new Path2D(path.getAttribute("d") ?? "");
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- fills a canvas path, not an array
      context.fill(shape, "evenodd");
    }
    context.restore();
  };

  context.fillStyle = BACKGROUND;
  context.fillRect(0, 0, WIDTH, HEIGHT);
  write(text.title, MARGIN, 116, { size: 38, color: INK, weight: 600 });
  write(String(summary.year), WIDTH - MARGIN, 116, { size: 38, align: "right" });

  let y = 200;
  if (text.mainModel) {
    const { name, family, line } = text.mainModel;
    const indent = logos.has(family) ? 146 : 0;
    drawLogo(family, MARGIN, y + 16, 112);
    write(name, MARGIN + indent, y + 116, {
      size: 134,
      color: INK,
      weight: 500,
      display: true,
      maxWidth: INNER - indent,
    });
    write(line, MARGIN, y + 190, { size: 40, maxWidth: INNER });
    y += 260;
  }

  const statsTop = HEIGHT - 120 - Math.ceil(text.stats.length / 2) * STAT_ROW;
  const bars = (summary.families ?? []).flatMap(({ shares }, index) =>
    shares ? [{ shares, label: text.periodLabels[index] ?? "" }] : [],
  );
  const legend = NAMED_FAMILIES.filter((family) =>
    bars.some(({ shares }) => shares[family] >= 0.02),
  );
  if (legend.length > 0) {
    let legendX = MARGIN;
    for (const family of legend) {
      drawLogo(family, legendX, y + 2, 28);
      legendX += 40 + write(FAMILY_NAMES[family], legendX + 40, y + 27, { size: 30 }) + 34;
    }
    const step = INNER / bars.length;
    const gap = Math.min(12, step * 0.12);
    const top = y + 56;
    const height = statsTop - top - 96;
    const every = Math.ceil(110 / step);
    bars.forEach(({ shares, label }, index) => {
      let edge = top + height;
      for (const family of NAMED_FAMILIES) {
        const part = shares[family] * height;
        edge -= part;
        if (part < 6) continue;
        context.fillStyle = FAMILY_COLORS[family];
        context.beginPath();
        const radius = Math.min(10, (part - 4) / 2);
        context.roundRect(MARGIN + index * step + gap / 2, edge + 2, step - gap, part - 4, radius);
        context.fill();
      }
      if (index % every === 0) {
        write(label, MARGIN + (index + 0.5) * step, top + height + 40, {
          size: 27,
          align: "center",
        });
      }
    });
  }

  text.stats.forEach(({ value, label, rank }, index) => {
    const x = MARGIN + (index % 2) * (INNER / 2 + 12);
    const top = statsTop + Math.floor(index / 2) * STAT_ROW;
    const width = write(value, x, top + 74, {
      size: 84,
      color: HIGHLIGHT,
      weight: 500,
      display: true,
      maxWidth: rank ? 250 : 400,
    });
    if (rank) write(rank, x + width + 22, top + 72, { size: 30, color: INK, weight: 600 });
    write(label, x, top + 122, { size: 32, maxWidth: INNER / 2 - 20 });
  });
  write("t3.codes", MARGIN, HEIGHT - 66, { size: 32, weight: 600 });
  return canvas;
}
