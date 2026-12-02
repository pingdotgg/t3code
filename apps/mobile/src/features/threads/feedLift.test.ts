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

  it("raises a short thread only by the part of the growth that reaches its messages", () => {
    // 150 points of empty room under the last message take up a 60-point growth entirely.
    expect(resolveFeedLift(60, 0, 150)).toBeCloseTo(0);
    expect(resolveFeedLift(60, 0, 60)).toBeCloseTo(0);
    expect(resolveFeedLift(60, 0, 40)).toBe(-20);
    expect(resolveFeedLift(60, 0, 0)).toBe(-60);
  });

  it("treats a negative free space as none", () => {
    expect(resolveFeedLift(60, 0, -30)).toBe(-60);
  });

  it("grows continuously with the editor, so a short thread does not jump when it runs out of room", () => {
    let previous = resolveFeedLift(0, 0, 40);
    for (let growth = 1; growth <= 120; growth += 1) {
      const current = resolveFeedLift(growth, 0, 40);
      expect(Math.abs(current - previous)).toBeLessThanOrEqual(1);
      previous = current;
    }
    expect(previous).toBe(-80);
  });

  it("never raises the first row past the top edge of the list", () => {
    // At offset 0 a thread a little longer than the screen is within the fade distance of its
    // end, so the fade alone would still lift it by most of the growth.
    expect(resolveFeedLift(60, 40, 0, 12)).toBe(-12);
    expect(resolveFeedLift(60, 40, 0, 0)).toBeCloseTo(0);
    // Scrolled down, the scroll offset adds to the room.
    expect(resolveFeedLift(60, 40, 0, 12 + 30)).toBe(-42);
    expect(resolveFeedLift(60, 0, 0, 500)).toBe(-60);
  });

  it("does not cap the lift of a growth that fits in the room above the first row", () => {
    expect(resolveFeedLift(30, 0, 0, 30)).toBe(-30);
    expect(resolveFeedLift(30, 0, 0, 29)).toBe(-29);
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
