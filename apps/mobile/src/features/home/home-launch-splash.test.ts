import { expect, it, vi } from "vite-plus/test";

import { createPostSplashGate, splashCanHide } from "./home-launch-splash";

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

it("the post-splash gate opens after its fallback delay when the splash never hides", () => {
  vi.useFakeTimers();
  try {
    const gate = createPostSplashGate({ fallbackDelayMs: 500 });
    const listener = vi.fn();
    gate.onReady(listener);
    vi.advanceTimersByTime(499);
    expect(gate.isReady()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(gate.isReady()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    gate.dispose();
  } finally {
    vi.useRealTimers();
  }
});
