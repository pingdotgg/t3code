import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ANDROID_SPINNER_STEP_MS,
  ANDROID_SPINNER_STEPS,
  readAndroidSpinnerStep,
  shouldAnimateAndroidLoading,
  subscribeAndroidSpinnerStep,
  type AndroidLoadingAnimationState,
} from "./androidLoadingSteps";

const visibleActiveState: AndroidLoadingAnimationState = {
  enabled: true,
  screenIsFocused: true,
  inSidebar: false,
  paneVisible: true,
  tabActive: true,
  sheetOpen: true,
  appIsActive: true,
  reduceMotion: false,
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscribeAndroidSpinnerStep", () => {
  it("shares one 10 Hz timer across subscribers, wraps every 12 steps, and stops when empty", () => {
    const first: number[] = [];
    const second: number[] = [];
    const startStep = readAndroidSpinnerStep();

    const unsubFirst = subscribeAndroidSpinnerStep((step) => first.push(step));
    const unsubSecond = subscribeAndroidSpinnerStep((step) => second.push(step));

    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(ANDROID_SPINNER_STEP_MS * ANDROID_SPINNER_STEPS);
    expect(first).toHaveLength(ANDROID_SPINNER_STEPS);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(ANDROID_SPINNER_STEPS);
    expect(readAndroidSpinnerStep()).toBe(startStep);

    unsubFirst();
    expect(vi.getTimerCount()).toBe(1);

    unsubSecond();
    expect(vi.getTimerCount()).toBe(0);

    // Re-subscribing starts a fresh timer and continues advancing.
    const resumed: number[] = [];
    const unsubResumed = subscribeAndroidSpinnerStep((step) => resumed.push(step));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(ANDROID_SPINNER_STEP_MS * 2);
    expect(resumed).toEqual([
      (startStep + 1) % ANDROID_SPINNER_STEPS,
      (startStep + 2) % ANDROID_SPINNER_STEPS,
    ]);
    unsubResumed();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("shouldAnimateAndroidLoading", () => {
  it("allows animation only when enabled, visible, active, and permitted by Reduce Motion", () => {
    expect(shouldAnimateAndroidLoading(visibleActiveState)).toBe(true);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, enabled: false })).toBe(false);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, screenIsFocused: false })).toBe(
      false,
    );
    expect(
      shouldAnimateAndroidLoading({
        ...visibleActiveState,
        screenIsFocused: false,
        inSidebar: true,
      }),
    ).toBe(true);
    expect(
      shouldAnimateAndroidLoading({
        ...visibleActiveState,
        screenIsFocused: false,
        inSidebar: true,
        tabActive: false,
      }),
    ).toBe(false);
    expect(
      shouldAnimateAndroidLoading({
        ...visibleActiveState,
        screenIsFocused: false,
        inSidebar: true,
        paneVisible: false,
      }),
    ).toBe(false);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, paneVisible: false })).toBe(false);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, tabActive: false })).toBe(false);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, sheetOpen: false })).toBe(false);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, appIsActive: false })).toBe(false);
    expect(shouldAnimateAndroidLoading({ ...visibleActiveState, reduceMotion: true })).toBe(false);
  });
});
