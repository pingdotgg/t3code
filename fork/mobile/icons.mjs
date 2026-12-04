// Draws the phone app's icons into fork/mobile/icon/ from the owner's I-beam, as fork/icons.mjs draws the desktop's: each
// pixel takes the share of it the mark covers, exactly; a file whose pixels are those already is left as it is. withFork
// (config.ts) points the app's every icon, splash and notification image here.
// usage: node fork/mobile/icons.mjs [--check]  (--check writes nothing, and fails when a file isn't what this draws)
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export const DIR = NodePath.join(import.meta.dirname, "icon");
/** The I-beam's three parts in its 100-unit box (fork/icons.mjs, icon/widget.svg). */
export const RECTS = [
  [22, 14, 78, 30],
  [41, 30, 59, 70],
  [22, 70, 78, 86],
];
const INK = [10, 10, 11];
const WHITE = [255, 255, 255];
/** How much of the iPhone's tile the I-beam's box spans (fork/icons.mjs's BOX). */
const TILE = 0.7;
/** Android's adaptive icon is 108 dp, of which a launcher shows the middle 72 (cut to its shape). */
const ADAPTIVE = 72 / 108;

/** Each file: its side in pixels, the box's share of it, the mark's colour, and the ground under it (none: transparent). */
export const ICONS = {
  // The iPhone's icon, and Android 7's: the I-beam in ink on a white tile. iOS takes no alpha in it.
  "light.png": { size: 1024, scale: TILE, ink: INK, ground: WHITE },
  "dark.png": { size: 1024, scale: TILE, ink: WHITE },
  "tinted.png": { size: 1024, scale: TILE, ink: WHITE },
  // The adaptive icon's layers (432 px is 108 dp at xxxhdpi): the I-beam as tall a share of what shows as of the iPhone's tile.
  "android-foreground.png": { size: 432, scale: TILE * ADAPTIVE, ink: INK },
  "android-monochrome.png": { size: 432, scale: TILE * ADAPTIVE, ink: WHITE },
  // Android 12's splash icon, a 288 dp canvas cut to a 192 dp circle: the I-beam at 2 dp a unit, as the existing app's was.
  "android-splash-light.png": { size: 1152, scale: 200 / 288, ink: INK },
  "android-splash-dark.png": { size: 1152, scale: 200 / 288, ink: WHITE },
  // A notification's small icon (24 dp), a white silhouette: its box spans the icon, as the existing app's did.
  "notification.png": { size: 96, scale: 1, ink: WHITE },
  // The iPhone's launch: the list's own ground and nothing on it, as the app's was.
  "blank.png": { size: 64, scale: 0, ink: [0, 0, 0] },
};

/** A file's pixels, RGBA, row by row. */
export function draw({ size, scale, ink, ground }) {
  const unit = (scale * size) / 100;
  const at = (u) => size / 2 + (u - 50) * unit;
  const over = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let m = 0;
      for (const [x0, y0, x1, y1] of RECTS)
        m += over(x, x + 1, at(x0), at(x1)) * over(y, y + 1, at(y0), at(y1));
      m = Math.min(1, m);
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++)
        px[i + c] = ground ? Math.round(ground[c] * (1 - m) + ink[c] * m) : ink[c];
      px[i + 3] = ground ? 255 : Math.round(m * 255);
    }
  return px;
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

/** A PNG of RGBA pixels: RGB when every pixel is opaque. */
export function png(size, px) {
  const channels = px.every((v, i) => i % 4 !== 3 || v === 255) ? 3 : 4;
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8;
  head[9] = channels === 3 ? 2 : 6;
  const stride = size * channels + 1;
  const rows = Buffer.alloc(size * stride);
  for (let p = 0; p < size * size; p++)
    px.copy(
      rows,
      Math.floor(p / size) * stride + 1 + (p % size) * channels,
      p * 4,
      p * 4 + channels,
    );
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", NodeZlib.deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A PNG's size, whether it has alpha, and its pixels as RGBA (8-bit RGB or RGBA, not interlaced, as these are). */
export function decode(bytes) {
  let at = 8;
  let head;
  const data = [];
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "IHDR") head = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IDAT") data.push(bytes.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const [width, height] = [head.readUInt32BE(0), head.readUInt32BE(4)];
  const channels = { 2: 3, 6: 4 }[head[9]];
  if (head[8] !== 8 || channels === undefined || head[12] !== 0)
    throw new Error(`not an 8-bit RGB or RGBA PNG without interlacing`);
  const raw = NodeZlib.inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const px = Buffer.alloc(width * height * 4, 255);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      const p = a + b - c;
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
          ? a
          : Math.abs(p - b) <= Math.abs(p - c)
            ? b
            : c;
      line[x] += [0, a, b, (a + b) >> 1, paeth][filter];
    }
    for (let x = 0; x < width; x++)
      line.copy(px, (y * width + x) * 4, x * channels, (x + 1) * channels);
    prev = line;
  }
  return { width, height, alpha: channels === 4, px };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  let wrong = 0;
  for (const [name, spec] of Object.entries(ICONS)) {
    const px = draw(spec);
    const file = NodePath.join(DIR, name);
    if (NodeFS.existsSync(file) && decode(NodeFS.readFileSync(file)).px.equals(px)) continue;
    if (check) console.log(`${name}: not what fork/mobile/icons.mjs draws`);
    else NodeFS.writeFileSync(file, png(spec.size, px));
    wrong++;
  }
  if (check) console.log(wrong === 0 ? "every icon as drawn" : `${wrong} differ`);
  else console.log(`${wrong} of ${Object.keys(ICONS).length} icons written`);
  process.exit(check && wrong > 0 ? 1 : 0);
}
