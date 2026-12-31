import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ANDROID_SHIMMER_OPACITIES,
  ANDROID_SHIMMER_PAUSE_MS,
  ANDROID_SHIMMER_STEP_MS,
  readAndroidShimmerOpacity,
  subscribeAndroidShimmerOpacity,
} from "./work-shimmer-steps";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscribeAndroidShimmerOpacity", () => {
  it("shares one timer across rows, pulses across four opacity steps with a pause, and stops when empty", () => {
    const first: number[] = [];
    const second: number[] = [];

    expect(readAndroidShimmerOpacity()).toBe(1);

    const unsubFirst = subscribeAndroidShimmerOpacity((opacity) => first.push(opacity));
    const unsubSecond = subscribeAndroidShimmerOpacity((opacity) => second.push(opacity));
    expect(vi.getTimerCount()).toBe(1);

    // Advance through the four pulse steps (4 * 400 ms).
    vi.advanceTimersByTime(ANDROID_SHIMMER_STEP_MS * ANDROID_SHIMMER_OPACITIES.length);
    expect(first).toEqual([...ANDROID_SHIMMER_OPACITIES]);
    expect(second).toEqual(first);
    expect(readAndroidShimmerOpacity()).toBe(1);

    // Nothing fires during the quiet pause before the next cycle begins.
    vi.advanceTimersByTime(ANDROID_SHIMMER_PAUSE_MS - 1);
    expect(first).toHaveLength(ANDROID_SHIMMER_OPACITIES.length);

    vi.advanceTimersByTime(1);
    expect(first).toEqual([...ANDROID_SHIMMER_OPACITIES, ANDROID_SHIMMER_OPACITIES[0]]);
    expect(readAndroidShimmerOpacity()).toBe(ANDROID_SHIMMER_OPACITIES[0]);

    unsubFirst();
    expect(vi.getTimerCount()).toBe(1);

    unsubSecond();
    expect(vi.getTimerCount()).toBe(0);
    expect(readAndroidShimmerOpacity()).toBe(1);
  });
});
