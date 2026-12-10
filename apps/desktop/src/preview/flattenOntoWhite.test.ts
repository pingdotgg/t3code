import { describe, expect, it } from "@effect/vitest";

import { flattenBitmapOntoWhite } from "./flattenOntoWhite.ts";

describe("flattenBitmapOntoWhite", () => {
  it("leaves an opaque bitmap untouched", () => {
    const bitmap = Uint8Array.of(10, 20, 30, 255, 0, 0, 0, 255);

    expect(flattenBitmapOntoWhite(bitmap)).toBe(false);
    expect([...bitmap]).toEqual([10, 20, 30, 255, 0, 0, 0, 255]);
  });

  it("composites transparent and translucent pixels onto white", () => {
    // half-transparent mid gray, fully transparent, opaque red, premultiplied
    const bitmap = Uint8Array.of(64, 64, 64, 128, 0, 0, 0, 0, 0, 0, 255, 255);

    expect(flattenBitmapOntoWhite(bitmap)).toBe(true);
    expect([...bitmap]).toEqual([191, 191, 191, 255, 255, 255, 255, 255, 0, 0, 255, 255]);
  });
});
