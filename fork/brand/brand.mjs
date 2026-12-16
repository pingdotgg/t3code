// The fork's app icon, drawn for every platform from one source: the owner's glass I-beam (glass-i-mark.png, 2000 px
// RGBA) on a soft matte black-to-charcoal tile lit from the top. Small sizes, and the one-colour icons, take the
// I-beam's silhouette instead, as the glass turns to mush there. Plain Node, no packages: fork/icons.mjs and
// fork/mobile/icons.mjs draw with it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export const MARK_FILE = NodePath.join(import.meta.dirname, "glass-i-mark.png");
/** The I-beam's height as a share of the tile's side. */
export const MARK_SCALE = 0.6;
/** At this side and below, an icon carries the silhouette: the glass's detail doesn't survive. */
export const SILHOUETTE_MAX = 48;
/** The silhouette's colour: a cool, light silver. */
export const ICE = [233, 238, 245];
/**
 * The I-beam's silhouette as a vector, for the brand mark in the apps (the web's and the phone's wordmark, the widget): the
 * glass I's outline (`loadMark`'s silhouette) traced and simplified to 3 source px, in the 100-unit box the I sits in, 72 tall.
 */
export const MARK_PATH =
  "M23.3 14L76.7 14L77.8 14.5L78.1 15.4L78.1 31.8L77.8 32.5L74.3 35.1L60.8 35.1L59.5 35.5L58.7 36.2L58.7 60.6L58.8 64.5L59.3 65.1L60.1 65.5L74.3 65.6L77.9 67.8L78.2 75.4L78 85.3L76.8 86L63.1 86.1L23.2 86L22.2 85.5L21.9 84.9L21.9 68.3L22.2 67.6L25.7 65.6L39.6 65.5L41 64.8L41.3 63.8L41.2 36L39.3 35.1L25.7 35.1L22.1 32.5L21.9 15.3L22.5 14.3L23.2 14Z";
/** MARK_PATH's box: x, y, width, height. */
export const MARK_VIEWBOX = "21.5 13.5 57 73";
/** The tile's corner radius, as a share of its side (Apple's squircle, near enough for the light and the masks). */
export const RADIUS = 0.2237;

// The tile: matte near-black at the foot to a deep, cool charcoal at the top, its sides a little darker, its top edge
// catching the light, as the reference tile (ops/brand/reference-black-gradient-tile-20261212.jpg) is treated.
const STOPS = [
  [0, [69, 73, 78]],
  [0.12, [50, 54, 58]],
  [0.35, [34, 36, 40]],
  [0.55, [24, 25, 28]],
  [0.8, [15, 16, 19]],
  [1, [11, 12, 15]],
];
const RIM = [92, 96, 101];
const smooth = (a, b, t) => {
  const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
};

/** The tile's colour at (u, v), each 0..1 across its side (beyond it, the nearest edge's). */
export function tileColor(u, v) {
  u = Math.min(1, Math.max(0, u));
  v = Math.min(1, Math.max(0, v));
  let i = 0;
  while (i < STOPS.length - 2 && v > STOPS[i + 1][0]) i++;
  const [v0, c0] = STOPS[i];
  const [v1, c1] = STOPS[i + 1];
  const t = smooth(0, 1, (v - v0) / (v1 - v0));
  const side = 0.68 + 0.32 * smooth(0.02, 0.26, Math.min(u, 1 - u));
  const base = c0.map((c, k) => (c + (c1[k] - c) * t) * side);
  // The rim: a rounded square's edge, lit where it faces up.
  const r = RADIUS;
  const cx = Math.min(Math.max(u, r), 1 - r);
  const cy = Math.min(Math.max(v, r), 1 - r);
  const dx = u - cx;
  const dy = v - cy;
  const fromCorner = Math.hypot(dx, dy);
  const edge = fromCorner > 0 ? r - fromCorner : Math.min(u, 1 - u, v, 1 - v);
  const up =
    fromCorner > 0 ? Math.max(0, -dy / fromCorner) : v < 0.5 && v <= Math.min(u, 1 - u) ? 1 : 0;
  const lit = up * Math.exp(-Math.max(0, edge) / 0.008) * 0.85;
  return base.map((c, k) => c + (RIM[k] - c) * lit);
}

/** A rounded square's share of a pixel: inset by `inset` of the size, corner radius `radius` of its side. */
export function shapeAlpha(x, y, size, inset, radius) {
  if (inset === 0 && radius === 0) return 1;
  const lo = inset * size;
  const hi = size - lo;
  const r = radius * (hi - lo);
  let hits = 0;
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) {
      const px = x + (i + 0.5) / 4;
      const py = y + (j + 0.5) / 4;
      if (px < lo || px > hi || py < lo || py > hi) continue;
      const cx = Math.min(Math.max(px, lo + r), hi - r);
      const cy = Math.min(Math.max(py, lo + r), hi - r);
      if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r || (cx === px && cy === py)) hits++;
    }
  return hits / 16;
}

let mark;
/**
 * The glass mark, cleaned: alpha under 16 is dropped, and so is anything outside the I-beam's box (its solid core, alpha
 * over 200) and a margin, which takes the source's speckle. Premultiplied, as floats 0..1. Also its silhouette (alpha
 * over 96), and the box: the I-beam's centre and height in source pixels.
 */
export function loadMark() {
  if (mark) return mark;
  const { width, height, px } = decode(NodeFS.readFileSync(MARK_FILE));
  let [x0, y0, x1, y1] = [width, height, 0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (px[(y * width + x) * 4 + 3] > 200) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
  const margin = 24;
  const rgba = new Float32Array(width * height * 4);
  const solid = new Float32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const k = (y * width + x) * 4;
      const inside = x >= x0 - margin && x <= x1 + margin && y >= y0 - margin && y <= y1 + margin;
      const a = inside && px[k + 3] >= 16 ? px[k + 3] / 255 : 0;
      for (let c = 0; c < 3; c++) rgba[k + c] = (px[k + c] / 255) * a;
      rgba[k + 3] = a;
      solid[y * width + x] = a > 40 / 255 ? 1 : 0;
    }
  // The silhouette is the I-beam's outline, filled: closed over the glass's clear seams, then every hole the outside
  // doesn't reach filled.
  const closed = morph(morph(solid, width, height, 14, Math.max), width, height, 14, Math.min);
  const outside = new Uint8Array(width * height);
  const queue = [];
  for (let x = 0; x < width; x++) queue.push(x, (height - 1) * width + x);
  for (let y = 0; y < height; y++) queue.push(y * width, y * width + width - 1);
  while (queue.length) {
    const p = queue.pop();
    if (outside[p] || closed[p]) continue;
    outside[p] = 1;
    const x = p % width;
    if (x > 0) queue.push(p - 1);
    if (x < width - 1) queue.push(p + 1);
    if (p >= width) queue.push(p - width);
    if (p < width * (height - 1)) queue.push(p + width);
  }
  for (let p = 0; p < width * height; p++) solid[p] = outside[p] ? 0 : 1;
  mark = {
    width,
    height,
    rgba,
    solid,
    cx: (x0 + x1 + 1) / 2,
    cy: (y0 + y1 + 1) / 2,
    side: y1 - y0 + 1,
  };
  return mark;
}

/** A square max (dilate) or min (erode) filter of radius `r`, separable. */
function morph(src, width, height, r, pick) {
  const across = new Float32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let v = src[y * width + x];
      for (let d = -r; d <= r; d++) {
        const xx = x + d;
        if (xx >= 0 && xx < width) v = pick(v, src[y * width + xx]);
      }
      across[y * width + x] = v;
    }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let v = across[y * width + x];
      for (let d = -r; d <= r; d++) {
        const yy = y + d;
        if (yy >= 0 && yy < height) v = pick(v, across[yy * width + x]);
      }
      out[y * width + x] = v;
    }
  return out;
}

/** Each output cell's [first source index, weights] for an exact area average along one axis. */
function weights(outSize, srcSize, start, step) {
  const out = [];
  for (let o = 0; o < outSize; o++) {
    const a = start + o * step;
    const b = a + step;
    const first = Math.max(0, Math.floor(a));
    const last = Math.min(srcSize - 1, Math.ceil(b) - 1);
    const w = [];
    for (let s = first; s <= last; s++)
      w.push(Math.max(0, Math.min(b, s + 1) - Math.max(a, s)) / step);
    out.push([first, w]);
  }
  return out;
}

/** The mark (`channels` of it) area-averaged onto a `size` square, its height `scale` of the side, centred. */
function resample(src, channels, size, scale) {
  const m = loadMark();
  const step = m.side / (scale * size);
  const sx = weights(size, m.width, m.cx - (size / 2) * step, step);
  const sy = weights(size, m.height, m.cy - (size / 2) * step, step);
  const rows = new Float32Array(m.height * size * channels);
  for (let y = 0; y < m.height; y++)
    for (let x = 0; x < size; x++) {
      const [first, w] = sx[x];
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let i = 0; i < w.length; i++)
          sum += w[i] * src[(y * m.width + first + i) * channels + c];
        rows[(y * size + x) * channels + c] = sum;
      }
    }
  const out = new Float32Array(size * size * channels);
  for (let y = 0; y < size; y++) {
    const [first, w] = sy[y];
    for (let x = 0; x < size; x++)
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let i = 0; i < w.length; i++)
          sum += w[i] * rows[((first + i) * size + x) * channels + c];
        out[(y * size + x) * channels + c] = sum;
      }
  }
  return out;
}

/** A soft shadow of `alpha` (one channel), moved down by `drop` px and blurred by `blur` px (three box passes). */
function shadow(alpha, size, drop, blur) {
  let a = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++)
      a[y * size + x] = y - drop >= 0 ? alpha[(y - drop) * size + x] : 0;
  const r = Math.max(1, Math.round(blur / 3));
  for (let pass = 0; pass < 3; pass++)
    for (const horizontal of [true, false]) {
      const b = new Float32Array(size * size);
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          let sum = 0;
          for (let d = -r; d <= r; d++) {
            const [xx, yy] = horizontal ? [x + d, y] : [x, y + d];
            if (xx >= 0 && xx < size && yy >= 0 && yy < size) sum += a[yy * size + xx];
          }
          b[y * size + x] = sum / (2 * r + 1);
        }
      a = b;
    }
  return a;
}

/**
 * An icon's RGBA pixels (bytes). `shape`: the tile's inset and corner radius (both 0: the full square, for a system that
 * cuts its own). `ground`: "tile" (the gradient) or "none" (transparent). `mark`: "glass", "silhouette" (`color`, ICE by
 * default) or "none"; "auto" is the glass above SILHOUETTE_MAX and the silhouette at or below it. `scale`: the I-beam's
 * height as a share of the tile's side. `gradientInset`: where the gradient spans, when not the tile (a layer a system crops).
 */
export function drawIcon(
  size,
  {
    shape = { inset: 0, radius: 0 },
    ground = "tile",
    mark = "auto",
    color = ICE,
    scale = MARK_SCALE,
    gradientInset = shape.inset,
  } = {},
) {
  const kind = mark === "auto" ? (size <= SILHOUETTE_MAX ? "silhouette" : "glass") : mark;
  const m = loadMark();
  const inner = size * (1 - 2 * shape.inset);
  const span = size * (1 - 2 * gradientInset);
  const offset = size * gradientInset;
  const glass = kind === "glass" ? resample(m.rgba, 4, size, scale * (inner / size)) : null;
  const solid = kind !== "none" ? resample(m.solid, 1, size, scale * (inner / size)) : null;
  const drop =
    ground === "tile" && kind === "glass"
      ? shadow(solid, size, Math.round(size * 0.014), size * 0.03)
      : null;
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const p = y * size + x;
      const tile = ground === "tile" ? shapeAlpha(x, y, size, shape.inset, shape.radius) : 0;
      let rgb =
        ground === "tile"
          ? tileColor((x + 0.5 - offset) / span, (y + 0.5 - offset) / span).map((c) => c / 255)
          : [0, 0, 0];
      let a = tile;
      if (drop) rgb = rgb.map((c) => c * (1 - 0.45 * drop[p]));
      if (kind === "glass") {
        const ga = glass[p * 4 + 3];
        // Premultiplied over: the glass on what's under it.
        rgb = rgb.map((c, k) => glass[p * 4 + k] + c * a * (1 - ga));
        a = ga + a * (1 - ga);
        if (a > 0) rgb = rgb.map((c) => c / a);
      } else if (kind === "silhouette") {
        const sa = Math.min(1, solid[p]);
        rgb = rgb.map((c, k) => (color[k] / 255) * sa + c * a * (1 - sa));
        a = sa + a * (1 - sa);
        if (a > 0) rgb = rgb.map((c) => c / a);
      }
      const i = p * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(Math.min(1, Math.max(0, rgb[c])) * 255);
      px[i + 3] = Math.round(Math.min(1, a) * 255);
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

/** A PNG's size, whether it has alpha, and its pixels as RGBA (8-bit RGB or RGBA, not interlaced). */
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
