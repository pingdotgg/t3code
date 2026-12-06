import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  markLaunchDialDispatched,
  resetLaunchDialGateForTests,
  waitForLaunchDialDispatched,
} from "./launch-dial-gate";

beforeEach(() => {
  vi.useFakeTimers();
  resetLaunchDialGateForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetLaunchDialGateForTests();
});

it("releases the launch once the dial dispatches, or after maxWaitMs when it never does", async () => {
  const neverDialed = vi.fn();
  waitForLaunchDialDispatched(100, neverDialed);
  vi.advanceTimersByTime(99);
  expect(neverDialed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(neverDialed).toHaveBeenCalledTimes(1);

  resetLaunchDialGateForTests();
  const dialed = vi.fn();
  waitForLaunchDialDispatched(100, dialed);
  markLaunchDialDispatched();
  await Promise.resolve();
  expect(dialed).toHaveBeenCalledTimes(1);
  // The cap timer must not release it a second time.
  vi.advanceTimersByTime(200);
  expect(dialed).toHaveBeenCalledTimes(1);
});
