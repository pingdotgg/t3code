import { describe, expect, it } from "vite-plus/test";

import { extractPng } from "./png.ts";

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function chunk(type: string, data: ReadonlyArray<number>): number[] {
  const length = data.length;
  return [
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    ...Array.from(type, (character) => character.charCodeAt(0)),
    ...data,
    // The CRC is not checked, so zeros stand in for it.
    0,
    0,
    0,
    0,
  ];
}

const pngBytes = (header: ReadonlyArray<number>) =>
  new Uint8Array([
    ...PNG_SIGNATURE,
    ...chunk("IHDR", [...header, 8, 6, 0, 0, 0]),
    ...chunk("IEND", []),
  ]);

const first = pngBytes([0, 0, 0, 1, 0, 0, 0, 1]);
const second = pngBytes([0, 0, 0, 2, 0, 0, 0, 2]);

describe("extractPng", () => {
  it("takes the image out of the warnings adb prints around it", () => {
    const bytes = new Uint8Array([
      ...new TextEncoder().encode("WARNING: multiple displays\n"),
      ...first,
      0,
      1,
      2,
    ]);
    expect(extractPng(bytes)).toEqual(first);
  });

  it("keeps looking past a signature that does not start a complete image", () => {
    // The first signature claims a chunk longer than the rest of the buffer.
    const notAnImage = new Uint8Array([
      ...PNG_SIGNATURE,
      0x7f,
      0xff,
      0xff,
      0xff,
      0x49,
      0x48,
      0x44,
      0x52,
    ]);
    const bytes = new Uint8Array([...notAnImage, ...first]);
    expect(extractPng(bytes)).toEqual(first);
  });

  it("returns the first complete image and nothing after it", () => {
    expect(extractPng(new Uint8Array([...first, ...second]))).toEqual(first);
  });

  it("returns undefined for a truncated image", () => {
    expect(extractPng(first.subarray(0, first.length - 4))).toBeUndefined();
  });
});
