import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  markLaunchDialDispatched,
  resetLaunchDialGateForTests,
  waitForLaunchDialDispatched,
} from "./launch-dial-gate";

describe("launch-dial-gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetLaunchDialGateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetLaunchDialGateForTests();
  });

  it("releases immediately on the next macrotask when maxWaitMs is 0", () => {
    const onReady = vi.fn();
    waitForLaunchDialDispatched(0, onReady);

    expect(onReady).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("releases immediately on the next macrotask when a dial was already dispatched", () => {
    markLaunchDialDispatched();
    const onReady = vi.fn();
    waitForLaunchDialDispatched(100, onReady);

    expect(onReady).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("releases on a microtask as soon as markLaunchDialDispatched fires before maxWaitMs", async () => {
    const onReady = vi.fn();
    waitForLaunchDialDispatched(100, onReady);

    vi.advanceTimersByTime(25);
    expect(onReady).not.toHaveBeenCalled();

    markLaunchDialDispatched();
    expect(onReady).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(onReady).toHaveBeenCalledTimes(1);

    // Cap timer must not fire a second time.
    vi.advanceTimersByTime(200);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("falls back after maxWaitMs if no dial dispatches", () => {
    const onReady = vi.fn();
    waitForLaunchDialDispatched(100, onReady);

    vi.advanceTimersByTime(99);
    expect(onReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onReady).toHaveBeenCalledTimes(1);

    markLaunchDialDispatched();
    vi.advanceTimersByTime(0);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("cancels pending timers and listeners when disposed", () => {
    const onReady = vi.fn();
    const cancel = waitForLaunchDialDispatched(100, onReady);
    cancel();

    markLaunchDialDispatched();
    vi.advanceTimersByTime(200);
    expect(onReady).not.toHaveBeenCalled();
  });
});
