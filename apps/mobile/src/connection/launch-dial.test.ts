import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// The module remembers a settled launch, so each test loads its own copy.
const load = () => import("./launch-dial");

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("loads the UI in a later task once the first socket settled, and only once", async () => {
  const { afterLaunchSocket, launchSocketSettled } = await load();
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

it("loads the UI at the limit when no socket settled", async () => {
  const { afterLaunchSocket } = await load();
  const run = vi.fn();
  afterLaunchSocket(run);
  vi.advanceTimersByTime(199);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  // Fake timers give a zero delay set inside a tick one more millisecond.
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledTimes(1);
});

it("does not wait when the launch settled before the UI asked", async () => {
  const { afterLaunchSocket, launchSocketSettled } = await load();
  const run = vi.fn();
  launchSocketSettled();
  afterLaunchSocket(run);
  vi.advanceTimersByTime(0);
  expect(run).toHaveBeenCalledTimes(1);
});
