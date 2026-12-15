#!/usr/bin/env node
// Renders the TruHub phone app icons: the Truly Free mark on a tile whose orbit rings and
// linked nodes stand for the hub that TruSphere, TruSupport, TruSync and the rest plug into.
// Run: node scripts/export-truhub-icons.mjs  (writes apps/mobile/assets/truhub/)

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import sharp from "sharp";

const OUT = "apps/mobile/assets/truhub";

// The Truly Free mark (apps/web/public/truly-free-mark.svg), on a 383 x 383 grid.
const MARK_PATH =
  "M352.815 66.3309C326.962 102.261 312.935 119.783 276.55 119.783C240.165 119.783 203.684 119.712 167.227 119.712C148.436 96.9709 114.756 93.7633 92.0156 112.554L106.45 130.029C70.0889 130.029 56.0615 147.575 30.209 183.481C70.4719 183.481 110.711 183.505 150.998 183.505L193.87 234.707C213.403 258.764 212.134 294.91 200.931 316.741C239.902 287.083 265.251 236.91 228.459 192.984L220.632 183.649L242.726 183.553C279.111 183.553 293.138 166.031 318.991 130.1C271.284 130.1 223.576 130.076 175.845 130.053L167.203 119.735C167.203 90.2205 191.117 66.307 220.632 66.307C220.632 66.2591 341.756 66.3309 352.815 66.3309Z";
// The mark's bounding box, so it can be centred by its ink rather than its grid.
const MARK_BOX = { x: 30.2, y: 66.26, width: 322.6, height: 250.5 };

const PALETTES = {
  production: { top: "#1E8EF7", bottom: "#0047A8", glow: "#7CC4FF", ink: "#FFFFFF" },
  preview: { top: "#4B3FB0", bottom: "#151238", glow: "#A99BFF", ink: "#FFFFFF" },
};

const markAt = (size, widthFraction, fill) => {
  const scale = (size * widthFraction) / MARK_BOX.width;
  const tx = size / 2 - (MARK_BOX.x + MARK_BOX.width / 2) * scale;
  // Sit the mark a touch high: the tail reads as weight below the body.
  const ty = size / 2 - (MARK_BOX.y + MARK_BOX.height / 2) * scale - size * 0.01;
  return `<path transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${scale.toFixed(4)})" fill="${fill}" fill-rule="evenodd" clip-rule="evenodd" d="${MARK_PATH}"/>`;
};

// Orbits, spokes and nodes on a 1024 grid, scaled to `size`.
const flare = (size, p) => {
  const s = size / 1024;
  const c = 512 * s;
  const rings = [250, 360, 470].map(
    (r, i) =>
      `<circle cx="${c}" cy="${c}" r="${r * s}" stroke="#FFFFFF" stroke-opacity="${[0.16, 0.12, 0.08][i]}" stroke-width="${5 * s}"${i === 1 ? ` stroke-dasharray="${18 * s} ${22 * s}"` : ""}/>`,
  );
  const nodes = [
    [250, -118, 15, 0.85],
    [250, 152, 11, 0.6],
    [360, 20, 13, 0.7],
    [360, 118, 17, 0.8],
    [360, 232, 12, 0.55],
    [360, 300, 10, 0.5],
    [470, -70, 11, 0.45],
    [470, 190, 13, 0.5],
  ].map(([r, deg, nr, o]) => {
    const a = (deg * Math.PI) / 180;
    return { x: c + r * s * Math.cos(a), y: c + r * s * Math.sin(a), r: nr * s, o };
  });
  const spokes = nodes
    .filter((_, i) => i % 2 === 0)
    .map(
      (n) =>
        `<line x1="${c}" y1="${c}" x2="${n.x.toFixed(1)}" y2="${n.y.toFixed(1)}" stroke="#FFFFFF" stroke-opacity="0.07" stroke-width="${4 * s}"/>`,
    );
  const dots = nodes.map(
    (n) =>
      `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${n.r.toFixed(1)}" fill="#FFFFFF" fill-opacity="${n.o}"/>` +
      `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${(n.r * 2.4).toFixed(1)}" fill="${p.glow}" fill-opacity="0.12"/>`,
  );
  return `
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0" stop-color="${p.top}"/><stop offset="1" stop-color="${p.bottom}"/>
      </linearGradient>
      <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
        <stop offset="0" stop-color="${p.glow}" stop-opacity="0.55"/>
        <stop offset="0.55" stop-color="${p.glow}" stop-opacity="0.12"/>
        <stop offset="1" stop-color="${p.glow}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="${size}" height="${size}" fill="url(#bg)"/>
    <circle cx="${c}" cy="${c}" r="${400 * s}" fill="url(#glow)"/>
    ${spokes.join("")}${rings.join("")}${dots.join("")}`;
};

const svg = (size, inner) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">${inner}</svg>`;

const render = async (file, size, inner, { flatten } = {}) => {
  let img = sharp(Buffer.from(svg(size, inner)), { density: 300 }).resize(size, size);
  // App Store icons must have no alpha channel.
  if (flatten) img = img.flatten({ background: "#000000" }).removeAlpha();
  await img.png({ compressionLevel: 9 }).toFile(NodePath.join(OUT, file));
  console.log(`wrote ${NodePath.join(OUT, file)}`);
};

NodeFS.mkdirSync(OUT, { recursive: true });
for (const [name, p] of Object.entries(PALETTES)) {
  // iOS: full-bleed square; the OS applies its own corner mask.
  await render(`${name}-ios-1024.png`, 1024, flare(1024, p) + markAt(1024, 0.52, p.ink), {
    flatten: true,
  });
  // Android adaptive: background art full bleed; the mark stays inside the 66dp safe circle.
  await render(`${name}-android-background.png`, 432, flare(432, p));
}
await render("android-foreground.png", 432, markAt(432, 0.42, "#FFFFFF"));
await render("android-monochrome.png", 432, markAt(432, 0.42, "#FFFFFF"));
await render("android-notification.png", 96, markAt(96, 0.8, "#FFFFFF"));
