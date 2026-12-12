import { describe, expect, it } from "vite-plus/test";

import { BRAND_MARK_CUTS, measureBrandMark } from "./brandMark.ts";

describe("measureBrandMark", () => {
  it("measures the shipped mark's bounds and area centroid", () => {
    const geometry = measureBrandMark(BRAND_MARK_CUTS.standard);
    expect(geometry.bounds).toEqual({ x: 2, y: 2, width: 28, height: 28 });
    expect(geometry.area).toBe(318);
    expect(geometry.centroid.x).toBeCloseTo(15.9245, 4);
    expect(geometry.centroid.y).toBeCloseTo(19.6604, 4);
  });

  it("weights disjoint pieces by area regardless of winding", () => {
    const geometry = measureBrandMark("M0 0h2v2h-2zM10 0V2H14V0Z");
    expect(geometry.bounds).toEqual({ x: 0, y: 0, width: 14, height: 2 });
    expect(geometry.area).toBe(12);
    expect(geometry.centroid).toEqual({ x: 25 / 3, y: 1 });
  });

  it("starts a piece drawn after closepath at the closed piece's start", () => {
    expect(measureBrandMark("M0 0h2v2zl2 0 0 2z").area).toBe(4);
  });

  it("rejects commands the measurement cannot follow", () => {
    expect(() => measureBrandMark("M0 0c1 1 2 2 3 3z")).toThrow(/M, L, H, V and Z/);
    expect(() => measureBrandMark("M0 0h2v2z 4 4")).toThrow(/after closepath/);
    expect(() => measureBrandMark("")).toThrow(/at least one piece/);
    expect(() => measureBrandMark("M0 0L4 0L0 4L4 4z")).toThrow(/enclose some area/);
  });
});
