import { expect, it, vi } from "vite-plus/test";
import {
  createPostSplashGate,
  isPostLaunchIdleReady,
  markPostLaunchIdleReady,
  onPostLaunchIdleReady,
  splashCanHide,
} from "./home-launch-splash";

const launched = {
  preferencesReady: true,
  shellCachesRead: true,
  homeRowsPending: false,
  waitEnded: false,
};

it.each([
  {
    name: "hides when the cached shells are read and no rows wait for layout",
    input: launched,
    hides: true,
  },
  {
    name: "stops waiting for rows at the limit",
    input: { ...launched, homeRowsPending: true, waitEnded: true },
    hides: true,
  },
])("the launch splash $name", ({ input, hides }) => {
  expect(splashCanHide(input)).toBe(hides);
});

it("post-splash gate flips immediately on markReady and fires fallback timer if splash never hides", () => {
  vi.useFakeTimers();
  try {
    const onGateReady = vi.fn();
    const gate = createPostSplashGate({ fallbackDelayMs: 500, onReady: onGateReady });
    const listener = vi.fn();
    const cancel = gate.onReady(listener);
    expect(gate.isReady()).toBe(false);
    expect(listener).not.toHaveBeenCalled();

    gate.markReady();
    expect(gate.isReady()).toBe(true);
    expect(onGateReady).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Late listeners run immediately once ready.
    const late = vi.fn();
    gate.onReady(late);
    expect(late).toHaveBeenCalledTimes(1);
    cancel();
    gate.dispose();

    // Without markReady(), the safety fallback flips the gate true.
    const fallbackGate = createPostSplashGate({ fallbackDelayMs: 500 });
    const fallbackListener = vi.fn();
    fallbackGate.onReady(fallbackListener);
    vi.advanceTimersByTime(499);
    expect(fallbackGate.isReady()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(fallbackGate.isReady()).toBe(true);
    expect(fallbackListener).toHaveBeenCalledTimes(1);
    fallbackGate.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("post-launch idle gate notifies subscribers once markPostLaunchIdleReady runs", () => {
  const listener = vi.fn();
  const cancel = onPostLaunchIdleReady(listener);
  expect(isPostLaunchIdleReady()).toBe(false);
  expect(listener).not.toHaveBeenCalled();

  markPostLaunchIdleReady();
  expect(isPostLaunchIdleReady()).toBe(true);
  expect(listener).toHaveBeenCalledTimes(1);

  cancel();
});
