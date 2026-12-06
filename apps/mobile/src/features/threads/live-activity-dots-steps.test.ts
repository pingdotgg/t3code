import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { LIVE_DOTS_FRAMES, createSharedTicker } from "./live-activity-dots-steps";

describe("live activity dots", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("moves every frame to three distinct cells and never repeats a frame back to back", () => {
    LIVE_DOTS_FRAMES.forEach((frame, index) => {
      expect(new Set(frame).size).toBe(3);
      expect(frame.every((cell) => cell >= 0 && cell < 9)).toBe(true);
      const next = LIVE_DOTS_FRAMES[(index + 1) % LIVE_DOTS_FRAMES.length]!;
      expect(next).not.toEqual(frame);
    });
  });

  it("runs one timer for all holders and stops once the last one lets go", () => {
    vi.useFakeTimers();
    const frames: number[] = [];
    const ticker = createSharedTicker(100, 3, (frame) => frames.push(frame));
    const releaseFirst = ticker.retain();
    const releaseSecond = ticker.retain();
    vi.advanceTimersByTime(300);
    expect(frames).toEqual([1, 2, 0]);

    releaseFirst();
    releaseFirst();
    vi.advanceTimersByTime(100);
    expect(frames).toEqual([1, 2, 0, 1]);

    releaseSecond();
    vi.advanceTimersByTime(500);
    expect(frames).toEqual([1, 2, 0, 1]);
  });
});
