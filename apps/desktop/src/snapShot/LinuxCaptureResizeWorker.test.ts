// @effect-diagnostics nodeBuiltinImport:off -- Builds PNG fixtures with zlib.
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { shrinkPng } from "./LinuxCaptureResizeWorker.ts";

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(NodeZlib.crc32(body), body.length + 4);
  return out;
}

const predictors: ReadonlyArray<(left: number, up: number, corner: number) => number> = [
  () => 0,
  (left) => left,
  (_, up) => up,
  (left, up) => (left + up) >> 1,
  (left, up, corner) => {
    const p = left + up - corner;
    const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
    return pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
  },
];

/** Encodes rows with every PNG filter type in turn so decoding exercises each one. */
function encodePng(width: number, height: number, channels: 3 | 4, pixels: number[]): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const kind = y % predictors.length;
    raw[y * (stride + 1)] = kind;
    for (let i = 0; i < stride; i++) {
      const at = (x: number, row: number) => (x < 0 || row < 0 ? 0 : pixels[row * stride + x]!);
      const predicted = predictors[kind]!(
        at(i - channels, y),
        at(i, y - 1),
        at(i - channels, y - 1),
      );
      raw[y * (stride + 1) + 1 + i] = (pixels[y * stride + i]! - predicted) & 0xff;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

function decodeUnfiltered(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : 3;
  const idat = png.subarray(41, 41 + png.readUInt32BE(33));
  const raw = NodeZlib.inflateSync(idat);
  const pixels: number[] = [];
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width * channels + 1)]).toBe(0);
    pixels.push(...raw.subarray(y * (width * channels + 1) + 1, (y + 1) * (width * channels + 1)));
  }
  return { width, height, pixels };
}

const pattern = (length: number) =>
  Array.from({ length }, (_, i) => (i * 97 + ((i * i) % 23) * 11) & 0xff);

describe("shrinkPng", () => {
  it("decodes every filter type and area-averages RGB", () => {
    const pixels = pattern(10 * 10 * 3);
    const shrunk = decodeUnfiltered(shrinkPng(encodePng(10, 10, 3, pixels), 5, 5)!);
    expect([shrunk.width, shrunk.height]).toEqual([5, 5]);
    const expected: number[] = [];
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        for (let c = 0; c < 3; c++) {
          const at = (dx: number, dy: number) => pixels[((y * 2 + dy) * 10 + x * 2 + dx) * 3 + c]!;
          expected.push(Math.round((at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4));
        }
      }
    }
    expect(shrunk.pixels).toEqual(expected);
  });

  it("weights colour by alpha and splits pixels across a non-integer ratio", () => {
    // Three pixels shrink to two: the middle one is shared half and half.
    const pixels = [200, 0, 0, 255, 0, 0, 0, 0, 0, 0, 100, 255];
    const shrunk = decodeUnfiltered(shrinkPng(encodePng(3, 1, 4, pixels), 2, 1)!);
    expect(shrunk.pixels).toEqual([200, 0, 0, 170, 0, 0, 100, 170]);
  });

  it("leaves formats it does not cover to nativeImage", () => {
    const rgb = encodePng(4, 4, 3, pattern(48));
    expect(shrinkPng(rgb, 8, 8)).toBeUndefined();
    const palette = Buffer.from(rgb);
    palette[25] = 3;
    expect(shrinkPng(palette, 2, 2)).toBeUndefined();
  });
});
