import { expect, it } from "vite-plus/test";

import { extractPng } from "./png.ts";

const chunk = (type: string, length: number) => {
  const bytes = new Uint8Array(12 + length);
  new DataView(bytes.buffer).setUint32(0, length);
  bytes.set(new TextEncoder().encode(type), 4);
  return bytes;
};
const png = Uint8Array.from([
  137,
  80,
  78,
  71,
  13,
  10,
  26,
  10,
  ...chunk("IHDR", 13),
  ...chunk("IEND", 0),
]);

it("skips 0x89 bytes and partial signatures in the warnings before the image", () => {
  const bytes = Uint8Array.from([
    ...new TextEncoder().encode("WARNING: multiple displays\n"),
    137,
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    ...png,
    0,
  ]);
  expect(extractPng(bytes)).toEqual(png);
});
