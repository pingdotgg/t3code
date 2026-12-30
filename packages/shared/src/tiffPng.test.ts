import { unzlibSync, zlibSync } from "fflate";
import { expect, it } from "vite-plus/test";

import { tiffToPng } from "./tiffPng.ts";

const tag = (id: number, type: 3 | 4, value: number) => {
  const entry = new Uint8Array(12);
  const view = new DataView(entry.buffer);
  view.setUint16(0, id, true);
  view.setUint16(2, type, true);
  view.setUint32(4, 1, true);
  view.setUint32(8, value, true);
  return entry;
};

/** A gray picture of one row whose header claims `width`, with its pixels at offset 8. */
const tiff = (width: number, pixels: Uint8Array, compression = 1) => {
  const directory = 8 + pixels.length;
  const entries = [
    tag(256, 4, width),
    tag(257, 4, 1),
    tag(258, 3, 8),
    tag(259, 3, compression),
    tag(262, 3, 1),
    tag(273, 4, 8),
    tag(279, 4, pixels.length),
  ];
  const file = new Uint8Array(directory + 2 + entries.length * 12 + 4);
  file.set([0x49, 0x49, 42, 0]);
  new DataView(file.buffer).setUint32(4, directory, true);
  file.set(pixels, 8);
  file[directory] = entries.length;
  entries.forEach((entry, index) => file.set(entry, directory + 2 + index * 12));
  return file;
};

const rows = (png: Uint8Array) => {
  const view = new DataView(png.buffer);
  expect(view.getUint32(16)).toBe(2);
  return [...unzlibSync(png.subarray(41, 41 + view.getUint32(33)))];
};

it("converts a TIFF to PNG and rejects one that lies about its size", async () => {
  const pixels = Uint8Array.of(7, 200);
  expect(rows(await tiffToPng(tiff(2, pixels)))).toEqual([0, 7, 7, 7, 200, 200, 200]);
  expect(rows(await tiffToPng(tiff(2, zlibSync(pixels), 8)))).toEqual([0, 7, 7, 7, 200, 200, 200]);
  await expect(tiffToPng(tiff(16_000, pixels))).rejects.toThrow();
});
