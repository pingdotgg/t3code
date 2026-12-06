import { describe, expect, it } from "vite-plus/test";
import * as NodeZlib from "node:zlib";

import { blendFixture, zstd } from "./blendFixture.ts";
import { decodeBlendPrefix, encodeThumbnailPng, parseBlendThumbnail } from "./blendThumbnail.ts";

const TOP_BLUE_BOTTOM_RED = [0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255, 255, 0, 0, 255];

describe("parseBlendThumbnail", () => {
  it("reads the thumbnail of a Blender 5 file top row first", () => {
    const thumbnail = parseBlendThumbnail(blendFixture());
    expect(thumbnail && [thumbnail.width, thumbnail.height]).toEqual([2, 2]);
    expect([...(thumbnail?.rgba ?? [])]).toEqual(TOP_BLUE_BOTTOM_RED);
  });

  it("reads an older big-endian 32-bit file", () => {
    const thumbnail = parseBlendThumbnail(blendFixture({ format: "legacy-be32" }));
    expect([...(thumbnail?.rgba ?? [])]).toEqual(TOP_BLUE_BOTTOM_RED);
  });

  it("reads a zstd file and finds nothing in a file saved without a thumbnail", () => {
    const prefix = decodeBlendPrefix(zstd(blendFixture()));
    expect(prefix && parseBlendThumbnail(prefix)?.width).toBe(2);
    expect(parseBlendThumbnail(blendFixture({ thumbnail: false }))).toBeNull();
    expect(parseBlendThumbnail(new TextEncoder().encode("not a blend file"))).toBeNull();
  });

  it("encodes a PNG that inflates back to the pixels", () => {
    const png = Buffer.from(encodeThumbnailPng(parseBlendThumbnail(blendFixture())!));
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const idat = png.indexOf("IDAT");
    const raw = NodeZlib.inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
    expect([...raw]).toEqual([
      0,
      ...TOP_BLUE_BOTTOM_RED.slice(0, 8),
      0,
      ...TOP_BLUE_BOTTOM_RED.slice(8),
    ]);
  });
});
