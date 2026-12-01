import { describe, expect, it } from "vite-plus/test";

import { resolveFeedLift } from "./feedLift";

describe("resolveFeedLift", () => {
  it("raises the feed by the whole growth at the end of the list", () => {
    expect(resolveFeedLift(60, 0)).toBe(-60);
    expect(resolveFeedLift(60, 24)).toBe(-60);
  });

  it("does not raise the feed when the editor has not grown", () => {
    expect(resolveFeedLift(0, 0)).toBeCloseTo(0);
  });

  it("fades out as the reader scrolls away from the end", () => {
    const near = resolveFeedLift(60, 100);
    const far = resolveFeedLift(60, 200);
    expect(near).toBeLessThan(0);
    expect(near).toBeGreaterThan(-60);
    expect(far).toBeGreaterThan(near);
  });

  it("leaves the top of a long thread untouched", () => {
    expect(resolveFeedLift(60, 5000)).toBeCloseTo(0);
    expect(resolveFeedLift(240, 5000)).toBeCloseTo(0);
  });

  it("changes continuously, never by more than the growth per scrolled point", () => {
    let previous = resolveFeedLift(60, 0);
    for (let distance = 1; distance <= 400; distance += 1) {
      const current = resolveFeedLift(60, distance);
      expect(Math.abs(current - previous)).toBeLessThanOrEqual(0.5);
      previous = current;
    }
  });
});
