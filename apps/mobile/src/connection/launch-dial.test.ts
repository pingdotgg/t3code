import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { afterLaunchSocket, launchSocketSettled } from "./launch-dial";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("loads the UI in a later task once the first socket settled, and only once", () => {
  const run = vi.fn();
  afterLaunchSocket(run);
  vi.advanceTimersByTime(50);
  expect(run).not.toHaveBeenCalled();

  launchSocketSettled();
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(0);
  expect(run).toHaveBeenCalledTimes(1);

  // A reconnect later in the session, and the limit, find nothing to start.
  launchSocketSettled();
  vi.advanceTimersByTime(1_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it("loads the UI at the limit when no socket settled", () => {
  const run = vi.fn();
  afterLaunchSocket(run);
  vi.advanceTimersByTime(199);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  // Fake timers give a zero delay set inside a tick one more millisecond.
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledTimes(1);
});
