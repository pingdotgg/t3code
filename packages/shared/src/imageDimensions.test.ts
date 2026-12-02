import { describe, expect, it } from "vite-plus/test";

import { IMAGE_DIMENSIONS_HEADER_BYTES, readImageDimensions } from "./imageDimensions.ts";

function bytes(...parts: ReadonlyArray<number | string | ReadonlyArray<number>>): Uint8Array {
  const out: number[] = [];
  for (const part of parts) {
    if (typeof part === "string") for (const c of part) out.push(c.charCodeAt(0));
    else if (typeof part === "number") out.push(part);
    else out.push(...part);
  }
  return Uint8Array.from(out);
}

const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
const u16le = (n: number) => [n & 0xff, (n >>> 8) & 0xff];
const rotatedWebp = Buffer.from(
  "UklGRnYAAABXRUJQVlA4WAoAAAAIAAAAAgAAAQAAVlA4IDAAAADQAQCdASoDAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAABFWElGIAAAAEV4aWYAAElJKgAIAAAAAQASAQMAAQAAAAYAAAAAAAAA",
  "base64",
);

describe("readImageDimensions", () => {
  it("reads a PNG IHDR", () => {
    const png = bytes(
      [0x89],
      "PNG",
      [0x0d, 0x0a, 0x1a, 0x0a],
      u32(13),
      "IHDR",
      u32(1600),
      u32(900),
    );
    expect(readImageDimensions(png)).toEqual({ width: 1600, height: 900 });
  });

  it("reads a GIF logical screen", () => {
    expect(readImageDimensions(bytes("GIF89a", u16le(320), u16le(240)))).toEqual({
      width: 320,
      height: 240,
    });
  });

  it("reads a JPEG start-of-frame after an APP segment", () => {
    const app1 = bytes([0xff, 0xe1], u16(2 + 6), "Exif\0\0");
    const sof0 = bytes([0xff, 0xc0], u16(17), [8], u16(1400), u16(720));
    expect(readImageDimensions(bytes([0xff, 0xd8], [...app1], [...sof0]))).toEqual({
      width: 720,
      height: 1400,
    });
  });

  it("swaps the axes for a JPEG whose EXIF orientation rotates it 90 degrees", () => {
    const tiff = [
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00,
      0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ];
    const exif = ["Exif\0\0", tiff] as const;
    const app1 = bytes([0xff, 0xe1], u16(2 + 6 + tiff.length), ...exif);
    const sof0 = bytes([0xff, 0xc0], u16(17), [8], u16(3024), u16(4032));
    expect(readImageDimensions(bytes([0xff, 0xd8], [...app1], [...sof0]))).toEqual({
      width: 3024,
      height: 4032,
    });
    // A one-component frame with its component descriptor, followed by APP1 and a scan.
    const frame = bytes([0xff, 0xc0], u16(11), 8, u16(3024), u16(4032), [1, 1, 0x11, 0]);
    expect(readImageDimensions(bytes([0xff, 0xd8], [...frame], [...app1], [0xff, 0xda]))).toEqual({
      width: 3024,
      height: 4032,
    });
    const xmp = bytes([0xff, 0xe1], u16(2 + 29), "http://ns.adobe.com/xap/1.0/\0");
    expect(readImageDimensions(bytes([0xff, 0xd8], [...app1], [...xmp], [...sof0]))).toEqual({
      width: 3024,
      height: 4032,
    });
    const upright = [...tiff];
    upright[19] = 0x01;
    const app1Upright = bytes([0xff, 0xe1], u16(2 + 6 + upright.length), "Exif\0\0", upright);
    expect(readImageDimensions(bytes([0xff, 0xd8], [...app1Upright], [...sof0]))).toEqual({
      width: 4032,
      height: 3024,
    });
  });

  it("steps over standalone TEM and restart markers", () => {
    const sof0 = bytes([0xff, 0xc0], u16(17), [8], u16(10), u16(20));
    expect(readImageDimensions(bytes([0xff, 0xd8], [0xff, 0x01], [0xff, 0xd3], [...sof0]))).toEqual(
      { width: 20, height: 10 },
    );
  });

  it("does not mistake a Huffman table marker for a frame", () => {
    const dht = bytes([0xff, 0xc4], u16(4), [0, 0]);
    const sof2 = bytes([0xff, 0xc2], u16(17), [8], u16(10), u16(20));
    expect(readImageDimensions(bytes([0xff, 0xd8], [...dht], [...sof2]))).toEqual({
      width: 20,
      height: 10,
    });
  });

  it("reads each WebP container flavour", () => {
    const riff = (chunk: string, body: ReadonlyArray<number>) =>
      bytes("RIFF", u32(0), "WEBP", chunk, u32(body.length), body);
    expect(
      readImageDimensions(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(800), ...u16le(600)])),
    ).toEqual({ width: 800, height: 600 });
    const packed = (800 - 1) | ((600 - 1) << 14);
    expect(
      readImageDimensions(
        riff("VP8L", [
          0x2f,
          packed & 0xff,
          (packed >>> 8) & 0xff,
          (packed >>> 16) & 0xff,
          (packed >>> 24) & 0xff,
        ]),
      ),
    ).toEqual({ width: 800, height: 600 });
    expect(
      readImageDimensions(
        riff("VP8X", [
          0,
          0,
          0,
          0,
          799 & 0xff,
          (799 >> 8) & 0xff,
          0,
          599 & 0xff,
          (599 >> 8) & 0xff,
          0,
        ]),
      ),
    ).toEqual({ width: 800, height: 600 });
  });

  it("reads the displayed WebP dimensions from EXIF", () => {
    expect(readImageDimensions(rotatedWebp)).toEqual({ width: 2, height: 3 });
  });

  it("reads WebP EXIF with bare TIFF after an odd-sized chunk", () => {
    const exif = rotatedWebp.indexOf("EXIF");
    const image = Buffer.concat([
      rotatedWebp.subarray(0, exif),
      bytes("JUNK", [1, 0, 0, 0, 42, 0], "EXIF", [26, 0, 0, 0]),
      rotatedWebp.subarray(exif + 14),
    ]);
    image.writeUInt32LE(image.length - 8, 4);
    expect(readImageDimensions(image)).toEqual({ width: 2, height: 3 });
  });

  it("reads WebP EXIF beyond the header sample in a full buffer", () => {
    const exif = rotatedWebp.indexOf("EXIF");
    const chunk = Buffer.alloc(8 + IMAGE_DIMENSIONS_HEADER_BYTES);
    chunk.write("JUNK");
    chunk.writeUInt32LE(IMAGE_DIMENSIONS_HEADER_BYTES, 4);
    const image = Buffer.concat([rotatedWebp.subarray(0, exif), chunk, rotatedWebp.subarray(exif)]);
    image.writeUInt32LE(image.length - 8, 4);
    expect(readImageDimensions(image)).toEqual({ width: 2, height: 3 });
    expect(readImageDimensions(image.subarray(0, IMAGE_DIMENSIONS_HEADER_BYTES))).toEqual({
      width: 3,
      height: 2,
    });
  });

  it("reads an odd-sized final WebP EXIF payload without its pad byte", () => {
    const image = Buffer.concat([rotatedWebp, Buffer.alloc(1)]);
    const sizeOffset = image.indexOf("EXIF") + 4;
    image.writeUInt32LE(image.readUInt32LE(sizeOffset) + 1, sizeOffset);
    image.writeUInt32LE(image.length - 8, 4);
    expect(readImageDimensions(image)).toEqual({ width: 2, height: 3 });
  });

  it("keeps WebP canvas dimensions without usable axis-swapping EXIF", () => {
    const exif = rotatedWebp.indexOf("EXIF");
    const upright = Buffer.from(rotatedWebp);
    upright.writeUInt16LE(3, exif + 32);
    const unflagged = Buffer.from(rotatedWebp);
    unflagged[20] = 0;
    const outsideRiff = Buffer.from(rotatedWebp);
    outsideRiff.writeUInt32LE(exif - 8, 4);
    for (const image of [upright, unflagged, outsideRiff, rotatedWebp.subarray(0, exif + 30)]) {
      expect(readImageDimensions(image)).toEqual({ width: 3, height: 2 });
    }
  });

  it("returns null for unsupported, truncated, or zero-sized input", () => {
    expect(readImageDimensions(bytes("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(readImageDimensions(bytes([0x89], "PNG"))).toBeNull();
    expect(readImageDimensions(bytes("GIF89a", u16le(0), u16le(240)))).toBeNull();
    expect(readImageDimensions(bytes([0xff, 0xd8], [0xff, 0xd9]))).toBeNull();
    expect(readImageDimensions(new Uint8Array())).toBeNull();
  });
});
