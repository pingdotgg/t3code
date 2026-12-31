// oxlint-disable effecttsgo/node-builtin-import -- a one-off asset generator with no Effect runtime
// Draws the placeholder "D" for every channel until the real logo exists. The shape matches
// DUME_WORDMARK_PATH in apps/web/src/components/dumeWordmarkPath.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { BRAND_ASSET_PATHS, DEVELOPMENT_PUBLIC_ICON_OVERRIDES } from "./lib/brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const REPO_ROOT = NodePath.join(import.meta.dirname, "..");
const SAMPLES = 4;

/** Whether a point in the 64x64 mark is ink: a bar and half disc, minus the same shape inside. */
const inMark = (x: number, y: number) => {
  const inside = (left: number, radius: number) =>
    x >= left && (x <= 32 ? Math.abs(y - 32) <= radius : Math.hypot(x - 32, y - 32) <= radius);
  return inside(12, 24) && !inside(24, 12);
};

const inRoundedSquare = (x: number, y: number, radius: number) => {
  const dx = Math.max(radius - x, x - (1 - radius), 0);
  const dy = Math.max(radius - y, y - (1 - radius), 0);
  return Math.hypot(dx, dy) <= radius;
};

const crc32 = (data: Buffer) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(NodeZlib.crc32(data));
  return out;
};

const pngChunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  return Buffer.concat([length, body, crc32(body)]);
};

/** `inset` is the transparent margin and `radius` the corner radius, as fractions of the icon and body. */
function drawIcon(
  size: number,
  color: string,
  { inset = 0, radius = 0.2 }: { readonly inset?: number; readonly radius?: number } = {},
): Buffer {
  const background = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      let body = 0;
      let ink = 0;
      for (let sample = 0; sample < SAMPLES * SAMPLES; sample += 1) {
        const x = (column + ((sample % SAMPLES) + 0.5) / SAMPLES) / size;
        const y = (row + (Math.floor(sample / SAMPLES) + 0.5) / SAMPLES) / size;
        const bodyX = (x - inset) / (1 - 2 * inset);
        const bodyY = (y - inset) / (1 - 2 * inset);
        if (!inRoundedSquare(bodyX, bodyY, radius)) continue;
        body += 1;
        // The mark is centered in the middle 64% of the body.
        if (inMark(((bodyX - 0.18) / 0.64) * 64 + 2, ((bodyY - 0.18) / 0.64) * 64)) ink += 1;
      }
      if (body === 0) continue;
      const at = row * (size * 4 + 1) + 1 + column * 4;
      for (const [index, channel] of background.entries()) {
        rows[at + index] = Math.round(channel + ((255 - channel) * ink) / body);
      }
      rows[at + 3] = Math.round((body / (SAMPLES * SAMPLES)) * 255);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", NodeZlib.deflateSync(rows, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const write = (relativePath: string, contents: Buffer) =>
  NodeFS.writeFileSync(NodePath.join(REPO_ROOT, relativePath), contents);

const ico = (color: string, sizes: ReadonlyArray<number>) =>
  encodePngIco(sizes.map((size) => ({ size, contents: drawIcon(size, color) })));

const paths = BRAND_ASSET_PATHS;
const CHANNELS = [
  {
    color: "#2563eb",
    mac: paths.developmentDesktopIconPng,
    universal: paths.developmentUniversalIconPng,
    windows: paths.developmentWindowsIconIco,
    favicon: paths.developmentWebFaviconIco,
    web: {
      16: paths.developmentWebFavicon16Png,
      32: paths.developmentWebFavicon32Png,
      192: paths.developmentWebIcon192Png,
      512: paths.developmentWebIcon512Png,
    },
    appleTouch: paths.developmentWebAppleTouchIconPng,
  },
  {
    color: "#7c3aed",
    mac: paths.nightlyMacIconPng,
    universal: paths.nightlyLinuxIconPng,
    windows: paths.nightlyWindowsIconIco,
    favicon: paths.nightlyWebFaviconIco,
    web: {
      16: paths.nightlyWebFavicon16Png,
      32: paths.nightlyWebFavicon32Png,
      192: paths.nightlyWebIcon192Png,
      512: paths.nightlyWebIcon512Png,
    },
    appleTouch: paths.nightlyWebAppleTouchIconPng,
  },
  {
    color: "#161616",
    mac: paths.productionMacIconPng,
    universal: paths.productionLinuxIconPng,
    windows: paths.productionWindowsIconIco,
    favicon: paths.productionWebFaviconIco,
    web: {
      16: paths.productionWebFavicon16Png,
      32: paths.productionWebFavicon32Png,
      192: paths.productionWebIcon192Png,
      512: paths.productionWebIcon512Png,
    },
    appleTouch: paths.productionWebAppleTouchIconPng,
  },
] as const;

for (const channel of CHANNELS) {
  // macOS icons leave a margin: an 824x824 body in 1024x1024.
  write(channel.mac, drawIcon(1024, channel.color, { inset: 100 / 1024, radius: 0.225 }));
  write(channel.universal, drawIcon(1024, channel.color));
  write(channel.windows, ico(channel.color, WINDOWS_ICON_SIZES));
  write(channel.favicon, ico(channel.color, [16, 32, 48]));
  for (const [size, target] of Object.entries(channel.web)) {
    write(target, drawIcon(Number(size), channel.color));
  }
  // iOS rounds home screen icons itself and shows transparency as black.
  write(channel.appleTouch, drawIcon(180, channel.color, { radius: 0 }));
}

for (const { sourceRelativePath, targetRelativePath } of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
  NodeFS.copyFileSync(
    NodePath.join(REPO_ROOT, sourceRelativePath),
    NodePath.join(REPO_ROOT, targetRelativePath),
  );
}
