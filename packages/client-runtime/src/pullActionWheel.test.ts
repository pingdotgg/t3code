import { describe, expect, it } from "vite-plus/test";

import {
  isPullReady,
  pointPullAction,
  pullSpeed,
  samplePull,
  selectedPullAction,
  trackPull,
  type PullSamples,
} from "./pullActionWheel.ts";

describe("pull readiness", () => {
  function drag(from: number, to: number, speed: number, start = { at: 0, y: 0 }) {
    let crossedAt: number | null = null;
    let samples: PullSamples = [];
    for (let at = from; at <= to; at += 8) {
      const y = start.y + (at - start.at) * speed;
      samples = samplePull(samples, at, y);
      crossedAt = trackPull(crossedAt, y, 72, at);
    }
    return { crossedAt, samples };
  }

  it("reads the finger's speed over its recent moves and falls to zero once it stops", () => {
    const { samples } = drag(0, 400, 0.6);
    expect(pullSpeed(samples, 400)).toBeCloseTo(0.6);
    expect(pullSpeed(samples, 410)).toBeCloseTo(0.6);
    expect(pullSpeed(samples, 460)).toBe(0);
  });

  it("becomes ready once a finger that stopped past the threshold has held there", () => {
    const { crossedAt, samples } = drag(0, 160, 0.5);
    expect(crossedAt).toBe(144);
    expect(isPullReady(crossedAt, samples, 250)).toBe(false);
    expect(isPullReady(crossedAt, samples, 300)).toBe(true);
  });

  it("is not ready while the finger moves fast, and is ready while it moves slowly", () => {
    const flick = drag(0, 300, 2);
    expect(isPullReady(flick.crossedAt, flick.samples, 300)).toBe(false);
    expect(isPullReady(flick.crossedAt, flick.samples, 360)).toBe(true);
    const slow = drag(0, 400, 0.6);
    expect(isPullReady(slow.crossedAt, slow.samples, 400)).toBe(true);
  });

  it("is never ready before the threshold or after dropping back below it", () => {
    const short = drag(0, 400, 0.15);
    expect(short.crossedAt).toBeNull();
    expect(isPullReady(short.crossedAt, short.samples, 1000)).toBe(false);
    const crossed = drag(0, 300, 0.5).crossedAt;
    expect(isPullReady(trackPull(crossed, 50, 72, 400), [], 600)).toBe(false);
  });
});

describe("pull wheel selection", () => {
  const pick = (dx: number, dy: number, previous = 1) => pointPullAction(dx, dy, previous, 3, 1);
  const tilted = (degrees: number, previous = 1) =>
    pick(
      Math.sin((degrees * Math.PI) / 180) * 150,
      Math.cos((degrees * Math.PI) / 180) * 150,
      previous,
    );

  it("keeps New for a straight pull and leaves it for a small sideways drift", () => {
    expect(tilted(0)).toBe(1);
    expect(tilted(-20)).toBe(0);
    expect(tilted(20)).toBe(2);
  });

  it("holds the current action a little past either side of its edge", () => {
    expect(tilted(14)).toBe(1);
    expect(tilted(-14)).toBe(1);
    expect(tilted(10, 2)).toBe(2);
    expect(tilted(6, 2)).toBe(1);
    expect(tilted(-10, 0)).toBe(0);
    expect(tilted(-6, 0)).toBe(1);
  });

  it("holds the outer action past the fan's edge", () => {
    expect(pick(400, 10)).toBe(2);
    expect(pick(-400, 10)).toBe(0);
    expect(selectedPullAction(tilted(-45), 0b110)).toBe(-1);
  });

  it("aims from the start of a pull, well short of the threshold", () => {
    expect(pick(-14, 14)).toBe(0);
    expect(pick(14, 14)).toBe(2);
    expect(pick(0, 20)).toBe(1);
  });

  it("keeps the default until the finger has travelled far enough to aim", () => {
    expect(pick(-10, 10)).toBe(1);
    expect(pick(-10, 10, 0)).toBe(1);
  });
});
