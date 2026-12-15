#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A command run by hand when the icon changes.
/**
 * Draws Moorage Next's browser icons from apps/web/src/moorage/appIcon.ts: the installed version's
 * into apps/web/public, the dev version's into apps/web/public/dev-version.
 *   node scripts/moorage-next/icons.ts               writes the icons
 *   node scripts/moorage-next/icons.ts sheet <png>   pictures designs A and B beside Moorage's icon
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { chromium, type Page } from "playwright-core";

import { APP_ICON, APP_ICON_DESIGNS } from "../../apps/web/src/moorage/appIcon.ts";
import { encodePngIco } from "../lib/icon-export.ts";

type Design = typeof APP_ICON;
type Version = "release" | "dev";

const repo = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const publicFolder = NodePath.join(repo, "apps/web/public");
const FOLDERS: Record<Version, string> = {
  release: publicFolder,
  dev: NodePath.join(publicFolder, "dev-version"),
};
// Moorage's own icon, which the fork's assets/ still hold.
const MOORAGE_ICON = {
  large: NodePath.join(repo, "assets/prod/t3-black-web-apple-touch-180.png"),
  tab: NodePath.join(repo, "assets/prod/t3-black-web-favicon-16x16.png"),
};
const ICO_SIZES = [16, 32, 48];
// The dev version gets only what index.html names; apps/web/vite/devVersion.ts points it there.
const DEV_FILES = new Set(["favicon.ico", "apple-touch-icon.png", "icon-192x192.png"]);
// The sheet puts many icons in one page, so each clip path needs its own id.
let clipIds = 0;

/**
 * In a 100-unit square. At 32px and below the mark grows, strokes thicken and the band drops its
 * text, which no tab could show.
 */
function iconSvg(design: Design, version: Version, size: number, square = false) {
  const colours = version === "release" ? design.release : design.dev;
  const clipId = `tile-${(clipIds += 1)}`;
  const small = size <= 32;
  const tile = square
    ? `<rect width="100" height="100"/>`
    : design.tile === "round"
      ? `<circle cx="50" cy="50" r="50"/>`
      : `<rect width="100" height="100" rx="22"/>`;
  const bandTop = small ? 64 : 68;
  const markSize = version === "release" ? (small ? 76 : 64) : small ? 58 : 50;
  const markCentre = version === "release" ? 50 : bandTop / 2 + 1;
  const scale = markSize / 24;
  const paint =
    design.mark.paint === "stroke"
      ? `fill="none" stroke="${colours.mark}" stroke-width="${small ? 3 : 2.5}" stroke-linecap="round" stroke-linejoin="round"`
      : `fill="${colours.mark}"`;
  const mark = `<g transform="translate(${50 - markSize / 2} ${markCentre - markSize / 2}) scale(${scale})" ${paint}>${design.mark.paths.map((d) => `<path d="${d}"/>`).join("")}</g>`;
  const band =
    version === "dev"
      ? `<rect y="${bandTop}" width="100" height="${100 - bandTop}" fill="${design.dev.band}" clip-path="url(#${clipId})"/>` +
        (small
          ? // A rim in the tile's colour, so the band never melts into a dark tab strip.
            `<g fill="none" stroke="${design.dev.tile}" stroke-width="16" clip-path="url(#${clipId})">${tile}</g>`
          : `<text x="50" y="${(bandTop + 100) / 2 + 7}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-weight="700" font-size="20" letter-spacing="2" fill="${design.dev.tile}">DEV</text>`)
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100"><defs><clipPath id="${clipId}">${tile}</clipPath></defs><g fill="${colours.tile}">${tile}</g>${band}${mark}</svg>`;
}

async function renderPng(page: Page, svg: string, size: number): Promise<Buffer> {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}

async function renderIcons(page: Page, design: Design, version: Version) {
  const png = (size: number, square = false) =>
    renderPng(page, iconSvg(design, version, size, square), size);
  const ico = await Promise.all(
    ICO_SIZES.map(async (size) => ({ size, contents: await png(size) })),
  );
  return {
    "favicon.ico": encodePngIco(ico),
    "favicon-16x16.png": ico[0]!.contents,
    "favicon-32x32.png": ico[1]!.contents,
    // iOS rounds the corners itself and fills see-through ones black.
    "apple-touch-icon.png": await png(180, true),
    "icon-192x192.png": await png(192),
    "icon-512x512.png": await png(512),
  };
}

const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;

async function sheetHtml(page: Page) {
  const moorage = {
    large: dataUrl(NodeFS.readFileSync(MOORAGE_ICON.large)),
    tab: dataUrl(NodeFS.readFileSync(MOORAGE_ICON.tab)),
  };
  const sections: Array<string> = [];
  for (const [name, design] of Object.entries(APP_ICON_DESIGNS)) {
    const tab = {
      release: dataUrl(await renderPng(page, iconSvg(design, "release", 16), 16)),
      dev: dataUrl(await renderPng(page, iconSvg(design, "dev", 16), 16)),
    };
    const tabs = [
      [moorage.tab, "Moorage"],
      [tab.release, "Moorage Next"],
      [tab.dev, "Moorage Next Dev"],
    ];
    const strip = (theme: string) =>
      `<div class="strip ${theme}">${tabs.map(([icon, title], index) => `<div class="tab${index === 1 ? " active" : ""}"><img src="${icon}" width="16" height="16"><span>${title}</span></div>`).join("")}</div>`;
    const magnified = (theme: string) =>
      `<div class="zoom ${theme}">${tabs.map(([icon]) => `<img src="${icon}" width="64" height="64">`).join("")}</div>`;
    sections.push(`<section>
      <h2>Option ${name}${design === APP_ICON ? " (built)" : ""}</h2>
      <div class="large">
        <figure><img src="${moorage.large}" width="160" height="160"><figcaption>Moorage (today)</figcaption></figure>
        <figure>${iconSvg(design, "release", 160)}<figcaption>Moorage Next</figcaption></figure>
        <figure>${iconSvg(design, "dev", 160)}<figcaption>Moorage Next Dev</figcaption></figure>
      </div>
      <p>Browser tabs at 16px, light and dark</p>
      ${strip("light")}${strip("dark")}
      <p>The same 16px icons, four times larger</p>
      <div class="zooms">${magnified("light")}${magnified("dark")}</div>
    </section>`);
  }
  return `<!doctype html><html><head><style>
    body { margin: 0; padding: 24px; font: 14px system-ui, sans-serif; background: #f6f6f6; color: #222; width: 1040px; }
    section { background: #fff; border-radius: 12px; padding: 20px 24px; margin-bottom: 24px; }
    h2 { margin: 0 0 16px; font-size: 20px; }
    p { margin: 18px 0 8px; color: #555; }
    .large { display: flex; gap: 40px; }
    figure { margin: 0; text-align: center; }
    figure svg, figure img { display: block; }
    figcaption { margin-top: 8px; }
    .strip { display: flex; gap: 2px; padding: 6px 8px 0; width: fit-content; }
    .strip.light { background: #dee1e6; color: #3c4043; }
    .strip.dark { background: #202124; color: #e8eaed; }
    .tab { display: flex; align-items: center; gap: 8px; width: 200px; height: 34px; padding: 0 12px; border-radius: 8px 8px 0 0; font-size: 12px; }
    .light .tab.active { background: #fff; }
    .dark .tab.active { background: #35363a; }
    .zooms { display: flex; gap: 24px; }
    .zoom { display: flex; gap: 24px; padding: 16px 24px; border-radius: 8px; }
    .zoom.light { background: #fff; border: 1px solid #ddd; }
    .zoom.dark { background: #202124; }
    .zoom img { image-rendering: pixelated; }
  </style></head><body>${sections.join("")}</body></html>`;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  if (process.argv[2] === "sheet") {
    const output = process.argv[3];
    if (!output) throw new Error("Usage: icons.ts sheet <picture.png>");
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.setContent(await sheetHtml(page));
    await page.screenshot({ path: output, fullPage: true });
    console.log(output);
  } else {
    for (const version of ["release", "dev"] as const) {
      NodeFS.mkdirSync(FOLDERS[version], { recursive: true });
      for (const [file, contents] of Object.entries(await renderIcons(page, APP_ICON, version))) {
        if (version === "dev" && !DEV_FILES.has(file)) continue;
        NodeFS.writeFileSync(NodePath.join(FOLDERS[version], file), contents);
      }
      console.log(NodePath.relative(repo, FOLDERS[version]));
    }
  }
} finally {
  await browser.close();
}
