// Draws every icon the fork ships from the owner's I-beam (wckdboy/invincible, scripts/mark.ts), over upstream's, in a copy
// that is built (fork/ultra/build.sh, fork/mini-build.sh): upstream's files stay upstream's in the repository, so they merge.
// With them, what else names T3 in the web's public files: the manifest's name, and the .well-known files that let T3's phone
// apps claim this server's links. A git checkout is refused: this rewrites files. Run: node fork/icons.mjs
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { DISPLAY_NAME } from "./ids.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
  console.error(
    "icons.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
  );
  process.exit(1);
}
const RECTS = [
  [22, 14, 78, 30],
  [41, 30, 59, 70],
  [22, 70, 78, 86],
];
const BOX = 0.7;
const INK = { mark: 255, tile: [10, 10, 11] };

/** The tile's share of a pixel: a rounded square inset by `inset` of the size, corner radius `radius` of its side. */
function tileAlpha(x, y, size, inset, radius) {
  if (inset === 0 && radius === 0) return 1;
  const lo = inset * size,
    hi = size - lo,
    r = radius * (hi - lo);
  let hits = 0;
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) {
      const px = x + (i + 0.5) / 4,
        py = y + (j + 0.5) / 4;
      if (px < lo || px > hi || py < lo || py > hi) continue;
      const cx = Math.min(Math.max(px, lo + r), hi - r),
        cy = Math.min(Math.max(py, lo + r), hi - r);
      if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r || (cx === px && cy === py)) hits++;
    }
  return hits / 16;
}

function draw(size, { inset = 0, radius = 0 } = {}) {
  const unit = (BOX * (1 - 2 * inset) * size) / 100,
    at = (u) => size / 2 + (u - 50) * unit;
  const over = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let m = 0;
      for (const [x0, y0, x1, y1] of RECTS)
        m += over(x, x + 1, at(x0), at(x1)) * over(y, y + 1, at(y0), at(y1));
      m = Math.min(1, m);
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(INK.tile[c] * (1 - m) + INK.mark * m);
      px[i + 3] = Math.round(tileAlpha(x, y, size, inset, radius) * 255);
    }
  return png(size, px);
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc = (b) => {
  let c = 0xffffffff;
  for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(size, px) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8;
  head[9] = 6;
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++)
    px.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", NodeZlib.deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function ico(sizes, shape) {
  const images = sizes.map((size) => draw(size, shape));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((size, i) => {
    const at = 6 + 16 * i;
    head[at] = size % 256;
    head[at + 1] = size % 256;
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(images[i].length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += images[i].length;
  });
  return Buffer.concat([head, ...images]);
}

const ROUND = { inset: 0, radius: 0.22 },
  MAC = { inset: 0.0977, radius: 0.2237 },
  FULL = {};
const write = (file, data) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(ROOT, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(ROOT, file), data);
};

const web = {
  "favicon-16x16.png": draw(16, ROUND),
  "favicon-32x32.png": draw(32, ROUND),
  "apple-touch-icon.png": draw(180, FULL),
  "icon-192x192.png": draw(192, ROUND),
  "icon-512x512.png": draw(512, ROUND),
  "icon-maskable-512x512.png": draw(512, FULL),
  "favicon.ico": ico([16, 32, 48], ROUND),
};
for (const [name, data] of Object.entries(web)) write(`apps/web/public/${name}`, data);

// The three channels upstream brands separately all carry the one mark, in the files its scripts look for.
const ios = draw(1024, FULL),
  mac = draw(1024, MAC),
  any = draw(1024, ROUND),
  win = ico([16, 32, 48, 64, 128, 256], ROUND);
for (const [dir, stem, webStem] of [
  ["prod", "black", "t3-black-web"],
  ["dev", "blueprint", "blueprint-web"],
  ["nightly", "nightly", "nightly-web"],
]) {
  write(`assets/${dir}/${stem}-ios-1024.png`, ios);
  write(`assets/${dir}/${stem}-macos-1024.png`, mac);
  write(`assets/${dir}/${stem}-universal-1024.png`, any);
  write(`assets/${dir}/${dir === "prod" ? "t3-black" : stem}-windows.ico`, win);
  write(`assets/${dir}/${webStem}-favicon.ico`, web["favicon.ico"]);
  write(`assets/${dir}/${webStem}-favicon-16x16.png`, web["favicon-16x16.png"]);
  write(`assets/${dir}/${webStem}-favicon-32x32.png`, web["favicon-32x32.png"]);
  write(`assets/${dir}/${webStem}-apple-touch-180.png`, web["apple-touch-icon.png"]);
  write(`assets/${dir}/${webStem}-icon-192x192.png`, web["icon-192x192.png"]);
  write(`assets/${dir}/${webStem}-icon-512x512.png`, web["icon-512x512.png"]);
}
write(
  "assets/prod/logo.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="14 14 72 72"><polygon points="22,14 78,14 78,30 59,30 59,70 78,70 78,86 22,86 22,70 41,70 41,30 22,30"/></svg>\n`,
);
// The Mac's icon (Icon Composer's project, which macOS 26 draws), one for each channel.
for (const dir of ["prod", "dev", "nightly"]) {
  const project = NodePath.join(ROOT, "assets", dir, "app-icon.icon");
  NodeFS.rmSync(project, { recursive: true, force: true });
  NodeFS.cpSync(NodePath.join(ROOT, "fork", "mac", "app-icon.icon"), project, { recursive: true });
}
write(
  "apps/web/public/manifest.webmanifest",
  `${JSON.stringify(
    {
      id: "/",
      name: DISPLAY_NAME,
      short_name: DISPLAY_NAME,
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#0a0a0b",
      theme_color: "#0a0a0b",
      icons: [
        { src: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
        { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
        { src: "/icon-192x192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512x512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        {
          src: "/icon-maskable-512x512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    },
    null,
    2,
  )}\n`,
);
NodeFS.rmSync(NodePath.join(ROOT, "apps/web/public/.well-known"), { recursive: true, force: true });
console.log("icons written");
